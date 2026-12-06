// Filtering and sorting for <CollectionView> (TECHNICAL_SPECS §12, PRD R4.2, R4.7). Pure: the web app supplies the
// recipe summaries (from the search index), the household's facts about each (favourite, cook stats), and the IDs a
// text search matched; this decides what shows and in which order. Filter state round-trips through the URL.

import { RECIPE_COURSES, type MealType } from "./taxonomy";
import type { RecipeSummary } from "./recipe";

export const SORTS = ["suggested", "expiry", "newest", "name", "quickest", "protein", "fibre", "cheapest", "rating", "made", "recent"] as const;
/** Sorts that need nutrition tracking on (M9, R6.27). */
export const NUTRITION_SORTS: readonly CollectionSort[] = ["protein", "fibre"];
export type CollectionSort = (typeof SORTS)[number];

export const SORT_LABELS: Record<CollectionSort, string> = {
  suggested: "Suggested",
  expiry: "Expiring first",
  newest: "Newest",
  name: "Name",
  quickest: "Quickest",
  protein: "Most protein",
  fibre: "Most fibre",
  cheapest: "Cheapest",
  rating: "Top rated",
  made: "Most made",
  recent: "Recently cooked",
};

export const TOTAL_TIME_STEPS = [20, 30, 45, 60] as const;
export const ACTIVE_TIME_STEPS = [10, 15, 20, 30] as const;
export const PROTEIN_STEPS = [15, 25, 35] as const;
/** Fibre per serving steps (M9, R6.26), grams. */
export const FIBRE_STEPS = [4, 6, 8] as const;
export const RATING_STEPS = [8, 9] as const;
/** Cost per serving steps, in cents ("≤ $2", "≤ $4", "≤ $6"). */
export const COST_STEPS = [200, 400, 600] as const;

export type { CollectionSearch } from "./collectionSchema";
import type { CollectionSearch } from "./collectionSchema";

/** Back to URL form: lists as comma strings, empty values dropped. */
export function toSearchParams(s: CollectionSearch): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(s)) {
    if (v === undefined || v === null || v === "" || v === false) continue;
    out[k] = Array.isArray(v) ? v.join(",") : (v as string | number | boolean);
  }
  return out;
}

/** What the household knows about a recipe. */
export interface HouseholdFacts {
  favourite: boolean;
  timesCooked: number;
  lastCookedAtMs: number | null;
  /** Household average rating (1–10), null when unrated. */
  rating: number | null;
  /** Does the household own every tool the recipe needs? True when no tools are configured (nothing to flag). */
  hasAllTools?: boolean;
  /** Estimated cost per serving in cents, null when a price is unknown. */
  costPerServingCents?: number | null;
  /** Projected supply (after planned meals) covers every tracked ingredient (R4.3). */
  canMake?: boolean;
  /** Share of the recipe's tracked amounts projected supply covers, 0..1 (R4.4). */
  supplyFraction?: number;
  /** M28 (R6.35): substitutes in Supply it counts on to be "can make" (0 or absent: none). */
  swaps?: number;
  /** The suggestion score (M5): `raw` ranks; blocked (missing tool, dislike, diet) sorts last. Absent until scored. */
  suggestion?: { raw: number; blocked: boolean; planned?: boolean } | null;
  /** Days left on the soonest spare expiring ingredient it uses, or null (M5: "Expiring first", "Uses expiring"). */
  expiryDays?: number | null;
}

export const NO_FACTS: HouseholdFacts = { favourite: false, timesCooked: 0, lastCookedAtMs: null, rating: null };

export { missingTools } from "./tools";

export type FactsOf = (id: string) => HouseholdFacts;

export type FilterKey = "cuisine" | "protein" | "meal" | "tags" | "minProtein" | "minFibre" | "maxTotal" | "maxActive" | "minRating" | "cooked" | "fav" | "tools" | "maxCost" | "supply" | "exp";

/** "Use what's left" (R4.4): covered fully or nearly fully by what's left after the plan. */
export const USE_WHATS_LEFT = 0.85;

const MEAL_SET = new Set<string>(RECIPE_COURSES);

/** Meal types a recipe is tagged with (tags carry the course: breakfast, lunch, dinner, snack, side). */
export function mealTypesOf(r: { tags: readonly string[] }): string[] {
  return r.tags.map((t) => t.toLowerCase()).filter((t) => MEAL_SET.has(t));
}

/**
 * A side dish only (R4.28): tagged "side" and with no other meal type. Never suggested as a meal (Suggested, the
 * optimiser, expiry and use-it-up proposals) and last in a Suggested sort; still pickable next to a main in Create meal.
 */
export function isSideOnly(r: { tags: readonly string[] }): boolean {
  const types = mealTypesOf(r);
  return types.includes("side") && types.length === 1;
}

/**
 * A stub recipe (M24): no ingredient line with a weight or count, only vague ("to taste"), package ("1 can", R8.13) or
 * empty lines, e.g. "Cook the chicken nuggets according to package directions". It can't be priced, scored on
 * protein, or bought for, so it's never suggested as a meal (Suggested, the optimiser, expiry and use-it-up proposals)
 * and its card says "needs ingredients" instead of zeros. Summaries written before M2 have no `lines`: not a stub.
 */
export function needsIngredients(r: { lines?: Readonly<Record<string, number>> | undefined }): boolean {
  return r.lines !== undefined && !Object.values(r.lines).some((v) => v > 0);
}

/** Course tags that mean "not a main meal" on a recipe with no meal-type tag (M24): planned as a snack. */
const SNACK_LIKE = new Set(["dessert", "appetizer", "baking", "treat", "cookie", "cookies"]);

/**
 * The meal types a recipe is planned as (M24: the Suggested tabs and the optimiser): its meal-type tags (not "side"),
 * else a snack when it's tagged like one (dessert, appetizer, baking), else dinner.
 */
export function plannedMealTypesOf(r: { tags: readonly string[] }): MealType[] {
  const types = mealTypesOf(r).filter((t): t is MealType => t !== "side");
  if (types.length) return types;
  if (isSideOnly(r)) return [];
  return r.tags.some((t) => SNACK_LIKE.has(t.toLowerCase())) ? ["snack"] : ["dinner"];
}

/** Does a recipe pass every filter except `skip` (used for the per-option counts in the filter sheet)? */
export function passes(r: RecipeSummary, s: CollectionSearch, facts: HouseholdFacts, skip?: FilterKey): boolean {
  if (skip !== "cuisine" && s.cuisine && !s.cuisine.includes(r.cuisine)) return false;
  if (skip !== "protein" && s.protein && !s.protein.includes(r.mainProtein)) return false;
  if (skip !== "meal" && s.meal && !mealTypesOf(r).some((m) => s.meal!.includes(m as never))) return false;
  if (skip !== "tags" && s.tags) {
    const tags = new Set(r.tags.map((t) => t.toLowerCase()));
    if (!s.tags.every((t) => tags.has(t.toLowerCase()))) return false;
  }
  if (skip !== "minProtein" && s.minProtein && (r.proteinPerServingG ?? 0) < s.minProtein) return false;
  if (skip !== "minFibre" && s.minFibre && (r.fibrePerServingG ?? 0) < s.minFibre) return false;
  if (skip !== "maxTotal" && s.maxTotal && r.totalMin > s.maxTotal) return false;
  if (skip !== "maxActive" && s.maxActive && r.activeMin > s.maxActive) return false;
  if (skip !== "minRating" && s.minRating && (facts.rating ?? 0) < s.minRating) return false;
  if (skip !== "cooked" && s.cooked === "before" && facts.timesCooked === 0) return false;
  if (skip !== "cooked" && s.cooked === "never" && facts.timesCooked > 0) return false;
  if (skip !== "fav" && s.fav && !facts.favourite) return false;
  if (skip !== "tools" && s.tools && facts.hasAllTools === false) return false;
  if (skip !== "supply" && s.supply === "can" && !facts.canMake) return false;
  if (skip !== "supply" && s.supply === "useup" && !(facts.canMake || (facts.supplyFraction ?? 0) >= USE_WHATS_LEFT)) return false;
  if (skip !== "exp" && s.exp && (facts.expiryDays === null || facts.expiryDays === undefined)) return false;
  if (skip !== "maxCost" && s.maxCost && (facts.costPerServingCents === null || facts.costPerServingCents === undefined || facts.costPerServingCents > s.maxCost)) return false;
  return true;
}

/** Suggested order: best first; blocked ones (tool, dislike, diet, side) after; recipes already in the plan at the very
 * bottom (R6.11), each group by score; unscored ones last of all. */
function suggestionKey(f: HouseholdFacts): number {
  const s = f.suggestion;
  if (!s) return -4e9;
  return (s.planned ? -2e9 : s.blocked ? -1e9 : 0) + Math.max(-9e8, Math.min(9e8, s.raw));
}

function bySuggestion(fa: HouseholdFacts, fb: HouseholdFacts): number {
  return suggestionKey(fb) - suggestionKey(fa);
}

function compare(sort: CollectionSort, a: RecipeSummary, b: RecipeSummary, fa: HouseholdFacts, fb: HouseholdFacts): number {
  switch (sort) {
    case "name":
      return a.title.localeCompare(b.title, "en", { sensitivity: "base" });
    case "quickest":
      return a.totalMin - b.totalMin;
    case "protein":
      return (b.proteinPerServingG ?? -1) - (a.proteinPerServingG ?? -1);
    case "fibre":
      return (b.fibrePerServingG ?? -1) - (a.fibrePerServingG ?? -1);
    case "cheapest":
      return (fa.costPerServingCents ?? Number.MAX_SAFE_INTEGER) - (fb.costPerServingCents ?? Number.MAX_SAFE_INTEGER);
    case "rating":
      return (fb.rating ?? -1) - (fa.rating ?? -1);
    case "made":
      return fb.timesCooked - fa.timesCooked;
    case "recent":
      return (fb.lastCookedAtMs ?? -1) - (fa.lastCookedAtMs ?? -1);
    case "expiry":
      return (fa.expiryDays ?? Number.MAX_SAFE_INTEGER) - (fb.expiryDays ?? Number.MAX_SAFE_INTEGER) || bySuggestion(fa, fb);
    case "suggested":
      // Blocked last, then the score; unscored (still computing) falls back to Newest.
      return bySuggestion(fa, fb) || b.createdAtMs - a.createdAtMs;
    case "newest":
      return b.createdAtMs - a.createdAtMs;
  }
}

export interface CollectionResult {
  items: RecipeSummary[];
  total: number;
}

/**
 * Applies filters and sort. `matches` is the set of IDs a text search found (null = no query) with optional
 * relevance scores; with a query and the default sort, results are ordered by relevance.
 */
export function applyCollection(
  all: readonly RecipeSummary[],
  s: CollectionSearch,
  factsOf: FactsOf,
  matches: Map<string, number> | null = null,
): CollectionResult {
  const items = all.filter((r) => (!matches || matches.has(r.id)) && passes(r, s, factsOf(r.id)));
  const sort = s.sort ?? "suggested";
  const byRelevance = matches && !s.sort;
  items.sort((a, b) => {
    if (byRelevance) {
      const d = (matches.get(b.id) ?? 0) - (matches.get(a.id) ?? 0);
      if (d) return d;
    }
    return compare(sort, a, b, factsOf(a.id), factsOf(b.id)) || a.title.localeCompare(b.title);
  });
  return { items, total: all.length };
}

/** How many recipes each option of a group would show, given the other filters (the numbers in the filter sheet). */
export function optionCount(
  all: readonly RecipeSummary[],
  s: CollectionSearch,
  factsOf: FactsOf,
  matches: Map<string, number> | null,
  key: FilterKey,
  value: unknown,
): number {
  const list = key === "cuisine" || key === "protein" || key === "meal" || key === "tags";
  const next = { ...s, [key]: list ? [value] : value } as CollectionSearch;
  return all.filter((r) => (!matches || matches.has(r.id)) && passes(r, next, factsOf(r.id))).length;
}

/** Number of active filters (the badge on the filter button). Sort and query don't count. */
export function activeFilterCount(s: CollectionSearch): number {
  let n = 0;
  for (const k of ["cuisine", "protein", "meal", "tags"] as const) n += s[k]?.length ?? 0;
  for (const k of ["minProtein", "minFibre", "maxTotal", "maxActive", "minRating", "cooked", "fav", "tools", "maxCost", "supply", "exp"] as const) if (s[k]) n++;
  return n;
}

/** All tags in use with their counts, most common first (meal types excluded; they have their own group). */
export function tagCounts(all: readonly RecipeSummary[]): Array<[string, number]> {
  const m = new Map<string, number>();
  for (const r of all) for (const t of r.tags) if (!MEAL_SET.has(t.toLowerCase())) m.set(t.toLowerCase(), (m.get(t.toLowerCase()) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** "Middle Eastern" for "middle-eastern". */
export function taxonomyLabel(v: string): string {
  return v
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/**
 * The search with every nutrition filter and sort dropped (M9, R6.27: tracking off). A URL that still names them
 * (an old link) then shows the list as if they weren't there.
 */
export function withoutNutrition(s: CollectionSearch): CollectionSearch {
  const { minProtein: _p, minFibre: _f, ...rest } = s;
  void _p;
  void _f;
  return rest.sort && NUTRITION_SORTS.includes(rest.sort) ? { ...rest, sort: undefined } : rest;
}

/** The recipes in a plan (R4.43): meals not skipped, cooked or not. Eating out and leftovers name no recipe to cook. */
export function recipeIdsInPlan(items: Iterable<{ kind?: string; status: string; recipes?: ReadonlyArray<{ recipeId: string }> }>): Set<string> {
  const ids = new Set<string>();
  for (const i of items) if ((i.kind ?? "meal") === "meal" && i.status !== "skipped") for (const r of i.recipes ?? []) ids.add(r.recipeId);
  return ids;
}

/** Recipes already in this period's or the next period's plan go to their own section at the bottom (R4.43), whatever
 * the search, filters or sort; both keep the collection's order. */
export function splitInPlan<T extends { id: string }>(items: readonly T[], inPlan: ReadonlySet<string>): { rest: T[]; inPlan: T[] } {
  const rest: T[] = [];
  const planned: T[] = [];
  for (const r of items) (inPlan.has(r.id) ? planned : rest).push(r);
  return { rest, inPlan: planned };
}
