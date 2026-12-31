const words=/в\/с(?![\p{L}\p{M}\p{N}])|\d+(?:[.,]\d+)?(?:\s*%|(?=(?:кг|г|мл|л|шт)(?![\p{L}\p{M}\p{N}])))|\d+[.,]\d+(?![\p{L}\p{M}\p{N}])|[\p{L}\p{M}\p{N}]+/gu;
const general=/^(?:еда|продукты|продукты питания|товары|бакалея|молочное|молочные продукты|овощи|фрукты|крупы|хлопья|овсяные|масло|филе|завтрак|что угодно|любые продукты|купить|дешево)$/u;
const pack=/^\d+(?:\.\d+)? (?:г|кг|мл|л|шт)$/u;
const ambiguous=/^(?:или|либо|ассорти|ассортимент[а-я]*|не)$/u;
const nonfood=/^(?:корм(?:а|ом|ов|овой|овые|овая)?|лакомство|ветеринар[а-я]*|космет[а-я]*|шампун[а-я]*|крем(?:а|ом|овый)?|маск[аиу]|мыл[оа]|массаж[а-я]*|бальзам[а-я]*|лосьон[а-я]*|скраб[а-я]*|гель|кош(?:ек|ач[а-я]*)|собак[а-я]*|грызун[а-я]*)$/u;
const dish=/^(?:блюд[оа]|салат|пюре|суп|плов|рагу|боул|сэндвич|ролл|смузи|коктейл[а-я]*|чипс[а-я]*|закуск[а-я]*|гарнир|соус)$/u;
const cooked=/^(?:готов[а-я]*|варен[а-я]*|отварн[а-я]*|запечен[а-я]*|жарен[а-я]*|тушен[а-я]*|гриль|копчен[а-я]*|бланшир[а-я]*)$/u;
const preserved=/^(?:консерв[а-я]*|маринован[а-я]*|солен[а-я]*|малосолен[а-я]*|квашен[а-я]*|вялен[а-я]*|сушен[а-я]*|сублимир[а-я]*|(?:быстро|свеже)?заморожен[а-я]*|маринаде|рассоле|сиропе|соку|соке|банке)$/u;
const freshOnly=/^(?:свеж[а-я]*|(?:быстро)?заморожен[а-я]*)$/u;
const plant=/^(?:растительн[а-я]*|веган[а-я]*|овсян[а-я]*|овса|соев[а-я]*|сои|кокос[а-я]*|миндал[а-я]*|рисов[а-я]*|риса|фундучн[а-я]*|пальмов[а-я]*)$/u;
const relations=/^(?:без|из|для|в|на|по|под|от|с|со|и|над)$/u;
const percentRange=/\d\s*[-‐‑‒–—−…]\s*\d+(?:[.,]\d+)?\s*%/u;
const cherry=/^(?:черри|коктейльн[а-я]*)$/u;
const added=/^(?:с|со|смес[а-я]*|наполнител[а-я]*|начинк[а-я]*)$/u;
const canPrefix=/^(?:консервы|консервированн[а-я]*)$/u;
const canLabel=/^консервы(?: |$)/u;
const fillingPhrases=[
 ['с','говядиной','и','свининой'],
 ['со','свининой','и','говядиной'],
 ['с','свининой','и','говядиной'],
 ['из','свинины','и','говядины'],
 ['из','говядины','и','свинины'],
];
const producePrefix=/^(?:свеж[а-я]*|молод[а-я]*|мыт[а-я]*|очищенн[а-я]*|тепличн[а-я]*|грунтов[а-я]*|красн[а-я]*|зелен[а-я]*|желт[а-я]*|бел[а-я]*)$/u;
const brandPrefix=/^(?:(?:тм\s+)?(?:«[^»]+»|"[^"]+")|(?:агро[ -]альянс|вкусвилл|мистраль|увелка|макфа|националь|простоквашино|экомилк|домик в деревне|barilla|pasta zara|бондуэль|bonduelle|6 соток)(?=\s|[:,]))[\s:,-]+/u;

const adj=(...stems)=>stems.map(stem=>[stem,new RegExp(`^${stem}(?:ый|ий|ой|ая|яя|ое|ее|ые|ие|ого|его|ому|ему|ом|ем|ым|им|ую|юю|ых|их|ыми|ими)$`,'u')]);

// Normalize only the explicit inflections and product labels this shortlist understands.
const categories=[
 {head:/^молоко$/u,dairy:true,front:/^(?:коровье|цельное|свежее|питьевое|пастеризованное|ультрапастеризованное|стерилизованное|нормализованное|топленое|безлактозное)$/u,
  deny:/^(?:сгущ[а-я]*|сух[а-я]*|порошков[а-я]*|напит[а-я]*|молокосодержащ[а-я]*|шоколад[а-я]*|ванильн[а-я]*|с|со)$/u},
 {head:/^яйц(?:о|а|у|ом|е|ам|ами|ах)$|^яиц$/u,forms:adj('курин','столов'),dairy:true,raw:true,
  deny:/^(?:шоколад[а-я]*|сюрприз[а-я]*|перепел[а-я]*|меланж|с|со)$/u},
 {head:/^хлопь(?:я|ев|ям|ями|ях)$/u,forms:adj('овсян'),uncooked:true,
  deny:/^(?:каш[а-я]*|гранол[а-я]*|мюсли|смес[а-я]*|злак[а-я]*|мультизлак[а-я]*|пшеничн[а-я]*|ржан[а-я]*|ячменн[а-я]*|рисов[а-я]*|гречнев[а-я]*|изюм[а-я]*|яблок[а-я]*|ягод[а-я]*|шоколад[а-я]*|орех[а-я]*|сухофрукт[а-я]*|глазирован[а-я]*|с|со|и)$/u},
 {head:/^спагетти$/u,label:/^(?:макароны|макаронные изделия)(?: |$)/u,uncooked:true,noAdd:true,
  deny:/^(?:лапш[а-я]*|пенне|фузилли|кабачк[а-я]*|кабачков[а-я]*|овощн[а-я]*|быстрого)$/u},
 {head:/^томат(?:ы|а|ов|у|ам|ом|ами|е|ах)?$/u,forms:adj('рублен'),front:producePrefix,uncooked:true,tomato:true,
  deny:/^(?:томатн[а-я]*|паст[а-я]*|резанн?[а-я]*|сок|с|со)$/u},
 {head:/^сыр(?:а|у|ом|е|ы|ов)?$/u,forms:adj('российск'),dairy:true,front:/^(?:полутверд[а-я]*|тверд[а-я]*)$/u,
  deny:/^(?:плавлен[а-я]*|сырн[а-я]*|сыросодержащ[а-я]*|брынз[а-я]*|продукт|заменител[а-я]*)$/u},
 {head:/^рис(?:а|у|ом|е)?$/u,forms:adj('длиннозерн'),uncooked:true,noAdd:true,front:/^(?:бел[а-я]*|шлифованн[а-я]*|пропаренн[а-я]*)$/u,
  deny:/^(?:крупк[а-я]*|каш[а-я]*|хлопь[а-я]*|рисов[а-я]*|смес[а-я]*|лапш[а-я]*)$/u},
 {head:/^филе$/u,forms:[...adj('курин'),['грудка',/^груд(?:ка|ки|ке|ку|кой|кам|ками|ках|ок)$/u],['курин',/^цыплен(?:ок|ка|ку|ком|ке|ки|ков)$/u]],
  front:/^охлажденн[а-я]*$/u,raw:true,dairy:true,
  deny:/^(?:индейк[а-я]*|индюш[а-я]*|утин[а-я]*|утк[а-я]*|маринад[а-я]*|гриль|наггетс[а-я]*|с|со)$/u},
 {head:/^морков(?:ь|и|ью)$/u,front:producePrefix,raw:true,deny:/^(?:корей[а-я]*|по|терт[а-я]*|соломк[а-я]*|сок|с|со)$/u},
 {head:/^масл(?:о|а|у|ом|е)$/u,forms:[...adj('подсолнечн','сливочн'),['сливочн',/^сладкосливочн[а-я]+$/u]],noAdd:true,oil:true,
  front:/^(?:рафинированн[а-я]*|нерафинированн[а-я]*|дезодорированн[а-я]*|несолен[а-я]*|солен[а-я]*)$/u,
  deny:/^(?:спред[а-я]*|маргарин[а-я]*|заменител[а-я]*|продукт|смес[а-я]*|эфирн[а-я]*|моторн[а-я]*)$/u},
 {head:/^пельмен(?:и|ей|ям|ями|ях)$/u,front:/^(?:сибирск[а-я]*|домашн[а-я]*|замороженн[а-я]*)$/u,uncooked:true,dairy:true,dumplings:true,
  deny:/^(?:вареник[а-я]*|манты|хинкали)$/u},
 {head:/^сметан(?:а|ы|е|у|ой)$/u,front:/^(?:натуральн[а-я]*|фермерск[а-я]*)$/u,dairy:true,noAdd:true,
  deny:/^(?:сметанн[а-я]*|сметаносодержащ[а-я]*|продукт|заменител[а-я]*)$/u},
 {head:/^фасол(?:ь|и|ью)$/u,forms:adj('стручков'),uncooked:true,noAdd:true,front:/^(?:зелен[а-я]*|резан[а-я]*|(?:быстро|свеже)?замороженн[а-я]*)$/u,
  deny:/^(?:консерв[а-я]*|маринован[а-я]*|смес[а-я]*)$/u},
 {head:/^картофел(?:ь|я|ю|ем|е)$/u,front:producePrefix,raw:true,deny:/^(?:фри|по|дольки|с|со)$/u},
 {head:/^лук(?:а|у|ом|е)?$/u,forms:adj('репчат'),front:producePrefix,raw:true,deny:/^(?:шалот|порей|перья|севок|с|со)$/u},
 {head:/^чечевиц(?:а|ы|е|у|ей)$/u,forms:adj('красн'),uncooked:true,noAdd:true,front:/^(?:колот[а-я]*|шлифованн[а-я]*)$/u,
  deny:/^(?:консерв[а-я]*|смес[а-я]*|мук[а-я]*|хлопь[а-я]*)$/u},
 {head:/^ябло(?:ко|ка|ку|ком|ке|ки|к|кам|ками|ках)$/u,front:producePrefix,raw:true,deny:/^(?:сок|повидло|пастил[а-я]*|сироп|с|со)$/u},
 {head:/^йогурт(?:а|у|ом|е|ы|ов)?$/u,forms:adj('натуральн'),dairy:true,noAdd:true,front:/^(?:греческ[а-я]*|густ[а-я]*|питьев[а-я]*)$/u,
  deny:/^(?:йогуртн[а-я]*|продукт|десерт|ароматиз[а-я]*|и)$/u},
 {head:/^миндал(?:ь|я|ю|ем|е)$/u,uncooked:true,noAdd:true,front:/^(?:очищенн[а-я]*|несолен[а-я]*|сыр[оаы][а-я]*)$/u,
  deny:/^(?:орехов[а-я]*|смес[а-я]*|солен[а-я]*|глаз[а-я]*|шоколад[а-я]*|паст[а-я]*|молоко|мук[а-я]*|хлопь[а-я]*|масло)$/u},
 {head:/^мук(?:а|и|е|у|ой)$/u,forms:adj('пшеничн'),noAdd:true,
  deny:/^(?:смес[а-я]*|самоподнима[а-я]*|ржан[а-я]*|кукурузн[а-я]*|рисов[а-я]*|овсян[а-я]*)$/u},
 {head:/^сахар(?:а|у|ом|е|ный)?$/u,forms:[['песок',/^пес(?:ок|ка|ку|ком|ке)$/u]],front:/^(?:бел[а-я]*|свекловичн[а-я]*)$/u,
  deny:/^(?:пудр[а-я]*|рафинад|заменител[а-я]*|сахарозаменител[а-я]*|ванильн[а-я]*)$/u},
 {head:/^огур(?:ец|ца|цу|цом|це|цы|цов|цам|цами|цах)$/u,front:producePrefix,raw:true,deny:/^(?:корнишон[а-я]*|по|с|со)$/u},
 {head:/^брынз(?:а|ы|е|у|ой)$/u,label:/^сыр(?: |$)/u,front:/^(?:сербск[а-я]*|болгарск[а-я]*|рассольн[а-я]*)$/u,dairy:true,
  deny:/^(?:сырн[а-я]*|продукт|заменител[а-я]*|смес[а-я]*)$/u},
 {head:/^(?:гречк(?:а|и|е|у|ой)|гречнев(?:ая|ой|ую))$/u,forms:[['ядрица',/^ядриц(?:а|ы|е|у|ей)$/u]],front:/^(?:крупа|пропаренн[а-я]*)$/u,uncooked:true,noAdd:true,
  deny:/^(?:продел|каш[а-я]*|хлопь[а-я]*|мук[а-я]*|смес[а-я]*)$/u},
 {head:/^горош(?:ек|ка|ку|ком|ке)$/u,forms:adj('зелен'),front:canPrefix,label:canLabel,uncooked:true,noAdd:true,
  deny:/^(?:свеж[а-я]*|(?:быстро)?заморожен[а-я]*|сушен[а-я]*|сублимирован[а-я]*)$/u},
 {head:/^(?:тунец|тунц(?:а|у|ом|е|ы|ов))$/u,forms:[['соку',/^сок[уе]$/u]],front:canPrefix,label:canLabel,uncooked:true,
  deny:/^(?:масл[а-я]*|томат[а-я]*|паштет|фрикадельк[а-я]*|свеж[а-я]*|заморожен[а-я]*)$/u},
 {head:/^ча(?:й|я|ю|ем|е|и|ев)$/u,forms:adj('черн','листов'),noAdd:true,
  deny:/^(?:иван|зелен[а-я]*|травян[а-я]*|гранулирован[а-я]*|пакетирован[а-я]*|бергамот[а-я]*|ароматиз[а-я]*)$/u},
 {head:/^печень(?:е|я|ю|ем|и)$/u,forms:adj('овсян'),deny:/^(?:глаз[а-я]*|начинк[а-я]*|сэндвич)$/u},
 {head:/^лимон(?:а|у|ом|е|ы|ов|ам|ами|ах)?$/u,front:producePrefix,raw:true,deny:/^(?:сок|концентрат|цедр[а-я]*|сироп|кислот[а-я]*|с|со)$/u},
];

function tokenize(text){
 return (text.match(words)??[]).map(word=>word.replace(',', '.').replace(/\s+%$/u,'%').replace(/^c(?=\d+$)/u,'с'));
}

function modifiers(rule,parts){
 const {head,forms,front,tomato,label}=rule;
 let i=0;
 if(label?.test(parts.join(' ')))i=parts.findIndex(word=>head.test(word));
 else while(i<parts.length&&!head.test(parts[i])){
  const word=parts[i++];
  if(!front?.test(word)&&!forms?.some(([,pattern])=>pattern.test(word))&&!(tomato&&canPrefix.test(word)))return null;
 }
 if(i<0)return null;
 if(i===parts.length)return null;
 return [...parts.slice(0,i),...parts.slice(i+1)].map(word=>forms?.find(([,pattern])=>pattern.test(word))?.[0]??word);
}

function normalized(text){
 return typeof text==='string'?text.normalize('NFKC').toLowerCase().replace(/\u00ad/gu,'').replace(/ё/gu,'е').trim():'';
}

function startsAt(parts,expected,i){
 return expected.every((word,offset)=>parts[i+offset]===word);
}

function fillingIndex(parts){
 return parts.findIndex((_,i)=>fillingPhrases.some(phrase=>startsAt(parts,phrase,i)));
}

function compatible(rule,required,visible){
 if(rule.tomato){
  const chopped=required.includes('рублен');
  if(visible.some(word=>cherry.test(word))&&!required.some(word=>cherry.test(word)))return false;
  if(chopped?visible.some(word=>freshOnly.test(word)):
   visible.some(word=>preserved.test(word)||word==='рублен'))return false;
 }
 const butter=rule.oil&&required.includes('сливочн');
 const sunflower=rule.oil&&required.includes('подсолнечн');
 return !visible.some(word=>rule.deny?.test(word)||rule.noAdd&&added.test(word)||
  (rule.dairy||butter)&&plant.test(word)||butter&&/^(?:подсолнечн|оливков[а-я]*)$/u.test(word)||
  sunflower&&/^(?:сливочн|оливков[а-я]*|кукурузн[а-я]*|рапсов[а-я]*|пальмов[а-я]*)$/u.test(word)||
  (rule.raw||rule.uncooked)&&cooked.test(word)||rule.raw&&preserved.test(word)||dish.test(word));
}

/** Shortlist by title only. A match is not proof of composition or approval of a substitution. */
export function matchGroceryQuery(query,name){
 const queryText=normalized(query),nameText=normalized(name);
 const requested=tokenize(queryText),title=tokenize(nameText);
 const queryWords=requested.join(' ');
 if(!requested.some(word=>/^\p{L}{2,}$/u.test(word)&&!relations.test(word))||general.test(queryWords)||pack.test(queryWords))return false;
 if(requested.some(word=>ambiguous.test(word))||title.some(word=>ambiguous.test(word)||nonfood.test(word))||/(?:^| )на выбор(?: |$)/u.test(title.join(' ')))return false;
 for(const rule of categories){
  const required=modifiers(rule,requested);
  if(!required)continue;
  let visible=modifiers(rule,title);
  if(!visible){
   const prefix=nameText.match(brandPrefix)?.[0];
   if(prefix){
    visible=modifiers(rule,tokenize(nameText.slice(prefix.length)));
    if(visible)visible.push(...tokenize(prefix));
   }
  }
  if(!visible||!compatible(rule,required,visible)||visible.includes('для')&&!required.includes('для'))return false;
  if(rule.dumplings){
   const i=fillingIndex(required);
   if(i>=0){
    if(fillingIndex(visible)<0||visible.some(word=>/^(?:без|вкусом|имитац[а-я]*|куриц[а-я]*|курин[а-я]*|индейк[а-я]*)$/u.test(word)))return false;
    required.splice(i,fillingPhrases[0].length);
   }
  }
  if(required.some(word=>word.endsWith('%'))&&(percentRange.test(queryText)||percentRange.test(nameText)||visible.filter(word=>word.endsWith('%')).length!==1))return false;
  // Keep relational phrases and quantities contiguous; ordinary modifiers can precede the noun or follow a brand.
  if(required.some(word=>relations.test(word)||/^\d/u.test(word)&&!word.endsWith('%'))){
   return visible.some((_,i)=>startsAt(visible,required,i));
  }
  return required.every(word=>visible.some((value,i)=>value===word&&visible[i-1]!=='без'));
 }
 // Unknown categories still need the exact title, optionally followed by a pack size.
 return startsAt(title,requested,0)&&(title.length===requested.length||pack.test(title.slice(requested.length).join(' ')));
}
