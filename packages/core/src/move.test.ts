// M31: Move to next period (the draft's lines and which plan items go) and the real expiry date teaching the shelf
// life (R3.5, R7.21, R8.19).
import { describe, expect, it } from "vitest";
import { activeExpiry, isExpired, type LedgerLot } from "./ledger";
import { applyShelfLife, estimateExpiry, isThawed, learnedShelfLife, SHELF_LIFE_MAX_DAYS } from "./expiry";
import { addDays, localMidnight } from "./period";
import { moveDraft, unmoveDraft } from "./grocery";
import { movesToNext } from "./plan";
import { projectPending } from "./projection";
import type { GroceryItem } from "./types";

const TZ = "America/Toronto";
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 5, 17); // Sat 5 Dec 2026, noon in Toronto
const at = (date: string, hour = 12) => localMidnight(date, TZ) + hour * 3_600_000;
/** The lot counts until the midnight after `date` (what the prompt sends for "good until <date>"). */
const until = (date: string) => localMidnight(addDays(date, 1), TZ);

const lot = (lotId: string, bought: string, extra: Partial<LedgerLot> = {}): LedgerLot => ({
  lotId,
  amount: 1000,
  location: "fridge",
  acquiredAtMs: at(bought),
  expiresFreshMs: estimateExpiry({ fridge: 7 }, "fridge", at(bought), TZ),
  ...extra,
});

describe("the real expiry date teaches the shelf life (R8.19)", () => {
  it("counts the days from the purchase so the estimate gives that date back", () => {
    const l = lot("a", "2026-11-25");
    const learned = learnedShelfLife(l, until("2026-12-08"), TZ)!;
    expect(learned).toEqual({ location: "fridge", days: 14 });
    expect(estimateExpiry({ fridge: learned.days }, "fridge", l.acquiredAtMs, TZ)).toBe(until("2026-12-08"));
    // Good only the day it was bought: one day. Before the purchase: nothing to learn.
    expect(learnedShelfLife(l, until("2026-11-25"), TZ)!.days).toBe(1);
    expect(learnedShelfLife(l, until("2026-11-24"), TZ)).toBeNull();
    expect(learnedShelfLife(l, until("2099-01-01"), TZ)!.days).toBe(SHELF_LIFE_MAX_DAYS);
  });

  it("learns the freezer from when it was frozen, and nothing from a thawed lot", () => {
    const frozen = lot("f", "2026-09-01", { location: "freezer", frozenAtMs: at("2026-09-10"), expiresFrozenMs: at("2026-11-01") });
    expect(learnedShelfLife(frozen, until("2027-03-08"), TZ)).toEqual({ location: "freezer", days: 180 });
    const thawed = lot("t", "2026-09-01", { expiresFrozenMs: at("2027-01-01"), expiresFreshMs: at("2026-12-03") });
    expect(isThawed(thawed)).toBe(true);
    expect(learnedShelfLife(thawed, until("2026-12-10"), TZ)).toBeNull();
    expect(applyShelfLife([thawed], "t", until("2026-12-10"), TZ)).toBeNull();
  });

  it("re-estimates every lot of that kind except dates set by hand, and clears the lot's own date", () => {
    const lots = [
      lot("a", "2026-11-25", { expiryExtendedToMs: until("2026-12-02") }), // expired again after Still good
      lot("b", "2026-12-01"),
      lot("c", "2026-11-30", { expiryExtendedToMs: until("2026-12-20") }), // Set date by hand: kept
      lot("d", "2026-11-28", { location: "pantry", expiresFreshMs: at("2026-12-01") }), // another location: kept
      lot("e", "2026-11-20", { location: "freezer", frozenAtMs: at("2026-11-21"), expiresFrozenMs: at("2027-05-01") }), // frozen: kept
    ];
    const r = applyShelfLife(lots, "a", until("2026-12-08"), TZ)!;
    expect(r.days).toBe(14);
    const by = new Map(r.lots.map((l) => [l.lotId, l]));
    expect(by.get("a")!.expiryExtendedToMs).toBeNull();
    expect(activeExpiry(by.get("a")!)).toBe(until("2026-12-08"));
    expect(isExpired(by.get("a")!, NOW)).toBe(false);
    expect(activeExpiry(by.get("b")!)).toBe(until("2026-12-14"));
    expect(by.get("c")).toEqual(lots[2]);
    expect(by.get("d")).toEqual(lots[3]);
    expect(by.get("e")).toEqual(lots[4]);
    expect(r.txs).toEqual([{ delta: 0, kind: "shelfLife", lotId: "a", note: "14 days in the fridge" }]);
    // The amounts never change.
    expect(r.lots.reduce((s, l) => s + l.amount, 0)).toBe(5000);
  });

  it("a date already past leaves the lot expired, with the shorter shelf life learned", () => {
    const r = applyShelfLife([lot("a", "2026-11-25")], "a", until("2026-11-27"), TZ)!;
    expect(r.days).toBe(3);
    expect(isExpired(r.lots[0]!, NOW)).toBe(true);
  });

  it("shows at once on the client: the lots re-estimated, or only the date for a leftover", () => {
    const supply = new Map([
      ["milk", { ingredientId: "milk", label: "milk", canonicalUnit: "g" as const, lots: [lot("a", "2026-11-25"), lot("b", "2026-12-01")] }],
      ["leftover_x", { label: "Chili", canonicalUnit: "count" as const, lots: [lot("x", "2026-12-01", { expiresFreshMs: at("2026-12-04") })] }],
    ]);
    const ctx = { nowMs: NOW, tz: TZ, ingredient: () => undefined };
    const out = projectPending(
      supply,
      [
        { id: "c1", command: { type: "learnExpiry", payload: { supplyId: "milk", lotId: "a", until: until("2026-12-08") } } },
        { id: "c2", command: { type: "learnExpiry", payload: { supplyId: "leftover_x", lotId: "x", until: until("2026-12-06") } } },
      ],
      ctx as never,
    );
    expect(activeExpiry(out.get("milk")!.lots.find((l) => l.lotId === "b")!)).toBe(until("2026-12-14"));
    expect(out.get("leftover_x")!.lots[0]!.expiryExtendedToMs).toBe(until("2026-12-06"));
  });
});

describe("Move to next period (R3.5, R7.21)", () => {
  it("moves planned meals and eating out, never leftovers or what's cooked", () => {
    expect(movesToNext({ status: "planned", kind: "meal" })).toBe(true);
    expect(movesToNext({ status: "planned", kind: "out" })).toBe(true);
    expect(movesToNext({ status: "planned", kind: "leftover" })).toBe(false);
    expect(movesToNext({ status: "cooked", kind: "meal" })).toBe(false);
    expect(movesToNext({ status: "eaten", kind: "meal" })).toBe(false);
  });

  const line = (source: GroceryItem["source"], extra: Partial<GroceryItem> = {}): GroceryItem => ({ productName: "x", amount: 1, measure: "g", packs: 1, storeId: "pc-express", estPriceCents: 100, checked: false, source, ...extra }) as GroceryItem;
  const nextStartMs = localMidnight("2026-12-07", TZ);

  it("puts every line on the next draft, keeps staples off this one until it starts, and undoes", () => {
    const current = {
      items: {
        chicken: line("plan", { checked: true, ingredientId: "chicken" }),
        beans: line("plan", { removed: true, ingredientId: "beans" }),
        staple_milk: line("staple", { ingredientId: "milk" }),
        manual_a: line("manual", { checked: true, checkedBy: "u1" }),
      },
      dismissedStaples: { eggs: nextStartMs + 10 * DAY, salt: NOW - DAY },
    };
    const next = { items: { chicken: line("plan", { ingredientId: "chicken" }), rice: line("plan") }, dismissedStaples: { eggs: nextStartMs + 2 * DAY } };
    const r = moveDraft(current, next, { nextStartMs });
    expect(Object.keys(r.nextItems).sort()).toEqual(["beans", "chicken", "manual_a", "rice", "staple_milk"]);
    expect(r.nextItems.chicken!.checked).toBe(true); // ticked on either
    expect(r.nextItems.beans!.removed).toBe(true); // still off
    expect(r.nextItems.manual_a).toEqual(current.items.manual_a);
    expect(r.currentDismissed).toEqual({ eggs: nextStartMs + 10 * DAY, salt: NOW - DAY, milk: nextStartMs });
    expect(r.nextDismissed).toEqual({ eggs: nextStartMs + 10 * DAY });

    const u = unmoveDraft(r.move);
    expect(u.currentItems).toEqual(current.items);
    expect(u.currentDismissed).toEqual({ milk: null });
    expect(u.nextItems).toEqual({ chicken: next.items.chicken, beans: null, staple_milk: null, manual_a: null });
  });

  it("starts a stale next draft (another period's) again", () => {
    const r = moveDraft({ items: { manual_a: line("manual") } }, { items: { old: line("manual") }, dismissedStaples: { x: 1 } }, { nextStartMs, stale: true });
    expect(Object.keys(r.nextItems)).toEqual(["manual_a"]);
    expect(r.nextDismissed).toEqual({});
    expect(r.move.nextBefore).toEqual({ manual_a: null });
  });
});
