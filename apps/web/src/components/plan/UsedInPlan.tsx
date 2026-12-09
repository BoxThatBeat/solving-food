// <UsedInPlan> (PRD R8.20, R7.22): the planned meals that use an ingredient, under an opened Supply item or grocery
// line: each recipe (a link to it) with its slot and the amount it needs.
import { Link } from "@tanstack/react-router";
import { Badge, SectionLabel } from "@/components/ui/chip";
import type { PlanUse } from "@/data/planUses";

export function UsedInPlan({ rows, loading, format, showPeriod }: { rows: readonly PlanUse[]; loading?: boolean; format: (canonicalAmount: number) => string; /** Mark the next period's meals. */ showPeriod?: boolean }) {
  return (
    <section aria-label="Used in the plan" className="flex flex-col gap-1" data-testid="used-in">
      <SectionLabel>Used in the plan</SectionLabel>
      {rows.length ? (
        <ul className="m-0 flex list-none flex-col p-0">
          {rows.map((r) => {
            const text = (
              <>
                <span className="text-[0.8125rem] leading-tight font-extrabold text-ink">{r.title}</span>
                <span className="flex flex-wrap items-center gap-1 tabular-nums text-[0.6875rem] font-semibold text-sub">
                  {r.detail}
                  {showPeriod && r.next ? <Badge className="bg-base text-ink">Next period</Badge> : null}
                </span>
              </>
            );
            const cls = "flex min-h-11 min-w-0 flex-1 flex-col justify-center gap-0.5";
            return (
              <li key={r.key} className="flex items-center justify-between gap-2 border-b border-dashed border-line/40 py-0.5 last:border-b-0" data-testid="used-in-row">
                {r.recipeId ? (
                  <Link to="/recipes/$id" params={{ id: r.recipeId }} className={`${cls} [&>span:first-child]:underline`}>
                    {text}
                  </Link>
                ) : (
                  <span className={cls}>{text}</span>
                )}
                {r.amount > 1e-6 ? <span className="flex-none tabular-nums text-[0.8125rem] font-extrabold whitespace-nowrap">{format(r.amount)}</span> : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <span className="text-[0.8125rem] font-semibold text-sub">{loading ? "Loading…" : "No planned meal uses it."}</span>
      )}
    </section>
  );
}
