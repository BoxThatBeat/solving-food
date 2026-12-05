# M31 — Move to next period, blank numbers, Used / threw out, real expiry dates

Status: in progress

## Goal

Owner request (2026-12-05):

- "Put a button to transfer current plan to next weeks plan. Similar button for grocery list." (Asked: move, not copy.)
- "There are numerical inputs in the app that prevent the user from deleting the number in it … allow no number and
  treat it as 0 (across the whole app)."
- "When adjusting amount of some ingredient in the supply on the phone, I can't see the full number in the input …
  squashed on the left with all the unit type selections to the right of it and the apply button."
- "There should be an option called 'used' for supply. If there would be no difference to 'Threw it out' then just
  call it 'used/threw out'."
- "I am really tired of seeing 20 things saying they are probably expired but only 1 or 2 of them actually are … when
  it prompts has this expired, it should let me set the true expiry date … and then it sets that as the new expiry time
  for that ingredient (based on when it was bought)."

## Root causes (verified)

- Moving: uncooked meals only reach the next period at the rollover (carry, R6.6), so before Monday the next period's
  list and budget can't include them; nothing moves a meal, a draft line or a staple between periods by hand.
- Numbers: the grocery list's Quantity box (`type="number"`, `Number(v) || 1` clamped to 1..99) puts 1 back the moment
  it is emptied. The other number boxes keep their text, but most call an empty box invalid (Supply's correction,
  the editor's prep and cook minutes and leftover portions) where 0 is meant.
- Supply's correction row is one flex line: the box (`flex-1`) shares a phone's width with up to four unit buttons and
  Apply, so it shrinks to a few characters.
- "Threw it out" (`discard`) and "used" are the same thing to the app: a `discard` transaction with no waste stat
  anywhere (R8.9 is internal and nothing reads it). So the one action is renamed **Used / threw out**.
- The expired prompt's "Pick a date" changes only the one lot (`expiryExtendedTo`); the ingredient's shelf life, which
  every purchase is estimated from, never learns, so the same ingredient is wrongly "expired" every time.

## Requirements covered

New: **R3.5** (Move to next period on the Plan page), **R7.21** (Move to next period on the Grocery page), **R8.19**
(the real expiry date sets the ingredient's shelf life), **R12.3** (number boxes can be emptied; blank is 0). Changed:
R8.8 (the correction row on a phone), R8.15 (Used / threw out; Set the real date), R8.9 (Used / threw out is the
discard). PRD v0.17. Spec §6 (`learnExpiry`, `shelfLife` transaction), §7 (moving to the next period), §8 (moving the
list), §12, §14.1, §15.

## Items

- [ ] **1. Core**: `moveDraft()` / `unmoveDraft()` (`grocery/draft.ts`): the current draft's lines into the next draft
      (manual and cadence lines with their ticks, plan lines' ticks and removed flags, staple lines kept off this list
      until the next period starts), and back for Undo; `movesToNext(item)` (`plan.ts`: planned, not leftovers);
      `learnedShelfLife()` and `applyShelfLife()` (`ledger.ts` / `expiry.ts`): days from purchase (or freezing) to the
      picked date, every lot of that kind re-estimated (not one with a date set by hand, not a thawed one), a 0-delta
      `shelfLife` transaction. Unit tests.
- [ ] **2. Command `learnExpiry`** (`commands.ts`, rules, function handler, projection): `{ supplyId, lotId, until }`;
      the function sets the ingredient's `shelfLifeDays[location]` and re-estimates the lots; a leftover or a thawed
      lot only gets the date (as `extendExpiry`). Functions test, rules test.
- [ ] **3. Expired prompt** (`ExpiredLotPrompt.tsx`): **Still good · +3 days**, **Set the real date** (any day after
      it was bought; says what shelf life it sets), **Used / threw out**. Supply detail's **Threw it out** is **Used /
      threw out**, its ledger label too.
- [ ] **4. Correction row on a phone** (`SupplyDetail.tsx`): the box and Apply on one row, the units under them on a
      phone; blank counts as 0.
- [ ] **5. Blank numbers are 0** (R12.3): `numberOrZero()` in `lib/utils.ts`; Grocery's Quantity (blank: Add waits for
      a number), Supply's correction, Add to supply, the editor's minutes and leftover portions, Settings → Brands and
      Sides, the budget, receive paid price as before (blank = no paid price).
- [ ] **6. Move to next period** (`data/plan.ts` `moveToNextPeriod`, Plan and Grocery pages): one transaction; a
      confirmation with the counts; Undo in the banner.
- [ ] **7. E2E**: plan.spec (@R3.5), grocery.spec (@R7.21, @R12.3 quantity), supply.spec (@R8.19, Used / threw out
      labels, the correction row's box width on a phone).
- [ ] **8. Docs**: PRD v0.17, spec, README row, this plan.
- [ ] **9. Screenshot check**: the expired prompt with the date open, Supply detail's correction row, the Plan and
      Grocery pages with their Move button and confirmation, on phone (430×932) and desktop (1920×1080).

## Exit criteria

- On the Plan page, Move to next period moves this period's uncooked meals to the next period, whose list and budget
  then include them; Undo puts them back.
- On the Grocery page, Move to next period leaves this period's list empty and the next period's list has the lines.
- Every number box can be emptied; blank is 0.
- On a 430 px phone, the correction box shows "1250.5" in full.
- Setting milk's real date on the expired prompt sets milk's fridge shelf life, and milk's other purchases re-estimate.
