// Which planned meals use each ingredient (PRD R8.20, R7.22): the rows under an opened Supply item or grocery line.
// Core `usesFor` over the shared plan models (planned, uncooked meals only), named from the plan's recipe documents.
import { useMemo } from "react";
import { usesFor, type PeriodView } from "@solving-food/core";
import { useNextPlanModel, usePlanModel, type PlanModel } from "./planModel";

export interface PlanUse {
  key: string;
  /** The recipe to link to; a side has none. */
  recipeId?: string;
  /** The recipe's title, or the meal's name for a side. */
  title: string;
  /** "Dinner · 4 servings", "As a side · Dinner · 4 servings · optional". */
  detail: string;
  /** Canonical amount; 0 when the recipe gives none. */
  amount: number;
  /** In the next period's plan (M26). */
  next: boolean;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function rowsOf(m: PlanModel, next: boolean, out: Map<string, PlanUse[]>): void {
  const items = new Map(m.items.map((i) => [i.id, i.data]));
  for (const [ingredientId, uses] of usesFor(m.inputs, m.ctx)) {
    const rows = out.get(ingredientId) ?? [];
    for (const u of uses) {
      const item = items.get(u.planItemId);
      if (!item) continue;
      const slot = `${cap(item.mealType)} · ${item.servings} serving${item.servings === 1 ? "" : "s"}`;
      const meal = item.name || item.recipes.map((r) => m.recipes.get(r.recipeId)?.title).filter(Boolean).join(" + ") || "A meal";
      rows.push({
        key: `${u.planItemId}:${u.recipeId ?? "side"}`,
        ...(u.recipeId ? { recipeId: u.recipeId } : {}),
        title: u.recipeId ? (m.recipes.get(u.recipeId)?.title ?? "Recipe") : meal,
        detail: `${u.recipeId ? "" : "As a side · "}${slot}${u.optional ? " · optional" : ""}`,
        amount: u.amount,
        next,
      });
    }
    out.set(ingredientId, rows);
  }
}

/**
 * The uses per ingredient ID for one period's plan, or for both ("both": this period's first, then the next
 * period's, which is only listened to while this is mounted).
 */
export function usePlanUses(scope: PeriodView | "both"): { uses: ReadonlyMap<string, PlanUse[]>; loading: boolean } {
  const cur = usePlanModel();
  const wantNext = scope !== "current" && !!cur.upcoming;
  const nxt = useNextPlanModel(wantNext);
  return useMemo(() => {
    const uses = new Map<string, PlanUse[]>();
    if (scope !== "next") rowsOf(cur, false, uses);
    if (wantNext) rowsOf(nxt, true, uses);
    return { uses, loading: (scope !== "next" && cur.loading) || (wantNext && nxt.loading) };
  }, [scope, cur, nxt, wantNext]);
}
