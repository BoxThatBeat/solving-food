# M31 — Move to next period, blank numbers, Used / threw out, real expiry dates

Status: done (owner: move a real week on the phone; set the real date on the next "expired" prompts)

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

- [x] **1. Core**: `moveDraft()` / `unmoveDraft()` (`grocery/draft.ts`): the current draft's lines into the next draft
      (manual and cadence lines with their ticks, plan lines' ticks and removed flags, staple lines kept off this list
      until the next period starts), and back for Undo; `movesToNext(item)` (`plan.ts`: planned, not leftovers);
      `learnedShelfLife()` and `applyShelfLife()` (`ledger.ts` / `expiry.ts`): days from purchase (or freezing) to the
      picked date, every lot of that kind re-estimated (not one with a date set by hand, not a thawed one), a 0-delta
      `shelfLife` transaction. Unit tests.
- [x] **2. Command `learnExpiry`** (`commands.ts`, rules, function handler, projection): `{ supplyId, lotId, until }`;
      the function sets the ingredient's `shelfLifeDays[location]` and re-estimates the lots; a leftover or a thawed
      lot only gets the date (as `extendExpiry`). Functions test, rules test.
- [x] **3. Expired prompt** (`ExpiredLotPrompt.tsx`): **Still good · +3 days**, **Set the real date** (any day after
      it was bought; says what shelf life it sets), **Used / threw out**. Supply detail's **Threw it out** is **Used /
      threw out**, its ledger label too.
- [x] **4. Correction row on a phone** (`SupplyDetail.tsx`): the box and Apply on one row, the units under them on a
      phone; blank counts as 0.
- [x] **5. Blank numbers are 0** (R12.3): `numberOrZero()` in `lib/utils.ts`; Grocery's Quantity (blank: Add waits for
      a number), Supply's correction, Add to supply, Settings → Brands and Sides. Already fine and unchanged: the
      editor's servings, minutes and leftover portions (zod `coerce` reads "" as 0), the budget (`Number("")` is 0), the
      receive sheet's paid price (blank = no paid price), and the ingredient boxes where blank means "not known".
- [x] **6. Move to next period** (`data/plan.ts` `moveToNextPeriod`, Plan and Grocery pages): one transaction; a
      confirmation with the counts; Undo in the banner.
- [x] **7. E2E**: plan.spec (@R3.5), grocery.spec (@R7.21, @R12.3 quantity), supply.spec (@R8.19, Used / threw out
      labels, the correction row's box width on a phone).
- [x] **8. Docs**: PRD v0.17, spec, README row, this plan.
- [x] **9. Screenshot check**: the expired prompt with the date open, Supply detail's correction row, the Plan and
      Grocery pages with their Move button and confirmation, on phone (430×932) and desktop (1920×1080).

## Deviations

- **The Grocery button moves the meals too.** Plan lines are built from the plan, so moving only the draft's lines
  would rebuild them on this list at once (and drop them from the next). Moving the list therefore moves the meals it
  is for, and the plan lines' ticks and removed flags go to the next draft so its regeneration keeps them.
- **Staples moved by the list are kept off this list with `dismissedStaples` until the next period starts** (the
  next list already leaves out what this list has, so it picks them up). They aren't counted in "n removed ·
  Regenerate puts them back" (found in the screenshot check); Regenerate on this list still puts them back here.
- **Eating out moves; leftovers don't.** Eating out is a slot in the plan the household is moving; leftover items are
  food in the fridge now and still carry at the rollover while good.
- **A command, not a client write, for the shelf life.** The ingredient is global and client-editable, but the lots
  are Supply (function-only, spec §6), so `learnExpiry` writes both in one transaction.
- **Thawed lots and leftovers learn nothing** (their dates aren't from the purchase); they only get the date, as Still
  good does.
- **The "Pick a date" e2e step on the Plan page's expired prompt is now Still good**: Set the real date would teach the
  shared seed `milk` a shelf life mid-run; the R8.19 test uses its own ingredient.

## Verification

- Typecheck, lint: clean. Unit: core 795 → 802 (`move.test.ts` 7), web 48 → 51 (`numberOrZero`). Functions 98 → 99
  (`learnExpiry`). Rules 105 (the commands test also checks `learnExpiry` payload keys). `pnpm e2e:coverage`: M31 7/7 tagged.
- E2E (phone-android + desktop-1080p, local): the new and changed tests 24/24 (the Quantity test first failed on
  both: it added before the period loaded; it now waits like R7.6). Regression of plan, grocery, supply, a11y,
  rollover and receive: 130 passed, 2 skipped, 2 failed under parallel load that pass alone (a11y's 44 px check met
  another test's drop-folder duplicate banner on /recipes; R7.13's budget poll).
- Screenshot check (dev emulator, 430×932 and 1920×1080): the expired prompt with Set the real date open, Supply's
  correction row (12500.25 in full on the phone, one row on desktop), the Plan page's Move button and confirmation,
  the Grocery page's Move button, confirmation, the emptied list with its Undo banner, and both next-period views
  after a real move. Fixed: the note's wording, the moved staples counted as "removed".

## Exit criteria

- On the Plan page, Move to next period moves this period's uncooked meals to the next period, whose list and budget
  then include them; Undo puts them back.
- On the Grocery page, Move to next period leaves this period's list empty and the next period's list has the lines.
- Every number box can be emptied; blank is 0.
- On a 430 px phone, the correction box shows "1250.5" in full.
- Setting milk's real date on the expired prompt sets milk's fridge shelf life, and milk's other purchases re-estimate.
