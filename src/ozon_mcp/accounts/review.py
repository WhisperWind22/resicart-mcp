"""One-quote local approval UI. Never expose it through an MCP/cloud/public tunnel.

The secret is created by the local operator command, delivered in a URL fragment,
not returned by any MCP tool, never stored in cookies and never placed in logs.
Approval alone does not submit an order. Keep this process on a trusted host.
"""
import hmac
from http.server import HTTPServer, BaseHTTPRequestHandler
import json
import secrets
import threading
import time
from .core import AccountError, digest

HTML='''<!doctype html><html lang="ru"><meta charset="utf-8"><title>ResiCart: review</title>
<link rel="stylesheet" href="/style.css"><body><h1>ResiCart: подтверждение расчёта</h1>
<p id="mode"></p><p>Проверьте ВСЕ товары, количества, адрес, доставку, способ оплаты и сумму.
Эта страница только выдаёт согласие. Заказ отправляется отдельным вызовом MCP.</p>
<pre id="preview">Загрузка...</pre><p id="message" role="status"></p>
<label>Последние 8 символов quote_id из чата: <input id="phrase" autocomplete="off" maxlength="8"></label>
<button id="approve" disabled>Подтвердить именно этот расчёт</button>
<script src="/review.js"></script></body></html>'''.encode('utf-8')
JS=b'''"use strict";
const token=location.hash.slice(1);history.replaceState(null,"",location.pathname);
const out=document.querySelector("#preview"), msg=document.querySelector("#message"), button=document.querySelector("#approve");
const headers={"X-LocalCart-Review":token};
async function read(r){const d=await r.json();if(!r.ok)throw new Error(d.error||"REVIEW_FAILED");return d;}
fetch("/preview",{headers,cache:"no-store",credentials:"omit"}).then(read).then(d=>{
 document.querySelector("#mode").textContent=d.simulated?"DEMO / MOCK: no real order or payment":"LIVE: approval may enable a real purchase";
 out.textContent=JSON.stringify({quote_id:d.quote_id,...d.preview},null,2);button.disabled=false;
}).catch(()=>{msg.textContent="Review unavailable. Restart local review or refresh the quote.";});
button.onclick=async()=>{button.disabled=true;try{
 const d=await read(await fetch("/approve",{method:"POST",credentials:"omit",cache:"no-store",headers:{...headers,"Content-Type":"application/json"},
 body:JSON.stringify({confirmation:document.querySelector("#phrase").value})}));
 msg.textContent=d.approved?"Approved locally. No order was submitted by this page.":"Not approved";
 }catch{msg.textContent="Approval not confirmed. Check quote status; do not assume success.";}};
'''
CSS=b'body{font:16px system-ui;max-width:850px;margin:30px auto;padding:16px}pre{white-space:pre-wrap;overflow-wrap:anywhere;border:1px solid #999;padding:12px}button,input{font:inherit;margin:8px;padding:8px}'
SAFE_ERRORS={'SESSION_CHANGED','QUOTE_EXPIRED','QUOTE_NOT_APPROVABLE','QUOTE_CHANGED','CHECKOUT_DISABLED'}


class ReviewServer(HTTPServer):
    allow_reuse_address=False
    def __init__(self,runtime,quote_id):
        self.runtime=runtime;self.quote_id=quote_id
        self.fingerprint=digest(runtime.local_preview(quote_id))
        self.token=secrets.token_urlsafe(32);self.deadline=time.monotonic()+300
        self.approved=False;self.done=threading.Event()
        super().__init__(('127.0.0.1',0),Handler)
        self.authority=f'127.0.0.1:{self.server_port}';self.origin='http://'+self.authority
        self.timeout=.5

    @property
    def review_url(self):return self.origin+'/#'+self.token

    def preview(self):
        if self.approved:raise AccountError('QUOTE_NOT_APPROVABLE')
        if time.monotonic()>=self.deadline:raise AccountError('QUOTE_EXPIRED')
        value=self.runtime.local_preview(self.quote_id)
        if digest(value)!=self.fingerprint:raise AccountError('QUOTE_CHANGED')
        return value


class Handler(BaseHTTPRequestHandler):
    server_version='ResiCartReview';sys_version=''
    def log_message(self,*a):pass
    def setup(self):super().setup();self.connection.settimeout(3)

    def reply(self,status,value,content_type='application/json'):
        data=value if isinstance(value,bytes) else json.dumps(value,ensure_ascii=False).encode()
        self.send_response(status)
        for k,v in {'Content-Type':content_type,'Content-Length':str(len(data)),
          'Cache-Control':'no-store','X-Frame-Options':'DENY','X-Content-Type-Options':'nosniff',
          'Referrer-Policy':'no-referrer','Connection':'close',
          'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'"}.items():
            self.send_header(k,v)
        self.end_headers();self.wfile.write(data);self.close_connection=True

    def permitted(self,*,secret=False,post=False):
        if self.headers.get('Host')!=self.server.authority or len(self.headers.get_all('Host',[]))!=1:return False
        origin=self.headers.get('Origin')
        if post and origin!=self.server.origin:return False
        if origin is not None and origin!=self.server.origin:return False
        if secret:
            candidate=self.headers.get('X-LocalCart-Review','')
            if not isinstance(candidate,str) or len(candidate)>100 or not candidate.isascii() or not hmac.compare_digest(candidate,self.server.token):return False
        return True

    def failure(self,exc):
        code=str(exc) if isinstance(exc,AccountError) and str(exc) in SAFE_ERRORS else 'REVIEW_FAILED'
        self.reply(409,{'approved':False,'error':code})

    def do_GET(self):
        if not self.permitted():return self.reply(403,{'error':'REVIEW_DENIED'})
        static={'/':(HTML,'text/html; charset=utf-8'),'/review.js':(JS,'text/javascript; charset=utf-8'),'/style.css':(CSS,'text/css; charset=utf-8')}
        if self.path in static:return self.reply(200,*static[self.path])
        if self.path!='/preview':return self.reply(404,{'error':'NOT_FOUND'})
        if not self.permitted(secret=True):return self.reply(403,{'error':'REVIEW_DENIED'})
        try:
            value=self.server.preview()
            return self.reply(200,{'quote_id':self.server.quote_id,'preview':value,'simulated':self.server.runtime.backend=='mock'})
        except Exception as exc:self.failure(exc)

    def do_POST(self):
        if not self.permitted(secret=True,post=True):return self.reply(403,{'error':'REVIEW_DENIED'})
        if self.path!='/approve':return self.reply(404,{'error':'NOT_FOUND'})
        if self.headers.get('Content-Type')!='application/json' or self.headers.get('Transfer-Encoding') is not None:
            return self.reply(400,{'error':'REVIEW_BODY_INVALID'})
        try:
            length=int(self.headers.get('Content-Length','-1'))
            if not 1<=length<=256:raise ValueError
            def unique(pairs):
                d={}
                for k,v in pairs:
                    if k in d:raise ValueError
                    d[k]=v
                return d
            value=json.loads(self.rfile.read(length),object_pairs_hook=unique)
            if not isinstance(value,dict) or set(value)!={'confirmation'} or value['confirmation']!=self.server.quote_id[-8:]:raise ValueError
        except Exception:return self.reply(400,{'error':'REVIEW_BODY_INVALID'})
        try:
            self.server.preview()
            result=self.server.runtime.local_approve(self.server.quote_id)
            self.server.approved=True;self.server.done.set()
            self.reply(200,result)
        except Exception as exc:self.failure(exc)


def run_review(runtime,quote_id,*,open_browser=False):
    server=ReviewServer(runtime,quote_id)
    try:
        # Operator output only; this function is not reachable from an MCP tool.
        print('Open locally (do not paste into chat or expose through a tunnel):',flush=True)
        print(server.review_url,flush=True)
        if open_browser:
            import webbrowser
            webbrowser.open(server.review_url,new=2)
        while not server.done.is_set() and time.monotonic()<server.deadline:
            server.handle_request()
        return {'approved':server.approved,'submitted':False,'expired':not server.approved}
    finally:server.server_close()
