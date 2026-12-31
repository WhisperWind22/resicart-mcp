import assert from 'node:assert/strict';
import test from 'node:test';
import {readPage} from '../extensions/resicart-browser-mcp/page-reader.mjs';
import {validatePageResult} from '../extensions/resicart-browser-mcp/browser-observations.mjs';

const origin='https://lavka.yandex.ru',page=`${origin}/search/?text=milk`;
const milk='Молоко 1 л';
const id=value=>({'data-testid':value});
const role=value=>element('span',{role:'text'},value);
const current=value=>element('span',id('price-text'),value);
const old=value=>element('s',id('price-old-text'),value);
const price=(...children)=>element('div',{...id('price-block'),class:'price__fixture'},...children);

// The fixture models the mounted tree (including sibling captions and struck old amounts).
function element(tag,attrs={},...children){
 const node={tagName:tag.toUpperCase(),nodeType:1,style:{display:tag==='span'||tag==='s'?'inline':'block',visibility:'visible'},
  get children(){return this.childNodes.filter(child=>child.nodeType===1);},
  get innerText(){return this.childNodes.map(child=>child.nodeType===3?child.textContent:child.getClientRects().length?child.innerText:'').join(' ');},
  get href(){return attrs.href;},
  getAttribute:key=>attrs[key]??null,
  getClientRects(){return this.style.display==='none'||this.parentElement&&!this.parentElement.getClientRects().length?[]:[{}];},
  matches(selector){return selector.split(',').some(part=>{
   const token=part.match(/^([a-z0-9-]+)?((?:\[[\w-]+(?:\*?="[^"]+")?\])*)$/u);
   return !!token&&(!token[1]||token[1]===tag)&&[...token[2].matchAll(/\[([\w-]+)(?:(\*?=)"([^"]+)")?\]/gu)]
    .every(([,key,op,value])=>op==='*='?attrs[key]?.includes(value):op==='='?attrs[key]===value:key in attrs);
  });},
  closest(selector){return this.matches(selector)?this:this.parentElement?.closest(selector)??null;},
  querySelectorAll(selector){
   const split=selector.lastIndexOf(' ');
   if(split>=0){
    const parents=selector.slice(0,split),leaf=selector.slice(split+1);
    return this.querySelectorAll(leaf).filter(node=>node.parentElement.closest(parents));
   }
   return this.children.flatMap(child=>[...(child.matches(selector)?[child]:[]),...child.querySelectorAll(selector)]);
  },
  querySelector(selector){return this.querySelectorAll(selector)[0]??null;},
 };
 node.childNodes=children.map(child=>typeof child==='string'?{nodeType:3,textContent:child}:child);
 for(const child of node.childNodes)child.parentElement=node;
 return node;
}

const link=(path,children=[],native=true)=>element('a',{href:origin+path,...(native?{'data-type':'product-card-link'}:{})},...children);
const product=(...children)=>element('article',id('product-card'),...children);
function read(cards,{other=[],path='/good/fixture'}={}){
 const saved=Object.fromEntries(['location','document','getComputedStyle'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
 const search=element('input',{type:'search'});search.value='milk';
 const results=element('section',id('search-result'),...cards);
 const document=element('html',{},element('body',{},search,element('main',{},...other,results)));
 document.readyState='complete';
 Object.assign(globalThis,{document,location:{href:page},getComputedStyle:node=>node.style});
 try{
  const raw=readPage({store:'lavka',expectedURL:page,expectedQuery:'milk'});
  const {items}=validatePageResult('lavka',raw,page,10);
  return {item:items.find(row=>row.url===origin+path),raw:raw.items.find(row=>row.url===origin+path),items};
 }finally{
  for(const [key,descriptor] of Object.entries(saved))if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];
 }
}
const card=(...blocks)=>product(link('/good/fixture',[element('h3',{},milk)]),...blocks);
const discount='99 ₽ вместо обычной цены 119 ₽';
const visible=text=>[{text,source:'visible_dom'}];

function assertNotRankable({item,raw},caption){
 assert.ok(item,'card remains observable without a confirmed price');
 assert.equal(item.price_text,caption);
 assert.deepEqual(item.price_candidates,[]);
 assert.deepEqual(item.prices,[]);
 assert.equal(item.price_per_base_minor,undefined);
 assert.equal(raw.lavka_catalog_discount,undefined);
}

test('Lavka collapses duplicate accessible and visual prices only for the same bound card',()=>{
 for(const path of ['/good/fixture','/supermarket/good/fixture']){
  const tile=product(link(path,[],false),link(path),element('h3',{},milk),price(role('89 ₽'),current('89 ₽')));
  const miniCart=element('aside',id('mini-cart'),card(price(role('1 ₽'),current('1 ₽'))));
  const {raw,item,items}=read([tile],{path,other:[miniCart]});
  assert.deepEqual(items.map(row=>row.name),[milk]);
  assert.equal(raw.lavka_catalog_discount,undefined);
  assert.equal(item.price_text,'89 ₽');
  assert.deepEqual(item.price_candidates,visible('89 ₽'));
  assert.deepEqual(item.prices.map(({amount,currency})=>({amount,currency})),[{amount:89,currency:'RUB'}]);
  assert.equal(item.price_per_base_minor,8900);
  assert.equal(item.price_verified,false);
 }
});

test('Lavka binds the current and struck former price to the complete discount caption',()=>{
 for(const block of [price(role(discount),current('99 ₽'),old('119 ₽')),
  price(element('span',{role:'text'},current('99 ₽'),'вместо обычной цены',old('119 ₽')))]){
  const {raw,item}=read([card(block)]);
  assert.deepEqual(raw.lavka_catalog_discount,{current_text:'99 ₽',old_text:'119 ₽'});
  assert.equal(item.price_text,discount);
  assert.deepEqual(item.price_candidates,visible(discount));
  assert.equal(item.price_verified,false);
 }
});

test('Lavka keeps payment and quantity conditions as evidence, not an ordinary amount',()=>{
 for(const [block,caption] of [
  [price(role('89 ₽ с картой'),current('89 ₽')),'89 ₽ с картой 89 ₽'],
  [price(role('от 89 ₽'),current('89 ₽')),'от 89 ₽ 89 ₽'],
  [price(role('89 ₽'),current('89 ₽/кг')),'89 ₽ 89 ₽/кг'],
  [price(role('89 ₽'),current('89 ₽'),'при покупке двух'),'89 ₽ 89 ₽ при покупке двух'],
  [price(role(discount),current('99 ₽'),old('119 ₽'),'по промокоду'),`${discount} 99 ₽ 119 ₽ по промокоду`],
  [price(element('span',{role:'text','aria-label':'89 ₽ по подписке'},'89 ₽'),current('89 ₽')),'89 ₽ 89 ₽ · 89 ₽ по подписке'],
 ])assertNotRankable(read([card(block)]),caption);
});

test('Lavka does not infer prices or discounts from missing, contradictory or struck slots',()=>{
 const hiddenOld=old('119 ₽');hiddenOld.style.display='none';
 const struckCurrent=element('s',id('price-text'),'89 ₽');
 for(const [block,caption] of [
  [price(role('89 ₽')),'89 ₽'],
  [price(current('89 ₽')),'89 ₽'],
  [price(role('89 ₽'),current('99 ₽')),'89 ₽ 99 ₽'],
  [price(role('89 ₽'),struckCurrent),'89 ₽ 89 ₽'],
  [price(role('89 ₽'),current('89 ₽'),hiddenOld),'89 ₽ 89 ₽'],
  [price(role(discount),current('99 ₽')),`${discount} 99 ₽`],
  [price(role(discount),current('89 ₽'),old('119 ₽')),`${discount} 89 ₽ 119 ₽`],
  [price(role(discount),current('99 ₽'),old('129 ₽')),`${discount} 99 ₽ 129 ₽`],
   [price(role('99 ₽ вместо обычной цены 99 ₽'),current('99 ₽'),old('99 ₽')),'99 ₽ вместо обычной цены 99 ₽ 99 ₽ 99 ₽'],
 ])assertNotRankable(read([card(block)]),caption);
 assertNotRankable(read([card(price(role('89 ₽'),current('89 ₽')),old('119 ₽'))]),'89 ₽ 89 ₽');
 });
 
 test('Lavka never borrows a price from another card, checkout, an unmarked link or duplicate blocks',()=>{
 const block=()=>price(role('89 ₽'),current('89 ₽'));
 const name=()=>element('h3',{},milk);
 const foreignLink=()=>link('/good/other',[name()]);
 for(const tile of [
  card(product(foreignLink(),block())),
  card(element('aside',id('checkout'),block())),
  card(block(),block()),
  card(element('div',{class:'price__fixture'},'89 ₽')),
  product(link('/good/fixture',[name()],false),block()),
  product(link('/good/fixture',[name()]),foreignLink(),block()),
 ])assertNotRankable(read([tile]),null);
});
