// Plan, periods, stores, mappings, saved meals, and grocery lists: live reads and writes (TECHNICAL_SPECS §4.2, §7,
// §8, §11). Business math is in @solving-food/core; this file only moves documents.

import { useMemo } from "react";
import {
  arrayUnion,
  collection,
  deleteDoc,
  deleteField,
  doc,
  FieldPath,
  getDoc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type DocumentReference,
  type Transaction,
} from "firebase/firestore";
import {
  buildEatingOut,
  buildPlanItem,
  carriesOver,
  type EatingOutInput,
  carriedItemId,
  cleanSides,
  mergeDraft,
  orderableLines,
  adoptDraft,
  moveDraft,
  movesToNext,
  isRemoved,
  unmoveDraft,
  type DraftMove,
  NEXT_DRAFT_ID,
  rolloverTarget,
  restartUpcoming,
  upcomingPeriod,
  carryOver,
  DEFAULT_SERVINGS,
  DEFAULT_STORE_ID,
  SERVINGS_MAX,
  DEFAULT_STORES,
  firstPeriod,
  isEnded,
  lotFromDoc,
  unexpiredAmount,
  type StoredLotLike,
  newMeal,
  periodIdFor,
  planRestart,
  type RestartDay,
  type BrandMappingDoc,
  type CoverageRecipe,
  type CreateMealInput,
  COPY_INSTRUCTIONS_MAX,
  type GroceryItem,
  type GroceryListDoc,
  type HouseholdDoc,
  type MealDoc,
  type MealSide,
  type MealType,
  type PeriodDoc,
  type PlanItemDoc,
  type RecipeRef,
  type SourcingRuleDoc,
  type StoreDoc,
} from "@solving-food/core";
import { isOnline } from "@/hooks/useOnline";
import { db } from "@/firebase/app";
import { millis } from "@/lib/millis";
import { hh } from "./paths";
import { useLiveDoc, useLiveDocs, useLiveQuery } from "./live";
import type { StoredRecipe } from "./recipes";

export type StoredPeriod = PeriodDoc & { start: Timestamp; end: Timestamp };
export type StoredPlanItem = PlanItemDoc & { addedAt?: Timestamp };
export type StoredMeal = MealDoc & { updatedAt: Timestamp; createdAt?: Timestamp };
export type StoredList = GroceryListDoc & { createdAt: Timestamp; orderedAt?: Timestamp };



// ---------- reads

export function usePeriod(hid: string, periodId: string | null | undefined) {
  return useLiveDoc<StoredPeriod>(periodId ? doc(db, "households", hid, "periods", periodId) : null, periodId ? hh(hid, "periods", periodId) : null);
}

export function usePlanItems(hid: string, periodId: string | null | undefined) {
  return useLiveQuery<StoredPlanItem>(
    periodId ? query(collection(db, "households", hid, "planItems"), where("periodId", "==", periodId)) : null,
    periodId ? `${hh(hid, "planItems")}?period=${periodId}` : null,
  );
}

export function useStores(hid: string) {
  return useLiveQuery<StoreDoc>(collection(db, "households", hid, "stores"), hh(hid, "stores"));
}

export function useSourcingRules(hid: string) {
  return useLiveQuery<SourcingRuleDoc>(collection(db, "households", hid, "sourcingRules"), hh(hid, "sourcingRules"));
}

export function useBrandMappings(hid: string) {
  return useLiveQuery<BrandMappingDoc>(collection(db, "households", hid, "brandMappings"), hh(hid, "brandMappings"));
}

/** The current period's draft; the next period's is `NEXT_DRAFT_ID` ("draft-next", M26). */
export const DRAFT_ID = "draft";
export { NEXT_DRAFT_ID };

/** A grocery draft: the current period's (`draft`) or the next period's (`draft-next`, M26); null = not followed. */
export function useDraftList(hid: string, id: string | null = DRAFT_ID) {
  return useLiveDoc<StoredList>(id ? doc(db, "households", hid, "groceryLists", id) : null, id ? hh(hid, "groceryLists", id) : null);
}

/** Lists copied to ChatGPT and not yet received: their items are "incoming" (§8). */
export function useOrderedLists(hid: string) {
  return useLiveQuery<StoredList>(query(collection(db, "households", hid, "groceryLists"), where("status", "==", "ordered")), `${hh(hid, "groceryLists")}?ordered`);
}

/** Saved meals (global; a few dozen at this scale, so the whole collection is followed). */
export function useMeals(enabled = true) {
  return useLiveQuery<StoredMeal>(enabled ? collection(db, "meals") : null, enabled ? "meals" : null);
}

export function useMeal(id: string | null) {
  return useLiveDoc<StoredMeal>(id ? doc(db, "meals", id) : null, id ? `meals/${id}` : null);
}

const toRecipe = (_id: string, data: DocumentData) => data as StoredRecipe;

/** Full recipe documents by ID, each its own live document (works signed out: public `get`), diffed (M23). */
export function useRecipeDocs(ids: readonly string[]): ReadonlyMap<string, StoredRecipe> {
  return useLiveDocs("recipes", ids, toRecipe);
}

export { millis } from "@/lib/millis";

// ---------- household bootstrap: rollover (§7) and default stores (Planning/M2 §5)

type Carry = { from: StoredPlanItem; fromId: string; exists: boolean };

/** Still-planned items of the current period (queries can't run inside a client transaction: re-checked in it). */
async function plannedCandidates(hid: string, periodId: string): Promise<string[]> {
  return (await getDocs(query(collection(db, "households", hid, "planItems"), where("periodId", "==", periodId), where("status", "==", "planned")))).docs.map((d) => d.id);
}

/**
 * Transaction reads for carrying planned items from `fromPeriodId` into `toPeriodId` (rollover and restart share it):
 * each candidate re-checked, leftovers only while their batch is still good (spec §7: an expired or eaten-up batch
 * stays behind), and whether the deterministic carried copy already exists.
 */
async function readCarry(tx: Transaction, hid: string, fromPeriodId: string, candidates: readonly string[], toPeriodId: string, now: number): Promise<Carry[]> {
  const carry: Carry[] = [];
  for (const id of candidates) {
    const s = await tx.get(doc(db, "households", hid, "planItems", id));
    const item = s.data() as StoredPlanItem | undefined;
    // Eating out (M9) belongs to its period: never carried.
    if (!item || !carriesOver(item) || item.periodId !== fromPeriodId) continue;
    if (item.kind === "leftover" && item.leftoverSupplyId) {
      const lo = (await tx.get(doc(db, "households", hid, "supply", item.leftoverSupplyId))).data() as { lots?: StoredLotLike[] } | undefined;
      const lots = (lo?.lots ?? []).map((l) => lotFromDoc(l, millis));
      if (unexpiredAmount(lots, now) <= 0) continue;
    }
    const c = await tx.get(doc(db, "households", hid, "planItems", carriedItemId(toPeriodId, id)));
    carry.push({ from: item, fromId: id, exists: c.exists() });
  }
  return carry;
}

/** Writes the carried copies (`<toPeriodId>_<fromId>`, `carriedFromId`); the originals stay in their period as history. */
function writeCarry(tx: Transaction, hid: string, toPeriodId: string, carry: readonly Carry[]): void {
  for (const c of carry) {
    if (c.exists) continue;
    tx.set(doc(db, "households", hid, "planItems", carriedItemId(toPeriodId, c.fromId)), { ...carryOver(c.from, c.fromId, toPeriodId), addedAt: c.from.addedAt ?? serverTimestamp() });
  }
}

/**
 * Restart (M26): the next period's documents to re-key, re-read inside the transaction: its plan items, its orders
 * still on their way, and its draft, each only while it still carries the old upcoming ID.
 */
async function readUpcoming(tx: Transaction, hid: string, fromId: string, itemIds: readonly string[], listIds: readonly string[]): Promise<DocumentReference[]> {
  const out: DocumentReference[] = [];
  for (const id of itemIds) {
    const ref = doc(db, "households", hid, "planItems", id);
    if ((await tx.get(ref)).data()?.periodId === fromId) out.push(ref);
  }
  for (const id of [...listIds.filter((x) => x !== DRAFT_ID && x !== NEXT_DRAFT_ID), NEXT_DRAFT_ID]) {
    const ref = doc(db, "households", hid, "groceryLists", id);
    const l = (await tx.get(ref)).data() as StoredList | undefined;
    if (l && l.periodId === fromId && (l.status === "ordered" || id === NEXT_DRAFT_ID)) out.push(ref);
  }
  return out;
}

export type BootstrapResult = "ok" | "rolled" | "offline" | "error";

/**
 * Runs when the app opens, regains focus, or comes back online. If the current period has ended (or there is none
 * yet), one transaction creates the next period with a budget snapshot, carries every still-planned item into it
 * with `carriedFromId` (leftovers only while their batch hasn't expired), and advances `currentPeriodId`; deterministic
 * IDs make concurrent runs harmless. Households
 * created before M2 also get the default stores here. Needs a connection; offline the ended period stays.
 */
export async function bootstrapHousehold(hid: string, now = Date.now()): Promise<BootstrapResult> {
  if (!isOnline()) return "offline";
  const hRef = doc(db, "households", hid);
  const h = (await getDoc(hRef)).data() as HouseholdDoc | undefined;
  if (!h) return "error";
  const curId = h.currentPeriodId;
  const cur = curId ? ((await getDoc(doc(db, "households", hid, "periods", curId))).data() as StoredPeriod | undefined) : undefined;
  const needPeriod = !cur || isEnded({ endMs: cur.end.toMillis() }, now);
  const needStores = !h.defaultStoreId;
  if (!needPeriod && !needStores) return "ok";

  // Queries can't run inside a client transaction: find the candidates first, re-check each inside it.
  const candidates = needPeriod && curId && cur ? await plannedCandidates(hid, curId) : [];
  // M26: the next period's items become current as they are when the new period is that period; when it was skipped
  // (nobody opened the app for a whole period), its still-planned items are carried like the current period's.
  const target = needPeriod && cur ? rolloverTarget({ endMs: cur.end.toMillis() }, h.periodDays, h.timezone, now) : null;
  const upcomingCandidates = target && !target.adopts ? await plannedCandidates(hid, target.upcomingId) : [];

  let rolled = false;
  await runTransaction(db, async (tx) => {
    const hs = await tx.get(hRef);
    const hd = hs.data() as HouseholdDoc | undefined;
    if (!hd) return;
    const update: Record<string, unknown> = {};
    // ---- reads
    const stillCurrent = hd.currentPeriodId === (curId ?? null);
    const t = needPeriod && stillCurrent && cur ? rolloverTarget({ endMs: cur.end.toMillis() }, hd.periodDays, hd.timezone, now) : null;
    const bounds = needPeriod && stillCurrent ? (t ? t.bounds : firstPeriod(now, hd.periodDays, hd.timezone)) : null;
    const pRef = bounds ? doc(db, "households", hid, "periods", bounds.id) : null;
    const pSnap = pRef ? await tx.get(pRef) : null;
    const carry = bounds && curId ? await readCarry(tx, hid, curId, candidates, bounds.id, now) : [];
    if (bounds && t && !t.adopts) carry.push(...(await readCarry(tx, hid, t.upcomingId, upcomingCandidates, bounds.id, now)));
    // The next period's draft becomes the current one (M26, R7.18): its lines, ticks and removed lines, plus the lines
    // added by hand to the old draft. A stale one (another upcoming ID) is left for the next-period view to restore.
    const nextDraft = bounds && t ? ((await tx.get(draftRef(hid, NEXT_DRAFT_ID))).data() as StoredList | undefined) : undefined;
    const adoptNext = !!t && !!nextDraft && nextDraft.periodId === t.upcomingId;
    const oldDraft = adoptNext ? ((await tx.get(draftRef(hid))).data() as StoredList | undefined) : undefined;
    const storeSnaps = !hd.defaultStoreId ? await Promise.all(DEFAULT_STORES.map((s) => tx.get(doc(db, "households", hid, "stores", s.id)))) : [];
    // ---- writes
    if (bounds && pRef && pSnap) {
      if (!pSnap.exists()) tx.set(pRef, { start: Timestamp.fromMillis(bounds.startMs), end: Timestamp.fromMillis(bounds.endMs), budgetCents: hd.budgetCents });
      writeCarry(tx, hid, bounds.id, carry);
      if (adoptNext && nextDraft) {
        const adopted = adoptDraft(oldDraft, nextDraft);
        tx.set(draftRef(hid), {
          periodId: bounds.id,
          status: "draft",
          createdAt: serverTimestamp(),
          items: adopted.items,
          ...(Object.keys(adopted.dismissedStaples).length ? { dismissedStaples: adopted.dismissedStaples } : {}),
        });
        tx.delete(draftRef(hid, NEXT_DRAFT_ID));
      }
      update.currentPeriodId = bounds.id;
      rolled = true;
    }
    if (!hd.defaultStoreId) {
      DEFAULT_STORES.forEach((s, i) => {
        if (!storeSnaps[i]?.exists()) tx.set(doc(db, "households", hid, "stores", s.id), { name: s.name, kind: s.kind, bulk: s.bulk });
      });
      update.defaultStoreId = DEFAULT_STORE_ID;
    }
    if (Object.keys(update).length) tx.update(hRef, update);
  });
  return rolled ? "rolled" : "ok";
}

// ---------- restart the period (R3.1, Settings → Household)

export type RestartResult = { kind: "noop" | "moved" | "restarted" | "offline" | "changed"; periodId?: string; carried?: number };

/**
 * "Restart period": ends the current period now and starts one of `periodDays` at local midnight today or tomorrow
 * (core `planRestart`). Uncooked planned items are carried exactly as the rollover carries them (same transaction
 * helpers, deterministic IDs, budget snapshot); cooked and eaten items stay in the old period, which ends where the
 * new one starts. A period that hasn't started yet (an earlier "Tomorrow") is moved instead. Needs a connection.
 * Returns "changed" when another member changed the current period in the meantime (nothing written).
 */
export async function restartPeriod(hid: string, day: RestartDay, now = Date.now()): Promise<RestartResult> {
  if (!isOnline()) return { kind: "offline" };
  const hRef = doc(db, "households", hid);
  const h = (await getDoc(hRef)).data() as HouseholdDoc | undefined;
  if (!h) throw new Error("Household not found");
  const curId = h.currentPeriodId;
  const candidates = curId ? await plannedCandidates(hid, curId) : [];
  // M26: the next period moves with the restart (its items, its draft and its orders keep being the next period's). Its
  // old ID comes from the current period as read now; the transaction re-checks it.
  const before = curId ? ((await getDoc(doc(db, "households", hid, "periods", curId))).data() as StoredPeriod | undefined) : undefined;
  const upcomingFrom = before ? upcomingPeriod({ endMs: before.end.toMillis() }, h.periodDays, h.timezone).id : null;
  const upcomingItems = upcomingFrom ? (await getDocs(query(collection(db, "households", hid, "planItems"), where("periodId", "==", upcomingFrom)))).docs.map((d) => d.id) : [];
  const upcomingLists = upcomingFrom ? (await getDocs(query(collection(db, "households", hid, "groceryLists"), where("periodId", "==", upcomingFrom)))).docs.map((d) => d.id) : [];
  return runTransaction(db, async (tx): Promise<RestartResult> => {
    // ---- reads
    const hd = (await tx.get(hRef)).data() as HouseholdDoc | undefined;
    if (!hd || (hd.currentPeriodId ?? null) !== (curId ?? null)) return { kind: "changed" };
    const curRef = curId ? doc(db, "households", hid, "periods", curId) : null;
    const cur = curRef ? ((await tx.get(curRef)).data() as StoredPeriod | undefined) : undefined;
    const plan = planRestart(cur ? { startMs: cur.start.toMillis(), endMs: cur.end.toMillis() } : null, now, day, hd.periodDays, hd.timezone);
    if (plan.kind === "noop") return { kind: "noop", ...(curId ? { periodId: curId } : {}) };
    const start = Timestamp.fromMillis(plan.bounds.startMs);
    const end = Timestamp.fromMillis(plan.bounds.endMs);
    const rekey = cur ? restartUpcoming({ endMs: cur.end.toMillis() }, plan, hd.periodDays, hd.timezone) : null;
    const moves = rekey && rekey.from === upcomingFrom ? await readUpcoming(tx, hid, rekey.from, upcomingItems, upcomingLists) : [];
    if (plan.kind === "move" && curRef && curId) {
      tx.update(curRef, { start, end, budgetCents: hd.budgetCents });
      if (rekey) for (const ref of moves) tx.update(ref, { periodId: rekey.to });
      return { kind: "moved", periodId: curId };
    }
    // A period ID is its start date; an earlier restart may have used it (then "date-2", …).
    const taken = new Set<string>();
    for (let n = 1; n < 20; n++) {
      const id = n === 1 ? plan.bounds.id : `${plan.bounds.id}-${n}`;
      if (!(await tx.get(doc(db, "households", hid, "periods", id))).exists()) break;
      taken.add(id);
    }
    const newId = periodIdFor(plan.bounds.id, (id) => taken.has(id));
    const carry = curId ? await readCarry(tx, hid, curId, candidates, newId, now) : [];
    // ---- writes
    tx.set(doc(db, "households", hid, "periods", newId), { start, end, budgetCents: hd.budgetCents });
    if (curRef && cur && plan.kind === "new") tx.update(curRef, { end: Timestamp.fromMillis(plan.oldEndMs) });
    writeCarry(tx, hid, newId, carry);
    if (rekey) for (const ref of moves) tx.update(ref, { periodId: rekey.to });
    tx.update(hRef, { currentPeriodId: newId });
    return { kind: "restarted", periodId: newId, carried: carry.length };
  });
}

// ---------- move to the next period (M31, R3.5, R7.21)

export type MoveResult =
  | { kind: "moved"; meals: number; lines: number; undo: () => Promise<"undone" | "changed"> }
  | { kind: "nothing" | "offline" | "changed" };

/**
 * Move to next period: this period's still-planned meals and eating out (`movesToNext`; leftovers stay) get the next
 * period's ID, as a restart re-keys them (R3.1), so its list, budget and coverage include them now. With `list` (the
 * Grocery page), the current draft's lines go to the next draft too (core `moveDraft`). One transaction, re-checked
 * inside it; "changed" when the current period changed meanwhile. Needs a connection, like the rollover. The result's
 * `undo` puts the meals and lines back (the banner's Undo).
 */
export async function moveToNextPeriod(hid: string, opts: { list?: boolean } = {}): Promise<MoveResult> {
  if (!isOnline()) return { kind: "offline" };
  const hRef = doc(db, "households", hid);
  const h = (await getDoc(hRef)).data() as HouseholdDoc | undefined;
  const curId = h?.currentPeriodId;
  if (!h || !curId) return { kind: "changed" };
  const pRef = doc(db, "households", hid, "periods", curId);
  const candidates = await plannedCandidates(hid, curId);
  return runTransaction(db, async (tx): Promise<MoveResult> => {
    // ---- reads
    const hd = (await tx.get(hRef)).data() as HouseholdDoc | undefined;
    const cur = (await tx.get(pRef)).data() as StoredPeriod | undefined;
    if (!hd || hd.currentPeriodId !== curId || !cur) return { kind: "changed" };
    const up = upcomingPeriod({ endMs: cur.end.toMillis() }, hd.periodDays, hd.timezone);
    const refs: DocumentReference[] = [];
    for (const id of candidates) {
      const ref = doc(db, "households", hid, "planItems", id);
      const it = (await tx.get(ref)).data() as StoredPlanItem | undefined;
      if (it && it.periodId === curId && movesToNext(it)) refs.push(ref);
    }
    const curDraft = opts.list ? ((await tx.get(draftRef(hid))).data() as StoredList | undefined) : undefined;
    const nextDraft = opts.list ? ((await tx.get(draftRef(hid, NEXT_DRAFT_ID))).data() as StoredList | undefined) : undefined;
    const draftLines = curDraft && curDraft.periodId === curId ? Object.values(curDraft.items ?? {}) : [];
    // Lines taken off with their × (M17) move too, still off; the count is what the list shows.
    const lines = draftLines.filter((it) => !isRemoved(it)).length;
    if (!refs.length && !draftLines.length) return { kind: "nothing" };
    // ---- writes
    for (const ref of refs) tx.update(ref, { periodId: up.id });
    let move: DraftMove | null = null;
    if (draftLines.length && curDraft) {
      const stale = !!nextDraft && nextDraft.periodId !== up.id;
      const r = moveDraft(curDraft, nextDraft, { nextStartMs: up.startMs, stale });
      move = r.move;
      tx.set(draftRef(hid, NEXT_DRAFT_ID), {
        periodId: up.id,
        status: "draft",
        createdAt: nextDraft?.createdAt ?? serverTimestamp(),
        items: r.nextItems,
        ...(Object.keys(r.nextDismissed).length ? { dismissedStaples: r.nextDismissed } : {}),
      });
      tx.update(draftRef(hid), { items: {}, dismissedStaples: r.currentDismissed });
    }
    const itemIds = refs.map((r) => r.id);
    return { kind: "moved", meals: refs.length, lines, undo: () => undoMove(hid, curId, up.id, itemIds, move) };
  });
}

/** Undo of `moveToNextPeriod`: the meals still in the next period go back, and the lines as they were at the move. */
async function undoMove(hid: string, curId: string, upId: string, itemIds: readonly string[], move: DraftMove | null): Promise<"undone" | "changed"> {
  const hRef = doc(db, "households", hid);
  return runTransaction(db, async (tx) => {
    const hd = (await tx.get(hRef)).data() as HouseholdDoc | undefined;
    if (hd?.currentPeriodId !== curId) return "changed";
    const back: DocumentReference[] = [];
    for (const id of itemIds) {
      const ref = doc(db, "households", hid, "planItems", id);
      const it = (await tx.get(ref)).data() as StoredPlanItem | undefined;
      if (it && it.periodId === upId && it.status === "planned") back.push(ref);
    }
    const curSnap = move ? await tx.get(draftRef(hid)) : null;
    const nextSnap = move ? await tx.get(draftRef(hid, NEXT_DRAFT_ID)) : null;
    for (const ref of back) tx.update(ref, { periodId: curId });
    if (move) {
      const u = unmoveDraft(move);
      const cur: unknown[] = [];
      for (const [id, it] of Object.entries(u.currentItems)) cur.push(new FieldPath("items", id), it);
      for (const [id, until] of Object.entries(u.currentDismissed)) cur.push(new FieldPath("dismissedStaples", id), until ?? deleteField());
      if (curSnap?.exists() && cur.length) {
        const [f, v, ...rest] = cur as [FieldPath, unknown, ...unknown[]];
        tx.update(draftRef(hid), f, v, ...rest);
      }
      const next: unknown[] = [];
      for (const [id, it] of Object.entries(u.nextItems)) next.push(new FieldPath("items", id), it ?? deleteField());
      if (nextSnap?.exists() && next.length) {
        const [f, v, ...rest] = next as [FieldPath, unknown, ...unknown[]];
        tx.update(draftRef(hid, NEXT_DRAFT_ID), f, v, ...rest);
      }
    }
    return "undone";
  });
}

// ---------- Create meal (R5.7, R5.8)

/** Eating out (M9, R6.23): a plan item with no recipes that covers one slot of its meal type. */
export async function addEatingOut(hid: string, periodId: string, input: EatingOutInput, uid: string): Promise<string> {
  const ref = doc(collection(db, "households", hid, "planItems"));
  await setDoc(ref, { ...buildEatingOut(input, { periodId, uid }), addedAt: serverTimestamp() });
  return ref.id;
}

export async function createMeal(
  hid: string,
  periodId: string,
  input: CreateMealInput,
  uid: string,
  recipes: (id: string) => CoverageRecipe | undefined,
): Promise<{ planItemId: string; mealId?: string }> {
  const b = writeBatch(db);
  let mealId = input.savedMealId;
  let created: string | undefined;
  if (input.saveAsMeal && !input.savedMealId) {
    const mRef = doc(collection(db, "meals"));
    mealId = mRef.id;
    created = mRef.id;
    b.set(mRef, { ...newMeal(input.name ?? "", input.recipes, uid, input.sides), createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
  }
  const item = buildPlanItem(input, { periodId, uid, recipes, ...(mealId ? { savedMealId: mealId } : {}) });
  const iRef = doc(collection(db, "households", hid, "planItems"));
  b.set(iRef, { ...item, addedAt: serverTimestamp() });
  await b.commit();
  return { planItemId: iRef.id, ...(created ? { mealId: created } : {}) };
}

/** Field-level update; `sides: []` removes the field (sides only exist when there are some). */
export function updatePlanItem(hid: string, id: string, patch: Partial<Pick<PlanItemDoc, "servings" | "mealType" | "coverage" | "name" | "savedMealId" | "sides">>) {
  const { sides, ...rest } = patch;
  return updateDoc(doc(db, "households", hid, "planItems", id), { ...rest, ...(sides !== undefined ? { sides: sides.length ? cleanSides(sides) : deleteField() } : {}) });
}

export function removePlanItem(hid: string, id: string) {
  return deleteDoc(doc(db, "households", hid, "planItems", id));
}

/** Restores a removed plan item (the Undo in the removal banner). */
export function restorePlanItem(hid: string, id: string, item: StoredPlanItem) {
  return setDoc(doc(db, "households", hid, "planItems", id), item);
}

/** "Save as meal" for an unsaved planned item (R5.8): adds a reusable copy and links the item to it. */
export async function saveItemAsMeal(hid: string, itemId: string, name: string, recipes: readonly RecipeRef[], uid: string, sides?: readonly MealSide[]): Promise<string> {
  const b = writeBatch(db);
  const mRef = doc(collection(db, "meals"));
  b.set(mRef, { ...newMeal(name, recipes, uid, sides), createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
  b.update(doc(db, "households", hid, "planItems", itemId), { savedMealId: mRef.id, name: name.trim() });
  await b.commit();
  return mRef.id;
}

// ---------- saved meals

export function updateMeal(id: string, patch: Partial<Pick<MealDoc, "name" | "recipes" | "sides">>, uid: string) {
  const { sides, ...rest } = patch;
  return updateDoc(doc(db, "meals", id), { ...rest, ...(sides !== undefined ? { sides: sides.length ? cleanSides(sides) : deleteField() } : {}), updatedBy: uid, updatedAt: serverTimestamp() });
}

export function deleteMeal(id: string) {
  return deleteDoc(doc(db, "meals", id));
}

export function useMealFavourites(hid: string | null) {
  const q = useLiveQuery<{ type: string; targetId: string }>(hid ? collection(db, "households", hid, "favourites") : null, hid ? `households/${hid}/favourites` : null);
  // One Set per snapshot, not per render, so memos that depend on it hold (M23).
  return useMemo(() => new Set((q.docs ?? []).filter((d) => d.data.type === "meal").map((d) => d.data.targetId)), [q.docs]);
}

export async function setMealFavourite(hid: string, mealId: string, on: boolean): Promise<void> {
  const ref = doc(db, "households", hid, "favourites", `meal_${mealId}`);
  if (on) await setDoc(ref, { type: "meal", targetId: mealId });
  else await deleteDoc(ref);
}

// ---------- household settings (R11.5, R11.6, R11.11–R11.13, R11.1)

export async function saveHouseholdSettings(
  hid: string,
  patch: Partial<Pick<HouseholdDoc, "name" | "periodDays" | "budgetCents" | "timezone" | "plannedMealTypes">>,
  currentPeriodId: string | null,
): Promise<void> {
  const b = writeBatch(db);
  b.update(doc(db, "households", hid), patch);
  // The current period's budget follows a budget change; a new length applies from the next period.
  if (patch.budgetCents !== undefined && currentPeriodId) b.update(doc(db, "households", hid, "periods", currentPeriodId), { budgetCents: patch.budgetCents });
  await b.commit();
}

export function saveTools(hid: string, tools: string[]) {
  return updateDoc(doc(db, "households", hid), { "settings.tools": tools });
}

// ---------- M5: preferences, weights, protein goals, PC Express store, alert dismissals, optimiser sets

/** Food preferences (R11.2): likes, dislikes, diets, written whole (the lists are small). */
export function savePreferences(hid: string, prefs: { likes: string[]; dislikes: string[]; diets: string[] }) {
  return updateDoc(doc(db, "households", hid), { "settings.preferences": prefs });
}

/** Suggestion weights (R6.12, R11.3): { factor: 0..5 }. */
export function saveWeights(hid: string, weights: Record<string, number>) {
  return updateDoc(doc(db, "households", hid), { "settings.scoreWeights": weights });
}

/** Protein goals per meal type (R6.14, R11.4): grams per serving; a missing type is "off". */
export function saveProteinGoals(hid: string, goals: Partial<Record<string, number>>) {
  const clean = Object.fromEntries(Object.entries(goals).filter(([, v]) => typeof v === "number" && v > 0));
  return updateDoc(doc(db, "households", hid), { "settings.proteinGoals": clean });
}

/** Fibre goals per meal type (M9, R6.26): as protein; a missing type is "off". */
export function saveFibreGoals(hid: string, goals: Partial<Record<string, number>>) {
  const clean = Object.fromEntries(Object.entries(goals).filter(([, v]) => typeof v === "number" && v > 0));
  return updateDoc(doc(db, "households", hid), { "settings.fibreGoals": clean });
}

/** Nutrition tracking on/off (M9, R6.27): only the switch; goals and recipe data stay. */
export function saveNutrition(hid: string, on: boolean) {
  return updateDoc(doc(db, "households", hid), { "settings.nutrition": on });
}

/** Suggest substitutions (M28, R11.20). */
export function saveSubstitutions(hid: string, on: boolean) {
  return updateDoc(doc(db, "households", hid), { "settings.substitutions": on });
}

/** The household's PC Express store (R6.22). */
/** Instructions added to the list copied for ChatGPT (R7.5); "" removes them. */
export function saveChatgptInstructions(hid: string, text: string) {
  const v = text.trim().slice(0, COPY_INSTRUCTIONS_MAX);
  return updateDoc(doc(db, "households", hid), { "settings.chatgptInstructions": v ? v : deleteField() });
}

export function savePcxStore(hid: string, pcxStoreId: string, pcxStoreName: string) {
  return updateDoc(doc(db, "households", hid), { pcxStoreId, pcxStoreName: pcxStoreName.slice(0, 120) });
}

/** Dismisses expiry alerts for the rest of the period (R6.13): their lot IDs go on the period document. */
export function dismissExpiryAlert(hid: string, periodId: string, lotIds: readonly string[]) {
  return updateDoc(doc(db, "households", hid, "periods", periodId), { dismissedLots: arrayUnion(...lotIds) });
}

/**
 * Accepts an optimiser set (R6.20): every recipe becomes its own planned meal, in one batch. Coverage needs each
 * recipe's leftover estimate, so the recipe documents are read first (public gets, cached).
 */
export async function addOptimiserSet(hid: string, periodId: string, uid: string, recipeIds: readonly string[], mealType: MealType): Promise<string[]> {
  const docs = await Promise.all(recipeIds.map((id) => getDoc(doc(db, "recipes", id))));
  const info = new Map(docs.filter((d) => d.exists()).map((d) => [d.id, d.data() as CoverageRecipe & { servings?: number }]));
  const b = writeBatch(db);
  const ids: string[] = [];
  for (const recipeId of recipeIds) {
    // M30 (R11.12): each recipe at the servings it's written for.
    const servings = Math.min(SERVINGS_MAX, Math.max(1, Math.round(info.get(recipeId)?.servings ?? DEFAULT_SERVINGS)));
    const item = buildPlanItem({ recipes: [{ recipeId, servingsMultiplier: 1 }], mealType, servings, saveAsMeal: false }, { periodId, uid, recipes: (id) => info.get(id) });
    const ref = doc(collection(db, "households", hid, "planItems"));
    ids.push(ref.id);
    b.set(ref, { ...item, addedAt: serverTimestamp() });
  }
  await b.commit();
  return ids;
}

// ---------- stores, rules, mappings (R7.3, R7.4, R11.7)

export function saveStore(hid: string, id: string | null, store: StoreDoc) {
  return setDoc(id ? doc(db, "households", hid, "stores", id) : doc(collection(db, "households", hid, "stores")), store);
}
export function deleteStore(hid: string, id: string) {
  return deleteDoc(doc(db, "households", hid, "stores", id));
}
export function setDefaultStore(hid: string, id: string) {
  return updateDoc(doc(db, "households", hid), { defaultStoreId: id });
}

/** Category rules are keyed `cat_<category>`, ingredient rules `ing_<id>`: one rule per target. */
export function ruleId(match: SourcingRuleDoc["match"]): string {
  return "category" in match ? `cat_${match.category}` : `ing_${match.ingredientId}`;
}
export function saveRule(hid: string, rule: SourcingRuleDoc) {
  return setDoc(doc(db, "households", hid, "sourcingRules", ruleId(rule.match)), rule);
}
export function deleteRule(hid: string, id: string) {
  return deleteDoc(doc(db, "households", hid, "sourcingRules", id));
}

/**
 * Saves a brand mapping. M27: an edit that keeps the same product (code and pack) merges, so the function-written price
 * history and last paid price stay; a different product replaces the document and starts its history afresh.
 */
export function saveMapping(hid: string, ingredientId: string, m: BrandMappingDoc, uid: string, prev?: BrandMappingDoc) {
  const data: Record<string, unknown> = { productName: m.productName.trim(), packAmount: m.packAmount, packMeasure: m.packMeasure, storeId: m.storeId, updatedBy: uid, updatedAt: serverTimestamp() };
  if (m.productCode) data.productCode = m.productCode;
  const same = !!prev && (prev.productCode ?? "") === (m.productCode ?? "") && prev.packAmount === m.packAmount && prev.packMeasure === m.packMeasure;
  const ref = doc(db, "households", hid, "brandMappings", ingredientId);
  return same ? setDoc(ref, data, { merge: true }) : setDoc(ref, data);
}
export function deleteMapping(hid: string, ingredientId: string) {
  return deleteDoc(doc(db, "households", hid, "brandMappings", ingredientId));
}

// ---------- grocery lists (§8, R7.1, R7.5, R7.6)

const draftRef = (hid: string, id: string = DRAFT_ID) => doc(db, "households", hid, "groceryLists", id);

/**
 * Regenerate (§8) in a transaction: read the stored draft, merge the generated plan lines into it (core `mergeDraft`:
 * manual lines and ticks kept), write only what changed. A tick or another member's regeneration in between makes the
 * transaction retry on fresh data, so nobody's tick is overwritten. Needs a connection; offline the page still shows
 * the computed lines and the draft catches up later.
 */
export async function syncDraft(hid: string, periodId: string, generated: Record<string, GroceryItem>, opts: { restore?: boolean; draftId?: string } = {}): Promise<void> {
  if (!isOnline()) return;
  const ref = draftRef(hid, opts.draftId);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    const stored = snap.data() as StoredList | undefined;
    if (!stored) {
      tx.set(ref, { periodId, status: "draft", createdAt: serverTimestamp(), items: generated });
      return;
    }
    // Removed lines (M17, R7.13) come back on Regenerate (`restore`) and with a new period's list.
    const { set, remove } = mergeDraft(stored.items ?? {}, generated, { restore: opts.restore || stored.periodId !== periodId });
    const args: unknown[] = [];
    for (const [id, it] of Object.entries(set)) args.push(new FieldPath("items", id), it);
    for (const id of remove) args.push(new FieldPath("items", id), deleteField());
    if (stored.periodId !== periodId) args.push(new FieldPath("periodId"), periodId);
    // Regenerate puts removed staples back too (R7.12, R7.13).
    if (opts.restore && stored.dismissedStaples && Object.keys(stored.dismissedStaples).length) args.push(new FieldPath("dismissedStaples"), deleteField());
    if (!args.length) return;
    const [f, v, ...rest] = args as [FieldPath, unknown, ...unknown[]];
    tx.update(ref, f, v, ...rest);
  });
}

/** Writes one whole line into the draft (creating the draft if needed; merge, never replace). */
export async function addLine(hid: string, periodId: string, id: string, item: GroceryItem, draftExists: boolean, draftId: string = DRAFT_ID): Promise<void> {
  if (draftExists) await updateDoc(draftRef(hid, draftId), new FieldPath("items", id), item);
  // Two quick writes can both think the draft is missing: merge so neither replaces the other.
  else await setDoc(draftRef(hid, draftId), { periodId, status: "draft", createdAt: serverTimestamp(), items: { [id]: item } }, { merge: true });
}

export async function addManualItem(hid: string, periodId: string, item: GroceryItem, draftExists: boolean, draftId: string = DRAFT_ID): Promise<string> {
  const id = `manual_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  await addLine(hid, periodId, id, item, draftExists, draftId);
  return id;
}

/**
 * Removes a staple line from the draft and keeps it off until `untilMs` (M10, R7.12), in one write. Expired entries
 * are pruned on the way.
 */
export function dismissStaple(hid: string, itemId: string, ingredientId: string, untilMs: number, current: Readonly<Record<string, number>> | undefined, nowMs: number, draftId: string = DRAFT_ID) {
  const args: unknown[] = [new FieldPath("dismissedStaples", ingredientId), Math.round(untilMs)];
  for (const [id, until] of Object.entries(current ?? {})) if (until <= nowMs && id !== ingredientId) args.push(new FieldPath("dismissedStaples", id), deleteField());
  return updateDoc(draftRef(hid, draftId), new FieldPath("items", itemId), deleteField(), ...args);
}

/**
 * The × on a plan line (M17, R7.13): the line stays on the stored draft flagged `removed`, so regeneration doesn't add
 * it back; `removed: false` (Undo) shows it again. Supply is not touched.
 */
export function setLineRemoved(hid: string, itemId: string, removed: boolean, draftId: string = DRAFT_ID) {
  return updateDoc(draftRef(hid, draftId), new FieldPath("items", itemId, "removed"), removed ? true : deleteField());
}

export function removeItem(hid: string, listId: string, itemId: string) {
  return updateDoc(doc(db, "households", hid, "groceryLists", listId), new FieldPath("items", itemId), deleteField());
}

export function tickItem(hid: string, listId: string, itemId: string, checked: boolean, uid: string) {
  return updateDoc(
    doc(db, "households", hid, "groceryLists", listId),
    new FieldPath("items", itemId, "checked"),
    checked,
    new FieldPath("items", itemId, "checkedBy"),
    checked ? uid : deleteField(),
  );
}

/**
 * Orders one store's lines (R7.14): they move from the draft into a new ordered list for that store; every other line
 * (other stores, and the removed lines of M17) stays on the draft. The Copy button (R7.5) and "Mark ordered" both come
 * here. M23: a transaction that re-reads the draft and orders only the lines still on it (core `orderableLines`), so two
 * members pressing at once can't put the same lines on two ordered lists. Returns null when nothing was left to order
 * (someone else just ordered it). Needs a connection.
 */
export async function orderDraft(hid: string, periodId: string, storeId: string, shown: Record<string, GroceryItem>, uid: string, draftId: string = DRAFT_ID): Promise<{ listId: string; count: number } | null> {
  const ref = doc(collection(db, "households", hid, "groceryLists"));
  return runTransaction(db, async (tx) => {
    const draft = (await tx.get(draftRef(hid, draftId))).data() as StoredList | undefined;
    const items = orderableLines(draft?.items, shown);
    const ids = Object.keys(items);
    if (!ids.length) return null;
    tx.set(ref, { periodId, status: "ordered", storeId, createdAt: serverTimestamp(), orderedAt: serverTimestamp(), orderedBy: uid, items });
    const [first, ...rest] = ids;
    tx.update(draftRef(hid, draftId), new FieldPath("items", first!), deleteField(), ...rest.flatMap((id) => [new FieldPath("items", id), deleteField()]));
    return { listId: ref.id, count: ids.length };
  });
}

/**
 * Undo: the order wasn't placed. Its items go back into the draft (ticks kept) and the ordered list is deleted, in one
 * transaction (M23): a list already undone elsewhere or received meanwhile is left alone ("gone" / "received").
 */
export async function undoOrder(hid: string, listId: string, draftId: string = DRAFT_ID): Promise<"undone" | "gone" | "received"> {
  const ref = doc(db, "households", hid, "groceryLists", listId);
  return runTransaction(db, async (tx) => {
    const list = (await tx.get(ref)).data() as StoredList | undefined;
    if (!list) return "gone";
    if (list.status !== "ordered") return "received";
    const dRef = draftRef(hid, draftId);
    const draft = await tx.get(dRef);
    const entries = Object.entries(list.items ?? {});
    if (entries.length) {
      if (draft.exists()) {
        const args: unknown[] = [];
        for (const [id, it] of entries) args.push(new FieldPath("items", id), it);
        const [f, v, ...rest] = args as [FieldPath, unknown, ...unknown[]];
        tx.update(dRef, f, v, ...rest);
      } else {
        tx.set(dRef, { periodId: list.periodId, status: "draft", createdAt: serverTimestamp(), items: list.items });
      }
    }
    tx.delete(ref);
    return "undone";
  });
}

/**
 * "Save this meal?" from the review flow (R5.8): writes the saved meal and points the plan item at it. Returns the new
 * meal's ID at once (writes queue offline); a plan item that's gone since is skipped.
 */
export function saveMealFromReview(hid: string, planItemId: string | undefined, name: string, recipes: readonly RecipeRef[], uid: string, sides?: readonly MealSide[]): string {
  const mRef = doc(collection(db, "meals"));
  void setDoc(mRef, { ...newMeal(name, recipes, uid, sides), createdAt: serverTimestamp(), updatedAt: serverTimestamp() }).catch((e) => console.error("save meal failed", e));
  if (planItemId) void updateDoc(doc(db, "households", hid, "planItems", planItemId), { savedMealId: mRef.id, name: name.trim() }).catch(() => undefined);
  return mRef.id;
}
