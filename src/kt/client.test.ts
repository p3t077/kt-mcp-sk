import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { KtClient, baseUnitOf, formatCzechDate, parseCzechNumber, resolveKtBaseUrl } from './client.js';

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
