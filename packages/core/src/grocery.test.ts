import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  addedCost,
  buildList,
  copyText,
  pcxStoreForCopy,
  DEFAULT_STORES,
  groupByStore,
  incomingFrom,
  isUncounted,
  assumedAmount,
  copyLine,
  itemCosts,
  manualItem,
  mergeDraft,
  orderableLines,
  isRemoved,
  removedLineIds,
  withoutRemoved,
  needsFor,
  packLabel,
  storeFor,
  dueStaples,
  stapleLines,
  stapleDismissUntil,
  type BuildContext,
  type GroceryIngredient,
  type MappingEntry,
  type PlanItemInput,
  type RecipeLines,
  type RuleEntry,
  type StapleIngredient,
} from "./grocery";
import { DEFAULT_PCX_STORE_ID } from "./config";
import { budgetState } from "./budget";
import { resolvePrice, costPerServing, formatCents } from "./pricing";

const ING: Record<string, GroceryIngredient> = {
  tomato: { id: "tomato", name: "canned tomatoes", category: "pantry", freeUse: false, allowedMeasures: ["weight"], canonicalUnit: "g", defaultPackAmount: 796, defaultPackMeasure: "weight" },
  spinach: { id: "spinach", name: "baby spinach", category: "produce", freeUse: false, allowedMeasures: ["weight"], canonicalUnit: "g" },
  chicken: { id: "chicken", name: "chicken thighs", category: "meat", freeUse: false, allowedMeasures: ["weight"], canonicalUnit: "g", defaultPackAmount: 900, defaultPackMeasure: "weight" },
  oil: { id: "oil", name: "olive oil", category: "condiments", freeUse: true, allowedMeasures: ["volume"], canonicalUnit: "g", densityGPerMl: 0.92, defaultPackAmount: 1000, defaultPackMeasure: "volume" },
  milk: { id: "milk", name: "milk", category: "dairy", freeUse: false, allowedMeasures: ["volume"], canonicalUnit: "g", densityGPerMl: 1.03, defaultPackAmount: 4000, defaultPackMeasure: "volume" },
  bay: { id: "bay", name: "bay leaf", category: "spices", freeUse: false, allowedMeasures: ["count"], canonicalUnit: "count" },
};

const RECIPES: Record<string, RecipeLines> = {
  pasta: { servings: 4, ingredients: [{ ingredientId: "tomato", canonicalAmount: 400, optional: false }, { ingredientId: "oil", canonicalAmount: 30, optional: false }, { ingredientId: "spinach", canonicalAmount: 140, optional: false }, { ingredientId: "bay", canonicalAmount: 2, optional: true }] },
  curry: { servings: 2, ingredients: [{ ingredientId: "tomato", canonicalAmount: 200, optional: false }, { ingredientId: "chicken", canonicalAmount: 300, optional: false }, { ingredientId: "milk", canonicalAmount: 0, optional: false }] },
};

const STORES = [...DEFAULT_STORES];

function ctx(over: Partial<BuildContext> = {}): BuildContext {
  return {
    recipes: (id) => RECIPES[id],
    ingredients: (id) => ING[id],
    supply: new Map(),
    incoming: new Map(),
    mappings: new Map(),
    rules: [],
    stores: STORES,
    defaultStoreId: "pc-express",
    prices: {
      estimates: {
        tomato: { priceCents: 299, packAmount: 796, packMeasure: "weight" },
        chicken: { priceCents: 1499, packAmount: 1000, packMeasure: "weight" },
        milk: { priceCents: 699, packAmount: 4000, packMeasure: "volume" },
      },
    },
    ...over,
  };
}

const plan = (id: string, recipeId: string, servings = 4, status = "planned"): PlanItemInput => ({ id, status, servings, recipes: [{ recipeId, servingsMultiplier: 1 }] });

describe("needs", () => {
  it("scales by servings × multiplier, skips free-use, optional, vague, and non-planned items", () => {
    const n = needsFor([plan("a", "pasta", 8), plan("b", "curry", 4), plan("c", "curry", 4, "cooked"), { id: "d", status: "planned", servings: 2, recipes: [{ recipeId: "curry", servingsMultiplier: 0.5 }] }], ctx());
    expect(Object.fromEntries(n)).toEqual({ tomato: 800 + 400 + 100, spinach: 280, chicken: 600 + 150 });
  });
});

describe("usesFor", () => {
  it("lists each planned recipe and side that uses an ingredient, scaled; cooked meals left out; free-use and optional kept", async () => {
    const { usesFor } = await import("./grocery");
    const c = ctx();
    const recipes = (id: string) =>
      id === "salad" ? { servings: 2, ingredients: [{ ingredientId: "tomato", canonicalAmount: 100, optional: true }, { ingredientId: "tomato", canonicalAmount: 0, optional: true }] } : c.recipes(id);
    const u = usesFor(
      [plan("a", "pasta", 8), plan("b", "curry", 4), plan("c", "curry", 4, "cooked"), { id: "d", status: "planned", servings: 4, recipes: [{ recipeId: "salad", servingsMultiplier: 1 }], sides: [{ ingredientId: "tomato", portion: 50 }] }],
      { recipes },
    );
    expect(u.get("tomato")).toEqual([
      { planItemId: "a", recipeId: "pasta", amount: 800, optional: false },
      { planItemId: "b", recipeId: "curry", amount: 400, optional: false },
      { planItemId: "d", recipeId: "salad", amount: 200, optional: true },
      { planItemId: "d", amount: 200, optional: false },
    ]);
    expect(u.get("chicken")).toEqual([{ planItemId: "b", recipeId: "curry", amount: 600, optional: false }]);
    // The non-optional uses add up to what the builder needs.
    const needs = needsFor([plan("a", "pasta", 8), plan("b", "curry", 4)], c);
    expect(u.get("tomato")!.filter((x) => !x.optional && x.planItemId !== "d").reduce((s, x) => s + x.amount, 0)).toBe(needs.get("tomato"));
  });
});

describe("buildList", () => {
  it("rounds up to packs: mapping, then default pack, then the raw amount", () => {
    const mappings = new Map<string, MappingEntry>([["tomato", { productName: "Mutti Polpa", packAmount: 400, packMeasure: "weight", storeId: "pc-express" }]]);
    const { items } = buildList([plan("a", "pasta", 8)], ctx({ mappings }));
    expect(items.tomato).toMatchObject({ productName: "Mutti Polpa", packs: 2, packAmount: 400, amount: 800, packLabel: "400 g", need: 800 });
    expect(items.spinach).toMatchObject({ productName: "Baby spinach", packs: 1, packAmount: null, amount: 280, estPriceCents: null, priceSource: "unknown" });
    const def = buildList([plan("a", "pasta", 8)], ctx()).items.tomato!;
    expect(def).toMatchObject({ packs: 2, packAmount: 796, packLabel: "796 g", estPriceCents: 598 });
  });

  it("subtracts unexpired supply and incoming", () => {
    const c = ctx({ supply: new Map([["tomato", 500]]), incoming: new Map([["chicken", 900], ["spinach", 100]]) });
    const { items } = buildList([plan("a", "pasta", 4), plan("b", "curry", 4)], c);
    expect(items.tomato).toMatchObject({ need: 300, packs: 1 }); // 800 − 500
    expect(items.chicken).toBeUndefined(); // 600 − 900
    expect(items.spinach).toMatchObject({ need: 40 });
  });

  it("free-use ingredients never appear from planned meals (R8.14)", () => {
    expect(buildList([plan("a", "pasta")], ctx()).items.oil).toBeUndefined();
  });

  it("resolves the store: mapping beats ingredient rule beats category rule beats default", () => {
    const rules: RuleEntry[] = [
      { match: { category: "meat" }, storeId: "costco" },
      { match: { category: "pantry" }, storeId: "costco" },
      { match: { ingredientId: "spinach" }, storeId: "costco" },
    ];
    const mappings = new Map<string, MappingEntry>([["tomato", { productName: "Mutti", packAmount: 400, packMeasure: "weight", storeId: "pc-express" }]]);
    const c = ctx({ rules, mappings });
    expect(storeFor(ING.tomato!, c)).toBe("pc-express"); // mapping wins over the pantry → Costco rule
    expect(storeFor(ING.chicken!, c)).toBe("costco");
    expect(storeFor(ING.spinach!, c)).toBe("costco");
    expect(storeFor(ING.milk!, c)).toBe("pc-express");
    // A rule pointing at a deleted store falls through.
    expect(storeFor(ING.chicken!, ctx({ rules: [{ match: { category: "meat" }, storeId: "gone" }] }))).toBe("pc-express");
    expect(storeFor(ING.chicken!, ctx({ stores: [], defaultStoreId: undefined }))).toBe("unassigned");
  });

  it("prices whole packs and totals the budget's spent", () => {
    const built = buildList([plan("a", "curry", 4)], ctx());
    // tomato 400 g → 1 × 796 g at $2.99; chicken 600 g → 1 × 900 g at $14.99/kg = $13.49
    expect(built.items.tomato!.estPriceCents).toBe(299);
    expect(built.items.chicken!.estPriceCents).toBe(1349);
    expect(built.totalCents).toBe(299 + 1349);
    expect(built.unknownPrices).toBe(0);
    const b = budgetState(1000, built);
    expect(b).toMatchObject({ remainingCents: 1000 - 1648, over: true, fractionLeft: 0 });
    expect(formatCents(b.remainingCents)).toBe("−$6.48");
  });

  it("property: packs always cover the shortfall with less than one spare pack", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 20 }), fc.integer({ min: 0, max: 2000 }), fc.integer({ min: 0, max: 2000 }), (servings, supply, incoming) => {
        const c = ctx({ supply: new Map([["chicken", supply]]), incoming: new Map([["chicken", incoming]]) });
        const need = needsFor([plan("a", "curry", servings)], c).get("chicken")!;
        const line = buildList([plan("a", "curry", servings)], c).items.chicken;
        const shortfall = Math.max(0, need - supply - incoming);
        if (shortfall < 1e-6) expect(line).toBeUndefined();
        else {
          expect(line!.amount).toBeGreaterThanOrEqual(shortfall - 1e-6);
          expect(line!.amount - shortfall).toBeLessThan(900 + 1e-6);
          expect(line!.packs).toBe(Math.ceil(shortfall / 900 - 1e-9));
        }
      }),
    );
  });
});

describe("lines the list can't count (M34, R7.23)", () => {
  const TOTS: GroceryIngredient = { id: "tots", name: "tater tots", category: "frozen", freeUse: false, allowedMeasures: ["weight"], canonicalUnit: "g", defaultPackAmount: 907, defaultPackMeasure: "weight" };
  const PASTE: GroceryIngredient = { id: "paste", name: "curry paste", category: "pantry", freeUse: false, allowedMeasures: ["weight"], canonicalUnit: "g" };
  const ings: Record<string, GroceryIngredient> = { ...ING, tots: TOTS, paste: PASTE };
  const recipes: Record<string, RecipeLines> = {
    ...RECIPES,
    casserole: {
      servings: 6,
      ingredients: [
        { ingredientId: "tots", canonicalAmount: 0, optional: false, amount: 4, measure: "cup" },
        { ingredientId: "tomato", canonicalAmount: 0, optional: false, amount: 2, measure: "can" },
        { ingredientId: "chicken", canonicalAmount: 0, optional: false, amount: 0, measure: "to taste" },
        { ingredientId: "milk", canonicalAmount: 0, optional: true, amount: 1, measure: "cup" },
        { ingredientId: "oil", canonicalAmount: 0, optional: false, amount: 1, measure: "bottle" },
      ],
    },
    thai: { servings: 2, ingredients: [{ ingredientId: "paste", canonicalAmount: 0, optional: false, amount: 1, measure: "jar" }] },
    cupsOfPaste: { servings: 2, ingredients: [{ ingredientId: "paste", canonicalAmount: 50, optional: false, amount: 50, measure: "g" }] },
  };
  const c = (over: Partial<BuildContext> = {}) => ctx({ recipes: (id) => recipes[id], ingredients: (id) => ings[id], ...over });

  it("isUncounted: a required line with an amount that didn't convert; optional, vague, empty and counted lines aren't", () => {
    expect(isUncounted({ optional: false, canonicalAmount: 0, amount: 4, measure: "cup" })).toBe(true);
    expect(isUncounted({ optional: false, canonicalAmount: 0, amount: 1, measure: "bag" })).toBe(true);
    expect(isUncounted({ optional: false, canonicalAmount: 0, amount: 2, measure: "count" })).toBe(true);
    expect(isUncounted({ optional: true, canonicalAmount: 0, amount: 4, measure: "cup" })).toBe(false);
    expect(isUncounted({ optional: false, canonicalAmount: 0, amount: 1, measure: "pinch" })).toBe(false);
    expect(isUncounted({ optional: false, canonicalAmount: 0, amount: 0, measure: "count" })).toBe(false);
    expect(isUncounted({ optional: false, canonicalAmount: 120, amount: 1, measure: "cup" })).toBe(false);
    // Summary lines (no amount as written) are canonical already.
    expect(isUncounted({ optional: false, canonicalAmount: 0 })).toBe(false);
  });

  it("needs: containers × the typical pack, anything else one pack, scaled; free-use, optional and vague lines left out", () => {
    expect(Object.fromEntries(needsFor([plan("a", "casserole", 6)], c()))).toEqual({ tots: 907, tomato: 2 * 796 });
    expect(Object.fromEntries(needsFor([plan("a", "casserole", 12)], c()))).toEqual({ tots: 2 * 907, tomato: 4 * 796 });
    // No typical pack: nothing to assume, so no counted need.
    expect(needsFor([plan("a", "thai", 2)], c()).size).toBe(0);
    expect(assumedAmount({ amount: 3, measure: "can" }, ING.tomato, 0.5)).toBe(1.5 * 796);
    expect(assumedAmount({ amount: 3, measure: "cup" }, ING.spinach, 1)).toBe(0);
  });

  it("the line goes on the list, marked, priced as packs; Supply of a pack covers it", () => {
    const { items } = buildList([plan("a", "casserole", 6)], c());
    expect(items.tots).toMatchObject({ amountUnknown: true, packs: 1, amount: 907, packLabel: "907 g", source: "plan" });
    expect(items.tomato).toMatchObject({ amountUnknown: true, packs: 2, amount: 1592, estPriceCents: 598 });
    expect(items.chicken).toBeUndefined();
    expect(items.milk).toBeUndefined();
    expect(items.oil).toBeUndefined();
    expect(buildList([plan("a", "casserole", 6)], c({ supply: new Map([["tots", 907]]) })).items.tots).toBeUndefined();
    expect(buildList([plan("a", "casserole", 6)], c({ supply: new Map([["tots", 400]]) })).items.tots).toMatchObject({ need: 507, packs: 1 });
  });

  it("no typical pack: wanted as one of unknown amount and price, unless Supply or an order has some beyond what is counted", () => {
    const line = buildList([plan("a", "thai", 2)], c()).items.paste!;
    expect(line).toMatchObject({ amountUnknown: true, packs: 1, amount: 0, packAmount: null, estPriceCents: null, priceSource: "unknown" });
    expect(copyLine(line)).toBe("- Curry paste × 1");
    expect(buildList([plan("a", "thai", 2)], c({ supply: new Map([["paste", 30]]) })).items.paste).toBeUndefined();
    // With a counted need too: covered only beyond it.
    expect(buildList([plan("a", "thai", 2), plan("b", "cupsOfPaste", 2)], c({ supply: new Map([["paste", 50]]) })).items.paste).toMatchObject({ amountUnknown: true, packs: 1, amount: 0 });
    // Ordered, it counts as "some" incoming, so the draft doesn't list it again.
    const incoming = incomingFrom([{ status: "ordered", items: { paste: line } }]);
    expect(incoming.get("paste")).toBeGreaterThan(0);
    expect(buildList([plan("a", "thai", 2)], c({ incoming })).items.paste).toBeUndefined();
    // A brand mapping gives it a pack to buy and price.
    const mappings = new Map<string, MappingEntry>([["paste", { productName: "Mae Ploy", packAmount: 400, packMeasure: "weight", storeId: "pc-express" }]]);
    expect(buildList([plan("a", "thai", 2)], c({ mappings })).items.paste).toMatchObject({ amountUnknown: true, packs: 1, amount: 400, productName: "Mae Ploy" });
  });

  it("item costs still sum to the total; addedCost counts the assumed packs", () => {
    const items = [plan("a", "casserole", 6), plan("b", "thai", 2), plan("c", "curry", 2)];
    const costs = itemCosts(items, c());
    expect([...costs.values()].reduce((a, x) => a + x.cents, 0)).toBe(buildList(items, c()).totalCents);
    expect(costs.get("b")).toEqual({ cents: 0, unknown: 1 });
    expect(addedCost([], plan("x", "casserole", 6), c()).cents).toBe(598 + (buildList([plan("a", "casserole", 6)], c()).items.tots!.estPriceCents ?? 0));
  });
});

describe("marginal costs", () => {
  it("the first recipe that needs a pack pays for it; costs sum to the total", () => {
    const items = [plan("a", "curry", 2), plan("b", "pasta", 4)];
    const costs = itemCosts(items, ctx());
    // curry@2: tomato 200 (one can), chicken 300 (one pack). pasta@4: tomato 400 → total 600, still one can → free.
    expect(costs.get("a")!.cents).toBe(299 + 1349);
    expect(costs.get("b")).toEqual({ cents: 0, unknown: 1 }); // spinach has no price
    expect([...costs.values()].reduce((a, c) => a + c.cents, 0)).toBe(buildList(items, ctx()).totalCents);
    expect(addedCost([plan("a", "curry", 2)], plan("x", "curry", 10), ctx()).cents).toBeGreaterThan(0);
  });

  it("incoming ingredients cost nothing extra (R6.3)", () => {
    const incoming = incomingFrom([
      { status: "ordered", items: { chicken: { ingredientId: "chicken", amount: 900 }, m: { amount: 0 } } },
      { status: "draft", items: { tomato: { ingredientId: "tomato", amount: 796 } } },
    ]);
    expect(Object.fromEntries(incoming)).toEqual({ chicken: 900 });
    expect(buildList([plan("a", "curry", 4)], ctx({ incoming })).totalCents).toBe(299);
  });
});

describe("orderableLines (M23: marking a store ordered in a transaction)", () => {
  it("orders only the shown lines the stored draft still holds, with the stored ticks", () => {
    const c = ctx();
    const gen = buildList([plan("a", "curry", 4)], c).items;
    const stored = { ...gen, tomato: { ...gen.tomato!, checked: true, checkedBy: "u2" } };
    const out = orderableLines(stored, gen);
    expect(Object.keys(out).sort()).toEqual(Object.keys(gen).sort());
    expect(out.tomato).toMatchObject({ checked: true, checkedBy: "u2" });
  });

  it("a line another member already ordered (gone from the draft) or took off isn't ordered again", () => {
    const c = ctx();
    const gen = buildList([plan("a", "curry", 4)], c).items;
    const { tomato, ...rest } = gen;
    expect(Object.keys(orderableLines(rest, gen))).not.toContain("tomato");
    expect(tomato).toBeDefined();
    const removed = { ...gen, chicken: { ...gen.chicken!, removed: true } };
    expect(Object.keys(orderableLines(removed, gen))).not.toContain("chicken");
    expect(orderableLines(undefined, gen)).toEqual({});
    expect(orderableLines({}, gen)).toEqual({});
  });

  it("an unticked stored line drops a stale checkedBy from the shown copy", () => {
    const c = ctx();
    const gen = buildList([plan("a", "curry", 4)], c).items;
    const shown = { ...gen, tomato: { ...gen.tomato!, checked: true, checkedBy: "u1" } };
    expect(orderableLines(gen, shown).tomato).toMatchObject({ checked: false });
    expect(orderableLines(gen, shown).tomato!.checkedBy).toBeUndefined();
  });
});

describe("draft regeneration", () => {
  it("keeps manual lines and ticks; updates changed lines; removes lines no longer needed", () => {
    const c = ctx();
    const gen1 = buildList([plan("a", "curry", 4)], c).items;
    const manual = manualItem({ freeText: "bananas", packs: 2 }, c);
    const stored = { ...gen1, manual_x: manual, tomato: { ...gen1.tomato!, checked: true, checkedBy: "u2" } };
    // Unchanged plan: nothing to write.
    expect(mergeDraft(stored, gen1)).toEqual({ set: {}, remove: [] });
    const gen2 = buildList([plan("a", "curry", 6)], c).items; // more chicken and tomato needed, same packs
    const { set, remove } = mergeDraft(stored, gen2);
    expect(Object.keys(set).sort()).toEqual(["chicken", "tomato"]);
    expect(set.tomato).toMatchObject({ checked: true, checkedBy: "u2", packs: 1, need: 600 });
    expect(remove).toEqual([]);
    const { set: set3, remove: remove3 } = mergeDraft(stored, {});
    expect(set3).toEqual({});
    expect(remove3.sort()).toEqual(["chicken", "tomato"]);
    // A changed tomato line keeps its tick.
    const gen4 = buildList([plan("a", "curry", 20)], c).items;
    expect(mergeDraft(stored, gen4).set.tomato).toMatchObject({ checked: true, checkedBy: "u2", packs: 3 }); // 2000 g in 796 g cans
  });

  it("an un-removed line (Undo writes removed: false) keeps its state and isn't rewritten (M21)", () => {
    const c = ctx();
    const gen = buildList([plan("a", "curry", 4)], c).items;
    const stored = { ...gen, tomato: { ...gen.tomato!, removed: false } };
    expect(mergeDraft(stored, gen)).toEqual({ set: {}, remove: [] });
    expect(mergeDraft(stored, gen, { restore: true })).toEqual({ set: {}, remove: [] });
    const gen2 = buildList([plan("a", "curry", 20)], c).items;
    expect(mergeDraft(stored, gen2).set.tomato).toMatchObject({ removed: false, packs: 3 });
    expect(isRemoved(mergeDraft(stored, gen2).set.tomato!)).toBe(false);
  });

  it("removed lines (M17, R7.13) stay removed through regeneration; restore puts them back", () => {
    const c = ctx();
    const built = buildList([plan("a", "curry", 4)], c);
    const gen = built.items;
    const stored = { ...gen, tomato: { ...gen.tomato!, removed: true } };
    // Regenerating keeps the flag: nothing to write.
    expect(mergeDraft(stored, gen)).toEqual({ set: {}, remove: [] });
    // A changed line keeps the flag too.
    const gen2 = buildList([plan("a", "curry", 20)], c).items;
    expect(mergeDraft(stored, gen2).set.tomato).toMatchObject({ removed: true, packs: 3 });
    // Restore (the Regenerate button): the line comes back without the flag.
    const restored = mergeDraft(stored, gen, { restore: true });
    expect(Object.keys(restored.set)).toEqual(["tomato"]);
    expect(restored.set.tomato!.removed).toBeUndefined();
    expect(isRemoved(restored.set.tomato!)).toBe(false);
    // A generated line never brings a removed flag of its own.
    expect(mergeDraft({}, { tomato: { ...gen.tomato!, removed: true } }).set.tomato!.removed).toBeUndefined();
    // Removed lines leave the totals (budget meter, R6.3).
    const ids = removedLineIds(stored);
    expect([...ids]).toEqual(["tomato"]);
    const left = withoutRemoved(built, ids);
    expect(left.items.tomato).toBeUndefined();
    expect(left.totalCents).toBe(built.totalCents - (gen.tomato!.estPriceCents ?? 0));
    expect(Object.values(left.sources).reduce((a, b) => a + b, 0)).toBe(Object.keys(left.items).length);
    expect(withoutRemoved(built, new Set())).toBe(built);
  });

  it("manual lines: ingredients in packs, free text as is", () => {
    const c = ctx();
    expect(manualItem({ ingredientId: "milk", packs: 1 }, c)).toMatchObject({ productName: "Milk", packs: 1, packLabel: "4 L", amount: 4120, estPriceCents: 699, source: "manual" });
    expect(manualItem({ freeText: " bananas ", packs: 0 }, c)).toMatchObject({ productName: "Bananas", freeText: "bananas", packs: 1, storeId: "pc-express", estPriceCents: null });
  });
});

describe("copy text (R7.5)", () => {
  it("only the PC Express section, LLM-friendly", () => {
    const c = ctx({ rules: [{ match: { category: "meat" }, storeId: "costco" }], mappings: new Map([["tomato", { productName: "Mutti Polpa chopped tomatoes", packAmount: 400, packMeasure: "weight", storeId: "pc-express" }]]) });
    const items = { ...buildList([plan("a", "pasta", 8), plan("b", "curry", 4)], c).items, manual_1: manualItem({ freeText: "bananas", packs: 1 }, c) };
    expect(copyText(items, STORES)).toBe(
      [
        "Please add these to my PC Express cart:",
        "- Baby spinach, 280 g",
        "- Mutti Polpa chopped tomatoes, 400 g × 3",
        "- Bananas × 1",
        "Substitutions: closest equivalent size; skip if unavailable.",
      ].join("\n"),
    );
    const withStore = copyText(items, STORES, { store: pcxStoreForCopy(DEFAULT_PCX_STORE_ID, undefined), instructions: "  Default to No Name or President's Choice brands if not specified.  " }).split("\n");
    expect(withStore[0]).toBe("Please add these to my PC Express cart at the Loblaws Greenbank Road (Ottawa) store (use this store; don't ask me to pick one):");
    expect(withStore.at(-1)).toBe("Default to No Name or President's Choice brands if not specified.");
    expect(copyText(items, STORES, { store: " ", instructions: " " }).split("\n")).toHaveLength(5);
    expect(pcxStoreForCopy("1009", "Loblaws Rideau Centre")).toBe("Loblaws Rideau Centre");
    expect(pcxStoreForCopy("1009", undefined)).toBeNull();
    const groups = groupByStore(items, STORES);
    expect(groups.map((g) => g.store.id)).toEqual(["pc-express", "costco"]);
    expect(groups[1]!.items.map(([id]) => id)).toEqual(["chicken"]);
  });
  it("pack labels", () => {
    expect(packLabel(400, "weight")).toBe("400 g");
    expect(packLabel(2000, "weight")).toBe("2 kg");
    expect(packLabel(4000, "volume")).toBe("4 L");
    expect(packLabel(946, "volume")).toBe("946 ml");
    expect(packLabel(12, "count")).toBe("12 ct");
  });
});

describe("prices", () => {
  it("estimate → cents per canonical unit; live only for mapped products when fresh", () => {
    const est = { milk: { priceCents: 700, packAmount: 4000, packMeasure: "volume" as const } };
    expect(resolvePrice(ING.milk!, undefined, undefined, est).centsPerUnit).toBeCloseTo(700 / 4120);
    expect(resolvePrice(ING.spinach!, undefined, undefined, est)).toEqual({ centsPerUnit: null, source: "unknown" });
    const now = 1_000_000_000_000;
    const live = { priceCents: 500, packAmount: 2000, packMeasure: "volume" as const, fetchedAtMs: now - 86_400_000 };
    expect(resolvePrice(ING.milk!, { productCode: "x" }, live, est, now).source).toBe("live");
    expect(resolvePrice(ING.milk!, { productCode: "x" }, { ...live, fetchedAtMs: now - 15 * 86_400_000 }, est, now).source).toBe("estimate");
    expect(resolvePrice(ING.milk!, {}, live, est, now).source).toBe("estimate");
  });
  it("cost per serving", () => {
    expect(costPerServing({ a: 100, b: 50 }, (id) => (id === "a" ? 1.5 : 2))).toBe(250);
    expect(costPerServing({ a: 100, c: 1 }, (id) => (id === "a" ? 1 : null))).toBeNull();
  });
});

describe("marginalCostFn", () => {
  it("matches addedCost for single recipes and for sets sharing a pack", async () => {
    const { marginalCostFn, addedCost, needsFor, costOfNeeds } = await import("./grocery");
    const c = ctx({ supply: new Map([["tomato", 300]]) });
    for (const planned of [[], [plan("p1", "pasta")], [plan("p1", "curry", 6)]]) {
      const fn = marginalCostFn(planned, c);
      for (const rid of Object.keys(RECIPES)) {
        const cand = plan("c", rid, 3);
        expect(fn(needsFor([cand], c)).cents).toBe(addedCost(planned, cand, c).cents);
      }
      const both = [plan("a", "pasta"), plan("b", "curry")];
      const added = costOfNeeds(needsFor([...planned, ...both], c), c).cents - costOfNeeds(needsFor(planned, c), c).cents;
      expect(fn(needsFor(both, c)).cents).toBe(added);
    }
  });
});

describe("marginalCostFn fast path (M21)", () => {
  it("property: equals the line-building path (lineFor per ingredient) for any plan, supply, incoming and extra", async () => {
    const { marginalCostFn, lineFor, needsFor, linePricing, lineCents } = await import("./grocery");
    const ids = Object.keys(ING);
    const amounts = fc.dictionary(fc.constantFrom(...ids), fc.double({ min: 0, max: 5000, noNaN: true }));
    const mapping: MappingEntry = { productName: "Tomatoes", packAmount: 540, packMeasure: "weight", storeId: "pc-express" };
    fc.assert(
      fc.property(amounts, amounts, amounts, fc.boolean(), fc.array(fc.tuple(fc.constantFrom("pasta", "curry"), fc.integer({ min: 1, max: 12 })), { maxLength: 4 }), (supply, incoming, extra, mapped, items) => {
        const c = ctx({ supply: new Map(Object.entries(supply)), incoming: new Map(Object.entries(incoming)), mappings: mapped ? new Map([["tomato", mapping]]) : new Map() });
        const planned = items.map(([r, n], k) => plan(`p${k}`, r, n));
        const base = needsFor(planned, c);
        // The pre-M21 implementation: a full line per evaluation.
        const slow = (add: ReadonlyMap<string, number>) => {
          let cents = 0;
          let unknown = 0;
          const cost = (id: string, need: number) => {
            const l = need > 0 ? lineFor(id, need, c) : null;
            return l ? l.estPriceCents : 0;
          };
          for (const [id, a] of add) {
            if (!(a > 0)) continue;
            const before = cost(id, base.get(id) ?? 0);
            const after = cost(id, (base.get(id) ?? 0) + a);
            if (after === null || before === null) {
              if (after === null && before !== null) unknown++;
              continue;
            }
            cents += after - before;
          }
          return { cents, unknown };
        };
        const extraMap = new Map(Object.entries(extra));
        expect(marginalCostFn(planned, c)(extraMap)).toEqual(slow(extraMap));
        for (const id of ids) for (const need of [0, 1, 400, 796, 2000]) {
          const l = lineFor(id, need, c);
          expect(lineCents(linePricing(id, c), need)).toBe(l ? l.estPriceCents : 0);
        }
      }),
      { numRuns: 300 },
    );
  });
});

describe("sides (R5.10, R7.11)", () => {
  const SIDE_ING: Record<string, GroceryIngredient> = {
    ...ING,
    fries: { id: "fries", name: "frozen french fries", category: "frozen", freeUse: false, allowedMeasures: ["weight"], canonicalUnit: "g", defaultPackAmount: 1000, defaultPackMeasure: "weight" },
    bun: { id: "bun", name: "hamburger bun", category: "bakery", freeUse: false, allowedMeasures: ["count", "weight"], canonicalUnit: "count", unitWeightG: 55, defaultPackAmount: 8, defaultPackMeasure: "count" },
  };
  const sctx = (over: Partial<BuildContext> = {}) =>
    ctx({
      ingredients: (id) => SIDE_ING[id],
      prices: { estimates: { ...ctx().prices.estimates, fries: { priceCents: 499, packAmount: 1000, packMeasure: "weight" } } },
      ...over,
    });
  const withSides = (id: string, servings: number, sides: PlanItemInput["sides"], status = "planned"): PlanItemInput => ({ ...plan(id, "curry", servings, status), sides });

  it("adds portion × servings per side, skips free-use sides and non-positive portions", () => {
    const n = needsFor([withSides("a", 4, [{ ingredientId: "fries", portion: 150 }, { ingredientId: "oil", portion: 10 }, { ingredientId: "bun", portion: 0 }]), withSides("b", 2, [{ ingredientId: "bun", portion: 1 }])], sctx());
    expect(n.get("fries")).toBe(600);
    expect(n.get("bun")).toBe(2);
    expect(n.has("oil")).toBe(false);
  });

  it("ignores sides of cooked items and sums a side that's also a recipe ingredient", () => {
    const n = needsFor([withSides("a", 4, [{ ingredientId: "fries", portion: 150 }], "cooked"), withSides("b", 2, [{ ingredientId: "chicken", portion: 100 }])], sctx());
    expect(n.has("fries")).toBe(false);
    expect(n.get("chicken")).toBe(300 + 200);
  });

  it("rounds sides up to packs and prices them; supply and incoming subtract", () => {
    const item = withSides("a", 4, [{ ingredientId: "fries", portion: 150 }]);
    expect(buildList([item], sctx()).items.fries).toMatchObject({ packs: 1, amount: 1000, need: 600, packLabel: "1 kg", estPriceCents: 499 });
    expect(buildList([withSides("a", 8, [{ ingredientId: "fries", portion: 150 }])], sctx()).items.fries).toMatchObject({ packs: 2 });
    expect(buildList([item], sctx({ supply: new Map([["fries", 2000]]) })).items.fries).toBeUndefined();
    expect(buildList([item], sctx({ incoming: new Map([["fries", 500]]) })).items.fries).toMatchObject({ need: 100, packs: 1 });
  });

  it("addedCost includes a candidate's sides", () => {
    const base = addedCost([], withSides("n", 4, []), sctx());
    const withFries = addedCost([], withSides("n", 4, [{ ingredientId: "fries", portion: 150 }]), sctx());
    expect(withFries.cents - base.cents).toBe(499);
  });

  it("property: needs with sides = needs without + Σ portion × servings; item costs still sum to the total", () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ servings: fc.integer({ min: 1, max: 12 }), fries: fc.integer({ min: 0, max: 400 }), bun: fc.integer({ min: 0, max: 3 }) }), { minLength: 1, maxLength: 5 }),
        (rows) => {
          const items = rows.map((r, i) => withSides(`i${i}`, r.servings, [{ ingredientId: "fries", portion: r.fries }, { ingredientId: "bun", portion: r.bun }]));
          const without = needsFor(items.map((i) => ({ ...i, sides: undefined })), sctx());
          const withS = needsFor(items, sctx());
          const fries = rows.reduce((a, r) => a + r.fries * r.servings, 0);
          const buns = rows.reduce((a, r) => a + r.bun * r.servings, 0);
          expect(withS.get("fries") ?? 0).toBeCloseTo((without.get("fries") ?? 0) + fries, 6);
          expect(withS.get("bun") ?? 0).toBeCloseTo((without.get("bun") ?? 0) + buns, 6);
          const total = buildList(items, sctx()).totalCents;
          const sum = [...itemCosts(items, sctx()).values()].reduce((a, c) => a + c.cents, 0);
          expect(sum).toBe(total);
        },
      ),
    );
  });
});

describe("staples on the list (M10, R7.12)", () => {
  const DAY = 86_400_000;
  const NOW = Date.UTC(2026, 9, 13);
  const SING: Record<string, StapleIngredient> = {
    ...ING,
    oil: { ...ING.oil!, isStaple: true, defaultCadenceDays: 60 },
    milk: { ...ING.milk!, isStaple: true, defaultCadenceDays: 7 },
    salt: { id: "salt", name: "salt", category: "spices", freeUse: true, isStaple: true, defaultCadenceDays: 180, allowedMeasures: ["weight"], canonicalUnit: "g" },
    eggs: { id: "eggs", name: "eggs", category: "dairy", freeUse: false, isStaple: true, defaultCadenceDays: 14, allowedMeasures: ["count"], canonicalUnit: "count", defaultPackAmount: 12, defaultPackMeasure: "count" },
  };
  const sctx = (over: Partial<BuildContext> = {}) => ({ ...ctx(over), ingredients: (id: string) => SING[id] });
  const bought = (daysAgo: number, count = 1) => ({ avgIntervalDays: null, lastPurchasedAtMs: NOW - daysAgo * DAY, purchaseCount: count });

  it("adds a free-use ingredient a planned meal uses when the household has never bought it", () => {
    const lines = stapleLines({ items: [plan("a", "pasta")], cadence: [], onList: new Set(), nowMs: NOW }, sctx());
    expect(Object.keys(lines)).toEqual(["staple_oil"]);
    expect(lines.staple_oil).toMatchObject({ ingredientId: "oil", source: "staple", stapleReason: "plan", packs: 1, storeId: "pc-express", amount: 920 });
    // Bought last week (interval 60 days): it isn't due, so not added.
    expect(stapleLines({ items: [plan("a", "pasta")], cadence: [{ ingredientId: "oil", c: bought(7) }], onList: new Set(), nowMs: NOW }, sctx())).toEqual({});
  });

  it("adds staples due by the cadence (85 % of the interval), most overdue first; respects a snooze", () => {
    const cadence = [
      { ingredientId: "milk", c: bought(6) }, // 6/7 = 0.86 → due
      { ingredientId: "oil", c: bought(59) }, // 0.98 → due, more overdue
      { ingredientId: "salt", c: bought(10) }, // not due
    ];
    const due = dueStaples({ items: [], cadence, onList: new Set(), nowMs: NOW }, sctx());
    expect(due).toEqual([
      { ingredientId: "oil", reason: "cadence" },
      { ingredientId: "milk", reason: "cadence" },
    ]);
    const snoozed = [{ ingredientId: "milk", c: { ...bought(6), snoozedUntilMs: NOW + DAY } }];
    expect(dueStaples({ items: [], cadence: snoozed, onList: new Set(), nowMs: NOW }, sctx())).toEqual([]);
  });

  it("adds a tracked staple bought before that Supply has none of", () => {
    const cadence = [{ ingredientId: "eggs", c: bought(2) }];
    expect(dueStaples({ items: [], cadence, onList: new Set(), nowMs: NOW }, sctx())).toEqual([{ ingredientId: "eggs", reason: "out" }]);
    expect(dueStaples({ items: [], cadence, onList: new Set(), nowMs: NOW }, sctx({ supply: new Map([["eggs", 6]]) }))).toEqual([]);
  });

  it("never adds what's already on a list, or what was removed until later; non-staples never", () => {
    const cadence = [{ ingredientId: "milk", c: bought(8) }, { ingredientId: "tomato", c: bought(30) }];
    expect(dueStaples({ items: [], cadence, onList: new Set(["milk"]), nowMs: NOW }, sctx())).toEqual([]);
    expect(dueStaples({ items: [], cadence, onList: new Set(), dismissed: { milk: NOW + DAY }, nowMs: NOW }, sctx())).toEqual([]);
    expect(dueStaples({ items: [], cadence, onList: new Set(), dismissed: { milk: NOW - DAY }, nowMs: NOW }, sctx())).toEqual([{ ingredientId: "milk", reason: "cadence" }]);
  });

  it("water (free-use, not a staple) is never added", () => {
    const water = { id: "water", name: "water", category: "beverages", freeUse: true, isStaple: false, allowedMeasures: ["volume" as const], canonicalUnit: "g" as const, densityGPerMl: 1 };
    const R2 = { ...RECIPES, soup: { servings: 2, ingredients: [{ ingredientId: "water", canonicalAmount: 500, optional: false }] } };
    expect(dueStaples({ items: [plan("a", "soup")], cadence: [], onList: new Set(), nowMs: NOW }, { ...sctx(), recipes: (id: string) => R2[id as keyof typeof R2], ingredients: (id: string) => (id === "water" ? water : SING[id]) })).toEqual([]);
  });

  it("is not in the budget: buildList stays plan lines only", () => {
    expect(Object.keys(buildList([plan("a", "pasta")], ctx()).items)).not.toContain("oil");
  });

  it("a removed staple stays off for its interval and at least to the end of the period", () => {
    expect(stapleDismissUntil({ defaultCadenceDays: 4 }, null, NOW, NOW + 6 * DAY)).toBe(NOW + 6 * DAY);
    expect(stapleDismissUntil({ defaultCadenceDays: 60 }, null, NOW, NOW + 6 * DAY)).toBe(NOW + 60 * DAY);
  });

  it("M27 (R7.19): an on-sale staple due within two periods is pulled forward while the budget has room", () => {
    const cadence = [{ ingredientId: "milk", c: { ...bought(2, 3), avgIntervalDays: 10 } }]; // due at 8.5 days: not yet
    const sale = (headroomCents: number) => ({ deals: new Set(["milk"]), periodDays: 7, headroomCents });
    const supply = new Map([["milk", 1000]]);
    expect(dueStaples({ items: [], cadence, onList: new Set(), nowMs: NOW }, sctx({ supply }))).toEqual([]);
    const lines = stapleLines({ items: [], cadence, onList: new Set(), nowMs: NOW, sale: sale(5000) }, sctx({ supply }));
    expect(lines.staple_milk).toMatchObject({ stapleReason: "sale", packs: 1, estPriceCents: 699 });
    // No room in the budget, or not on sale: stays off.
    expect(stapleLines({ items: [], cadence, onList: new Set(), nowMs: NOW, sale: sale(500) }, sctx({ supply }))).toEqual({});
    expect(stapleLines({ items: [], cadence, onList: new Set(), nowMs: NOW, sale: { ...sale(5000), deals: new Set<string>() } }, sctx({ supply }))).toEqual({});
    // Due later than two periods (a 60-day interval bought yesterday): not pulled forward.
    const far = [{ ingredientId: "milk", c: { ...bought(1, 3), avgIntervalDays: 60 } }];
    expect(stapleLines({ items: [], cadence: far, onList: new Set(), nowMs: NOW, sale: sale(5000) }, sctx({ supply }))).toEqual({});
    // Headroom is shared: the second pulled staple must fit what the first left.
    const two = [...cadence, { ingredientId: "oil", c: { ...bought(2, 3), avgIntervalDays: 10 } }];
    const both = stapleLines({ items: [], cadence: two, onList: new Set(), nowMs: NOW, sale: { deals: new Set(["milk", "oil"]), periodDays: 7, headroomCents: 800 } }, sctx({ supply, prices: { estimates: { ...ctx().prices.estimates, oil: { priceCents: 500, packAmount: 1000, packMeasure: "volume" } } } }));
    expect(Object.keys(both)).toHaveLength(1);
  });

  it("regeneration manages staple lines like plan lines (ticks kept, stale ones removed)", () => {
    const line = stapleLines({ items: [plan("a", "pasta")], cadence: [], onList: new Set(), nowMs: NOW }, sctx()).staple_oil!;
    const existing = { staple_oil: { ...line, checked: true }, staple_salt: { ...line, ingredientId: "salt" }, manual_x: { ...line, source: "manual" as const } };
    const { set, remove } = mergeDraft(existing, { staple_oil: line });
    expect(set).toEqual({});
    expect(remove).toEqual(["staple_salt"]);
  });

  it("groups staples after plan lines and before manual ones", () => {
    const items = { m: { ...manualItem({ freeText: "napkins", packs: 1 }, ctx()) }, s: { ...manualItem({ ingredientId: "oil", packs: 1 }, ctx()), source: "staple" as const }, p: buildList([plan("a", "curry")], ctx()).items.tomato! };
    expect(groupByStore(items, STORES)[0]!.items.map(([k]) => k)).toEqual(["p", "s", "m"]);
  });
});

describe("deal prices reach the budget and the optimiser (M27, R6.21)", () => {
  it("a mapped product's live sale price is what the list, the meter and the marginal cost (optimiser) use", async () => {
    const { marginalCostFn, needsFor } = await import("./grocery");
    const NOW = Date.UTC(2026, 10, 9);
    const mappings = new Map<string, MappingEntry>([["chicken", { productName: "PC chicken thighs", productCode: "C1", packAmount: 900, packMeasure: "weight", storeId: "pc-express" }]]);
    const sale = { priceCents: 999, packAmount: 900, packMeasure: "weight" as const, fetchedAtMs: NOW };
    const c = ctx({ mappings, prices: { ...ctx().prices, live: () => sale, nowMs: NOW } });
    const built = buildList([plan("a", "curry", 2)], c);
    expect(built.items.chicken).toMatchObject({ estPriceCents: 999, priceSource: "live" });
    expect(budgetState(5000, built).spentCents).toBe(built.totalCents);
    expect(built.totalCents).toBe(999 + 299);
    // The optimiser's set cost is marginalCostFn: the same sale price.
    expect(marginalCostFn([], c)(needsFor([plan("a", "curry", 2)], c)).cents).toBe(999 + 299);
  });
});
