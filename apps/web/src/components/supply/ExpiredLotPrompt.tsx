// <ExpiredLotPrompt> (PRD R8.15, R8.19; TECHNICAL_SPECS §12): one row per expired lot, on Supply and Plan. Still good
// extends the expiry +3 days with `extendExpiry`; Set the real date (M31) sends `learnExpiry`, which also teaches the
// ingredient its shelf life from when this purchase was bought, so its other purchases and the next ones stop being
// called expired too early; Used / threw out records a `discard`. Nothing is ever discarded automatically, and until
// one is chosen the lot shows as expired and doesn't count.
import * as React from "react";
import { addDays, addLocalDays, daysBetween, EXTEND_DEFAULT_DAYS, isThawed, localDate, localMidnight, SHELF_LIFE_MAX_DAYS } from "@solving-food/core";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useNotify } from "@/components/notifications-context";
import { sendCommand } from "@/data/supply";
import { amountText, dateText, LOCATION_LABEL, type ExpiredEntry } from "./format";

export function ExpiredLotPrompts({ entries, hid, uid, tz, nowMs }: { entries: ExpiredEntry[]; hid: string; uid: string; tz: string; nowMs: number }) {
  if (!entries.length) return null;
  return (
    <section aria-label="Expired in supply" className="flex flex-col overflow-hidden rounded-ui border-bw bg-base shadow-hard" data-testid="expired-prompts">
      <div className="border-b-2 border-line bg-red-soft px-3 py-1.5 tabular-nums text-[0.625rem] font-bold tracking-[0.03125rem] text-onc">
        Expired · not counted until you say
      </div>
      {entries.map((e, i) => (
        <ExpiredRow key={`${e.item.id}/${e.lot.lotId}`} e={e} first={i === 0} hid={hid} uid={uid} tz={tz} nowMs={nowMs} />
      ))}
    </section>
  );
}

function ExpiredRow({ e, first, hid, uid, tz, nowMs }: { e: ExpiredEntry; first: boolean; hid: string; uid: string; tz: string; nowMs: number }) {
  const notify = useNotify();
  const [picking, setPicking] = React.useState(false);
  const today = localDate(nowMs, tz);
  const [date, setDate] = React.useState(localDate(addLocalDays(nowMs, EXTEND_DEFAULT_DAYS, tz), tz));
  const name = e.item.label.charAt(0).toUpperCase() + e.item.label.slice(1);
  // A leftover or a thawed lot has no shelf life to learn: its date only, and only a day still to come.
  const frozen = !!e.lot.frozenAtMs;
  const learns = !!e.item.ingredientId && !isThawed(e.lot);
  const from = localDate(frozen ? e.lot.frozenAtMs! : e.lot.acquiredAtMs, tz);
  const minDate = learns ? from : addDays(today, 1);
  const maxDate = addDays(from, SHELF_LIFE_MAX_DAYS - 1);
  const ok = !!date && date >= minDate && date <= maxDate;
  const days = ok ? daysBetween(from, date) + 1 : null;
  const where = frozen ? "freezer" : LOCATION_LABEL[e.lot.location].toLowerCase();
  const stillGood = () => {
    const until = addLocalDays(nowMs, EXTEND_DEFAULT_DAYS, tz);
    sendCommand(hid, uid, "extendExpiry", { supplyId: e.item.id, lotId: e.lot.lotId });
    notify({ kind: "success", message: `${name} counts again until ${dateText(until, tz)}` });
  };
  const setReal = () => {
    if (!ok) return;
    // The lot counts until the midnight after its last good day (R8.15).
    const until = localMidnight(addDays(date, 1), tz);
    sendCommand(hid, uid, "learnExpiry", { supplyId: e.item.id, lotId: e.lot.lotId, until });
    const past = until <= nowMs;
    notify({
      kind: "success",
      message: learns
        ? `${name} keeps ${days} day${days === 1 ? "" : "s"} in the ${where}${past ? " · this one has expired" : ` · good until ${dateText(localMidnight(date, tz), tz)}`}`
        : `${name} counts again until ${dateText(localMidnight(date, tz), tz)}`,
    });
    setPicking(false);
  };
  const used = () => {
    sendCommand(hid, uid, "discard", { supplyId: e.item.id, lotId: e.lot.lotId });
    notify({ kind: "success", message: `${name}: logged as used or thrown out` });
  };
  return (
    <div className={first ? "flex flex-col gap-2 px-3 py-2.5" : "flex flex-col gap-2 border-t-2 border-line px-3 py-2.5"} data-testid="expired-lot">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="text-[0.9375rem] font-extrabold">{name}</span>
        <span className="tabular-nums text-[0.6875rem] font-bold">{amountText(e.lot.amount, e.unit)}</span>
      </div>
      <span className="tabular-nums text-[0.625rem] font-semibold text-sub">
        {frozen ? "Frozen" : "Bought"} {dateText(frozen ? e.lot.frozenAtMs! : e.lot.acquiredAtMs, tz)} · expired{e.lot.expiryExtendedToMs ? " again" : ""} · is it still good?
      </span>
      {picking ? (
        <form
          className="flex flex-col gap-2 rounded-ui border-2 border-line bg-mantle p-2"
          onSubmit={(ev) => {
            ev.preventDefault();
            setReal();
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex min-w-[14rem] flex-1 items-center gap-2 tabular-nums text-[0.6875rem] font-bold">
              Good until
              <Input
                type="date"
                value={date}
                min={minDate}
                max={maxDate}
                onChange={(ev) => setDate(ev.target.value)}
                onClick={(ev) => {
                  try {
                    ev.currentTarget.showPicker();
                  } catch {
                    /* not every browser lets a page open the calendar */
                  }
                }}
                className="min-w-0 flex-1 py-2"
                aria-label={`${name} good until`}
              />
            </label>
            <div className="flex gap-2">
              <Button size="sm" type="submit" disabled={!ok}>
                Save
              </Button>
              <Button size="sm" variant="secondary" type="button" onClick={() => setPicking(false)}>
                Cancel
              </Button>
            </div>
          </div>
          <span className="tabular-nums text-[0.6875rem] font-semibold text-sub" data-testid="learn-note">
            {!ok
              ? learns
                ? `Pick a day from ${dateText(localMidnight(from, tz), tz)} on.`
                : "Pick a day after today."
              : learns
                ? `${name}: ${days} day${days === 1 ? "" : "s"} in the ${where} from ${frozen ? "freezing" : "purchase"}. For this purchase, the others in Supply and the next ones.${date < today ? " This one has expired." : ""}`
                : "Counts again until then."}
          </span>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={stillGood} aria-label={`${name} is still good`}>
            Still good · +{EXTEND_DEFAULT_DAYS} days
          </Button>
          <Button size="sm" variant="secondary" onClick={() => setPicking(true)} aria-label={`Set the real date for ${name}`}>
            Set the real date
          </Button>
          <Button size="sm" variant="secondary" onClick={used} aria-label={`Used or threw out the ${name}`}>
            Used / threw out
          </Button>
        </div>
      )}
    </div>
  );
}
