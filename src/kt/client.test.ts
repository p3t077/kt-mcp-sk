import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { normalizeRecipeText, recipeTextScore, mergeFoodSearchRows, KtClient, baseUnitOf, formatCzechDate, parseCzechNumber, resolveKtBaseUrl } from './client.js';

test('parses Czech decimal commas', () => {
  assert.equal(parseCzechNumber('20,43'), 20.43);
  assert.equal(parseCzechNumber('0,56'), 0.56);
  assert.equal(parseCzechNumber('249'), 249);
});

test('strips the thousands separator, including the non-breaking space the site emits', () => {
  assert.equal(parseCzechNumber('1 043'), 1043);
  assert.equal(parseCzechNumber('1 043'), 1043);
  assert.equal(parseCzechNumber('1 021,35'), 1021.35);
});

test('passes numbers through and rejects non-finite ones', () => {
  assert.equal(parseCzechNumber(17), 17);
  assert.equal(parseCzechNumber(Number.NaN), null);
  assert.equal(parseCzechNumber(Number.POSITIVE_INFINITY), null);
});

test('returns null rather than a misleading zero for absent values', () => {
  assert.equal(parseCzechNumber(null), null);
  assert.equal(parseCzechNumber(undefined), null);
  assert.equal(parseCzechNumber(''), null);
  assert.equal(parseCzechNumber('   '), null);
  assert.equal(parseCzechNumber('n/a'), null);
});

test('formats dates the way the site expects', () => {
  assert.equal(formatCzechDate(new Date(2026, 7, 2)), '02.08.2026');
  assert.equal(formatCzechDate(new Date(2026, 11, 25)), '25.12.2026');
});

 test('defaults to the Slovak official origin and allows the Czech origin', () => {
  assert.equal(resolveKtBaseUrl(), 'https://www.kaloricketabulky.sk');
  assert.equal(resolveKtBaseUrl('https://www.kaloricketabulky.cz/'), 'https://www.kaloricketabulky.cz');
});
test('rejects origins that could receive credentials outside the supported API', () => {
  for (const url of ['http://www.kaloricketabulky.sk', 'https://example.com', 'https://www.kaloricketabulky.sk/path', 'https://www.kaloricketabulky.sk?x=1', 'https://user@www.kaloricketabulky.sk']) {
    assert.throws(() => resolveKtBaseUrl(url));
  }
});

test('selects grams or millilitres instead of a larger default portion', () => {
  assert.equal(baseUnitOf([{id:'cup',title:'250 ml',grams:250},{id:'0000000000000002',title:'1 ml',grams:1}]), '0000000000000002');
  assert.equal(baseUnitOf([{id:'piece',title:'55 g',grams:55},{id:'0000000000000001',title:'1 g',grams:1}]), '0000000000000001');
});

test('diary mutations use entry ids, preserve the edit form, and reject foreign entries', async (t) => {
  const calls: Array<{path: string; method: string; body: unknown}> = [];
  const entry = 'test-entry';
  const date = '29.12.2026';
  const form = { diaryGuid: entry, multiplier: 200, unitGuid: 'g', unitOptions: [{id:'g',title:'1 g',multiplier:1}] };
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname;
    calls.push({path, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? JSON.parse(init.body) : null});
    let data: unknown = null;
    if (path === '/login/create') return new Response(JSON.stringify({code:0,data:null}), {headers:{'Set-Cookie':'JSESSIONID=test; Path=/'}});
    if (path === '/user/diary/29.12.2026/get') data = {times:[{id:'1',foodstuff:[{id:entry,type:'foodstuff'}]}]};
    else if (path === '/user/diary/foodstuff/unit/form/test-entry') data = form;
    else if (!['/user/diary/foodstuff/unit/edit','/user/diary/foodstuff/delete/test-entry'].includes(path)) throw new Error('Unexpected route: '+path);
    return new Response(JSON.stringify({code:0,data}));
  });
  const kt = new KtClient({email:'test@example.com',password:'fake'});
  await assert.rejects(kt.deleteDiaryEntry(date,'foreign-entry'), /No matching food entry/);
  await assert.rejects(kt.updateDiaryEntry(date,entry,210,'invalid'), /Unit is not available/);
  await kt.updateDiaryEntry(date,entry,210);
  await kt.deleteDiaryEntry(date,entry);
  assert.deepEqual(calls.filter(c=>c.path.endsWith('/edit')), [{path:'/user/diary/foodstuff/unit/edit',method:'POST',body:{...form,multiplier:'210'}}]);
  assert.equal(calls.filter(c=>c.path.includes('/delete/')).length,1);
});

test('combined search prioritizes public localization, deduplicates IDs and filters recipes', () => {
  const food = (id: string, title: string) => ({clazz:'foodstuff',id,title});
  const publicRows = [food('egg','slepačie vajce'), food('boiled','vajce na tvrdo'), {clazz:'recipe',id:'recipe',title:'recipe'}];
  const accountRows = [food('brand','Vajcia Ovogal'),food('egg','vejce slepičí'),food('other','other')];
  assert.deepEqual(mergeFoodSearchRows(publicRows,accountRows,10).map(r=>r.title),
    ['slepačie vajce','Vajcia Ovogal','vajce na tvrdo','other']);
  assert.deepEqual(mergeFoodSearchRows(publicRows,accountRows,1).map(r=>r.id),['egg']);
  assert.deepEqual(mergeFoodSearchRows([],accountRows,10),accountRows);
});

test('public search sends no session cookie and cannot overwrite authenticated session', async (t) => {
  const headersSeen: Array<{path:string;cookie:string|null}> = [];
  t.mock.method(globalThis,'fetch',async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const cookie = new Headers(init?.headers).get('Cookie');
    headersSeen.push({path,cookie});
    if (path === '/login/create') return new Response(JSON.stringify({code:0,data:null}),{headers:{'Set-Cookie':'JSESSIONID=auth; Path=/'}});
    if (path.startsWith('/autocomplete/')) return new Response(JSON.stringify({code:0,data:[{clazz:'foodstuff',id:'egg',title:cookie?'vejce slepičí':'slepačie vajce'}]}),
      {headers:cookie?{}:{'Set-Cookie':'JSESSIONID=anonymous; Path=/'}});
    return new Response(JSON.stringify({code:0,data:{times:[]}}));
  });
  const kt = new KtClient({email:'test@example.com',password:'fake'});
  await kt.getDiary('29.12.2026');
  assert.equal((await kt.search('vajc'))[0]?.title,'slepačie vajce');
  await kt.getDiary('29.12.2026');
  assert.deepEqual(headersSeen.filter(x=>x.path.startsWith('/autocomplete/')).map(x=>x.cookie).sort(),[null,'JSESSIONID=auth'].sort());
  assert.equal(headersSeen.at(-1)?.cookie,'JSESSIONID=auth');
});

test('native fraction scales counts, preserves originals and verifies a single diary entry', async(t)=>{
  const kt=new KtClient({email:'test@example.com',password:'fake'});
  t.mock.method(kt,'listMeals',async()=>[{id:'recipe',title:'Bread',energy:1606,energyUnit:'kcal',portions:1}]);
  const ingredient={guid:'banana',title:'Banana',unitCount:3,selectedUnitGuid:'piece',units:[{id:'piece',multiplier:90}]};
  const form={guid:'recipe',title:'Bread',totalWeight:270,units:[{id:'0000000000000003',multiplier:-1}],foodstuff:[{foodstuffGuid:'banana',count:3,countOriginal:3,selectedUnitGuid:'piece',selectedUnitGuidOriginal:'piece',selected:true,weight:270}]};
  const writes:unknown[]=[];
  t.mock.method(kt as unknown as {authed:()=>Promise<unknown>},'authed',async(path:string,init?:{body?:unknown})=>{
    if(path.includes('/edit/form/'))return {guid:'recipe',title:'Bread',items:[ingredient]};
    if(path.startsWith('/recipe/detail/'))return {id:'recipe',content:[],energy:'1 606',totalWeight:270};
    if(path.includes('/meal/add/form/'))return structuredClone(form);
    if(path.startsWith('/user/recipe/add?')){writes.push(init?.body);return {code:0};}
    throw new Error('Unexpected route');
  });
  t.mock.method(kt,'getDiary',async()=>({times:[{id:'1',foodstuff:writes.length?[{id:'new',guidType:'recipe',title:'Bread',energy:'402'}]:[]}]}));
  const preview=await kt.mealFraction({mealId:'recipe',fraction:0.25});
  assert.equal(preview.status,'preview');
  assert.equal(preview.items[0]?.amount,0.75);
  assert.equal(writes.length,0);
  const result=await kt.mealFraction({mealId:'recipe',fraction:0.25,meal:'1',date:'29.12.2026'});
  assert.equal(result.status,'logged');
  assert.deepEqual(writes,[{...form,foodstuff:[{...form.foodstuff[0],count:0.75}],date:'29.12.2026',diaryTimeGuid:'1',selectedUnitGuid:'0000000000000003',selectedUnitMultiplier:'25'}]);
  await assert.rejects(kt.mealFraction({mealId:'recipe',fraction:1.5}));
});

test('recipe edits preserve captured fields and patch only requested ingredients', async(t)=>{
  const kt=new KtClient({email:'test@example.com',password:'fake'});
  t.mock.method(kt,'listMeals',async()=>[{id:'recipe',title:'Bread',energy:100,energyUnit:'kcal',portions:1}]);
  const form={guid:'recipe',title:'Bread',visibility:'private',lang:'sk',description:[{description:''}],items:[
    {guid:'banana',title:'Banana',unitCount:3,selectedUnitGuid:'piece',units:[{id:'piece'}],preference:0,energy:0.94},
    {guid:'honey',title:'Honey',unitCount:30,selectedUnitGuid:'g',units:[{id:'g'}],preference:1,energy:3.33}
  ]};
  const writes:unknown[]=[];
  t.mock.method(kt as unknown as {authed:()=>Promise<unknown>},'authed',async(path:string,init?:{body?:unknown})=>{
    if(path.includes('/edit/form/')) return structuredClone(form);
    if(path.includes('/detail/edit/')){writes.push(init?.body);return 'recipe';}
    throw new Error('Unexpected route');
  });
  await assert.rejects(kt.updateMeal({mealId:'recipe',changes:[{index:1,foodId:'wrong',amount:31}]}));
  assert.equal(writes.length,0);
  await kt.updateMeal({mealId:'recipe',changes:[{index:1,foodId:'honey',amount:31}]});
  assert.deepEqual(writes,[{...form,items:[form.items[0],{...form.items[1],unitCount:'31'}]}]);
});

test('saved recipe title search normalizes accents and Slovak/Czech terms',()=>{
  assert.equal(normalizeRecipeText('Trhané hovězí'), 'trhane hovadzie');
  assert.equal(recipeTextScore('trhané hovädzie','Trhané hovězí'),100);
  assert.equal(recipeTextScore('banánový chlieb','Banana bread'),100); // explicit bilingual aliases
  assert.ok(recipeTextScore('hovädzie','Trhané hovězí so zeleninou')>0);
  assert.equal(recipeTextScore('med','Medovník'),0);
});

test('saved recipe search inspects actual ingredients, exposes failures, and does not write',async(t)=>{
  const kt=new KtClient({email:'test@example.com',password:'fake'});
  const meals=[
    {id:'a',title:'Trhané hovězí',energy:800,energyUnit:'kcal',portions:1},
    {id:'b',title:'Nedeľný obed',energy:400,energyUnit:'kcal',portions:1},
    {id:'c',title:'Unavailable',energy:100,energyUnit:'kcal',portions:1}
  ];
  t.mock.method(kt,'listMeals',async()=>meals);
  const calls:string[]=[];
  t.mock.method(kt as unknown as {authed:()=>Promise<unknown>},'authed',async(path:string)=>{
    calls.push(path);
    const id=path.split('/edit/form/')[1]?.split('/')[0];
    if(id==='c')throw new Error('Unavailable');
    return {guid:id,items:[{guid:'food',title:id==='a'?'hovězí maso':'mrkev',unitCount:100,selectedUnitGuid:'g',units:[{id:'g'}]},{guid:'onion',title:'cibule',unitCount:30,selectedUnitGuid:'g',units:[{id:'g'}]}]};
  });
  const title=await kt.searchMeals({query:'trhané hovädzie'});
  assert.equal(title.results[0]?.id,'a');
  assert.equal(calls.length,0);
  const ingredients=await kt.searchMeals({ingredients:['mrkva','cibuľa']});
  assert.deepEqual(ingredients.results.map(x=>x.id),['b']);
  assert.equal(ingredients.complete,false);
  assert.deepEqual(ingredients.failedRecipeIds,['c']);
  assert.equal(calls.length,3);
  const any=await kt.searchMeals({ingredients:['hovädzie','mrkva'],matchAll:false});
  assert.equal(any.matchedCount,2);
  await assert.rejects(kt.searchMeals({query:'   '}));
});
