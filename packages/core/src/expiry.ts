// Expiry estimates and flags (PRD R8.5, R8.6, R8.15, R6.10; TECHNICAL_SPECS §6 "Rules").
//
// A lot bought on a local date with a shelf life of n days in its location expires at local midnight n days later:
// milk bought on 10 Oct with a 7-day fridge life is good through 16 Oct and expired from 17 Oct 00:00. Dates are
// compared in the household's timezone. Ingredients with no shelf life for a location never expire there.

import { addDays, daysBetween, localDate, localMidnight } from "./period";
import type { StorageLocation } from "./taxonomy";
import type { LedgerLot, LedgerResult } from "./ledger";
import { DAY_MS } from "./math";
import type { CanonicalUnit } from "./ingredientTypes";


/** Leftover portions (R6.10): fixed shelf lives, not per ingredient. */
export const LEFTOVER_FRIDGE_DAYS = 4;
export const LEFTOVER_FREEZER_DAYS = 90;
/** A thawed lot is good for this many days from thawing (prototype: "Thawed · use within 2 days"). */
export const THAWED_DAYS = 2;
/** "Still good" (R8.15) extends an expired lot by this many days unless a date is picked. */
export const EXTEND_DEFAULT_DAYS = 3;
/**
 * Below this much expiring spare (g, or pieces for count ingredients) nothing is worth flagging, and a recipe using
 * less than this of an expiring ingredient doesn't count as using it up (alerts, Use it up, expiry urgency; M21).
 */
export const ALERT_MIN_GRAMS = 10;
export const ALERT_MIN_COUNT = 0.5;

/** The smallest amount of expiring spare that matters, in the ingredient's canonical unit (grams when unknown). */
export function minSpare(canonicalUnit: CanonicalUnit | undefined): number {
  return canonicalUnit === "count" ? ALERT_MIN_COUNT : ALERT_MIN_GRAMS;
}

/** A lot is flagged "use soon" when it expires within this many days. */
export const USE_SOON_DAYS = 3;

export type ShelfLife = Partial<Record<StorageLocation, number | null | undefined>>;

/** Local midnight `days` after the local date of `fromMs`. */
export function addLocalDays(fromMs: number, days: number, tz: string): number {
  return localMidnight(addDays(localDate(fromMs, tz), Math.round(days)), tz);
}

/**
 * `estimateExpiry(shelfLife, location, acquiredAt)`: the expected expiry of a purchase, or null when the ingredient
 * doesn't expire in that location (no shelf life recorded, R8.5).
 */
export function estimateExpiry(shelfLife: ShelfLife | undefined, location: StorageLocation, acquiredAtMs: number, tz: string): number | null {
  const days = shelfLife?.[location];
  if (days === null || days === undefined) return null;
  return addLocalDays(acquiredAtMs, days, tz);
}

/** Frozen expiry when a lot is frozen at `frozenAtMs` (R8.6). */
export function frozenExpiry(shelfLife: ShelfLife | undefined, frozenAtMs: number, tz: string): number | null {
  return estimateExpiry(shelfLife, "freezer", frozenAtMs, tz);
}

export function leftoverExpiry(cookedAtMs: number, tz: string, frozen = false): number {
  return addLocalDays(cookedAtMs, frozen ? LEFTOVER_FREEZER_DAYS : LEFTOVER_FRIDGE_DAYS, tz);
}

export type ExpiryFlag = "fresh" | "soon" | "expired" | "none";

/** Fresh / use soon / expired (R8.5), or none when it never expires. */
export function expiryFlag(expiresMs: number | null | undefined, nowMs: number, tz: string): ExpiryFlag {
  if (expiresMs === null || expiresMs === undefined) return "none";
  if (nowMs >= expiresMs) return "expired";
  return daysLeft(expiresMs, nowMs, tz) <= USE_SOON_DAYS ? "soon" : "fresh";
}

/**
 * Whole days left: 0 when it expires at the next local midnight ("today is the last day"), 1 for tomorrow, and so on;
 * negative once expired.
 */
export function daysLeft(expiresMs: number, nowMs: number, tz: string): number {
  const today = localMidnight(localDate(nowMs, tz), tz);
  return Math.round((expiresMs - today) / DAY_MS) - 1;
}

/** "2d", "5mo", "1y+" (the expiry badge's short duration). */
export function shortDuration(days: number): string {
  if (days < 0) return "0d";
  if (days < 60) return `${days}d`;
  if (days < 365) return `${Math.round(days / 30)}mo`;
  return "1y+";
}

/**
 * When a spare lot goes off, for "uses 120 g of the broccoli expiring Friday" (M24): "today", "tomorrow", a weekday
 * within the week, else "Nov 14"; "already expired" once it has.
 */
export function expiringWhen(expiresMs: number, nowMs: number, tz: string): string {
  if (nowMs >= expiresMs) return "already expired";
  const d = daysLeft(expiresMs, nowMs, tz);
  if (d <= 0) return "today";
  if (d === 1) return "tomorrow";
  const last = new Date(expiresMs - 1);
  if (d < 7) return new Intl.DateTimeFormat("en-CA", { weekday: "long", timeZone: tz }).format(last);
  return new Intl.DateTimeFormat("en-CA", { month: "short", day: "numeric", timeZone: tz }).format(last);
}

/** "Salmon expires today / tomorrow / in 2 days / expired" for badges (R6.7). */
export function expiresPhrase(expiresMs: number, nowMs: number, tz: string): string {
  const d = daysLeft(expiresMs, nowMs, tz);
  if (nowMs >= expiresMs) return "expired";
  if (d <= 0) return "expires today";
  if (d === 1) return "expires tomorrow";
  return `expires in ${d} days`;
}

// ---------- the real expiry date teaches the shelf life (M31, R8.19)

/** Longest shelf life the real date can set (ten years: anything past it is a mistyped year). */
export const SHELF_LIFE_MAX_DAYS = 3650;

/** A lot that was frozen and thawed: back in the fridge on a short thawed life, its purchase date says nothing. */
export function isThawed(lot: Pick<LedgerLot, "frozenAtMs" | "expiresFrozenMs">): boolean {
  return !lot.frozenAtMs && lot.expiresFrozenMs !== null && lot.expiresFrozenMs !== undefined;
}

/**
 * What the real date of a lot teaches: the shelf life where it is kept (the freezer from when it was frozen, else its
 * location from when it was bought), in whole days, so that `estimateExpiry` of the same purchase gives `untilMs` (the
 * local midnight after its last good day). Null for a thawed lot, or a date not after the purchase.
 */
export function learnedShelfLife(lot: Pick<LedgerLot, "location" | "acquiredAtMs" | "frozenAtMs" | "expiresFrozenMs">, untilMs: number, tz: string): { location: StorageLocation; days: number } | null {
  if (isThawed(lot)) return null;
  const frozen = !!lot.frozenAtMs;
  const from = frozen ? lot.frozenAtMs! : lot.acquiredAtMs;
  const days = daysBetween(localDate(from, tz), localDate(untilMs, tz));
  if (days < 1) return null;
  return { location: frozen ? "freezer" : lot.location, days: Math.min(days, SHELF_LIFE_MAX_DAYS) };
}

/**
 * The real expiry date of lot `lotId` (R8.19): the ingredient's shelf life where it is kept becomes what that date
 * implies, and every lot of the same kind (frozen, or fresh in the same location) is estimated again from it: the lot
 * itself (any date set on it cleared) and the others, except one with a date set by hand (Still good, Set date) or a
 * thawed one. A 0-delta `shelfLife` transaction on the lot. Null when there is nothing to learn (see `learnedShelfLife`).
 */
export function applyShelfLife(lots: readonly LedgerLot[], lotId: string, untilMs: number, tz: string): (LedgerResult & { location: StorageLocation; days: number }) | null {
  const target = lots.find((l) => l.lotId === lotId);
  const learned = target ? learnedShelfLife(target, untilMs, tz) : null;
  if (!target || !learned) return null;
  const frozen = !!target.frozenAtMs;
  const out = lots.map((l) => {
    const same = frozen ? !!l.frozenAtMs : !l.frozenAtMs && !isThawed(l) && l.location === target.location;
    if (!same || (l.lotId !== lotId && l.expiryExtendedToMs)) return { ...l };
    const e = addLocalDays(frozen ? l.frozenAtMs! : l.acquiredAtMs, learned.days, tz);
    return { ...l, ...(frozen ? { expiresFrozenMs: e } : { expiresFreshMs: e }), ...(l.lotId === lotId ? { expiryExtendedToMs: null } : {}) };
  });
  return { lots: out, txs: [{ delta: 0, kind: "shelfLife", lotId, note: `${learned.days} day${learned.days === 1 ? "" : "s"} in the ${learned.location}` }], ...learned };
}
