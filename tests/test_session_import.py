"""Offline tests: real loopback HTTP, synthetic cookies only; no Ozon access."""
import copy
import http.client
import importlib.util
import json
import os
from pathlib import Path
import stat
import tempfile
import threading
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("session_import", ROOT / "scripts/ozon-session-import.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
TOKEN = "A" * 43
ORIGIN = "chrome-extension://" + "a" * 32


def payload():
    return {"version": 1, "store": "ozon", "incognito": True, "cookies": [
        {"name": "synthetic_session", "value": "SYNTHETIC_NOT_A_SECRET", "domain": ".ozon.ru",
         "path": "/", "hostOnly": False, "httpOnly": True, "secure": True}]}


class PayloadTests(unittest.TestCase):
    def test_compatible_cookie_envelope(self):
        result = module.normalize_payload(payload(), now=1000)
        self.assertEqual(result["cookies"][0]["expires"], 87400)
        self.assertTrue(result["cookies"][0]["httpOnly"])
        self.assertEqual(result["session_scope"], "unknown")

    def test_does_not_extend_server_expiry(self):
        p = payload(); p["cookies"][0]["expires"] = 2000
        self.assertEqual(module.normalize_payload(p, now=1000)["cookies"][0]["expires"], 2000)

    def test_caps_long_expiry(self):
        p = payload(); p["cookies"][0]["expires"] = 999999999
        self.assertEqual(module.normalize_payload(p, now=1000)["cookies"][0]["expires"], 87400)

    def test_invalid_envelopes(self):
        for mutate in [lambda p: p.update(version=True), lambda p: p.update(version=2),
                       lambda p: p.update(store="other"), lambda p: p.update(incognito=False),
                       lambda p: p.update(extra="ignored?"), lambda p: p.update(cookies=[])]:
            with self.subTest(mutate=mutate):
                p=payload(); mutate(p)
                with self.assertRaises(module.ImportRejected): module.normalize_payload(p, now=1000)

    def test_cookie_validation(self):
        for field, value in [("domain", "ozon.ru.evil.test"), ("domain", "other.test"),
                             ("domain", "account.ozon.ru"), ("domain", None),
                             ("name", "bad\r\nname"), ("name", ""),
                             ("value", "secret\nvalue"), ("value", "x"*16385),
                             ("path", "relative"), ("httpOnly", "true"),
                             ("expires", float("inf")), ("expires", True),
                             ("expires", 1), ("partitionKey", {})]:
            with self.subTest(field=field, value=str(value)[:20]):
                p=payload(); p["cookies"][0][field]=value
                with self.assertRaises(module.ImportRejected): module.normalize_payload(p, now=1000)

    def test_expired_cookie_skipped_without_dropping_valid(self):
        p=payload(); bad=copy.deepcopy(p["cookies"][0]); bad.update(name="expired", expires=1)
        p["cookies"].append(bad)
        self.assertEqual(len(module.normalize_payload(p, now=1000)["cookies"]),1)

    def test_duplicate_cookie(self):
        p=payload(); p["cookies"].append(copy.deepcopy(p["cookies"][0]))
        with self.assertRaises(module.ImportRejected): module.normalize_payload(p, now=1000)

    def test_limit_count(self):
        p=payload(); p["cookies"]*=513
        with self.assertRaises(module.ImportRejected): module.normalize_payload(p, now=1000)


class FileTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(); self.root=Path(self.temp.name)
    def tearDown(self): self.temp.cleanup()
    def test_pairing_key_reused(self):
        p=self.root/"pairing-key"
        a=module.pairing_key(p); b=module.pairing_key(p)
        self.assertEqual(a,b); self.assertRegex(a,r"^[A-Za-z0-9_-]{43}$")
        self.assertEqual(stat.S_IMODE(p.stat().st_mode),0o600)
    def test_atomic_private_output(self):
        p=self.root/"ozon-cookies.json"; module.atomic_save(p,{"cookies":[]})
        self.assertEqual(stat.S_IMODE(p.stat().st_mode),0o600)
        self.assertEqual(json.loads(p.read_text()),{"cookies":[]})
        module.atomic_save(p,{"cookies":["replacement"]})
        self.assertEqual(json.loads(p.read_text())["cookies"],["replacement"])
        self.assertEqual(list(self.root.glob(".session-*")),[])
    def test_symlink_output_rejected(self):
        target=self.root/"target"; target.write_text("original"); link=self.root/"cookies"
        link.symlink_to(target)
        with self.assertRaises(module.ImportRejected): module.atomic_save(link,{"cookies":[]})
        self.assertEqual(target.read_text(),"original")
    def test_symlink_directory_rejected(self):
        real=self.root/"real"; real.mkdir(mode=0o700); link=self.root/"link"; link.symlink_to(real)
        with self.assertRaises(module.ImportRejected): module.private_directory(link)
    def test_public_key_rejected(self):
        key=self.root/"pairing-key"; key.write_text(TOKEN); key.chmod(0o644)
        with self.assertRaises(module.ImportRejected): module.pairing_key(key)
    def test_public_directory_rejected(self):
        p=self.root/"public"; p.mkdir(mode=0o755)
        with self.assertRaises(module.ImportRejected): module.private_directory(p)


class HTTPTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(); self.output=Path(self.temp.name)/"ozon-cookies.json"
        self.server=module.Receiver(("127.0.0.1",0),origin=ORIGIN,token=TOKEN,output=self.output)
        self.thread=threading.Thread(target=self.server.serve_forever,daemon=True); self.thread.start()
    def tearDown(self):
        self.server.shutdown(); self.server.server_close(); self.thread.join(); self.temp.cleanup()
    def request(self, method="POST", raw=None, headers=None, path=module.ROUTE):
        h={"Origin":ORIGIN,"Authorization":"Bearer "+TOKEN,"Content-Type":"application/json"}
        h.update(headers or {})
        body=json.dumps(payload()).encode() if raw is None else raw
        conn=http.client.HTTPConnection("127.0.0.1",self.server.server_port,timeout=2)
        conn.request(method,path,body=body,headers=h)
        res=conn.getresponse(); data=res.read(); status=res.status; rh=dict(res.getheaders()); conn.close()
        return status,data,rh
    def test_success_and_one_shot(self):
        status,body,headers=self.request()
        self.assertEqual(status,200); self.assertTrue(self.output.exists())
        self.assertEqual(json.loads(body),{"ok":True,"imported":1,"restart_required":True,"verified":False})
        self.assertEqual(headers["Access-Control-Allow-Origin"],ORIGIN)
        self.assertNotIn(b"SYNTHETIC_NOT_A_SECRET",body)
        self.assertEqual(self.request()[0],409)
    def test_bad_origin(self):
        self.assertEqual(self.request(headers={"Origin":"https://evil.test"})[0],403)
        self.assertFalse(self.output.exists())
    def test_bad_host(self):
        self.assertEqual(self.request(headers={"Host":"evil.test"})[0],403)
        self.assertFalse(self.output.exists())
    def test_wrong_key(self):
        self.assertEqual(self.request(headers={"Authorization":"Bearer WRONG"})[0],401)
        self.assertFalse(self.output.exists())
    def test_preflight(self):
        code,_,headers=self.request("OPTIONS",raw=b"",headers={
            "Access-Control-Request-Method":"POST","Access-Control-Request-Headers":"authorization,content-type"})
        self.assertEqual(code,200); self.assertEqual(headers["Access-Control-Allow-Private-Network"],"true")
        self.assertFalse(self.output.exists())
    def test_forbidden_preflight_header(self):
        self.assertEqual(self.request("OPTIONS",headers={"Access-Control-Request-Method":"POST",
            "Access-Control-Request-Headers":"x-arbitrary-header"})[0],403)
    def test_no_read_endpoint(self):
        self.assertEqual(self.request("GET")[0],405)
    def test_wrong_path(self):
        self.assertEqual(self.request(path="/mcp")[0],403)
    def test_oversized_body(self):
        self.assertEqual(self.request(raw=b"", headers={"Content-Length":str(module.MAX_BYTES+1)})[0],413)
    def test_wrong_content_type(self):
        self.assertEqual(self.request(headers={"Content-Type":"text/plain"})[0],400)
    def test_invalid_json(self):
        self.assertEqual(self.request(raw=b"invalid")[0],400)
        self.assertFalse(self.output.exists())
    def test_duplicate_json_keys(self):
        self.assertEqual(self.request(raw=b'{"version":1,"version":1}')[0],400)
    def test_invalid_payload_keeps_previous_file(self):
        self.output.write_text("original"); self.output.chmod(0o600)
        p=payload(); p["cookies"][0]["domain"]="evil.test"
        self.assertEqual(self.request(raw=json.dumps(p).encode())[0],400)
        self.assertEqual(self.output.read_text(),"original")


if __name__ == "__main__": unittest.main()
