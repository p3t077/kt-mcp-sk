/**
 * Client for the private JSON API behind the Slovak and Czech Kalorické tabuľky websites.
 *
 * The site is a Spring MVC app where any route accepts `?format=json` and
 * replies with a `{code, data, message}` envelope (`code: 0` means success).
 * Auth is a JSESSIONID cookie obtained by posting an md5 of the password.
 *
 * None of this is documented or guaranteed by Dine4Fit. Every call that
 * deviates from the shape we expect throws rather than guessing, so a
 * frontend change surfaces as a loud error instead of a wrong calorie count.
 */

import { createHash } from 'node:crypto';

// Accent-insensitive matching, with a small explicit Slovak/Czech vocabulary.
// No arbitrary fuzzy substring matches: short words must match whole tokens.
export function normalizeRecipeText(value:string):string {
  const aliases:Record<string,string>={hovezi:'hovadzie',hovadzie:'hovadzie',hoveziho:'hovadzie',hovadzieho:'hovadzie',trhaneho:'trhane',kureci:'kuracie',kure:'kurca',kura:'kurca',veprove:'bravcove',veproveho:'bravcove',bravcoveho:'bravcove',vejce:'vajce',vajcia:'vajce',vajec:'vajce',mrkev:'mrkva',mrkvy:'mrkva',cibule:'cibula',cibulou:'cibula',ovesne:'ovsene',skorice:'skorica',rajce:'paradajka',rajcata:'paradajka',paradajky:'paradajka',brambory:'zemiaky',brambor:'zemiaky',zemiakov:'zemiaky',domaci:'domace',domaca:'domace',domacy:'domace',duseneho:'dusene',banany:'banan',bananu:'banan',bananovy:'banan',banana:'banan',bread:'chlieb',chleb:'chlieb'};
  return value.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim().split(/\s+/).map(w=>aliases[w]??w).join(' ');
}
export function recipeTextScore(query:string,title:string):number {
  const q=normalizeRecipeText(query),t=normalizeRecipeText(title);
  if(!q||!t)return 0;
  if(q===t)return 100;
  const tokens=q.split(' ').filter(w=>!['s','so','z','zo','na','a','the','with'].includes(w));
  const words=t.split(' ');
  if(!tokens.length)return 0;
  if(tokens.every(w=>words.includes(w)))return 80;
  if(tokens.every(w=>words.some(v=>w.length>=4&&v.startsWith(w))))return 60;
  return 0;
}


/** Restrict the API origin to the two supported official sites. */
export function resolveKtBaseUrl(value = 'https://www.kaloricketabulky.sk'): string {
  const url = new URL(value);
  if (!['https://www.kaloricketabulky.sk', 'https://www.kaloricketabulky.cz'].includes(url.origin)
      || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('KT_BASE_URL must be the official Slovak or Czech HTTPS origin');
  }
  return url.origin;
}
const BASE = resolveKtBaseUrl(process.env.KT_BASE_URL);
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

/** unitGuid for plain grams — accepted by every solid food. */
export const GRAM_UNIT = '0000000000000001';

/**
 * Pseudo-unit meaning "one portion of this recipe", offered only by the
 * meal-add form (alongside `0000000000000003` for percent).
 */
export const PORTION_UNIT = '0000000000000004';

/** Diary time slots, keyed by the `diaryTimeGuid` the site expects. */
export const MEALS = {
  '1': 'Snídaně',
  '2': 'Dopolední svačina',
  '3': 'Oběd',
  '4': 'Odpolední svačina',
  '5': 'Večeře',
  '6': 'Druhá večeře',
} as const;

export type MealId = keyof typeof MEALS;

export interface FoodHit {
  id: string;
  title: string;
  /** Energy per 100 g / 100 ml, as the site reports it in search results. */
  energyPer100: number | null;
  energyUnit: string;
  baseUnit: string;
  brand: string | null;
}

export interface UnitOption {
  id: string;
  title: string;
  /** Grams (or ml) that one of this unit corresponds to. */
  grams: number;
}

export interface FoodDetail {
  id: string;
  title: string;
  units: UnitOption[];
  /** The site's own default portion for this food. */
  defaultUnitId: string;
  defaultAmount: number;
}

export interface Nutrition {
  title: string;
  energy: number | null;
  energyUnit: string;
  protein: number | null;
  carbs: number | null;
  fat: number | null;
  sugar: number | null;
  fibre: number | null;
  saturatedFat: number | null;
  salt: number | null;
}

export interface MealSummary {
  id: string;
  title: string;
  /** Energy for the whole recipe, not per portion. */
  energy: number | null;
  energyUnit: string;
  portions: number;
}

export class KtError extends Error {}

/**
 * A food's base unit — the one whose multiplier is 1 (the site sends `null`
 * for it). Grams for solids, millilitres for liquids, and a liquid's unit list
 * does not contain the gram unit at all, so this must be read per food rather
 * than assumed.
 */
export function baseUnitOf(units: UnitOption[]): string {
  return units.find(u => u.grams === 0 || u.grams === 1)?.id ?? GRAM_UNIT;
}

/**
 * Czech number formatting: decimal comma, thin/regular space as the thousands
 * separator ("1 043", "20,43"). Returns null for absent or unparseable values
 * rather than a misleading 0.
 */
export function parseCzechNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const normalised = value.replace(/[\s  ]/g, '').replace(',', '.');
  if (normalised === '') return null;
  const n = Number(normalised);
  return Number.isFinite(n) ? n : null;
}

/** The site formats dates as dd.MM.yyyy everywhere. */
export function formatCzechDate(date: Date): string {
  const dd = String(date.getDate()).padStart(2, '0');
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  return `${dd}.${mm}.${date.getFullYear()}`;
}

export function todayCzech(): string {
  // The diary runs on Czech wall-clock time; the server usually doesn't
  // (containers default to UTC, which would flip the date around midnight).
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Prague',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).formatToParts(new Date());
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  return `${get('day')}.${get('month')}.${get('year')}`;
}

/**
 * Dates come from the model, and one of them ends up in a URL path, so accept
 * nothing but the site's own dd.MM.yyyy shape.
 */
export function assertCzechDate(date: string): string {
  if (!/^\d{2}\.\d{2}\.\d{4}$/.test(date)) {
    throw new Error(`Invalid date "${date}" — expected dd.MM.yyyy, e.g. ${todayCzech()}`);
  }
  return date;
}

export interface KtCredentials {
  email: string;
  password: string;
}

/** Interleave both rankings, public first; retain public localized titles for duplicate IDs. */
export function mergeFoodSearchRows(publicRows: unknown[], accountRows: unknown[], limit: number): Record<string, unknown>[] {
  const valid = (rows: unknown[]) => rows.filter((row): row is Record<string, unknown> =>
    !!row && typeof row === 'object' && (row as Record<string, unknown>).clazz === 'foodstuff'
    && typeof (row as Record<string, unknown>).id === 'string'
    && typeof (row as Record<string, unknown>).title === 'string');
  const publicFoods = valid(publicRows);
  const accountFoods = valid(accountRows);
  const localized = new Map(publicFoods.map(row => [row.id, row]));
  const seen = new Set<unknown>();
  const merged: Record<string, unknown>[] = [];
  for (let i = 0; i < Math.max(publicFoods.length, accountFoods.length); i++) {
    for (const row of [publicFoods[i], accountFoods[i]]) {
      if (!row || seen.has(row.id)) continue;
      seen.add(row.id);
      merged.push(localized.get(row.id) ?? row);
    }
  }
  return merged.slice(0, limit);
}

// Display aliases only. Keep upstream IDs and original forms intact.
// Public search titles are retained by exact ID, never by approximate names.
export function slovakFoodTitle(title:string):string {
  const aliases:Record<string,string>={'vejce slepičí':'slepačie vajce','vejce na tvrdo':'vajce natvrdo','mléko polotučné 1,5% tuku':'mlieko polotučné 1,5%','hovězí maso dušené':'hovädzie mäso dusené','rajčata':'paradajky','okurka':'uhorka','mrkev':'mrkva','cibule':'cibuľa','ovesné vločky':'ovsené vločky','skořice mletá':'škorica mletá','máslo':'maslo','banán':'banán','bageta':'bageta','med včelí':'včelí med','brambory vařené':'varené zemiaky','kuřecí prsa':'kuracie prsia'};
  return aliases[title.toLowerCase()]??title;
}
export function slovakUnitLabel(label:string):string {
  const aliases:Record<string,string>={'velký kus':'veľký kus','malý kus':'malý kus','balení':'balenie','porce':'porcia','lžička':'lyžička','lžíce':'lyžica','plátek':'plátok'};
  return label.replace(/(?<![\p{L}\p{N}])(?:velký kus|malý kus|balení|porce|lžička|lžíce|plátek)(?![\p{L}\p{N}])/gu,word=>aliases[word]??word);
}

export class KtClient {
  private localizedTitles = new Map<string,string>();
  private rememberTitle(id:string,title:string){
    if(this.localizedTitles.size>=5000&&!this.localizedTitles.has(id))this.localizedTitles.delete(this.localizedTitles.keys().next().value!);
    this.localizedTitles.set(id,slovakFoodTitle(title));
  }
  private displayTitle(id:string,title:string){return BASE.endsWith('.sk')?(this.localizedTitles.get(id)??slovakFoodTitle(title)):title;}
  private displayUnit(label:string){return BASE.endsWith('.sk')?slovakUnitLabel(label):label;}

  private cookie: string | null = null;
  private loginInFlight: Promise<void> | null = null;

  constructor(private readonly credentials: KtCredentials) {}

  private async request(
    path: string,
    init: { method?: string; body?: unknown; anonymous?: boolean } = {},
  ): Promise<{ status: number; redirectedToLogin: boolean; text: string }> {
    const headers: Record<string, string> = {
      'User-Agent': UA,
      Accept: 'application/json',
    };
    if (!init.anonymous && this.cookie) headers['Cookie'] = this.cookie;
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';

    const response = await fetch(BASE + path, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      redirect: 'manual',
    });

    // Capture a rotated session cookie whenever the site issues one.
    const setCookie = response.headers.getSetCookie?.() ?? [];
    const jsession = setCookie.find(c => c.startsWith('JSESSIONID='));
    if (!init.anonymous && jsession) this.cookie = jsession.split(';')[0] ?? null;

    // Spring Security answers unauthenticated /user/** with a 302 to /login.
    const location = response.headers.get('location') ?? '';
    const redirectedToLogin = response.status >= 300 && response.status < 400 && location.includes('/login');

    return { status: response.status, redirectedToLogin, text: await response.text() };
  }

  private parseEnvelope(text: string, context: string): unknown {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new KtError(`${context}: expected JSON, got ${text.slice(0, 120)}`);
    }
    // Two envelope shapes exist: most routes send {code, message, data}, but
    // some list endpoints send {requestId, count, data} with no code at all.
    // Unwrap `data` whenever it is present, and only enforce `code` when it is.
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const envelope = body as { code?: number; message?: string; data?: unknown };
      if (typeof envelope.code === 'number' && envelope.code !== 0) {
        throw new KtError(`${context}: ${envelope.message ?? `code ${envelope.code}`}`);
      }
      if ('data' in envelope && envelope.data !== null) return envelope.data;
    }
    return body;
  }

  /** Logs in, reusing an in-flight attempt so concurrent tool calls don't stampede. */
  private async login(): Promise<void> {
    if (this.loginInFlight) return this.loginInFlight;
    this.loginInFlight = (async () => {
      this.cookie = null;
      const passwordHash = createHash('md5').update(this.credentials.password).digest('hex');
      const { text } = await this.request('/login/create?format=json', {
        method: 'POST',
        body: { email: this.credentials.email, password: passwordHash },
      });
      this.parseEnvelope(text, 'login');
      if (!this.cookie) throw new KtError('login succeeded but no session cookie was issued');
    })().finally(() => {
      this.loginInFlight = null;
    });
    return this.loginInFlight;
  }

  /** Runs an authenticated call, logging in on first use and once on session expiry. */
  private async authed(
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<unknown> {
    if (!this.cookie) await this.login();
    let result = await this.request(path, init);
    if (result.redirectedToLogin) {
      await this.login();
      result = await this.request(path, init);
      if (result.redirectedToLogin) throw new KtError(`${path}: still unauthenticated after re-login`);
    }
    return this.parseEnvelope(result.text, path);
  }

  /** Search both public and signed-in catalogs; never let anonymous cookies overwrite login. */
  async search(query: string, limit = 10): Promise<FoodHit[]> {
    const path = `/autocomplete/foodstuff-activity-meal?format=json&query=${encodeURIComponent(query)}`;
    const publicSearch = async () => {
      const result = await this.request(path, { anonymous: true });
      if (result.status !== 200) throw new KtError('Public search HTTP ' + result.status);
      const data = this.parseEnvelope(result.text, 'public search');
      if (!Array.isArray(data)) throw new KtError('public search: expected an array');
      return data;
    };
    const accountSearch = async () => {
      const data = await this.authed(path);
      if (!Array.isArray(data)) throw new KtError('account search: expected an array');
      return data;
    };
    const [pub, account] = await Promise.allSettled([publicSearch(), accountSearch()]);
    if (pub.status === 'rejected' && account.status === 'rejected') {
      throw new KtError('Both public and account food searches failed');
    }
    const rows = mergeFoodSearchRows(pub.status === 'fulfilled' ? pub.value : [],
      account.status === 'fulfilled' ? account.value : [], limit);
    if(BASE.endsWith('.sk')&&pub.status==='fulfilled'){
      for(const row of pub.value){
        if(row&&typeof row==='object'&&row.clazz==='foodstuff'&&typeof row.id==='string'&&typeof row.title==='string')this.rememberTitle(row.id,row.title);
      }
    }
    return rows.map(row => ({
      id: String(row['id']),
      title: this.displayTitle(String(row['id']),String(row['title'])),
      energyPer100: parseCzechNumber(row['value']),
      energyUnit: typeof row['energyUnit'] === 'string' ? row['energyUnit'] : 'kcal',
      baseUnit: typeof row['unit'] === 'string' ? row['unit'] : 'g',
      brand: typeof row['brandName'] === 'string' ? row['brandName'] : null,
    }));
  }

  /**
   * The site's own add-entry form for a food. This is the source of truth for
   * which portion units exist ("kus (55 g)"), so "3 eggs" maps onto the site's
   * model instead of us guessing gram weights.
   */
  async getFoodDetail(foodId: string): Promise<FoodDetail> {
    const { text } = await this.request(
      `/foodstuff/detail/form/${encodeURIComponent(foodId)}?format=json&default=true`,
    );
    const form = this.parseEnvelope(text, 'food detail') as Record<string, unknown>;
    if (typeof form['guid'] !== 'string') throw new KtError(`food detail: unknown food id ${foodId}`);

    const rawUnits = Array.isArray(form['unitOptions']) ? form['unitOptions'] : [];
    const units: UnitOption[] = rawUnits
      .filter((u): u is Record<string, unknown> => !!u && typeof u === 'object')
      .map(u => ({
        id: String(u['id']),
        title: this.displayUnit(String(u['title'])),
        grams: parseCzechNumber(u['multiplier']) ?? 0,
      }));
    // The site echoes back whatever guid is requested, even for foods that do
    // not exist, so the guid check above no longer catches bad ids. A real
    // food always offers at least its base unit; an empty list means the id
    // is unknown.
    if (units.length === 0) throw new KtError(`food detail: unknown food id ${foodId}`);

    return {
      id: form['guid'],
      title: this.displayTitle(foodId,String(form['title'] ?? '')),
      units,
      defaultUnitId: typeof form['unitGuid'] === 'string' ? form['unitGuid'] : GRAM_UNIT,
      defaultAmount: parseCzechNumber(form['multiplier']) ?? 100,
    };
  }

  /** Nutrition for a given quantity, scaled server-side by the site itself. */
  async getNutrition(foodId: string, amount: number, unitId: string): Promise<Nutrition> {
    const { text } = await this.request(
      `/foodstuff/detail/${encodeURIComponent(foodId)}/${amount}/${encodeURIComponent(unitId)}?format=json`,
    );
    const data = this.parseEnvelope(text, 'nutrition') as Record<string, unknown>;
    const food = data['foodstuff'];
    if (!food || typeof food !== 'object') throw new KtError('nutrition: response had no foodstuff block');
    const f = food as Record<string, unknown>;

    return {
      title: this.displayTitle(foodId,String(f['title'] ?? '')),
      energy: parseCzechNumber(f['energy']),
      energyUnit: typeof data['energyUnit'] === 'string' ? data['energyUnit'] : 'kcal',
      protein: parseCzechNumber(f['protein']),
      carbs: parseCzechNumber(f['carbohydrate']),
      fat: parseCzechNumber(f['fat']),
      sugar: parseCzechNumber(f['sugar']),
      fibre: parseCzechNumber(f['fiber']),
      saturatedFat: parseCzechNumber(f['saturatedFattyAcid']),
      salt: parseCzechNumber(f['salt']),
    };
  }

  /**
   * Creates a diary entry. We fetch the site's own form first and override only
   * the four fields that describe this portion, so any field we don't know
   * about keeps whatever value the site considers correct.
   *
   * The trailing `&=` is the site's (empty) CSRF token pair — its own frontend
   * appends it the same way.
   */
  async logFood(args: {
    foodId: string;
    amount: number;
    unitId?: string;
    meal: MealId;
    date?: string;
  }): Promise<void> {
    // Fetch the form with a session established, exactly as the site's own
    // frontend does: it carries user-specific fields (favourite, preferred
    // unit) that we must post back unchanged.
    const form = (await this.authed(
      `/foodstuff/detail/form/${encodeURIComponent(args.foodId)}?format=json&default=true`,
    )) as Record<string, unknown>;
    if (typeof form['guid'] !== 'string') throw new KtError(`log food: unknown food id ${args.foodId}`);

    // The site's own frontend posts the fetched form back whole, option
    // arrays included — deviate from that and the server may reject the write
    // ("Potravinu se nepodařilo zapsat do deníku").
    const payload: Record<string, unknown> = { ...form };
    payload['multiplier'] = args.amount;
    payload['unitGuid'] = args.unitId ?? form['unitGuid'] ?? GRAM_UNIT;
    payload['diaryTimeGuid'] = args.meal;
    payload['date'] = args.date === undefined ? todayCzech() : assertCzechDate(args.date);

    await this.authed('/user/foodstuff/add?format=json&=', { method: 'POST', body: payload });
  }

  /** Raw daily summary. Shape is not fully documented, so it is passed through. */
  async getDaySummary(date?: string): Promise<unknown> {
    return this.authed(`/statistic/summary/${date === undefined ? todayCzech() : assertCzechDate(date)}/get?format=json`);
  }

  /** Read the diary's actual entries, not the aggregate summary. */
  async getDiary(date: string): Promise<Record<string, unknown>> {
    const data = await this.authed(`/user/diary/${assertCzechDate(date)}/get?format=json`);
    if (!data || typeof data !== 'object' || !Array.isArray((data as Record<string, unknown>).times)) {
      throw new KtError('diary: expected meal slots');
    }
    return data as Record<string, unknown>;
  }

  /** Verify that the entry belongs to the requested day before any mutation. */
  async requireDiaryFood(date: string, entryId: string): Promise<void> {
    const diary = await this.getDiary(date);
    const entries = (diary.times as Array<{foodstuff?: Array<{id?: string; type?: string}>}>)
      .flatMap(slot => Array.isArray(slot.foodstuff) ? slot.foodstuff : []);
    if (!entries.some(entry => entry.id === entryId && entry.type === 'foodstuff')) {
      throw new KtError('No matching food entry on the requested date');
    }
  }

  async deleteDiaryEntry(date: string, entryId: string): Promise<void> {
    await this.requireDiaryFood(date, entryId);
    const result = await this.authed(`/user/diary/foodstuff/delete/${encodeURIComponent(entryId)}?format=json`);
    if (!result || typeof result !== 'object' || (result as Record<string, unknown>).code !== 0) {
      throw new KtError('Delete outcome uncertain; read the diary before retrying');
    }
  }

  async getDiaryUnitForm(date: string, entryId: string): Promise<Record<string, unknown>> {
    await this.requireDiaryFood(date, entryId);
    const form = await this.authed(`/user/diary/foodstuff/unit/form/${encodeURIComponent(entryId)}?format=json`) as Record<string, unknown>;
    if (!form || form.diaryGuid !== entryId || !Array.isArray(form.unitOptions)) {
      throw new KtError('Unexpected diary unit form');
    }
    return form;
  }

  async updateDiaryEntry(date: string, entryId: string, amount: number, unitId?: string): Promise<void> {
    if (!Number.isFinite(amount) || amount <= 0) throw new KtError('Amount must be positive and finite');
    const form = await this.getDiaryUnitForm(date, entryId);
    const unit = unitId ?? form.unitGuid;
    if (!(form.unitOptions as Array<{id?: string}>).some(option => option.id === unit)) {
      throw new KtError('Unit is not available for this entry');
    }
    const result = await this.authed('/user/diary/foodstuff/unit/edit?format=json&=', {
      method: 'POST', body: { ...form, multiplier: String(amount), unitGuid: unit },
    });
    if (!result || typeof result !== 'object' || (result as Record<string, unknown>).code !== 0) {
      throw new KtError('Update outcome uncertain; read the diary before retrying');
    }
  }

  // ---------------------------------------------------------------------
  // Meals (the site's word for a saved recipe)
  // ---------------------------------------------------------------------

  /** The user's saved recipes. */
  async listMeals(): Promise<MealSummary[]> {
    const data = await this.authed('/user/settings/meal/list?format=json&limit=100');
    if (!Array.isArray(data)) throw new KtError('meal list: expected an array');
    return data
      .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object')
      .map(m => ({
        id: String(m['guid']),
        title: String(m['title'] ?? ''),
        energy: parseCzechNumber(m['energy']),
        energyUnit: typeof m['energyUnit'] === 'string' ? m['energyUnit'] : 'kcal',
        portions: parseCzechNumber(m['portions']) ?? 1,
      }));
  }

  /**
   * Read-only ranked search of saved recipes. Optional ingredient criteria are
   * matched against actual recipe forms, not inferred from recipe titles.
   * The upstream list currently requests at most 100 records; expose that limit.
   */
  async searchMeals(args:{query?:string;ingredients?:string[];limit?:number;matchAll?:boolean}) {
    const query=normalizeRecipeText(args.query??'');
    const ingredients=(args.ingredients??[]).map(normalizeRecipeText).filter(Boolean);
    const limit=args.limit??10;
    if(!query&&!ingredients.length)throw new KtError('Provide a recipe name or ingredient');
    if(!Number.isInteger(limit)||limit<1||limit>25||ingredients.length>10)throw new KtError('Invalid recipe search limits');
    const meals=await this.listMeals();
    const ranked=meals.map(meal=>({...meal,titleScore:query?recipeTextScore(query,meal.title):0}));
    // Do not discard title mismatches when ingredients are requested: a recipe
    // called "Sunday lunch" may contain the requested ingredients.
    const candidates=ranked.filter(m=>ingredients.length||m.titleScore>0).sort((a,b)=>b.titleScore-a.titleScore||a.title.localeCompare(b.title));
    const hits=[];
    const failures:string[]=[];
    for(const meal of candidates){
      if(!ingredients.length){
        // Inspect same-title candidates so the assistant can distinguish
        // different recipes sharing a title without guessing from calories.
        const ambiguous=meals.filter(m=>normalizeRecipeText(m.title)===normalizeRecipeText(meal.title)).length>1;
        if(!ambiguous){hits.push({...meal,score:meal.titleScore,matchedIngredients:[] as string[],ingredientDetails:undefined});continue;}
        try{
          const form=await this.getMealEditForm(meal.id,meals);
          hits.push({...meal,score:meal.titleScore,matchedIngredients:[] as string[],ingredientDetails:form.items.map(row=>({foodId:row.guid,title:this.displayTitle(String(row.guid),String(row.title??'')),amount:parseCzechNumber(row.unitCount),unitId:row.selectedUnitGuid}))});
        }catch{failures.push(meal.id);hits.push({...meal,score:meal.titleScore,matchedIngredients:[] as string[],ingredientDetails:undefined});}
        continue;
      }
      try{
        const form=await this.getMealEditForm(meal.id, meals);
        const names=form.items.map(row=>String(row.title??''));
        const matched=ingredients.filter(term=>names.some(name=>recipeTextScore(term,name)>0));
        if((args.matchAll!==false&&matched.length!==ingredients.length)||!matched.length)continue;
        hits.push({...meal,score:meal.titleScore+matched.length*100,matchedIngredients:matched,ingredientDetails:form.items.map(row=>({foodId:row.guid,title:this.displayTitle(String(row.guid),String(row.title??'')),amount:parseCzechNumber(row.unitCount),unitId:row.selectedUnitGuid}))});
      }catch{
        failures.push(meal.id);
      }
    }
    hits.sort((a,b)=>b.score-a.score||a.title.localeCompare(b.title));
    return {results:hits.slice(0,limit),matchedCount:hits.length,scannedCount:candidates.length,availableCount:meals.length,
      complete:failures.length===0&&meals.length<100,failedRecipeIds:failures,
      note:'Ranked text matches, not proof of recipe identity. Inspect get_meal_detail before logging. Search covers the upstream list of up to 100 recipes.'};
  }

  /**
   * Builds one ingredient entry for a recipe payload.
   *
   * The site expects each ingredient to carry its own full unit list, so we
   * fetch the food's form and copy it. `count` is a multiple of the chosen
   * unit, not a weight: 2 × "porce (250 ml)" is 500 ml. Defaulting to the
   * food's base unit (multiplier 1) makes `amount` mean grams for solids and
   * millilitres for liquids, which is what a recipe author expects.
   */
  private async buildMealItem(
    index: number,
    ingredient: { foodId: string; amount: number; unitId?: string },
  ): Promise<Record<string, unknown>> {
    const detail = await this.getFoodDetail(ingredient.foodId);
    const unitId = ingredient.unitId ?? baseUnitOf(detail.units);
    if (!detail.units.some(u => u.id === unitId)) {
      throw new KtError(
        `${detail.title}: unit ${unitId} is not valid for this food. Available: ` +
          detail.units.map(u => `${u.title} (${u.id})`).join(', '),
      );
    }
    return {
      selected: true,
      guid: String(index),
      foodstuffGuid: detail.id,
      title: detail.title,
      count: ingredient.amount,
      countOriginal: ingredient.amount,
      // Display-only; the site recomputes the recipe's energy server-side.
      energy: 0,
      energyUnit: 'kcal',
      selectedUnitGuid: unitId,
      selectedUnitGuidOriginal: unitId,
      units: detail.units.map(u => ({ id: u.id, title: u.title, multiplier: u.grams })),
      weight: null,
      time: null,
      favorite: null,
      isLiquid: null,
    };
  }

  /** Creates a saved recipe. Returns the new meal's id. */
  async createMeal(args: {
    title: string;
    ingredients: Array<{ foodId: string; amount: number; unitId?: string }>;
  }): Promise<string> {
    if (args.ingredients.length === 0) throw new KtError('a recipe needs at least one ingredient');

    const foodstuff = [];
    for (const [i, ingredient] of args.ingredients.entries()) {
      foodstuff.push(await this.buildMealItem(i, ingredient));
    }

    const created = await this.authed('/user/meal/create?format=json&=', {
      method: 'POST',
      body: {
        guid: null,
        title: args.title,
        diaryTimeGuid: null,
        diaryTimeOptions: null,
        date: null,
        timeUser: null,
        time: null,
        foodstuff,
      },
    });
    if (typeof created !== 'string') throw new KtError('meal create: no id returned');
    return created;
  }

  /**
   * Logs a whole saved recipe into the diary.
   *
   * Partial portions are deliberately not offered. The meal-add form exposes
   * `count` against portion/percent/gram pseudo-units, but the server ignores
   * it and logs the entire recipe whichever unit is used — measured against a
   * 249 kcal recipe, `count` of 0.5 portions and of half the total weight both
   * added the full 249. Rather than accept a `portions` argument that silently
   * does nothing, log the whole recipe and let the caller log ingredients
   * individually when they ate part of one.
   */
  async logMeal(args: { mealId: string; meal: MealId; date?: string }): Promise<void> {
    const form = (await this.authed(
      `/user/meal/add/form/${encodeURIComponent(args.mealId)}?format=json`,
    )) as Record<string, unknown>;

    // As in logFood: post the form back whole, as the site's frontend does.
    const payload: Record<string, unknown> = { ...form };
    payload['diaryTimeGuid'] = args.meal;
    payload['date'] = args.date === undefined ? todayCzech() : assertCzechDate(args.date);
    payload['selectedUnitGuid'] = PORTION_UNIT;
    payload['count'] = 1;

    await this.authed('/user/meal/add?format=json&=', { method: 'POST', body: payload });
  }

  /** Use the captured settings edit form: amounts are unitCount, not count. */
  private async getMealEditForm(mealId:string, knownMeals?:MealSummary[]): Promise<Record<string,unknown> & {items:Record<string,unknown>[]}> {
    if (!(knownMeals??await this.listMeals()).some(m=>m.id===mealId)) throw new KtError('Saved recipe not found');
    const form = await this.authed(`/user/settings/meal/edit/form/${encodeURIComponent(mealId)}/?format=json`) as Record<string,unknown>;
    if (!form || form.guid!==mealId || !Array.isArray(form.items) || !form.items.length) throw new KtError('Unexpected or empty recipe edit form; no changes made');
    for (const raw of form.items) {
      if (!raw || typeof raw!=='object' || typeof raw.guid!=='string' || typeof raw.selectedUnitGuid!=='string' || !Array.isArray(raw.units) || (parseCzechNumber(raw.unitCount)??0)<=0) throw new KtError('Unrecognized recipe ingredient format; no changes made');
    }
    return form as Record<string,unknown> & {items:Record<string,unknown>[]};
  }

  async getMealDetail(mealId:string) {
    const form=await this.getMealEditForm(mealId);
    const detail=await this.authed(`/recipe/detail/${encodeURIComponent(mealId)}?format=json&unit=null&multiplier=null`) as Record<string,unknown>;
    if (!detail || detail.id!==mealId || !Array.isArray(detail.content)) throw new KtError('Unexpected recipe detail');
    const nutrients=(row:Record<string,unknown>)=>({
      energy:parseCzechNumber(row.energy),energyUnit:row.energyUnit,
      protein:parseCzechNumber(row.protein),carbs:parseCzechNumber(row.carbohydrate),
      fat:parseCzechNumber(row.fat),fibre:parseCzechNumber(row.fiber),sugar:parseCzechNumber(row.sugar),
      saturatedFat:parseCzechNumber(row.saturatedFattyAcid),salt:parseCzechNumber(row.salt)
    });
    return {id:mealId,title:String(form.title),portions:parseCzechNumber(form.portions),totalWeight:parseCzechNumber(detail.totalWeight),nutrition:nutrients(detail),
      ingredients:form.items.map((row,index)=>({index,foodId:String(row.guid),title:this.displayTitle(String(row.guid),String(row.title??'')),amount:parseCzechNumber(row.unitCount)!,unitId:String(row.selectedUnitGuid),unitLabel:typeof row.originalRecipeUnit==='string'?this.displayUnit(row.originalRecipeUnit):row.originalRecipeUnit,units:(row.units as Record<string,unknown>[]).map(u=>({...u,title:typeof u.title==='string'?this.displayUnit(u.title):u.title})),
        nutritionPerBaseUnit:nutrients(row)}))};
  }

  /** Patch only confirmed editable fields; preserve all other form fields verbatim. */
  async updateMeal(args:{mealId:string;title?:string;changes?:Array<{index:number;foodId:string;amount?:number;unitId?:string;remove?:boolean}>;add?:Array<{foodId:string;amount:number;unitId?:string}>}) {
    const form=await this.getMealEditForm(args.mealId);
    if (args.title!==undefined && !args.title.trim()) throw new KtError('Recipe title must not be empty');
    const changes=args.changes??[];
    if (args.title===undefined && !changes.length && !args.add?.length) throw new KtError('No changes requested');
    const seen=new Set<number>();
    for (const change of changes) {
      const row=form.items[change.index];
      if (!Number.isInteger(change.index)||!row||row.guid!==change.foodId||seen.has(change.index)) throw new KtError('Ingredient index/id mismatch or repeated index; reload detail');
      seen.add(change.index);
      if (change.remove && (change.amount!==undefined||change.unitId!==undefined)) throw new KtError('Remove cannot be combined with quantity changes');
      if (!change.remove && change.amount===undefined && change.unitId===undefined) throw new KtError('No ingredient change specified');
      if (change.amount!==undefined && (!Number.isFinite(change.amount)||change.amount<=0)) throw new KtError('Amount must be positive');
      if (change.unitId!==undefined && !(row.units as Array<{id?:string}>).some(u=>u.id===change.unitId)) throw new KtError('Unit is not available for ingredient');
    }
    const items=form.items.flatMap((row,index)=>{
      const change=changes.find(c=>c.index===index);
      if (change?.remove) return [];
      return [{...row,...(change?.amount!==undefined?{unitCount:String(change.amount)}:{}),...(change?.unitId!==undefined?{selectedUnitGuid:change.unitId}:{})}];
    });
    for (const addition of args.add??[]) {
      if (!Number.isFinite(addition.amount)||addition.amount<=0) throw new KtError('Amount must be positive');
      const row=await this.authed(`/recipe/form/item/${encodeURIComponent(addition.foodId)}?format=json`) as Record<string,unknown>;
      if (!row||row.guid!==addition.foodId||!Array.isArray(row.units)) throw new KtError('Unexpected new ingredient form');
      const unit=addition.unitId??baseUnitOf(row.units.map((u:Record<string,unknown>)=>({id:String(u.id),title:String(u.title),grams:parseCzechNumber(u.multiplier)??0})));
      if (!row.units.some((u:Record<string,unknown>)=>u.id===unit)) throw new KtError('Invalid new ingredient unit');
      items.push({...row,unitCount:String(addition.amount),selectedUnitGuid:unit});
    }
    if (!items.length) throw new KtError('Cannot remove all recipe ingredients');
    const payload={...form,title:args.title??form.title,items:items.map((row,index)=>({...row,preference:index}))};
    // The browser sends the entire edit form and returns the same saved recipe ID.
    const result=await this.authed(`/user/settings/meal/detail/edit/${encodeURIComponent(args.mealId)}?format=json`,{method:'POST',body:payload});
    if (result!==args.mealId) throw new KtError('Recipe update outcome uncertain; reload before retrying');
    return {updated:true,id:args.mealId,title:payload.title,ingredientCount:items.length};
  }

  /** Preview a fraction or submit the native recipe form with scaled ingredient counts. */
  async mealFraction(args:{mealId:string;fraction:number;meal?:MealId;date?:string}) {
    if (!Number.isFinite(args.fraction)||args.fraction<=0||args.fraction>1) throw new KtError('Fraction must be greater than zero and at most one');
    const detail=await this.getMealDetail(args.mealId);
    const date=assertCzechDate(args.date??todayCzech());
    const nutrition=Object.fromEntries(Object.entries(detail.nutrition).map(([k,v])=>[k,typeof v==='number'?v*args.fraction:v]));
    const items=detail.ingredients.map(item=>({...item,amount:item.amount*args.fraction}));
    const preview={recipe:detail.title,fraction:args.fraction,date,nutrition,items};
    if(args.meal===undefined)return {...preview,status:'preview'};
    const form=await this.authed(`/user/meal/add/form/${encodeURIComponent(args.mealId)}?format=json`) as Record<string,unknown>;
    if(!form||form.guid!==args.mealId||!Array.isArray(form.foodstuff)||form.foodstuff.length!==detail.ingredients.length||!Array.isArray(form.units)||!form.units.some((u:Record<string,unknown>)=>u.id==='0000000000000003')) throw new KtError('Unexpected native recipe form; no write performed');
    const foodstuff=form.foodstuff.map((raw:Record<string,unknown>,i:number)=>{
      const original=parseCzechNumber(raw.countOriginal);
      const ingredient=detail.ingredients[i];
      if(!ingredient||original===null||original<=0||original!==ingredient.amount||raw.foodstuffGuid!==ingredient.foodId||raw.selectedUnitGuid!==ingredient.unitId||raw.selected!==true)throw new KtError('Recipe changed or form mismatch; reload before writing');
      return {...raw,count:original*args.fraction};
    });
    const readSlot=async()=>{
      const diary=await this.getDiary(date);
      const slot=(diary.times as Array<{id:string;foodstuff?:Record<string,unknown>[]}>).find(s=>s.id===args.meal);
      if(!slot||!Array.isArray(slot.foodstuff))throw new KtError('Diary slot unavailable');
      return slot.foodstuff;
    };
    const before=new Set((await readSlot()).map(r=>r.id));
    const payload={...form,foodstuff,date,diaryTimeGuid:args.meal,selectedUnitGuid:'0000000000000003',selectedUnitMultiplier:String(args.fraction*100)};
    try {
      await this.authed('/user/recipe/add?format=json',{method:'POST',body:payload});
    } catch {
      return {...preview,status:'uncertain',note:'Write may have succeeded. Read diary before retrying.'};
    }
    try {
      const added=(await readSlot()).filter(r=>!before.has(r.id)&&(r.guidType===args.mealId||r.guidUserMeal===args.mealId));
      const expected=detail.nutrition.energy===null?null:detail.nutrition.energy*args.fraction;
      const entry=added.length===1?added[0]:undefined;
      const actual=entry?parseCzechNumber(entry.energy):null;
      if(entry&&expected!==null&&actual!==null&&Math.abs(expected-actual)<=Math.max(2,expected*0.01))return {...preview,status:'logged',entryId:entry.id,actualEnergy:actual};
      return {...preview,status:'uncertain',note:'Could not verify a single correctly scaled entry. Read diary before retrying.',added};
    } catch {
      return {...preview,status:'uncertain',note:'Diary verification failed. Do not retry blindly.'};
    }
  }

  /** Permanently deletes a saved recipe. */
  async deleteMeal(mealId: string): Promise<void> {
    await this.authed(`/user/settings/meal/delete/${encodeURIComponent(mealId)}?format=json`);
  }
}
