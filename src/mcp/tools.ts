/**
 * The tool surface Claude sees.
 *
 * Designed around one flow: "I ate 3 eggs" → search → pick a portion unit →
 * log. Descriptions are prescriptive about *when* to call each tool, because
 * that is what drives correct tool selection.
 */

import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { baseUnitOf, GRAM_UNIT, KtClient, MEALS, type MealId, todayCzech } from '../kt/client.js';

import { DiaryBatch } from '../kt/batch.js';

const MEAL_IDS = Object.keys(MEALS) as [MealId, ...MealId[]];

const mealDescription = `Which meal slot to file the entry under: ${Object.entries(MEALS)
  .map(([id, name]) => `${id} = ${name}`)
  .join(', ')}.`;

const dateDescription =
  'Date in dd.MM.yyyy format (Czech style). Omit for today. Use this to log something the user ate on a previous day.';

/** Tool results are text; JSON keeps them unambiguous for the model. */
function json(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] };
}

function failure(error: unknown) {
  return {
    content: [{ type: 'text' as const, text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
    isError: true,
  };
}

/**
 * Wraps a tool handler so every call lands in the container log with its
 * arguments and outcome, and every throw becomes an in-band tool error.
 * Without this, a failing tool is invisible from the server side.
 */
function guard<Args>(name: string, fn: (args: Args) => Promise<ReturnType<typeof json>>) {
  return async (args: Args) => {
    try {
      const result = await fn(args);
      console.log(`[tool] ${name} ${JSON.stringify(args)} -> ok`);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[tool] ${name} ${JSON.stringify(args)} -> ${message}`);
      return failure(error);
    }
  };
}

export function registerTools(server: McpServer, kt: KtClient, batch: DiaryBatch): void {
  server.registerTool(
    'search_food',
    {
      title: 'Search foods',
      description:
        'Find foods in the Kalorické tabuľky database by name or barcode. Use this for individual foods and actual recipe ingredients. For homemade cooked dishes or components, call search_my_meals first (or list_my_meals for a complete overview); do not silently substitute generic cooked foods for a known recipe. ' +
        'Combines public and signed-in search results, with public localized results first. Prefer exact food identity; for ordinary ingredients use generic entries, not branded substitutes. Prefer Slovak names when equivalent, and retry with Czech terms if needed. ' +
        'A 13-digit EAN barcode also works and resolves to the exact product.',
      inputSchema: {
        query: z.string().min(1).describe('Food name (Slovak preferred; Czech fallback) or a 13-digit EAN barcode.'),
        limit: z.number().int().min(1).max(25).optional().describe('Maximum results to return. Defaults to 10.'),
      },
    },
    guard('search_food', async ({ query, limit }) => {
      const hits = await kt.search(query, limit ?? 10);
      if (hits.length === 0) {
        return json({ results: [], hint: 'No matches. Try a different or more general Slovak or Czech term.' });
      }
      return json({ results: hits });
    }),
  );

  server.registerTool(
    'get_food_portions',
    {
      title: 'Get portion units for a food',
      description:
        'List the portion units a food supports (for example "kus (55 g)", "velký kus (60 g)") along with its default portion. ' +
        'Call this after search_food when the user gave a count rather than a weight ("3 eggs", "2 slices"), so you can log natural portions instead of guessing grams.',
      inputSchema: {
        food_id: z.string().min(1).describe('The food id returned by search_food.'),
      },
    },
    guard('get_food_portions', async ({ food_id }) => {
      const detail = await kt.getFoodDetail(food_id);
      return json({
        id: detail.id,
        title: detail.title,
        default: { amount: detail.defaultAmount, unit_id: detail.defaultUnitId },
        units: detail.units,
        grams_unit_id: GRAM_UNIT,
        base_unit_id: baseUnitOf(detail.units),
        note: 'Use base_unit_id for grams or millilitres; choose a listed unit for natural portions.',
      });
    }),
  );

  server.registerTool(
    'get_food_nutrition',
    {
      title: 'Get nutrition for a quantity',
      description:
        'Calculate calories and macros for a specific quantity of a food, without logging anything. ' +
        'Use this when the user asks what something contains, or to confirm a portion before logging it. The site does the scaling, so the numbers match its own diary exactly.',
      inputSchema: {
        food_id: z.string().min(1).describe('The food id returned by search_food.'),
        amount: z.number().positive().describe('How many units. Without a unit ID, this is grams for solids or millilitres for liquids.'),
        unit_id: z
          .string()
          .optional()
          .describe(`Unit id from get_food_portions. Omit to use the food's base unit: grams for solids, millilitres for liquids.`),
      },
    },
    guard('get_food_nutrition', async ({ food_id, amount, unit_id }) => {
      const unit = unit_id ?? baseUnitOf((await kt.getFoodDetail(food_id)).units);
      return json(await kt.getNutrition(food_id, amount, unit));
    }),
  );

  server.registerTool(
    'log_food',
    {
      title: 'Log food to the diary',
      description:
        'Write an eating record into the user\'s Kalorické tabuľky diary. This modifies their real diary, so confirm the food and portion first if there was any ambiguity in what they said. ' +
        'Use for individual foods or actual ingredients, not as a generic substitute for an existing homemade recipe. For a known recipe portion use preview_meal_fraction and log_meal_fraction. Returns the nutrition that was logged.',
      inputSchema: {
        food_id: z.string().min(1).describe('The food id returned by search_food.'),
        amount: z.number().positive().describe('How many units. With the grams unit this is a weight in grams.'),
        unit_id: z
          .string()
          .optional()
          .describe(`Unit id from get_food_portions. Omit to use the food's base unit: grams for solids, millilitres for liquids.`),
        meal: z.enum(MEAL_IDS).describe(mealDescription),
        date: z.string().optional().describe(dateDescription),
        request_id: z.string().min(1).max(128).optional().describe('Stable unique ID for this logical request; reuse on retries.'),
        allow_duplicate: z.boolean().optional().describe('Only true for explicitly authorized repeat, with a new request ID.'),

      },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    guard('log_food', async ({food_id,amount,unit_id,meal,date,request_id,allow_duplicate}) => json(await batch.run({items:[{kind:'food',foodId:food_id,amount,unitId:unit_id}],meal,date,requestId:request_id,allowDuplicate:allow_duplicate}))),
  );

  server.registerTool(
    'log_foods_batch',
    {
      title:'Log multiple foods or recipe portions together',
      description:'Prefer this for a multi-component meal. Prevalidates all items and checks existing diary entries. Uses one serialized request and verified rollback of known new entries on failure; upstream is not transactional. Use preview=true for read-only check. Stable request_id is required for writes. Reuse it for retries; uncertain results require manual reconciliation. Never automatically repeat a duplicate.',
      inputSchema:{
        items:z.array(z.discriminatedUnion('kind',[
          z.object({kind:z.literal('food'),food_id:z.string().min(1),amount:z.number().positive(),unit_id:z.string().optional()}),
          z.object({kind:z.literal('recipe'),meal_id:z.string().min(1),fraction:z.number().positive().max(1)}),
        ])).min(1).max(30),
        meal:z.enum(MEAL_IDS).describe(mealDescription),
        date:z.string().optional().describe(dateDescription),
        request_id:z.string().min(1).max(128),
        allow_duplicate:z.boolean().optional(),
        preview:z.boolean().optional(),
      },
      annotations:{destructiveHint:false,idempotentHint:true,openWorldHint:true},
    },
    guard('log_foods_batch',async({items,meal,date,request_id,allow_duplicate,preview})=>json(await batch.run({
      items:items.map(i=>i.kind==='food'?{kind:'food',foodId:i.food_id,amount:i.amount,unitId:i.unit_id}:{kind:'recipe',mealId:i.meal_id,fraction:i.fraction}),
      meal,date,requestId:request_id,allowDuplicate:allow_duplicate,preview,
    }))),
  );

  server.registerTool(
    'create_meal',
    {
      title: 'Create a saved recipe',
      description:
        'Save a recipe (the site calls it a "meal") built from existing foods, so it can be logged later in one step instead of ingredient by ingredient. ' +
        'Use when the user authorizes saving a homemade dish or reusable component and actual ingredient quantities are known. Check list_my_meals first to avoid duplicates; use available prior recipe context and ask about missing material amounts. ' +
        'Look each ingredient up with search_food first to get its id. ' +
        'IMPORTANT: `amount` counts units, not grams. Omit `unit_id` and `amount` means grams for solids and millilitres for liquids, which is what recipes are normally written in. ' +
        'If you do pass a unit_id from get_food_portions, then 2 with "porce (250 ml)" means 500 ml, not 2 ml.',
      inputSchema: {
        title: z.string().min(1).describe('Name for the recipe, e.g. "Ranní smoothie".'),
        ingredients: z
          .array(
            z.object({
              food_id: z.string().min(1).describe('Food id from search_food.'),
              amount: z.number().positive().describe('Number of units. With no unit_id this is grams or millilitres.'),
              unit_id: z
                .string()
                .optional()
                .describe('Optional unit id from get_food_portions. Omit for grams/millilitres.'),
            }),
          )
          .min(1)
          .describe('The ingredients, each with a quantity.'),
      },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    guard('create_meal', async ({ title, ingredients }) => {
      const id = await kt.createMeal({
        title,
        ingredients: ingredients.map(i => ({ foodId: i.food_id, amount: i.amount, unitId: i.unit_id })),
      });
      // The recipe exists now; the read-back is best-effort decoration only.
      const created = (await kt.listMeals().catch(() => [])).find(m => m.id === id);
      return json({
        created: true,
        meal_id: id,
        title,
        total_energy: created && created.energy !== null ? `${created.energy} ${created.energyUnit}` : null,
        note: 'Energy is for the whole recipe. Log it with log_meal.',
      });
    }),
  );

  server.registerTool(
    'list_my_meals',
    {
      title: 'List saved recipes',
      description:
        "List the user's own saved recipes with their ids and total energy. Call this before logging any homemade cooked dish or homemade component, including sandwich fillings, and before creating a recipe to avoid duplicates. Match the actual dish, then inspect get_meal_detail. Use prior conversation context when available.",
      inputSchema: {},
    },
    guard('list_my_meals', async () => {
      return json({ meals: await kt.listMeals() });
    }),
  );

  server.registerTool(
    'search_my_meals',
    {
      title: 'Search saved recipes by name or actual ingredients',
      description: 'Prefer this before logging a homemade dish or reusable homemade component. Search by short recipe name (Slovak/Czech, accents optional), or supply ingredient names to inspect actual recipe contents. Ingredient search can be slower because it reads saved recipe forms. Matches are candidates, not proof of identity; call get_meal_detail before logging. No writes. A result marked incomplete must not be treated as proof that no recipe exists.',
      inputSchema: {
        query: z.string().max(200).optional(),
        ingredients: z.array(z.string().min(1).max(100)).max(10).optional(),
        match_all: z.boolean().optional().describe('Require all ingredient terms by default; false allows any.'),
        limit: z.number().int().min(1).max(25).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard('search_my_meals', async ({query,ingredients,match_all,limit}) => json(await kt.searchMeals({query,ingredients,matchAll:match_all,limit}))),
  );

  server.registerTool(
    'get_meal_detail',
    {
      title: 'Read saved recipe ingredients',
      description: 'Read ingredient IDs, quantities, units and total nutrition of a saved recipe. Find its ID using search_my_meals or list_my_meals and verify it matches the actual homemade dish before logging. Total ingredient weight is not necessarily cooked weight. Does not change the recipe.',
      inputSchema: { meal_id: z.string().min(1) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard('get_meal_detail', async ({meal_id}) => json(await kt.getMealDetail(meal_id))),
  );

  server.registerTool(
    'update_meal',
    {
      title: 'Update an existing saved recipe',
      description: 'Rename a saved recipe or change quantities, units or remove existing ingredients. Read get_meal_detail first; match each ingredient index and food ID. Changes apply only to the saved recipe. Can add new ingredients by food ID. Do not remove all ingredients.',
      inputSchema: {
        meal_id: z.string().min(1),
        title: z.string().min(1).optional(),
        add: z.array(z.object({food_id:z.string().min(1),amount:z.number().positive(),unit_id:z.string().optional()})).optional(),
        changes: z.array(z.object({
          index: z.number().int().nonnegative(),
          food_id: z.string().min(1),
          amount: z.number().positive().optional(),
          unit_id: z.string().optional(),
          remove: z.boolean().optional(),
        })).optional(),
      },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    guard('update_meal', async ({meal_id,title,changes,add}) => json(await kt.updateMeal({mealId:meal_id,title,add:add?.map(c=>({foodId:c.food_id,amount:c.amount,unitId:c.unit_id})),
      changes:changes?.map(c=>({index:c.index,foodId:c.food_id,amount:c.amount,unitId:c.unit_id,remove:c.remove}))}))),
  );

  server.registerTool(
    'preview_meal_fraction',
    {
      title: 'Calculate part of a saved recipe',
      description: 'Calculate scaled ingredients and nutrition for a fraction of the entire saved recipe, without logging. Verify the recipe matches the actual dish; use this for homemade components of mixed meals as well. For one quarter use 0.25, for one third use 1/3 as a decimal. For weight-based portions divide eaten cooked weight by total cooked weight supplied by user; never assume cooked weight equals raw ingredients.',
      inputSchema: { meal_id: z.string().min(1), fraction: z.number().positive().max(1) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard('preview_meal_fraction', async ({meal_id,fraction}) => json(await kt.mealFraction({mealId:meal_id,fraction}))),
  );

  server.registerTool(
    'log_meal_fraction',
    {
      title: 'Log part of a saved recipe',
      description: 'Log a fraction of the whole saved recipe as one native recipe diary entry. Does not modify the saved recipe. Use preview_meal_fraction first. Prefer this for portions of homemade dishes, including a homemade filling in a sandwich, and log other components separately. For cooked gram amounts use the measured cooked yield to calculate fraction; do not guess missing yield. If outcome is uncertain read the diary before retrying; never repeat the entire request blindly.',
      inputSchema: {
        meal_id: z.string().min(1),
        fraction: z.number().positive().max(1),
        meal: z.enum(MEAL_IDS).describe(mealDescription),
        date: z.string().optional().describe(dateDescription),
        request_id: z.string().min(1).max(128).optional().describe('Stable unique ID for this logical request; reuse on retries.'),
        allow_duplicate: z.boolean().optional().describe('Only true for explicitly authorized repeat, with a new request ID.'),

      },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    guard('log_meal_fraction', async ({meal_id,fraction,meal,date,request_id,allow_duplicate}) => json(await batch.run({items:[{kind:'recipe',mealId:meal_id,fraction:fraction}],meal,date,requestId:request_id,allowDuplicate:allow_duplicate}))),
  );

  server.registerTool(
    'log_meal',
    {
      title: 'Log a saved recipe to the diary',
      description:
        "Log one of the user's saved recipes into their diary as a single entry. Find the recipe id with list_my_meals first. This writes to their real diary. " +
        'This tool logs the whole recipe; use log_meal_fraction for a fraction. If the user ate only part of a recipe, use preview_meal_fraction and log_meal_fraction instead.',
      inputSchema: {
        meal_id: z.string().min(1).describe('Recipe id from list_my_meals.'),
        meal: z.enum(MEAL_IDS).describe(mealDescription),
        date: z.string().optional().describe(dateDescription),
        request_id: z.string().min(1).max(128).optional().describe('Stable unique ID for this logical request; reuse on retries.'),
        allow_duplicate: z.boolean().optional().describe('Only true for explicitly authorized repeat, with a new request ID.'),

      },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    guard('log_meal', async ({meal_id,meal,date,request_id,allow_duplicate}) => json(await batch.run({items:[{kind:'recipe',mealId:meal_id,fraction:1}],meal,date,requestId:request_id,allowDuplicate:allow_duplicate}))),
  );

  server.registerTool(
    'delete_meal',
    {
      title: 'Delete a saved recipe',
      description:
        'Permanently delete one of the user\'s saved recipes. This cannot be undone, so confirm which recipe they mean before calling it. ' +
        'It removes the recipe only — diary entries already logged from it are untouched.',
      inputSchema: {
        meal_id: z.string().min(1).describe('Recipe id from list_my_meals.'),
      },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    guard('delete_meal', async ({ meal_id }) => {
      const before = (await kt.listMeals()).find(m => m.id === meal_id);
      if (!before) return json({ deleted: false, reason: 'No saved recipe with that id.' });
      await kt.deleteMeal(meal_id);
      return json({ deleted: true, title: before.title });
    }),
  );

  server.registerTool(
    'get_diary_entries',
    {
      title: 'Read daily diary entries',
      description: 'Read the actual entries, meal slots, amounts and nutrition for a day. Use before changing or deleting an entry. The entry id is different from the food database id.',
      inputSchema: { date: z.string().optional().describe(dateDescription) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard('get_diary_entries', async ({ date }) => {
      const day = date ?? todayCzech();
      const diary = await kt.getDiary(day);
      return json({ date: day, diary });
    }),
  );

  server.registerTool(
    'get_diary_entry_units',
    {
      title: 'Read units for a diary entry',
      description: 'Read the current amount, selected unit and allowed units of an existing food entry. Use before editing its quantity.',
      inputSchema: { date: z.string().describe(dateDescription), entry_id: z.string().min(1) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard('get_diary_entry_units', async ({ date, entry_id }) => {
      return json(await kt.getDiaryUnitForm(date, entry_id));
    }),
  );

  server.registerTool(
    'delete_diary_entry',
    {
      title: 'Delete an existing food diary entry',
      description: 'Permanently remove one food entry on the given date. First read get_diary_entries and match the actual entry id; only delete entries the user explicitly asked to remove.',
      inputSchema: { date: z.string().describe(dateDescription), entry_id: z.string().min(1) },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    guard('delete_diary_entry', async ({ date, entry_id }) => {
      await kt.deleteDiaryEntry(date, entry_id);
      return json({ deleted: true, date, entry_id });
    }),
  );

  server.registerTool(
    'update_diary_entry',
    {
      title: 'Change an existing food diary entry quantity',
      description: 'Set an absolute new amount, not a delta. Read get_diary_entries and get_diary_entry_units first. If unit_id is omitted the existing unit is preserved. Only change entries the user requested.',
      inputSchema: {
        date: z.string().describe(dateDescription),
        entry_id: z.string().min(1),
        amount: z.number().positive(),
        unit_id: z.string().optional(),
      },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    guard('update_diary_entry', async ({ date, entry_id, amount, unit_id }) => {
      await kt.updateDiaryEntry(date, entry_id, amount, unit_id);
      return json({ updated: true, date, entry_id, amount });
    }),
  );

  server.registerTool(
    'get_day_summary',
    {
      title: 'Get a day summary',
      description:
        'Read back totals from the diary for one day — use this when the user asks what they have eaten, how many calories they have left, or how a day went.',
      inputSchema: {
        date: z.string().optional().describe(dateDescription),
      },
    },
    guard('get_day_summary', async ({ date }) => {
      return json({ date: date ?? todayCzech(), summary: await kt.getDaySummary(date) });
    }),
  );
}
