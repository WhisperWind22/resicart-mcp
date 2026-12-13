import io
import socket
import time
from unittest.mock import patch
import pytest
from ozon_mcp import product_media as m
from ozon_mcp.grocery import StoreError


@pytest.fixture
def png():
    Image=pytest.importorskip('PIL.Image')
    out=io.BytesIO();Image.new('RGBA',(1000,500),(1,2,3,128)).save(out,'PNG');return out.getvalue()


def test_actual_resize_and_metadata_removal(png):
    from PIL import Image
    raw,w,h=m.normalize(png,'image/png')
    assert (w,h)==(768,384) and len(raw)<=m.MAX_OUTPUT
    image=Image.open(io.BytesIO(raw))
    assert image.format=='JPEG' and image.mode=='RGB' and not image.getexif()


@pytest.mark.parametrize('raw,mime',[(b'<html>login</html>','image/jpeg'),(b'not image','image/png')])
def test_not_an_image_rejected(raw,mime):
    pytest.importorskip('PIL')
    with pytest.raises(StoreError):m.normalize(raw,mime)


def test_mime_mismatch_rejected(png):
    with pytest.raises(StoreError,match='MISMATCH'):m.normalize(png,'image/jpeg')


def test_pixel_cap_is_checked_before_decode(monkeypatch,png):
    monkeypatch.setattr(m,'MAX_PIXELS',100)
    with pytest.raises(StoreError,match='PIXEL_LIMIT'):m.normalize(png,'image/png')


@pytest.mark.parametrize('ip',['127.0.0.1','10.0.0.1','169.254.169.254','::1','::ffff:127.0.0.1'])
def test_private_dns_rejected(monkeypatch,ip):
    monkeypatch.setattr(socket,'getaddrinfo',lambda *a,**k:[(socket.AF_INET,socket.SOCK_STREAM,6,'',(ip,443))])
    with pytest.raises(StoreError,match='DNS_DENIED'):m.public_address('ir.ozone.ru')


def test_mixed_dns_denied(monkeypatch):
    monkeypatch.setattr(socket,'getaddrinfo',lambda *a,**k:[(2,1,6,'',('8.8.8.8',443)),(2,1,6,'',('10.0.0.1',443))])
    with pytest.raises(StoreError):m.public_address('ir.ozone.ru')


def test_download_no_cookies_redirects_or_proxy(monkeypatch,png):
    calls=[]
    class Response:
        status=200
        def getheader(self,key,default=None):return {'Content-Type':'image/png','Content-Length':str(len(png))}.get(key,default)
        def read(self,n):
            data=getattr(self,'body',png);self.body=data[n:];return data[:n]
    class Conn:
        sock=None
        def __init__(self,*args):calls.append(args)
        def request(self,*args,**kw):calls.append((args,kw))
        def getresponse(self):return Response()
        def close(self):calls.append('closed')
    monkeypatch.setattr(m,'public_address',lambda _: '8.8.8.8');monkeypatch.setattr(m,'PinnedHTTPS',Conn)
    raw,mime=m.download('ozon','https://ir.ozone.ru/x.jpg',deadline=time.monotonic()+10)
    assert raw==png and mime=='image/png'
    assert calls[0][1]=='8.8.8.8' and calls[-1]=='closed'
    assert 'Cookie' not in calls[1][1]['headers'] and 'Authorization' not in calls[1][1]['headers']
    Response.status=302
    with pytest.raises(StoreError,match='IMAGE_HTTP_ERROR'):m.download('ozon','https://ir.ozone.ru/x.jpg',deadline=time.monotonic()+10)


def test_multiple_photos_are_real_base64_and_failures_are_visible(png):
    import base64
    photos,errors=m.load_images('ozon',['https://ir.ozone.ru/a.jpg'],fetch=lambda *a,**k:(png,'image/png'))
    assert len(photos)==1 and not errors and base64.b64decode(photos[0]['data']).startswith(b'\xff\xd8')
    def fail(*a,**k):raise StoreError('IMAGE_HTTP_ERROR')
    photos,errors=m.load_images('ozon',['https://ir.ozone.ru/a.jpg'],fetch=fail)
    assert not photos and errors==[{'index':1,'code':'IMAGE_HTTP_ERROR'}]


@pytest.mark.parametrize('store', ['ozon', 'ozon_fresh'])
def test_mcp_returns_typed_image_not_json_base64(monkeypatch,png,store):
    pytest.importorskip('mcp')
    from mcp.server.mcpserver import MCPServer
    from ozon_mcp import fashion_tools as tools
    class Capture:
        def __init__(self):self.tools={}
        def tool(self,**kw):
            def wrap(fn):self.tools[fn.__name__]=fn;return fn
            return wrap
    server=Capture();tools.register_tools(server)
    monkeypatch.setattr(tools,'ozon_media',lambda _:{'id':'1234','name':'Example','url':'https://www.ozon.ru/product/1234/','images':['https://ir.ozone.ru/x.jpg']})
    original=m.load_images
    def load(s,u,n):
        assert s == 'ozon'  # Fresh reuses the same restricted Ozon CDN policy.
        return original(s,u,n,fetch=lambda *a,**k:(png,'image/png'))
    monkeypatch.setattr(m,'load_images',load)
    result=server.tools['view_product_images'](store,'1234')
    payload=result.model_dump(by_alias=True)
    assert any(c['type']=='image' and c['mimeType']=='image/jpeg' for c in payload['content'])
    assert 'data' not in str(payload.get('structuredContent'))
    assert payload['structuredContent']['store'] == store
    if store == 'ozon_fresh':
        assert payload['structuredContent']['fresh_channel_verified'] is False
        assert payload['structuredContent']['stock_verified'] is False
        assert payload['structuredContent']['delivery_verified'] is False
    # Real SDK registration also has to succeed.
    tools.register_tools(MCPServer('media-test'))


def test_proxy_dns_validates_all_answers_and_uses_no_local_dns(monkeypatch):
    monkeypatch.setattr(socket, 'getaddrinfo', lambda *a, **k: pytest.fail('local DNS was used'))
    calls=[]
    class Response:
        status=200
        def read(self, n):
            import json
            return json.dumps({'Status':0, 'Answer':[{'type':1,'data':'8.8.8.8'}]}).encode()
    class Conn:
        sock=None
        def __init__(self, *args):calls.append(args)
        def request(self, *args, **kwargs):pass
        def getresponse(self):return Response()
        def close(self):pass
    monkeypatch.setattr(m, 'PinnedHTTPS', Conn)
    proxy='socks5h://127.0.0.1:4444'
    assert m.public_address('ir.ozone.ru', proxy, deadline=time.monotonic()+10)=='8.8.8.8'
    assert len(calls)==2 and all(c[0:2]==('cloudflare-dns.com','1.1.1.1') and c[3]==proxy for c in calls)
    class PrivateResponse(Response):
        def read(self, n):return b'{"Status":0,"Answer":[{"type":1,"data":"10.0.0.1"}]}'
    Conn.getresponse=lambda self: PrivateResponse()
    with pytest.raises(StoreError, match='DNS_DENIED'):
        m.public_address('ir.ozone.ru', proxy, deadline=time.monotonic()+10)


def test_socks_connect_sends_numeric_ip_and_fails_closed(monkeypatch):
    class Sock:
        def __init__(self, replies):self.replies=bytearray(replies);self.writes=[];self.closed=False
        def settimeout(self, timeout):pass
        def sendall(self, data):self.writes.append(data)
        def recv(self, n):data=self.replies[:n];del self.replies[:n];return bytes(data)
        def close(self):self.closed=True
    s=Sock(b'\x05\x00\x05\x00\x00\x01\x00\x00\x00\x00\x00\x00')
    calls=[]
    monkeypatch.setattr(socket,'create_connection',lambda addr,timeout:(calls.append(addr),s)[1])
    assert m._proxy_connect('socks5h://127.0.0.1:4444','8.8.8.8',443,3) is s
    assert calls==[('127.0.0.1',4444)]
    assert s.writes==[b'\x05\x01\x00',b'\x05\x01\x00\x01\x08\x08\x08\x08\x01\xbb']
    s=Sock(b'\x05\x00\x05\x05\x00\x01')
    with pytest.raises(OSError):m._proxy_connect('socks5h://127.0.0.1:4444','8.8.8.8',443,3)
    assert s.closed and calls==[('127.0.0.1',4444),('127.0.0.1',4444)]


def test_proxy_download_does_not_fall_back_directly(monkeypatch):
    monkeypatch.setenv('LOCALCART_PROXY','socks5h://127.0.0.1:4444')
    monkeypatch.setattr(socket,'getaddrinfo',lambda *a,**kw:pytest.fail('local DNS used'))
    calls=[]
    monkeypatch.setattr(socket,'create_connection',lambda addr,timeout:(calls.append(addr), (_ for _ in ()).throw(ConnectionRefusedError()))[1])
    with pytest.raises(StoreError, match='IMAGE_DNS_DENIED_OR_UNAVAILABLE'):
        m.download('ozon','https://ir.ozone.ru/x.jpg',deadline=time.monotonic()+10)
    assert calls==[('127.0.0.1',4444)]


def test_pinned_https_proxy_connects_numeric_ip_and_verifies_original_host(monkeypatch):
    raw=object(); calls=[]
    monkeypatch.setattr(m, '_proxy_connect', lambda proxy, ip, port, timeout, deadline: (calls.append((proxy,ip,port,timeout)),raw)[1])
    monkeypatch.setattr(socket,'create_connection',lambda *a,**kw:pytest.fail('direct connection used'))
    conn=m.PinnedHTTPS('ir.ozone.ru','8.8.8.8',3,'socks5h://127.0.0.1:4444')
    class Context:
        def wrap_socket(self, sock, server_hostname):
            calls.append((sock,server_hostname));return raw
    conn._context=Context(); conn.connect()
    assert calls==[('socks5h://127.0.0.1:4444','8.8.8.8',443,3),(raw,'ir.ozone.ru')]


def test_socks_fragmented_reply_cannot_extend_deadline(monkeypatch):
    class SlowSock:
        def settimeout(self, timeout):self.timeout=timeout
        def sendall(self, data):pass
        def recv(self, n):
            time.sleep(min(.035,self.timeout))
            return b'\x05' if n > 1 else b'\x00'
        def close(self):pass
    monkeypatch.setattr(socket,'create_connection',lambda *a, **kw:SlowSock())
    start=time.monotonic()
    with pytest.raises(TimeoutError):
        m._proxy_connect('socks5h://127.0.0.1:4444','8.8.8.8',443,.06)
    assert time.monotonic()-start < .3


def test_doh_trickling_body_is_interrupted_at_absolute_deadline(monkeypatch):
    import threading
    received, sender = socket.socketpair()
    class Response:
        status=200
        def read(self, n):
            with received.makefile('rb') as stream:return stream.read(n)
    class Conn:
        def __init__(self, *args):self.sock=received
        def request(self, *args, **kwargs):pass
        def getresponse(self):self.sock=None;return Response()
        def close(self):received.close()
    monkeypatch.setattr(m, 'PinnedHTTPS', Conn)
    done=threading.Event()
    def trickle():
        try:
            while not done.is_set():
                sender.sendall(b' ');time.sleep(.02)
        except OSError:pass
        finally:sender.close()
    thread=threading.Thread(target=trickle,daemon=True);thread.start()
    start=time.monotonic()
    try:
        with pytest.raises(StoreError):
            m.public_address('ir.ozone.ru','socks5h://127.0.0.1:4444',deadline=start+.12)
        assert time.monotonic()-start < .6
    finally:done.set();thread.join(timeout=1)


def test_cdn_trickling_body_is_interrupted_at_absolute_deadline(monkeypatch):
    import threading
    received, sender=socket.socketpair()
    class Response:
        status=200
        def getheader(self,key,default=None):return 'image/jpeg' if key=='Content-Type' else default
        def read(self,n):
            with received.makefile('rb') as stream:return stream.read(n)
    class Conn:
        def __init__(self,*args):self.sock=received
        def request(self,*args,**kwargs):pass
        def getresponse(self):self.sock=None;return Response()
        def close(self):received.close()
    monkeypatch.delenv('LOCALCART_PROXY',raising=False)
    monkeypatch.setattr(m,'public_address',lambda host:'8.8.8.8')
    monkeypatch.setattr(m,'PinnedHTTPS',Conn)
    done=threading.Event()
    def trickle():
        try:
            while not done.is_set():sender.sendall(b'x');time.sleep(.02)
        except OSError:pass
        finally:sender.close()
    thread=threading.Thread(target=trickle,daemon=True);thread.start()
    start=time.monotonic()
    try:
        with pytest.raises(StoreError,match='IMAGE_BUDGET_EXCEEDED'):
            m.download('ozon','https://ir.ozone.ru/x.jpg',deadline=start+.12)
        assert time.monotonic()-start < .6
    finally:done.set();thread.join(timeout=1)
