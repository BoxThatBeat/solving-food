// The plan (PRD §3, R5.1–R5.8, R6.1, R6.2; TECHNICAL_SPECS §4.2, §7 "Coverage & leftovers").
//
// Every plan item is a meal: one or more recipes eaten together, given a meal type and servings, never a day. Its
// `coverage` says how many slots of each plannable meal type it fills; the coverage strip fills those slots left to
// right. Pure functions only: the web app writes the documents.

import { z } from "zod";
import { isPlannable, MEAL_TYPES, PLANNABLE_MEAL_TYPES, type MealType, type PlannableMealType } from "./taxonomy";
import { MEAL_NAME_MAX, MEAL_RECIPES_MAX, MEAL_SIDES_MAX, type MealSide, type PlanItemDoc } from "./types";
import { SERVINGS_MAX } from "./config";

export type Coverage = Partial<Record<PlannableMealType, number>>;

export interface RecipeRef {
  recipeId: string;
  servingsMultiplier: number;
}

/** What coverage needs to know about a recipe. */
export interface CoverageRecipe {
  defaultLeftoverPortions: number;
  leftoverMealType?: MealType | undefined;
  /** Course tags; a recipe tagged "snack" tracks no leftovers (M30). Absent: not a snack. */
  tags?: readonly string[] | undefined;
}

/**
 * M30 (R6.36): a snack recipe (tagged "snack", or with its leftovers set to feed snacks) tracks no leftovers. A batch of
 * snacks is eaten over time, not saved as portions for later meals, so its estimate is ignored: no lunch slots filled,
 * no leftover Supply item at Done cooking, no leftovers step in the review.
 */
export function tracksLeftovers(r: Pick<CoverageRecipe, "leftoverMealType" | "tags">): boolean {
  if (r.leftoverMealType === "snack") return false;
  return !(r.tags ?? []).some((t) => t.toLowerCase() === "snack");
}

/** The leftover portions a recipe makes as written: its estimate, or 0 for a snack (M30). */
export function leftoverPortionsOf(r: CoverageRecipe): number {
  return tracksLeftovers(r) && r.defaultLeftoverPortions > 0 ? r.defaultLeftoverPortions : 0;
}


/**
 * `coverageFor(item, recipes)`: the meal itself fills one slot of its type (snacks fill none), and each recipe's
 * leftover portions fill slots of the recipe's leftover meal type (lunch by default), summed across the item's
 * recipes. Leftover portions are the recipe's estimate as written, not scaled by servings (M3 confirms the real
 * count when the batch is cooked). Snack recipes make none (M30).
 */
export function coverageFor(
  item: { kind?: "meal" | "leftover" | "out"; mealType: MealType; recipes: readonly RecipeRef[] },
  recipes: (id: string) => CoverageRecipe | undefined,
): Coverage {
  const c: Coverage = {};
  const add = (t: MealType, n: number) => {
    if (n > 0 && isPlannable(t)) c[t] = (c[t] ?? 0) + n;
  };
  add(item.mealType, 1);
  if (item.kind === "leftover" || item.kind === "out") return c;
  for (const r of item.recipes) {
    const rec = recipes(r.recipeId);
    if (!rec) continue;
    add(rec.leftoverMealType ?? "lunch", leftoverPortionsOf(rec));
  }
  return c;
}

/** "out": a slot the household eats out (M9, R6.23): covered, drawn hatched. */
export type CellState = "cooked" | "out" | "planned" | "open";

export interface StripRow {
  mealType: PlannableMealType;
  cells: CellState[];
  /** Slots filled (cooked + eating out + planned), may exceed the number of days. */
  filled: number;
  cooked: number;
  /** Slots marked eating out (M9). */
  out: number;
  days: number;
  /** filled − days when positive ("8/7, +1"). */
  overflow: number;
}

/**
 * `stripModel(items, days, plannedMealTypes)`: one row per planned meal type (R11.13), one cell per day. Cooked and
 * eaten items fill solid cells first, then eating-out slots (M9, hatched), then planned ones outlined, left to right
 * (R6.2). Skipped items don't count.
 */
export function stripModel(
  items: ReadonlyArray<Pick<PlanItemDoc, "coverage" | "status"> & { kind?: PlanItemDoc["kind"] }>,
  days: number,
  plannedMealTypes: readonly PlannableMealType[],
): StripRow[] {
  return PLANNABLE_MEAL_TYPES.filter((t) => plannedMealTypes.includes(t)).map((mealType) => {
    let cooked = 0;
    let out = 0;
    let planned = 0;
    for (const it of items) {
      const n = it.coverage?.[mealType] ?? 0;
      if (it.status === "skipped") continue;
      if (it.kind === "out") out += n;
      else if (it.status === "cooked" || it.status === "eaten") cooked += n;
      else if (it.status === "planned") planned += n;
    }
    const filled = cooked + out + planned;
    const cells: CellState[] = Array.from({ length: days }, (_, i) => (i < cooked ? "cooked" : i < cooked + out ? "out" : i < filled ? "planned" : "open"));
    return { mealType, cells, filled, cooked, out, days, overflow: Math.max(0, filled - days) };
  });
}

/**
 * The meal type Suggested opens on (M24, R6.30): the strip row with the most open cells; ties go to dinner, then lunch,
 * then breakfast (later meals are the ones people plan). Null (All) when every row is full or there are no rows.
 */
export function emptiestMealType(rows: ReadonlyArray<Pick<StripRow, "mealType" | "filled" | "days">>): PlannableMealType | null {
  const pref: Record<PlannableMealType, number> = { dinner: 0, lunch: 1, breakfast: 2 };
  let best: { t: PlannableMealType; open: number } | null = null;
  for (const r of rows) {
    const open = Math.max(0, r.days - r.filled);
    if (open <= 0) continue;
    if (!best || open > best.open || (open === best.open && pref[r.mealType] < pref[best.t])) best = { t: r.mealType, open };
  }
  return best?.t ?? null;
}

/** "5/7", "8/7 · +1" */
export function stripCount(row: Pick<StripRow, "filled" | "days" | "overflow">): string {
  return row.overflow ? `${row.filled}/${row.days} · +${row.overflow}` : `${row.filled}/${row.days}`;
}

/** Create meal input (R5.7, R5.8), validated before anything is written. */
export const createMealInputSchema = z
  .object({
    recipes: z.array(z.object({ recipeId: z.string().min(1), servingsMultiplier: z.number().positive().max(10) })).min(1, "Pick at least one recipe").max(MEAL_RECIPES_MAX),
    /** Sides (R5.9) with the household's current portion per person (R5.10), resolved by the client. */
    sides: z.array(z.object({ ingredientId: z.string().min(1), portion: z.number().positive() })).max(MEAL_SIDES_MAX, `At most ${MEAL_SIDES_MAX} sides`).optional(),
    savedMealId: z.string().min(1).optional(),
    mealType: z.enum(MEAL_TYPES),
    servings: z.number().int().min(1).max(SERVINGS_MAX),
    name: z.string().trim().max(MEAL_NAME_MAX).optional(),
    saveAsMeal: z.boolean(),
  })
  .refine((v) => !v.saveAsMeal || (v.name ?? "").trim().length > 0, { message: "Name the meal to save it", path: ["name"] });
export type CreateMealInput = z.infer<typeof createMealInputSchema>;

/** The plan item document for a validated Create meal input (the client adds `addedAt` and, if saving, the meal ID). */
export function buildPlanItem(
  input: CreateMealInput,
  ctx: { periodId: string; uid: string; recipes: (id: string) => CoverageRecipe | undefined; savedMealId?: string },
): Omit<PlanItemDoc, "addedAt"> {
  const v = createMealInputSchema.parse(input);
  const item: Omit<PlanItemDoc, "addedAt"> = {
    periodId: ctx.periodId,
    kind: "meal",
    mealType: v.mealType,
    servings: v.servings,
    recipes: v.recipes.map((r) => ({ recipeId: r.recipeId, servingsMultiplier: r.servingsMultiplier })),
    coverage: coverageFor({ kind: "meal", mealType: v.mealType, recipes: v.recipes }, ctx.recipes),
    status: "planned",
    addedBy: ctx.uid,
  };
  const sides = cleanSides(v.sides);
  if (sides.length) item.sides = sides;
  const savedMealId = ctx.savedMealId ?? v.savedMealId;
  if (savedMealId) item.savedMealId = savedMealId;
  const name = v.name?.trim();
  if (name && (savedMealId || v.recipes.length > 1 || v.saveAsMeal)) item.name = name;
  return item;
}

export const EATING_OUT_NOTE_MAX = 80;
/** "Eating out" input (M9, R6.23): a meal type and an optional note ("Pizza night at Mom's"). */
export const eatingOutInputSchema = z.object({
  mealType: z.enum(MEAL_TYPES),
  note: z.string().trim().max(EATING_OUT_NOTE_MAX).optional(),
});
export type EatingOutInput = z.infer<typeof eatingOutInputSchema>;

/**
 * The plan item for a meal eaten out (M9, R6.23): no recipes or sides (nothing to buy, cook, or take from Supply),
 * servings 1, one slot of its meal type (none for a snack), status planned. Never carried over at rollover.
 */
export function buildEatingOut(input: EatingOutInput, ctx: { periodId: string; uid: string }): Omit<PlanItemDoc, "addedAt"> {
  const v = eatingOutInputSchema.parse(input);
  const item: Omit<PlanItemDoc, "addedAt"> = {
    periodId: ctx.periodId,
    kind: "out",
    mealType: v.mealType,
    servings: 1,
    recipes: [],
    coverage: coverageFor({ kind: "out", mealType: v.mealType, recipes: [] }, () => undefined),
    status: "planned",
    addedBy: ctx.uid,
  };
  if (v.note) item.name = v.note;
  return item;
}

/**
 * Move to next period (M31, R3.5, R7.21): the plan items that go when the household moves this period's plan to the
 * next one: still-planned meals and eating out. Leftovers stay: they are food in the fridge now (they carry at the
 * rollover while still good).
 */
export function movesToNext(item: Pick<PlanItemDoc, "status" | "kind">): boolean {
  return item.status === "planned" && item.kind !== "leftover";
}

/** Plan items that carry into the next period at rollover or restart: planned meals and leftovers, never eating out. */
export function carriesOver(item: Pick<PlanItemDoc, "status" | "kind">): boolean {
  return item.status === "planned" && item.kind !== "out";
}

/** Sides as stored: one entry per ingredient (first wins), positive portions only, at most MEAL_SIDES_MAX. */
export function cleanSides(sides: ReadonlyArray<{ ingredientId: string; portion: number }> | undefined): MealSide[] {
  const seen = new Set<string>();
  const out: MealSide[] = [];
  for (const s of sides ?? []) {
    if (!s.ingredientId || !(s.portion > 0) || seen.has(s.ingredientId)) continue;
    seen.add(s.ingredientId);
    out.push({ ingredientId: s.ingredientId, portion: s.portion });
  }
  return out.slice(0, MEAL_SIDES_MAX);
}

/** "fries, peas": a meal's sides by name (R5.9). Empty when there are none. */
export function sidesLine(sides: ReadonlyArray<{ ingredientId: string }> | undefined, nameOf: (ingredientId: string) => string | undefined): string {
  return (sides ?? []).map((s) => nameOf(s.ingredientId) ?? "side").join(", ");
}

/** Default name offered for a multi-recipe meal: "Carnitas + Pico de gallo + Tortillas", sides after: "Salmon + fries, peas". */
export function defaultMealName(titles: readonly string[], sideNames: readonly string[] = []): string {
  const s = [titles.join(" + "), sideNames.join(", ")].filter(Boolean).join(" + ");
  return s.length <= MEAL_NAME_MAX ? s : `${s.slice(0, MEAL_NAME_MAX - 1)}…`;
}

/** The title a plan item shows: its name, else its recipe titles, then its sides ("Salmon + fries, peas"). */
export function planItemTitle(
  item: Pick<PlanItemDoc, "name" | "recipes"> & { sides?: PlanItemDoc["sides"]; kind?: PlanItemDoc["kind"] },
  titleOf: (id: string) => string | undefined,
  sideNameOf?: (ingredientId: string) => string | undefined,
): string {
  if (item.kind === "out") return item.name ? `Eating out · ${item.name}` : "Eating out";
  if (item.name) return item.name;
  const titles = item.recipes.map((r) => titleOf(r.recipeId) ?? "Recipe");
  const base = titles.join(" + ") || "Meal";
  const sides = sideNameOf ? sidesLine(item.sides, sideNameOf) : "";
  return sides ? `${base} + ${sides}` : base;
}

/** A planned item carried into the next period at rollover (§7): same meal, fresh period, pointing back. */
export function carryOver(item: PlanItemDoc, fromId: string, periodId: string): PlanItemDoc {
  const { addedAt: _addedAt, ...rest } = item;
  void _addedAt;
  return { ...rest, periodId, carriedFromId: fromId, status: "planned" };
}

/** Deterministic ID of the carried copy, so a retried rollover can't duplicate it. */
export function carriedItemId(periodId: string, fromId: string): string {
  return `${periodId}_${fromId}`.slice(0, 200);
}

/** Grouping order on the Plan page: breakfast, lunch, dinner, snack. */
export const MEAL_TYPE_ORDER: Record<MealType, number> = { breakfast: 0, lunch: 1, dinner: 2, snack: 3 };

/**
 * Average protein (or fibre, with a fibre lookup) per person of the plan's items per meal type (R6.17's summary): Σ over
 * the meal's recipes of per-serving × `servingsMultiplier`. Recipes only: sides are ignored.
 */
export function proteinSummary(
  items: ReadonlyArray<Pick<PlanItemDoc, "mealType" | "recipes" | "status">>,
  proteinOf: (recipeId: string) => number | null | undefined,
): Partial<Record<MealType, { avg: number; items: number }>> {
  const out: Partial<Record<MealType, { sum: number; n: number }>> = {};
  for (const it of items) {
    if (it.status === "skipped") continue;
    // Each recipe is cooked for `servings × servingsMultiplier`, so each eater has `servingsMultiplier` portions of it.
    const vals = it.recipes.flatMap((r) => {
      const v = proteinOf(r.recipeId);
      return typeof v === "number" ? [v * (r.servingsMultiplier || 1)] : [];
    });
    if (!vals.length) continue;
    const per = vals.reduce((a, b) => a + b, 0); // a meal's servings eat every recipe in it
    const o = (out[it.mealType] ??= { sum: 0, n: 0 });
    o.sum += per;
    o.n++;
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, { avg: v!.sum / v!.n, items: v!.n }]));
}

/**
 * Whether the Plan page lists an item (M29, R6.1, R9.5): only what is still to cook or eat. Cooked, eaten and skipped
 * items leave the list (they still fill the strip, count in the budget's spent side and show in History); a cooked
 * meal's review is offered by Pending reviews (R9.4).
 */
export function listedOnPlan(status: PlanItemDoc["status"]): boolean {
  return status === "planned";
}

/** What a cook started outside the plan is: one recipe (the recipe page) or a saved meal (the Meals page). */
export type CookStart = { recipeId: string } | { savedMealId: string; recipeIds: readonly string[] };

/**
 * `plannedMealFor()` (M29, R9.7): the current period's planned meal a cook started from a recipe or a saved meal
 * belongs to, so Done cooking marks it cooked. Candidates are planned meals (not eating out, leftovers or next-period
 * items: the caller passes the current period's items) with recipes. A recipe matches a meal that contains it; a saved
 * meal matches the plan item made from it or one with the same recipes. Exact matches come first (a meal of just this
 * recipe, the saved meal itself), then the Plan page's order: meal type, then the soonest-expiring ingredient
 * (`soonDays`, nothing expiring last), then the order given.
 */
export function plannedMealFor<T extends { id: string; data: Pick<PlanItemDoc, "kind" | "status" | "recipes" | "mealType" | "savedMealId"> }>(
  items: readonly T[],
  start: CookStart,
  soonDays?: (item: T) => number | null | undefined,
): T | undefined {
  const ids = (it: T) => it.data.recipes.map((r) => r.recipeId);
  const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().join("\u0000") === [...b].sort().join("\u0000");
  const exact = (it: T) => ("recipeId" in start ? it.data.recipes.length === 1 : it.data.savedMealId === start.savedMealId);
  const matches = (it: T) => ("recipeId" in start ? ids(it).includes(start.recipeId) : exact(it) || sameSet(ids(it), start.recipeIds));
  const days = (it: T) => soonDays?.(it) ?? Number.POSITIVE_INFINITY;
  return items
    .map((it, i) => ({ it, i }))
    .filter(({ it }) => it.data.kind === "meal" && it.data.status === "planned" && it.data.recipes.length > 0 && matches(it))
    .sort((a, b) => Number(exact(b.it)) - Number(exact(a.it)) || MEAL_TYPE_ORDER[a.it.data.mealType] - MEAL_TYPE_ORDER[b.it.data.mealType] || days(a.it) - days(b.it) || a.i - b.i)[0]?.it;
}
