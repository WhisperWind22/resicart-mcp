import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {pageScript} from '../extensions/resicart-browser-mcp/catalog-reader.mjs';

const search='https://samokat.ru/search?value=milk';
const intermediate='https://samokat.ru/intermediate';
const notice='Мы хотим убедиться, что имеем дело именно с вами, а не с ботом.\nПожалуйста, пройдите проверку, чтобы получить доступ к сайту.';
const prompt='Разверните картинку горизонтально';
const gate=`${notice}\n\n${prompt}\nIP: 192.0.2.1\nID: synthetic-fixture`;
const rendered=()=>[{}];

function read({href=search,expectedURL=href,innerText=gate,hidden=false,productName}={}){
 const {func,args}=pageScript({store:'samokat',expectedURL,...(productName?
  {kind:'product',publicProductOnly:true}:{expectedQuery:'milk'})});
 const heading={innerText:productName,getClientRects:rendered};
 const main={getClientRects:rendered,querySelectorAll:selector=>selector==='h1'?[heading]:[]};
 const body={innerText,hidden,getClientRects:rendered,get textContent(){throw Error('unrendered body read');}};
 const document={title:'',body,querySelectorAll:selector=>productName&&selector==='main'?[main]:[]};
 return JSON.parse(runInNewContext(`JSON.stringify((${func})(...args))`,{
  args,document,location:{href},URL,getComputedStyle:el=>({visibility:el.hidden?'hidden':'visible',display:'block'})
 }));
}

test('serialized Samokat reader reports only the challenge code before search checks',()=>{
 for(const href of [search,intermediate])assert.deepEqual(read({href}),{error:'CHALLENGE_REQUIRED'});
});

test('standard challenge routes and access notices still stop Samokat reads',()=>{
 for(const path of ['/xpvnsulc/','/captcha','/challenge/']){
  assert.deepEqual(read({href:'https://samokat.ru'+path,innerText:''}),{error:'CHALLENGE_REQUIRED'});
 }
 assert.deepEqual(read({innerText:'Доступ ограничен'}),{error:'CHALLENGE_REQUIRED'});
});
test('partial, hidden, and quoted challenge text is not a Samokat gate',()=>{
 for(const innerText of [notice,prompt,`Статья о проверках\n«${gate}»`,undefined]){
  assert.deepEqual(read({innerText:innerText??''}),{error:'CATALOG_NOT_READY'});
 }
 assert.deepEqual(read({hidden:true}),{error:'CATALOG_NOT_READY'});
 assert.deepEqual(read({href:intermediate,innerText:'Обычная страница'}),{error:'SEARCH_QUERY_UNVERIFIED'});
});

test('a Samokat product quoting a gate is still read as a product',()=>{
 const productName='Горизонтальная картинка';
 const result=read({href:'https://samokat.ru/product/challenge-print',productName,innerText:`${productName}\n${gate}`});
 assert.equal(result.items[0].name,productName);
});

test('the serialized reader still rejects navigation and foreign origins before checking text',()=>{
 assert.deepEqual(read({href:intermediate,expectedURL:search}),{error:'PAGE_CHANGED'});
 for(const href of ['http://samokat.ru/search?value=milk','https://samokat.ru.example.test/']){
  assert.deepEqual(read({href}),{error:'WRONG_PAGE'});
 }
});
