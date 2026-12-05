// "Move to next period" (M31, PRD R3.5, R7.21): on the Plan page it moves this period's uncooked meals to the next
// period; on the Grocery page (`list`) the list's lines go with them. A confirmation with the counts first, then one
// transaction (`moveToNextPeriod`) and a banner with Undo. Needs a connection, like Restart period.
import * as React from "react";
import { formatPeriodRange } from "@solving-food/core";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useNotify } from "@/components/notifications-context";
import { moveToNextPeriod } from "@/data/plan";
import { useOnline } from "@/hooks/useOnline";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function MoveToNextPeriod({
  hid,
  list,
  meals,
  lines = 0,
  next,
  tz,
  className,
}: {
  hid: string;
  /** The Grocery page's button: the list's lines move too. */
  list?: boolean;
  /** Uncooked meals and eating out this period (what moves). */
  meals: number;
  /** Lines on this period's list (Grocery page). */
  lines?: number;
  next: { startMs: number; endMs: number } | null;
  tz: string;
  className?: string;
}) {
  const notify = useNotify();
  const online = useOnline();
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  if (!meals && !(list && lines)) return null;
  const range = next ? ` (${formatPeriodRange(next.startMs, next.endMs, tz)})` : "";
  const what = list ? [lines ? plural(lines, "line") : null, meals ? plural(meals, "meal") : null].filter(Boolean).join(" and ") : plural(meals, "meal");

  const confirm = async () => {
    setBusy(true);
    try {
      const r = await moveToNextPeriod(hid, { list: !!list });
      if (r.kind !== "moved") {
        if (r.kind === "offline") notify({ kind: "error", message: "You're offline. Move to the next period when you're back online." });
        else if (r.kind === "changed") notify({ kind: "error", message: "The period just changed. Check the Plan page and try again." });
        else notify({ kind: "info", message: "Nothing left to move" });
      } else {
        const moved = list ? [r.lines ? plural(r.lines, "line") : null, r.meals ? plural(r.meals, "meal") : null].filter(Boolean).join(" and ") : plural(r.meals, "meal");
        notify({
          kind: "success",
          message: `Moved ${moved} to the next period`,
          action: {
            label: "Undo",
            run: () =>
              void r
                .undo()
                .then((u) => u === "changed" && notify({ kind: "error", message: "The period changed since: nothing to undo" }))
                .catch((e) => notify({ kind: "error", message: `Couldn't undo: ${(e as Error).message}` })),
          },
        });
      }
      setOpen(false);
    } catch (e) {
      notify({ kind: "error", message: `Couldn't move to the next period: ${(e as Error).message}` });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button variant="secondary" size="sm" className={className} disabled={!online || busy} onClick={() => setOpen(true)} data-testid="move-to-next">
        Move to next period
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={(o) => !o && !busy && setOpen(false)}
        title={list ? "Move the list to the next period?" : "Move the plan to the next period?"}
        confirmLabel={busy ? "Moving…" : `Move ${what}`}
        busy={busy}
        onConfirm={() => void confirm()}
      >
        {list ? (
          <p className="m-0">
            {lines ? `This period's ${plural(lines, "line")} move${lines === 1 ? "s" : ""} to the next period's list${range}` : `The list moves to the next period${range}`}
            {meals ? `, with the ${plural(meals, "uncooked meal")} ${meals === 1 ? "it's" : "they're"} for` : ""}. Order them there before it starts.
          </p>
        ) : (
          <p className="m-0">
            {plural(meals, "uncooked meal")} move{meals === 1 ? "s" : ""} to the next period{range}: its list and budget include them, this period&apos;s
            don&apos;t.
          </p>
        )}
        <p className="m-0 mt-2 text-sub">{list ? "Staples come off this list until then. " : ""}Leftovers and cooked meals stay in this period.</p>
      </ConfirmDialog>
    </>
  );
}
