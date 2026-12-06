// <AmountEntry> (PRD R8.8, R8.13): the amount box and its unit buttons, shared by Add to supply and Supply's "I actually
// have" correction so both read and wrap the same way: the box takes the row (at least 8 rem) and the units wrap
// beside or under it, so the whole number always shows.
import { unitLabel } from "@solving-food/core";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export function AmountEntry({
  labelId,
  value,
  onChange,
  units,
  unit,
  onUnit,
  unitText,
  invalid,
}: {
  labelId: string;
  value: string;
  onChange: (text: string) => void;
  units: readonly string[];
  unit: string;
  onUnit: (u: string) => void;
  /** A button's label other than the unit's own ("portions" for a leftover). */
  unitText?: (u: string) => string;
  invalid?: boolean;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      <Input aria-labelledby={labelId} inputMode="decimal" placeholder="0" value={value} onChange={(e) => onChange(e.target.value)} className="min-w-0 flex-1 basis-32 tabular-nums text-[1.125rem] font-extrabold" aria-invalid={invalid || undefined} />
      <div role="group" aria-label="Unit" className="flex flex-wrap gap-1">
        {units.map((u) => (
          <button key={u} type="button" aria-pressed={unit === u} onClick={() => onUnit(u)} className={cn("min-h-11 min-w-11 cursor-pointer rounded-ui border-2 border-line px-3 tabular-nums text-[0.8125rem] font-extrabold", unit === u ? "bg-acc text-onc" : "bg-base text-ink")}>
            {unitText ? unitText(u) : u === "count" ? "count" : unitLabel(u, 2)}
          </button>
        ))}
      </div>
    </div>
  );
}
