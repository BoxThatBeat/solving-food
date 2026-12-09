# M33 — Used in the plan

Status: done (owner: try opening a Supply item and a grocery line on the phone)

## Goal

Owner request (2026-12-08):

- "When I click on an ingredient in the supply, it should show the list of recipes in the plan that it is used in."
- "Same thing for ingredients in grocery page, it should open a view below the ingredient like the supply page and
  show what recipes its used in (from the plan only)."

## Requirements covered

New: **R8.20** (Supply: Used in the plan), **R7.22** (Grocery: a line opens to the recipes that use it). PRD v0.19.
Spec §12 (`<UsedInPlan>`), §14.1, §15.

## Items

- [x] **1. Core**: `usesFor(items, ctx)` (`grocery/builder.ts`): per ingredient, one entry per recipe on a planned,
      uncooked item (its lines summed, scaled to the meal's servings) and one per side. Unit test.
- [x] **2. Web data**: `usePlanUses(scope)` (`data/planUses.ts`) over the shared plan models: titles, slot and
      servings, amount, whether it's the next period's.
- [x] **3. `<UsedInPlan>`** (`components/plan/UsedInPlan.tsx`): section label, rows of recipe link · slot · amount,
      "No planned meal uses it." when empty.
- [x] **4. Supply** (`SupplyDetail.tsx`): first section of an opened item (inline and on `/supply/:id`), this period
      then the next (badge).
- [x] **5. Grocery** (`grocery.tsx`, `<StoreCard>`): a line with an ingredient is a button that opens a dashed panel
      under it with the viewed period's uses; ordered lists too.
- [x] **6. E2E**: supply (@R8.20), grocery (@R7.22).
- [x] **7. Docs**: PRD v0.19, spec, README row, this plan.
- [x] **8. Screenshot check**: Supply (with uses, and none) and Grocery with a line open, on phone (412×915) and
      desktop (1920×1080).

## Deviations

- **Supply also lists the next period's meals** (marked **Next period**): the household plans and orders the next
  period ahead (M26), and what's in Supply now is what those meals will use. A grocery list shows only its own
  period's, as asked.
- **Only planned meals not yet cooked**: a cooked meal has already taken its share out of Supply and off the list.
- **Free-use and optional lines are listed** (an olive oil staple line names the meals that use it), though the
  builder doesn't buy or deduct them by amount.

## Verification

- Typecheck, lint: clean. Unit: core 804 → 805 (`usesFor`), web 51. `pnpm e2e:coverage`: M33 2/2 tagged.
- E2E (phone-android + desktop-1080p, local): supply, grocery, a11y, offline, receive, rollover: 86 passed, 1 skipped,
  1 failed. The failure is not from this change: the phone 44 px check (`a11y.spec.ts`, R12.2) found the
  "Possible duplicate from the drop folder" banner on Recipes at 42 px, which only shows when other specs drop recipes
  at the same time; alone the test passes. Left as it is.
- Screenshot check (e2e build on the emulators, 412×915 and 1920×1080): Supply with three uses (one **Next period**)
  and with none, Grocery with a line open. The label, rows, link and amount type match the History rows under them.
  Fixed: a dashed rule left under the last row.

## Exit criteria

- Opening a Supply item shows the planned recipes that use it, or says none does.
- Pressing a grocery line's name shows the recipes in that period's plan that use it, under the line.
