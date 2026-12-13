"""Loopback integration and import isolation, synthetic sessions only."""
import http.client
import importlib.util
import json
from pathlib import Path
import tempfile
import threading
import unittest
spec=importlib.util.spec_from_file_location('multi_import',Path(__file__).resolve().parents[1]/'scripts/ozon-session-import.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
TOKEN='a'*43;ORIGIN='chrome-extension://'+'a'*32

def payload(store):
    return {'version':1,'store':store,'incognito':True,'cookies':[{'name':'session','value':'SYNTHETIC',
      'domain':'.'+m.STORE_HOSTS[store][0],'path':'/','httpOnly':True}]}

class MultiTests(unittest.TestCase):
    def test_stores(self):
        for store in ('ozon','samokat','lavka'):
            result=m.normalize_payload(payload(store),now=1000,expected_store=store)
            self.assertEqual(result['store'],store)
    def test_route_store_mismatch(self):
        for a,b in [('ozon','samokat'),('samokat','lavka'),('lavka','ozon')]:
            with self.assertRaises(m.ImportRejected):m.normalize_payload(payload(a),now=1000,expected_store=b)
    def test_cross_store_cookies(self):
        for store in ('samokat','lavka'):
            p=payload(store);p['cookies'][0]['domain']='.ozon.ru'
            with self.assertRaises(m.ImportRejected):m.normalize_payload(p,now=1000,expected_store=store)
    def test_shared_yandex_rejected(self):
        p=payload('lavka');p['cookies'][0]['domain']='.yandex.ru'
        with self.assertRaises(m.ImportRejected):m.normalize_payload(p,now=1000,expected_store='lavka')
    def test_selected_route_only(self):
        with tempfile.TemporaryDirectory() as directory:
            output=Path(directory)/'samokat-cookies.json'
            with m.Receiver(('127.0.0.1',0),origin=ORIGIN,token=TOKEN,output=output,store='samokat') as server:
                thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
                try:
                    def call(route,p):
                        conn=http.client.HTTPConnection('127.0.0.1',server.server_port,timeout=2)
                        conn.request('POST',route,body=json.dumps(p),headers={'Origin':ORIGIN,'Authorization':'Bearer '+TOKEN,'Content-Type':'application/json'})
                        res=conn.getresponse();res.read();status=res.status;conn.close();return status
                    self.assertEqual(call('/v1/lavka/import',payload('lavka')),403)
                    self.assertEqual(call('/v1/samokat/import',payload('lavka')),400)
                    self.assertFalse(output.exists())
                    self.assertEqual(call('/v1/samokat/import',payload('samokat')),200)
                    self.assertEqual(json.loads(output.read_text())['store'],'samokat')
                    self.assertFalse((output.parent/'lavka-cookies.json').exists())
                finally:server.shutdown();thread.join()

if __name__=='__main__':unittest.main()
