import {titlePack} from './observations.mjs';

const normalized=value=>typeof value==='string'?
 value.normalize('NFKC').toLowerCase().replace(/[‐‑‒–—−]/gu,'-').replace(/\s+/gu,' ').trim():'';
const words=value=>normalized(value).replace(/ё/gu,'е');
const scalar=value=>value&&!/^(?:-|—|n\/a|не\s+(?:указан[оа]?|известн[оа]?|определен[оа]?)|нет данных|unknown)$/u.test(value)?value:null;
const uncertain=/(?:^|[^\p{L}])(?:или|or|в ассортименте|на выбор|случайный|random)(?=$|[^\p{L}])/u;

function aliases(groups){
 return new Map(groups.flatMap(([canonical,...variants])=>[canonical,...variants].map(value=>[value,canonical])));
}
const types=aliases([
 ['смартфон','смартфоны','smartphone','smartphones'],['планшет','планшеты','tablet'],
 ['ноутбук','ноутбуки','laptop','notebook'],['телефон','мобильный телефон','mobile phone'],
 ['футболка','футболки','t-shirt'],['платье','платья','dress'],['кроссовки','sneakers'],
 ['чехол','чехлы','case','футляр'],['защитное стекло','screen protector'],['защитная пленка','пленка'],
 ['зарядное устройство','зарядка','charger'],['кабель','кабели','cable'],['адаптер','переходник','adapter'],
 ['ремешок','strap'],['крепление','держатель','holder'],['аккумулятор','battery'],['запчасть','запчасти']
]);
const colors=aliases([
 ['черный','черная','черное','black'],['белый','белая','белое','white'],['красный','красная','красное','red'],
 ['зеленый','зеленая','зеленое','green'],['синий','синяя','синее','blue'],['серый','серая','серое','gray','grey'],
 ['розовый','розовая','розовое','pink'],['желтый','желтая','желтое','yellow'],['фиолетовый','фиолетовая','фиолетовое','purple'],
 ['бежевый','бежевая','бежевое','beige'],['коричневый','коричневая','коричневое','brown'],
 ['оранжевый','оранжевая','оранжевое','orange'],['серебристый','серебристая','серебристое','silver'],
 ['прозрачный','прозрачная','прозрачное','transparent']
]);
const type=value=>types.get(value)??value;
const leading=(text,prefix)=>text===prefix||text.startsWith(prefix)&&/^[^\p{L}\p{N}]/u.test(text.slice(prefix.length));
const qualifiers=/^(?:(?:оригинальн|универсальн|защитн|силиконов|кожан|прозрачн|детск|женск|мужск|нов|игров)[а-я]+\s+)*/u;
const rearAccessory=/(?:^|[^\p{L}\p{N}])(чехол|футляр|защитное стекло|зарядное устройство|кабель|адаптер|держатель|ремешок)(?=\s*(?:$|для\s|к\s|на\s|[,;()]))/u;
function titleType(value,rules,structured){
 const title=words(value),withoutQualifiers=title.replace(qualifiers,'');
 let best=null;
 const consider=label=>{
  if(label&&(!best||best.length<label.length)&&(leading(title,label)||leading(withoutQualifiers,label)))best=label;
 };
 for(const label of types.keys())consider(label);
 for(const rule of rules)consider(words(rule.product_type));
 consider(structured);
 return best?type(best):rearAccessory.exec(title)?.[1]??null;
}

const fields={
 product_type:'тип|тип товара|тип продукта|вид товара|вид продукта|категория товара|категория|type|product type',
 model:'модель|модель товара|модель производителя|номер модели|model|model number',
 article:'артикул производителя|код производителя|код модели|партномер|part number|mpn',
 brand:'бренд|торговая марка|brand',
 color:'цвет|цвет товара|цвет корпуса|основной цвет|color|colour',
 size:'размер|размер одежды|размер обуви|российский размер|размер ru|size',
 storage_gb:'встроенная память|(?:объем|емкость) (?:встроенной|внутренней|постоянной) памяти|внутренняя память|постоянная память|ром|пзу|накопитель|(?:объем|емкость) (?:накопителя|ssd|hdd|хранилища)|storage|internal storage|internal memory|rom',
 ram_gb:'оперативная память|(?:объем|емкость) оперативной памяти|озу|ram',
 bundle:'комплектация|комплект поставки|комплектность|состав комплекта|package contents|bundle',
 pack:'(?:вес|масса) (?:нетто|продукта|упаковки нетто)|объем(?: (?:нетто|продукта|упаковки))?|net weight|net volume'
};
const keys=Object.keys(fields);
const labelPatterns=keys.map(key=>[new RegExp(`^(?:${fields[key]})$`,'u'),key]);
const fieldForLabel=label=>labelPatterns.find(([pattern])=>pattern.test(label))?.[1];
const storageUnit='гб|gb|гиб|gib|тб|tb|тиб|tib';
const packUnit='кг|kg|г|гр\\.?|g|gr|мл|ml|л|l|килограмм(?:а|ов)?|грамм(?:а|ов)?|миллилитр(?:а|ов)?|литр(?:а|ов)?';
const labeledUnit=new RegExp(`^(.*?)\\s*[,()]\\s*(${storageUnit}|${packUnit})\\)?$`,'u');
const storageValue=new RegExp(`^(\\d+(?:[,.]\\d+)?)\\s*(${storageUnit})$`,'u');
const capacityInText=new RegExp(`\\d\\s*(?:${storageUnit})(?![\\p{L}\\p{N}])`,'u');
const packValue=new RegExp(`^(?:\\d+(?: \\d{3})*(?:[,.]\\d+)?|\\.\\d+)\\s*(?:${packUnit})\\.?$`,'u');
const massOrVolumeInText=new RegExp(`\\d\\s*(?:${packUnit})(?![\\p{L}\\p{N}])`,'u');
const multipack=new RegExp(`\\d+\\s*(?:[xх×*]|(?:шт\\.?\\s*)?по)\\s*\\d+(?:[,.]\\d+)?\\s*(?:${packUnit})(?![\\p{L}\\p{N}])|\\d\\s*(?:${packUnit})\\s*[xх×*]\\s*\\d+`,'u');
const memoryExplanation=/^(.+?)\s+\(?([^()\d]+)\)?$/u;
const packCountLabel=/^(?:количество (?:штук |единиц )?в упаковке|количество упаковок)$/u;
const multiCount=/^(?:[2-9]|\d{2,})\s*(?:шт\.?)?$/u;
const quantity=/^\d+(?:[,.]\d+)?$/u;
const positive=n=>Number.isSafeInteger(n)&&n>0;
const storage=value=>{
 const match=storageValue.exec(value);
 if(!match)return null;
 const [,n,unit]=match;
 const gb=Number(n.replace(',','.'))*(['тиб','tib'].includes(unit)?1024:['тб','tb'].includes(unit)?1000:1);
 return positive(gb)?gb:null;
};
const pack=value=>packValue.test(value)?titlePack(value):null;
const packObject=value=>positive(value?.amount)&&['ml','g'].includes(value.unit)?{amount:value.amount,unit:value.unit}:null;
function size(value){
 const marked=/^(?:(ru|eu|us|uk)\s*(\d[\d.,-]*)|(\d[\d.,-]*)\s*\(?(ru|eu|us|uk)\)?)$/u.exec(value);
 return marked?`${marked[2]??marked[3]} ${marked[1]??marked[4]}`:value;
}
function choice(field,value){
 if(uncertain.test(value)||['product_type','color','size'].includes(field)&&/[;/]/u.test(value))return null;
 switch(field){
  case 'product_type':return type(value);
  case 'color':return colors.get(value)??value;
  case 'size':return size(value);
  case 'storage_gb':case 'ram_gb':return storage(value);
  case 'pack':return pack(value);
  default:return value;
 }
}
function selected(variant){
 // The product reader separately binds price/gallery. variant_verified is
 // always false for PDP observations and is not a signal about the UI choice.
 return ['visible_dom','ozon_web_aspects'].includes(variant?.source)&&
  typeof variant.id==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u.test(variant.id)&&
  typeof variant.label==='string'&&variant.label.trim()&&[variant.size,variant.color].every(value=>value===null||typeof value==='string');
}
const equal=(a,b)=>a===b||a!==null&&b!==null&&typeof a==='object'&&typeof b==='object'&&a.amount===b.amount&&a.unit===b.unit;
const unset=()=>Object.fromEntries(keys.map(key=>[key,null]));

function conflictingTitleModel(name,model){
 // A title cannot establish a model. An explicit edition suffix can veto
 // otherwise exact evidence for a base model.
 const title=normalized(name).split(/(?:^|\s)(?:для|совместим[а-я]* с|for|compatible with)\s/u,1)[0];
 const suffix=/^(?:[\s-]+)(?:pro|plus|max|mini|ultra|lite|fe|se|плюс|про|ультра)(?![\p{L}\p{N}])/u;
 for(let at=title.indexOf(model);at!==-1;at=title.indexOf(model,at+model.length)){
  if((at===0||!/[\p{L}\p{N}]$/u.test(title.slice(0,at)))&&suffix.test(title.slice(at+model.length)))return true;
 }
 return false;
}

function observe(item,rules){
 const evidence=unset(),conflicts=new Set();
 const add=(field,value)=>{
  if(value===null||evidence[field]!==null&&!equal(evidence[field],value))conflicts.add(field);
  else evidence[field]=value;
 };
 const record=(field,value)=>{
  const clean=scalar(field==='model'||field==='article'?normalized(value):words(value));
  if(clean)add(field,choice(field,clean));
 };
 const brand=scalar(words(item.brand));
 if(brand)add('brand',brand);
 let multiple=false;
 for(const row of item.characteristics??[]){
  const label=words(row.name).replace(/:\s*$/u,''), units=labeledUnit.exec(label);
  const base=units?.[1]??label;
  const value=scalar(words(row.value));
  if(!value)continue;
  if(packCountLabel.test(base)){
   if(multiCount.test(value))multiple=true;
   if(!rules.length&&!/^1\s*(?:шт\.?)?$/u.test(value))conflicts.add('pack');
  }
  const field=fieldForLabel(base);
  if(!field)continue;
  // Unlike a search target, a manufacturer part number used as an
  // identifier must preserve case across JSON-LD and characteristics.
  if(!rules.length&&field==='article'){
   add(field,row.value.trim());
   continue;
  }
  const measured=units&&quantity.test(value)?`${value} ${units[2]}`:value;
  if(['storage_gb','ram_gb','pack'].includes(field))record(field,measured);
  else if(field==='size'&&['российский размер','размер ru'].includes(base)&&/^\d[\d.,-]*$/u.test(value))record(field,`${value} ru`);
  else record(field,row.value);
 }
 const variant=item.selected_variant;
 if(selected(variant)){
  record('color',variant.color);
  const value=scalar(words(variant.size));
  if(value){
   const caption=/^([^:]+):\s*(.+)$/u.exec(value),field=caption&&fieldForLabel(caption[1].trimEnd());
   if(['storage_gb','ram_gb','pack','size'].includes(field))record(field,caption[2]);
   else if(capacityInText.test(value)){
    const explanation=memoryExplanation.exec(value);
    const kind=explanation&&fieldForLabel(explanation[2].trim());
    if(kind==='storage_gb'||kind==='ram_gb')record(kind,explanation[1]);
    else{
     // A bare capacity in a size swatch does not identify which memory it is.
     // A matching typed characteristic resolves the swatch without guessing.
     const gb=storage(value);
     if(gb===null||gb!==evidence.storage_gb&&gb!==evidence.ram_gb)add('storage_gb',null);
    }
   }else if(massOrVolumeInText.test(value))record('pack',value);
   else record('size',value);
  }
 }else if(!variant&&item.pack!=null)add('pack',packObject(item.pack));
 const picturedType=titleType(item.name,rules,evidence.product_type);
 if(picturedType&&(!evidence.product_type||!leading(picturedType,evidence.product_type)&&!leading(evidence.product_type,picturedType)))add('product_type',picturedType);
 if(evidence.model&&conflictingTitleModel(item.name,evidence.model))conflicts.add('model');
 // The requested pack schema has no piece count. A multipack cannot be verified
 // as a single pack merely because a structured total has the same quantity.
 if(multipack.test(words(item.name))||multiple&&(evidence.pack||rules.some(rule=>rule.pack)))conflicts.add('pack');
 for(const field of conflicts)evidence[field]=null;
 return {...evidence,unknown:keys.filter(field=>evidence[field]===null),conflicts:[...conflicts]};
}

/** Observe variant dimensions without comparing against a requested variant. */
export function observeOffer(item){
 return observe(item,[]);
}

function compare(rule,evidence){
 const mismatch=[],unverified=[];
 const assess=(field,wanted)=>{
  if(wanted===undefined)return;
  const actual=evidence[field],expected=field==='pack'?packObject(wanted):['storage_gb','ram_gb'].includes(field)?wanted:choice(field,words(wanted));
  if(actual===null||expected===null||!expected)unverified.push(`${field}_unverified`);
  else if(!equal(actual,expected))mismatch.push(`${field}_mismatch`);
 };
 assess('product_type',rule.product_type);
 const model=scalar(normalized(rule.model));
 if(!model||evidence.model===null&&evidence.article===null)unverified.push('model_unverified');
 else if(model!==evidence.model&&model!==evidence.article){
  if(evidence.conflicts.includes('model')||evidence.conflicts.includes('article'))unverified.push('model_unverified');
  else mismatch.push('model_mismatch');
 }
 for(const field of ['brand','color','size','storage_gb','ram_gb','bundle','pack'])assess(field,rule[field]);
 return {mismatch,unverified:[...new Set([...unverified,...evidence.conflicts.map(field=>`${field}_unverified`)])]};
}

/** Compare a public get_browser_product item against expressly requested variants. */
export function matchOffer(item,target,alternatives=[]){
 const rules=[target,...alternatives],evidence=observe(item,rules);
 const verdicts=rules.map(rule=>compare(rule,evidence));
 const matched=verdicts.findIndex(({mismatch,unverified})=>!mismatch.length&&!unverified.length);
 if(matched>=0)return {match:matched===0?'exact':'alternative',reasons:matched===0?[]:['approved_alternative'],evidence};
 const possible=verdicts.filter(({mismatch})=>!mismatch.length);
 return possible.length?
  {match:'unverified',reasons:[...new Set(possible.flatMap(({unverified})=>unverified))],evidence}:
  {match:'incompatible',reasons:[...new Set(verdicts.flatMap(({mismatch})=>mismatch))],evidence};
}
