import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { baseUnitOf, formatCzechDate, parseCzechNumber, resolveKtBaseUrl } from './client.js';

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
