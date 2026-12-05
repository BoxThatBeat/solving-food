// Command handlers on the emulators (Planning/M3 "Tests → Functions"): every handler's happy path through the real
// onDocumentCreated trigger, idempotent repeats, failed validation → `failed` with an error and a banner, and the net
// effect of finishCooking + submitReview equals the confirmed amounts.
import { beforeAll, describe, expect, it } from "vitest";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { clearFirestore, db, poll } from "./helpers";
import { addLocalDays } from "@solving-food/core";
import { applyCommand } from "../src/commands";

const HID = "hh-cmd";
const UID = "cook-1";
const UID2 = "cook-2";
const DAY = 86_400_000;

const ING = {
  rice: { name: "rice", aliases: [], category: "grains", defaultLocation: "pantry", allowedMeasures: ["weight"], canonicalUnit: "g", shelfLifeDays: { pantry: 365 }, freezable: false, isStaple: true, freeUse: false, needsReview: false },
  chicken: { name: "chicken thigh", aliases: [], category: "meat", defaultLocation: "fridge", allowedMeasures: ["weight"], canonicalUnit: "g", shelfLifeDays: { fridge: 2, freezer: 180 }, freezable: true, isStaple: false, freeUse: false, needsReview: false },
  spinach: { name: "baby spinach", aliases: [], category: "produce", defaultLocation: "fridge", allowedMeasures: ["weight"], canonicalUnit: "g", shelfLifeDays: { fridge: 5 }, freezable: false, isStaple: false, freeUse: false, needsReview: false },
  fries: { name: "frozen french fries", aliases: ["fries"], category: "frozen", defaultLocation: "freezer", allowedMeasures: ["weight"], canonicalUnit: "g", shelfLifeDays: { freezer: 365 }, defaultPackAmount: 1000, defaultPackMeasure: "weight", freezable: true, isStaple: false, freeUse: false, needsReview: false, side: { portion: 150 } },
  garlic: { name: "garlic", aliases: [], category: "produce", defaultLocation: "pantry", allowedMeasures: ["weight", "count"], canonicalUnit: "g", unitWeightG: 5, shelfLifeDays: { pantry: 60 }, freezable: false, isStaple: false, freeUse: false, needsReview: false },
  "garlic-powder": { name: "garlic powder", aliases: [], category: "spices", defaultLocation: "pantry", allowedMeasures: ["weight", "volume"], canonicalUnit: "g", densityGPerMl: 0.63, shelfLifeDays: { pantry: 730 }, freezable: false, isStaple: false, freeUse: false, needsReview: false },
  oil: { name: "olive oil", aliases: [], category: "pantry", defaultLocation: "pantry", allowedMeasures: ["volume"], canonicalUnit: "g", densityGPerMl: 0.91, shelfLifeDays: {}, freezable: false, isStaple: true, freeUse: true, needsReview: false },
};

function recipe(title: string, lines: Array<[string, number]>, extra: Record<string, unknown> = {}) {
  return {
    title,
    slug: title.toLowerCase().replace(/\s+/g, "-"),
    servings: 4,
    prepMin: 10,
    cookMin: 20,
    cuisine: "other",
    mainProtein: "chicken",
    tags: ["dinner"],
    tools: [],
    ingredients: lines.map(([ingredientId, canonicalAmount], i) => ({ id: `l${i}`, ingredientId, amount: canonicalAmount, measure: "g", canonicalAmount, displayText: ingredientId, optional: false })),
    steps: [{ text: "Cook.", ingredientRefs: [] }],
    prepTasks: [],
    defaultLeftoverPortions: 0,
    fingerprint: title,
    ingredientIds: lines.map(([id]) => id),
    imagePaths: [],
    status: "active",
    createdBy: "x",
    updatedBy: "x",
    version: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  };
}

let n = 0;
async function command(type: string, payload: Record<string, unknown>, uid = UID): Promise<{ id: string; status: string; error?: string; result?: string }> {
  const id = `c${++n}-${Date.now()}`;
  await db.doc(`households/${HID}/commands/${id}`).set({ type, payload, uid, createdAt: FieldValue.serverTimestamp(), status: "pending" });
  const done = await poll(
    async () => {
      const d = (await db.doc(`households/${HID}/commands/${id}`).get()).data();
      return d && d.status !== "pending" ? d : null;
    },
    30_000,
    `command ${type}`,
  );
  return { id, status: done.status, error: done.error, result: done.result };
}

const supply = async (id: string) => (await db.doc(`households/${HID}/supply/${id}`).get()).data();
const txSum = async (id: string) => (await db.collection(`households/${HID}/supply/${id}/transactions`).get()).docs.reduce((s, d) => s + (d.data().delta as number), 0);

describe("supply commands", () => {
  beforeAll(async () => {
    await clearFirestore();
    const b = db.batch();
    for (const [id, d] of Object.entries(ING)) b.set(db.doc(`ingredients/${id}`), d);
    b.set(db.doc(`households/${HID}`), { name: "Cmd", createdBy: UID, timezone: "America/Toronto", currentPeriodId: "2026-10-05", periodDays: 7, budgetCents: 0, currency: "CAD", defaultServings: 4, plannedMealTypes: ["breakfast", "lunch", "dinner"], pcxStoreId: "x", settings: {} });
    b.set(db.doc("recipes/r-chicken"), recipe("Chicken spinach", [["chicken", 600], ["spinach", 140], ["oil", 27]], { defaultLeftoverPortions: 2, leftoverMealType: "lunch" }));
    b.set(db.doc("recipes/r-rice"), recipe("Plain rice", [["rice", 400]]));
    b.set(db.doc("recipes/r-garlic"), recipe("Garlic rice", [["rice", 200], ["garlic", 10]]));
    await b.commit();
  });

  it("addSupply adds a lot with an estimated expiry; free-use only records the date", async () => {
    const r = await command("addSupply", { ingredientId: "rice", amount: 1000, location: "pantry", entered: "1 kg" });
    expect(r.status).toBe("applied");
    const s = (await supply("rice"))!;
    expect(s.canonicalAmount).toBe(1000);
    expect(s.lots).toHaveLength(1);
    expect(s.lots[0].expiresFresh.toMillis()).toBeGreaterThan(Date.now() + 300 * DAY);
    expect(await txSum("rice")).toBe(1000);
    const oil = await command("addSupply", { ingredientId: "oil", amount: 500, location: "pantry" });
    expect(oil.result).toMatch(/staple/);
    expect(await supply("oil")).toBeUndefined();
    expect((await db.doc(`households/${HID}/cadence/oil`).get()).data()?.purchaseCount).toBe(1);
  });

  it("bad payloads fail with an error and a banner; a repeat run is a no-op", async () => {
    const bad = await command("addSupply", { ingredientId: "rice", amount: -5, location: "pantry" });
    expect(bad.status).toBe("failed");
    expect(bad.error).toMatch(/amount/);
    const banners = await db.collection(`users/${UID}/notifications`).where("kind", "==", "error").get();
    expect(banners.docs.some((d) => /Couldn't add to supply/.test(d.data().message))).toBe(true);
    const unknown = await command("discard", { supplyId: "rice", lotId: "nope" });
    expect(unknown.error).toMatch(/no longer in supply/);
    // Applying an applied command again changes nothing.
    const ok = await command("correctSupply", { supplyId: "rice", target: 900 });
    expect((await applyCommand(HID, ok.id)).status).toBe("skipped");
    expect((await supply("rice"))!.canonicalAmount).toBe(900);
  });

  it("correctSupply, freeze (split), thaw, discard, Still good keep Σ transactions == amount", async () => {
    await command("addSupply", { ingredientId: "chicken", amount: 3000, location: "fridge" });
    const lotId = (await supply("chicken"))!.lots[0].lotId as string;
    expect((await command("freeze", { supplyId: "chicken", lotId, amount: 2000 })).status).toBe("applied");
    let s = (await supply("chicken"))!;
    expect(s.lots.map((l: { amount: number; location: string }) => [l.amount, l.location]).sort()).toEqual([
      [1000, "fridge"],
      [2000, "freezer"],
    ]);
    const frozen = s.lots.find((l: { location: string }) => l.location === "freezer");
    expect(frozen.expiresFrozen.toMillis()).toBeGreaterThan(Date.now() + 100 * DAY);
    expect((await command("thaw", { supplyId: "chicken", lotId: frozen.lotId, amount: 500 })).status).toBe("applied");
    expect((await command("correctSupply", { supplyId: "chicken", target: 2800 })).status).toBe("applied");
    s = (await supply("chicken"))!;
    expect(s.canonicalAmount).toBe(2800);
    expect(await txSum("chicken")).toBeCloseTo(2800, 6);
    // An expired lot: Still good, then Threw it out.
    await db.doc(`households/${HID}/supply/spinach`).set({ ingredientId: "spinach", label: "baby spinach", canonicalUnit: "g", canonicalAmount: 0, lots: [] });
    await command("addSupply", { ingredientId: "spinach", amount: 200, location: "fridge" });
    const sp = (await supply("spinach"))!;
    const old = { ...sp.lots[0], expiresFresh: Timestamp.fromMillis(Date.now() - DAY) };
    await db.doc(`households/${HID}/supply/spinach`).update({ lots: [old] });
    expect((await command("extendExpiry", { supplyId: "spinach", lotId: old.lotId })).status).toBe("applied");
    const ext = (await supply("spinach"))!.lots[0];
    expect(ext.expiryExtendedTo.toMillis()).toBeGreaterThan(Date.now() + 2 * DAY);
    expect((await command("discard", { supplyId: "spinach", lotId: old.lotId })).status).toBe("applied");
    expect((await supply("spinach"))!.canonicalAmount).toBe(0);
  });

  it("learnExpiry (M31, R8.19): the real date sets the ingredient's shelf life and re-estimates the lots", async () => {
    await db.doc(`ingredients/learn-milk`).set({ ...ING.spinach, name: "learn milk", shelfLifeDays: { fridge: 3, freezer: 90 } });
    const tz = "America/Toronto"; // the household's
    const bought = Date.now() - 6 * DAY;
    const lot = (lotId: string, extra: Record<string, unknown> = {}) => ({ lotId, amount: 500, location: "fridge", acquiredAt: Timestamp.fromMillis(bought), expiresFresh: Timestamp.fromMillis(bought + 3 * DAY), ...extra });
    await db.doc(`households/${HID}/supply/learn-milk`).set({
      ingredientId: "learn-milk",
      label: "learn milk",
      canonicalUnit: "g",
      canonicalAmount: 1500,
      lots: [lot("a"), lot("b", { acquiredAt: Timestamp.fromMillis(bought + DAY) }), lot("c", { expiryExtendedTo: Timestamp.fromMillis(Date.now() - DAY) })],
    });
    // Good through 4 days from now: 10 days from the purchase (`until` is the midnight after the 10th day).
    const until = addLocalDays(bought, 10, tz);
    expect((await command("learnExpiry", { supplyId: "learn-milk", lotId: "a", until })).status).toBe("applied");
    const ing = (await db.doc("ingredients/learn-milk").get()).data()!;
    expect(ing.shelfLifeDays).toEqual({ fridge: 10, freezer: 90 });
    expect(ing.updatedBy).toBe(UID);
    const s = (await supply("learn-milk"))!;
    const by = new Map(s.lots.map((l: { lotId: string }) => [l.lotId, l]));
    expect((by.get("a") as { expiresFresh: Timestamp }).expiresFresh.toMillis()).toBe(until);
    expect((by.get("b") as { expiresFresh: Timestamp }).expiresFresh.toMillis()).toBeGreaterThan(until);
    // A date set by hand stays.
    expect((by.get("c") as { expiryExtendedTo: Timestamp }).expiryExtendedTo.toMillis()).toBeLessThan(Date.now());
    expect(s.canonicalAmount).toBe(1500);
    const tx = await db.collection(`households/${HID}/supply/learn-milk/transactions`).where("kind", "==", "shelfLife").get();
    expect(tx.docs.map((d) => d.data().note)).toEqual(["10 days in the fridge"]);
    // A leftover has no shelf life to learn: the date only, and only a day to come.
    await db.doc(`households/${HID}/supply/leftover_learn`).set({ label: "Chili", canonicalUnit: "count", canonicalAmount: 2, lots: [{ lotId: "x", amount: 2, location: "fridge", acquiredAt: Timestamp.fromMillis(bought), expiresFresh: Timestamp.fromMillis(Date.now() - DAY) }] });
    expect((await command("learnExpiry", { supplyId: "leftover_learn", lotId: "x", until: Date.now() - DAY })).status).toBe("failed");
    const r = await command("learnExpiry", { supplyId: "leftover_learn", lotId: "x", until: Date.now() + 2 * DAY });
    expect([r.status, r.result]).toEqual(["applied", "date set"]);
  });
});

describe("receiveGroceries", () => {
  it("adds what arrived, freezes the bulk split, updates cadence, marks the list received with its cost", async () => {
    await db.doc(`households/${HID}/groceryLists/ord1`).set({
      periodId: "2026-10-05",
      status: "ordered",
      createdAt: new Date(),
      orderedAt: new Date(),
      orderedBy: UID,
      items: {
        rice: { ingredientId: "rice", amount: 2000, measure: "g", packs: 1, productName: "Rice 2 kg", storeId: "pc-express", estPriceCents: 600, source: "plan", checked: false },
        chicken: { ingredientId: "chicken", amount: 2000, measure: "g", packs: 1, productName: "Kirkland thighs", storeId: "costco", estPriceCents: 2000, source: "plan", checked: false },
        "manual_x": { freeText: "Birthday candles", amount: 0, measure: "count", packs: 1, productName: "Birthday candles", storeId: "pc-express", estPriceCents: null, source: "manual", checked: false },
      },
    });
    const riceBefore = (await supply("rice"))!.canonicalAmount as number;
    const chickenBefore = (await supply("chicken"))!.canonicalAmount as number;
    const r = await command("receiveGroceries", {
      listId: "ord1",
      items: [
        { itemId: "rice", ingredientId: "rice", amount: 1000 }, // a smaller bag arrived
        { itemId: "chicken", ingredientId: "chicken", amount: 2000, freezeAmount: 1500 },
        { itemId: "manual_x", amount: 0 },
      ],
    });
    expect(r.status).toBe("applied");
    expect((await supply("rice"))!.canonicalAmount).toBe(riceBefore + 1000);
    const ch = (await supply("chicken"))!;
    expect(ch.canonicalAmount).toBe(chickenBefore + 2000);
    expect(ch.lots.filter((l: { location: string; amount: number }) => l.location === "freezer").map((l: { amount: number }) => l.amount)).toContain(1500);
    const list = (await db.doc(`households/${HID}/groceryLists/ord1`).get()).data()!;
    expect(list.status).toBe("received");
    expect(list.receivedBy).toBe(UID);
    expect(list.receivedCents).toBe(300 + 2000);
    expect(list.items.rice.receivedAmount).toBe(1000);
    expect((await db.doc(`households/${HID}/cadence/chicken`).get()).data()?.purchaseCount).toBe(1);
    // Receiving twice does nothing more.
    const again = await command("receiveGroceries", { listId: "ord1", items: [] });
    expect(again.result).toBe("already received");
  });
});

describe("receiveGroceries from a receipt (M25, R7.16, R7.17)", () => {
  it("stores paid prices on the lines and the list, records extras, spends at paid prices, updates the mapping's last paid price", async () => {
    const before = [{ atMs: Date.UTC(2026, 9, 1), cents: 600, source: "pcx" }];
    await db.doc(`households/${HID}/brandMappings/rice`).set({ productName: "Rice 2 kg", packAmount: 2000, packMeasure: "weight", storeId: "pc-express", priceHistory: before });
    await db.doc("ingredients/lentils").set({ ...ING.rice, name: "red lentils", isStaple: false });
    await db.doc(`households/${HID}/groceryLists/ordR`).set({
      periodId: "2026-10-05",
      status: "ordered",
      createdAt: new Date(),
      orderedAt: new Date(),
      orderedBy: UID,
      items: {
        rice: { ingredientId: "rice", amount: 2000, measure: "g", packAmount: 2000, packs: 1, productName: "Rice 2 kg", storeId: "pc-express", estPriceCents: 600, source: "plan", checked: false },
        spinach: { ingredientId: "spinach", amount: 312, measure: "g", packAmount: 312, packs: 1, productName: "Baby spinach", storeId: "pc-express", estPriceCents: 499, source: "plan", checked: false },
        chicken: { ingredientId: "chicken", amount: 2000, measure: "g", packAmount: 2000, packs: 1, productName: "Kirkland thighs", storeId: "pc-express", estPriceCents: 2000, source: "plan", checked: false },
      },
    });
    const r = await command("receiveGroceries", {
      listId: "ordR",
      items: [
        { itemId: "rice", ingredientId: "rice", amount: 4000, paidCents: 1100 }, // two bags at $5.50
        { itemId: "spinach", ingredientId: "spinach", amount: 0, missing: true },
        { itemId: "chicken", ingredientId: "chicken", amount: 2000 }, // no price on the receipt
        { itemId: "receipt-1", ingredientId: "lentils", amount: 900, extra: true, name: "PC RED LENTILS 900G", paidCents: 399 },
        { itemId: "receipt-2", amount: 0, extra: true, name: "IGNORED", missing: true },
      ],
      receipt: { totalCents: 3499 },
    });
    expect(r.status).toBe("applied");
    const list = (await db.doc(`households/${HID}/groceryLists/ordR`).get()).data()!;
    expect(list.items.rice.paidCents).toBe(1100);
    expect(list.items.chicken.paidCents).toBeUndefined();
    expect(list.receiptExtras).toEqual({ "receipt-1": { name: "PC RED LENTILS 900G", ingredientId: "lentils", receivedAmount: 900, paidCents: 399 } });
    expect(list.paidCents).toBe(1100 + 399);
    expect(list.spendCents).toBe(1100 + 2000 + 399); // chicken at its estimate
    expect(list.paidComplete).toBe(false);
    expect(list.receiptTotalCents).toBe(3499);
    expect(list.receivedCents).toBe(1200 + 0 + 2000);
    expect((await supply("lentils"))!.canonicalAmount).toBe(900);
    const mapping = (await db.doc(`households/${HID}/brandMappings/rice`).get()).data()!;
    expect(mapping.lastPaidCents).toBe(550);
    expect(mapping.lastPaidAt).toBeDefined();
    // M27 (R6.32): the paid price per pack joins the price history.
    expect(mapping.priceHistory).toHaveLength(2);
    expect(mapping.priceHistory[0]).toEqual(before[0]);
    expect(mapping.priceHistory[1]).toMatchObject({ cents: 550, source: "receipt" });
    // No mapping for chicken: nothing created.
    expect((await db.doc(`households/${HID}/brandMappings/chicken`).get()).exists).toBe(false);
  });
});

describe("receiveGroceries: a 400-line list (M22)", () => {
  it("applies in transactions of ≤ 100 lines (none near the 500-write limit), counting cadence once per ingredient", async () => {
    // 40 ingredients × 10 lines, each frozen in part: one transaction would write 40 + 40 + 800 + 2 documents.
    const ids = Array.from({ length: 40 }, (_, i) => `bulk-${i}`);
    for (let i = 0; i < ids.length; i += 10) {
      const b = db.batch();
      for (const id of ids.slice(i, i + 10)) b.set(db.doc(`ingredients/${id}`), { ...ING.chicken, name: id });
      await b.commit();
      await new Promise((r) => setTimeout(r, 200));
    }
    const listItems: Record<string, unknown> = {};
    const lines: Array<Record<string, unknown>> = [];
    for (let k = 0; k < 400; k++) {
      const ingredientId = ids[k % 40]!;
      listItems[`line${k}`] = { ingredientId, amount: 1000, measure: "g", packs: 1, productName: ingredientId, storeId: "costco", estPriceCents: 100, source: "plan", checked: false };
      lines.push({ itemId: `line${k}`, ingredientId, amount: k === 0 ? 0 : 1000, ...(k === 0 ? { missing: true } : { freezeAmount: 400 }) });
    }
    await db.doc(`households/${HID}/groceryLists/big`).set({ periodId: "2026-10-05", status: "ordered", createdAt: new Date(), orderedAt: new Date(), orderedBy: UID, items: listItems });
    const r = await command("receiveGroceries", { listId: "big", items: lines });
    expect(r.status).toBe("applied");
    const cmd = (await db.doc(`households/${HID}/commands/${r.id}`).get()).data()!;
    expect(cmd.receivedParts).toBe(3); // four parts, the last marks it applied
    const list = (await db.doc(`households/${HID}/groceryLists/big`).get()).data()!;
    expect(list.status).toBe("received");
    expect(list.receivedCents).toBe(399 * 100);
    expect(list.items.line0.receivedAmount).toBe(0);
    expect(list.items.line399.receivedAmount).toBe(1000);
    for (const id of [ids[0]!, ids[39]!]) {
      const d = (await supply(id))!;
      expect(d.canonicalAmount).toBe(id === ids[0] ? 9000 : 10000);
      expect(await txSum(id)).toBe(d.canonicalAmount);
      expect((await db.doc(`households/${HID}/cadence/${id}`).get()).data()?.purchaseCount).toBe(1);
    }
  });
});

describe("stuck commands (M22)", () => {
  it("a command pending or running for hours is failed by the next command in its household, and its issuer told", async () => {
    const old = Timestamp.fromMillis(Date.now() - 3 * 3_600_000);
    // Created as something else first and left until the trigger has skipped them; then they look stuck.
    await db.doc(`households/${HID}/commands/stuck-a`).set({ type: "addSupply", payload: { ingredientId: "rice", amount: 5, location: "pantry" }, uid: UID2, createdAt: old, status: "held" });
    await db.doc(`households/${HID}/commands/stuck-b`).set({ type: "importHousehold", payload: { path: `imports/${HID}/x.zip` }, uid: UID2, createdAt: old, status: "held" });
    await db.doc(`households/${HID}/commands/fresh`).set({ type: "addSupply", payload: { ingredientId: "rice", amount: 5, location: "pantry" }, uid: UID2, createdAt: Timestamp.now(), status: "held" });
    await new Promise((r) => setTimeout(r, 4000));
    await db.doc(`households/${HID}/commands/stuck-a`).update({ status: "pending" });
    await db.doc(`households/${HID}/commands/stuck-b`).update({ status: "running" });
    await db.doc(`households/${HID}/commands/fresh`).update({ status: "pending" });
    const r = await command("addSupply", { ingredientId: "rice", amount: 1, location: "pantry" });
    expect(r.status).toBe("applied");
    const st = async (id: string) => (await db.doc(`households/${HID}/commands/${id}`).get()).data()!;
    await poll(async () => (await st("stuck-a")).status === "failed" && (await st("stuck-b")).status === "failed", 20_000, "stuck commands failed");
    expect(await st("stuck-a")).toMatchObject({ status: "failed", error: expect.stringMatching(/didn't finish/) });
    expect((await st("fresh")).status).toBe("pending"); // not old enough
    const notes = await db.collection(`users/${UID2}/notifications`).get();
    expect(notes.docs.map((d) => d.data().message)).toEqual(expect.arrayContaining([expect.stringMatching(/^Couldn't add to supply: it didn't finish/), expect.stringMatching(/^Couldn't import household data: it didn't finish/)]));
  });
});

describe("cooking, review, leftovers, eaten", () => {
  it("finishCooking deducts defaults FEFO, adds leftovers as supply and plan items, marks cooked, counts the stat; a second finish is a no-op", async () => {
    await db.doc(`households/${HID}/planItems/p1`).set({ periodId: "2026-10-05", kind: "meal", mealType: "dinner", servings: 4, recipes: [{ recipeId: "r-chicken", servingsMultiplier: 1 }], coverage: { dinner: 1, lunch: 2 }, status: "planned", addedBy: UID });
    const before = (await supply("chicken"))!.canonicalAmount as number;
    const spinachBefore = ((await supply("spinach"))?.canonicalAmount as number) ?? 0;
    const r = await command("finishCooking", { cookEventId: "ev1", planItemId: "p1", recipes: [{ recipeId: "r-chicken", servingsMultiplier: 1 }], servings: 4 });
    expect(r.status).toBe("applied");
    expect((await supply("chicken"))!.canonicalAmount).toBe(before - 600);
    expect((await supply("spinach"))!.canonicalAmount).toBe(spinachBefore); // there was none: short, not negative
    const ev = (await db.doc(`households/${HID}/cookEvents/ev1`).get()).data()!;
    expect(ev.reviewStatus).toBe("pending");
    expect(ev.used).toEqual([
      { ingredientId: "chicken", canonicalAmount: 600 },
      { ingredientId: "spinach", canonicalAmount: 140 },
    ]);
    expect(ev.deducted.find((d: { ingredientId: string }) => d.ingredientId === "spinach").canonicalAmount).toBe(0);
    expect(ev.leftoverPortions).toBe(2);
    const lo = (await supply("leftover_ev1"))!;
    expect(lo.canonicalAmount).toBe(2);
    expect(lo.lots[0].expiresFresh.toMillis() - Date.now()).toBeGreaterThan(3 * DAY);
    const items = await db.collection(`households/${HID}/planItems`).where("leftoverSupplyId", "==", "leftover_ev1").get();
    expect(items.size).toBe(2);
    expect(items.docs[0]!.data()).toMatchObject({ kind: "leftover", mealType: "lunch", coverage: { lunch: 1 }, status: "planned", recipes: [] });
    const plan = (await db.doc(`households/${HID}/planItems/p1`).get()).data()!;
    expect(plan.status).toBe("cooked");
    expect(plan.coverage).toEqual({ dinner: 1 });
    expect((await db.doc(`households/${HID}/stats/recipe_r-chicken`).get()).data()?.timesCooked).toBe(1);

    const twice = await command("finishCooking", { cookEventId: "ev1b", planItemId: "p1", recipes: [{ recipeId: "r-chicken", servingsMultiplier: 1 }], servings: 4 }, UID2);
    expect(twice.result).toBe("already cooked");
    expect((await supply("chicken"))!.canonicalAmount).toBe(before - 600);
    expect((await db.doc(`households/${HID}/stats/recipe_r-chicken`).get()).data()?.timesCooked).toBe(1);
  });

  it("submitReview: net effect equals the confirmed amounts; ratings to stats; leftovers resized; others only add ratings", async () => {
    const start = (await supply("chicken"))!.canonicalAmount as number; // after the default 600 came out
    const r = await command("submitReview", {
      cookEventId: "ev1",
      ratings: [
        { targetType: "recipe", targetId: "r-chicken", score: 8 },
        { targetType: "recipe", targetId: "not-in-meal", score: 1 },
      ],
      used: [
        { ingredientId: "chicken", canonicalAmount: 450 },
        { ingredientId: "rice", canonicalAmount: 100 },
        { ingredientId: "oil", canonicalAmount: 30 },
      ],
      leftoverPortions: 3,
    });
    expect(r.status).toBe("applied");
    // Chicken: 600 deducted, 450 confirmed → 150 back. Rice: 100 more. Free-use oil ignored.
    expect((await supply("chicken"))!.canonicalAmount).toBe(start + 150);
    expect(await txSum("chicken")).toBeCloseTo((await supply("chicken"))!.canonicalAmount, 6);
    const ev = (await db.doc(`households/${HID}/cookEvents/ev1`).get()).data()!;
    expect(ev.reviewStatus).toBe("done");
    expect(ev.ratedBy).toEqual([UID]);
    expect(ev.leftoverPortions).toBe(3);
    expect((await supply("leftover_ev1"))!.canonicalAmount).toBe(3);
    expect((await db.collection(`households/${HID}/planItems`).where("leftoverSupplyId", "==", "leftover_ev1").get()).size).toBe(3);
    // M9 (R9.5): the review marks the cooked meal eaten; its leftovers stay planned.
    expect((await db.doc(`households/${HID}/planItems/p1`).get()).data()!.status).toBe("eaten");
    expect((await db.collection(`households/${HID}/planItems`).where("leftoverSupplyId", "==", "leftover_ev1").get()).docs.every((d) => d.data().status === "planned")).toBe(true);
    const st = (await db.doc(`households/${HID}/stats/recipe_r-chicken`).get()).data()!;
    expect([st.ratingSum, st.ratingCount, st.timesCooked]).toEqual([8, 1, 1]);
    expect((await db.doc(`households/${HID}/stats/recipe_not-in-meal`).get()).exists).toBe(false);

    // Re-rating replaces; another member's rating adds; neither touches supply again.
    const chickenNow = (await supply("chicken"))!.canonicalAmount;
    await command("submitReview", { cookEventId: "ev1", ratings: [{ targetType: "recipe", targetId: "r-chicken", score: 6 }] });
    await command("submitReview", { cookEventId: "ev1", ratings: [{ targetType: "recipe", targetId: "r-chicken", score: 10 }], used: [{ ingredientId: "chicken", canonicalAmount: 9999 }] }, UID2);
    const st2 = (await db.doc(`households/${HID}/stats/recipe_r-chicken`).get()).data()!;
    expect([st2.ratingSum, st2.ratingCount]).toEqual([16, 2]);
    expect((await supply("chicken"))!.canonicalAmount).toBe(chickenNow);
  });

  it("markEaten: a leftover portion leaves supply; a reviewed meal is already eaten; an uncooked dinner is refused", async () => {
    const lo = (await db.collection(`households/${HID}/planItems`).where("leftoverSupplyId", "==", "leftover_ev1").get()).docs[0]!;
    expect((await command("markEaten", { planItemId: lo.id })).status).toBe("applied");
    expect((await supply("leftover_ev1"))!.canonicalAmount).toBe(2);
    expect((await db.doc(lo.ref.path).get()).data()!.status).toBe("eaten");
    // p1 was marked eaten by its review (M9): marking it again is a no-op.
    expect((await command("markEaten", { planItemId: "p1" })).result).toBe("already eaten");
    expect((await db.doc(`households/${HID}/planItems/p1`).get()).data()!.status).toBe("eaten");
    await db.doc(`households/${HID}/planItems/p2`).set({ periodId: "2026-10-05", kind: "meal", mealType: "dinner", servings: 4, recipes: [{ recipeId: "r-rice", servingsMultiplier: 1 }], coverage: { dinner: 1 }, status: "planned", addedBy: UID });
    expect((await command("markEaten", { planItemId: "p2" })).status).toBe("failed");
  });

  it("a review queued offline with its finishCooking applies after it, whatever order they arrive in", async () => {
    await db.doc(`households/${HID}/planItems/p3`).set({ periodId: "2026-10-05", kind: "meal", mealType: "dinner", servings: 4, recipes: [{ recipeId: "r-rice", servingsMultiplier: 1 }], coverage: { dinner: 1 }, status: "planned", addedBy: UID });
    const before = (await supply("rice"))!.canonicalAmount as number;
    const b = db.batch();
    const at = FieldValue.serverTimestamp();
    b.set(db.doc(`households/${HID}/commands/offline-review`), { type: "submitReview", payload: { cookEventId: "ev-off", ratings: [{ targetType: "recipe", targetId: "r-rice", score: 7 }], used: [{ ingredientId: "rice", canonicalAmount: 300 }], leftoverPortions: 0 }, uid: UID, createdAt: at, status: "pending" });
    b.set(db.doc(`households/${HID}/commands/offline-finish`), { type: "finishCooking", payload: { cookEventId: "ev-off", planItemId: "p3", recipes: [{ recipeId: "r-rice", servingsMultiplier: 1 }], servings: 4 }, uid: UID, createdAt: at, status: "pending" });
    await b.commit();
    for (const id of ["offline-review", "offline-finish"]) {
      const d = await poll(async () => {
        const x = (await db.doc(`households/${HID}/commands/${id}`).get()).data();
        return x && x.status !== "pending" ? x : null;
      });
      expect(d.status, id).toBe("applied");
    }
    expect((await supply("rice"))!.canonicalAmount).toBe(before - 300);
    expect((await db.doc(`households/${HID}/cookEvents/ev-off`).get()).data()!.reviewStatus).toBe("done");
  });
});

describe("sides (R5.10)", () => {
  it("finishCooking deducts portion × servings from the plan item's sides; the review corrects; a snack eaten deducts its sides", async () => {
    expect((await command("addSupply", { ingredientId: "fries", amount: 2000, location: "freezer" })).status).toBe("applied");
    await db.doc(`households/${HID}/planItems/ps`).set({ periodId: "2026-10-05", kind: "meal", mealType: "dinner", servings: 4, recipes: [{ recipeId: "r-rice", servingsMultiplier: 1 }], sides: [{ ingredientId: "fries", portion: 150 }], coverage: { dinner: 1 }, status: "planned", addedBy: UID });
    const r = await command("finishCooking", { cookEventId: "ev-side", planItemId: "ps", recipes: [{ recipeId: "r-rice", servingsMultiplier: 1 }], servings: 4 });
    expect(r.status).toBe("applied");
    expect((await supply("fries"))!.canonicalAmount).toBe(1400);
    const ev = (await db.doc(`households/${HID}/cookEvents/ev-side`).get()).data()!;
    expect(ev.sides).toEqual([{ ingredientId: "fries", portion: 150 }]);
    expect(ev.used).toContainEqual({ ingredientId: "fries", canonicalAmount: 600 });
    expect(ev.deducted).toContainEqual({ ingredientId: "fries", canonicalAmount: 600 });

    const used = (ev.used as Array<{ ingredientId: string; canonicalAmount: number }>).map((u) => (u.ingredientId === "fries" ? { ...u, canonicalAmount: 500 } : u));
    expect((await command("submitReview", { cookEventId: "ev-side", ratings: [], used, leftoverPortions: 0 })).status).toBe("applied");
    expect((await supply("fries"))!.canonicalAmount).toBe(1500);
    expect(await txSum("fries")).toBeCloseTo(1500, 6);

    // The command's sides win over the plan item's.
    await db.doc(`households/${HID}/planItems/ps2`).set({ periodId: "2026-10-05", kind: "meal", mealType: "dinner", servings: 2, recipes: [{ recipeId: "r-rice", servingsMultiplier: 1 }], sides: [{ ingredientId: "fries", portion: 150 }], coverage: { dinner: 1 }, status: "planned", addedBy: UID });
    expect((await command("finishCooking", { cookEventId: "ev-side2", planItemId: "ps2", recipes: [{ recipeId: "r-rice", servingsMultiplier: 1 }], servings: 2, sides: [{ ingredientId: "fries", portion: 100 }] })).status).toBe("applied");
    expect((await supply("fries"))!.canonicalAmount).toBe(1300);

    await db.doc(`households/${HID}/planItems/snack`).set({ periodId: "2026-10-05", kind: "meal", mealType: "snack", servings: 2, recipes: [{ recipeId: "r-rice", servingsMultiplier: 1 }], sides: [{ ingredientId: "fries", portion: 50 }], coverage: {}, status: "planned", addedBy: UID });
    expect((await command("markEaten", { planItemId: "snack" })).status).toBe("applied");
    expect((await supply("fries"))!.canonicalAmount).toBe(1200);
  });
});

describe("swaps and cook notes (M28, R4.38–R4.40)", () => {
  it("finishCooking deducts an accepted swap's substitute instead of the original, ignores pairs the table lacks, and stores step notes", async () => {
    expect((await command("addSupply", { ingredientId: "garlic-powder", amount: 50, location: "pantry" })).status).toBe("applied");
    expect((await command("addSupply", { ingredientId: "rice", amount: 1000, location: "pantry" })).status).toBe("applied");
    const garlicBefore = ((await supply("garlic"))?.canonicalAmount as number | undefined) ?? 0;
    const riceBefore = (await supply("rice"))!.canonicalAmount as number;
    const r = await command("finishCooking", {
      cookEventId: "ev-swap",
      recipes: [{ recipeId: "r-garlic", servingsMultiplier: 1 }],
      servings: 4,
      substitutions: [
        { ingredientId: "garlic", withIngredientId: "garlic-powder", amount: 0.776 },
        // Not in the substitution table: ignored, the rice comes out as written.
        { ingredientId: "rice", withIngredientId: "chicken", amount: 100 },
      ],
      stepNotes: [
        { recipeId: "r-garlic", step: 0, text: " Toast the powder first " },
        { recipeId: "not-cooked", step: 0, text: "dropped" },
      ],
    });
    expect(r.status).toBe("applied");
    expect((await supply("garlic-powder"))!.canonicalAmount).toBeCloseTo(50 - 0.776, 6);
    expect(((await supply("garlic"))?.canonicalAmount as number | undefined) ?? 0).toBe(garlicBefore);
    expect((await supply("rice"))!.canonicalAmount).toBe(riceBefore - 200);
    const ev = (await db.doc(`households/${HID}/cookEvents/ev-swap`).get()).data()!;
    expect(ev.substitutions).toEqual([{ ingredientId: "garlic", withIngredientId: "garlic-powder", amount: 0.776 }]);
    // The review pre-fills the substitute, not the garlic.
    expect(ev.used).toEqual([
      { ingredientId: "rice", canonicalAmount: 200 },
      { ingredientId: "garlic-powder", canonicalAmount: 0.776 },
    ]);
    expect(ev.stepNotes).toEqual([{ recipeId: "r-garlic", step: 0, text: "Toast the powder first" }]);
    expect(ev.notedRecipeIds).toEqual(["r-garlic"]);
  });

  it("submitReview's note marks every recipe of the meal noted; an event without notes has none", async () => {
    expect((await command("finishCooking", { cookEventId: "ev-note", recipes: [{ recipeId: "r-rice", servingsMultiplier: 1 }, { recipeId: "r-garlic", servingsMultiplier: 1 }], servings: 4 })).status).toBe("applied");
    expect((await db.doc(`households/${HID}/cookEvents/ev-note`).get()).data()!.notedRecipeIds).toBeUndefined();
    expect((await command("submitReview", { cookEventId: "ev-note", ratings: [], note: "More garlic next time" })).status).toBe("applied");
    const ev = (await db.doc(`households/${HID}/cookEvents/ev-note`).get()).data()!;
    expect(ev.note).toBe("More garlic next time");
    expect(ev.notedRecipeIds).toEqual(["r-garlic", "r-rice"]);
    // The query the recipe page and mise en place use.
    const q = await db.collection(`households/${HID}/cookEvents`).where("notedRecipeIds", "array-contains", "r-garlic").orderBy("cookedAt", "desc").limit(5).get();
    expect(q.docs.map((d) => d.id)).toEqual(["ev-note", "ev-swap"]);
  });
});
