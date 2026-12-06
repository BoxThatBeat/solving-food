# M32 — Already in plan, the brand form first, one amount box

Status: done (owner: try the correction box and Already in plan on the phone)

## Goal

Owner request (2026-12-05):

- "Can you also fix the input box when editing a supply item? it should be the same as when adding a new ingredient."
- "also move the add brand component above the list of previously added in the brand settings."
- "also when a recipe is in one of the plans (this week or next), move it to a separated section at the very bottom of
  the recipe page (whatever the search or criteria is). label it 'Already in plan'"

## Root causes (verified)

- Supply's correction (`<SupplyAdjust>`) had its own box: fewer units (g, oz; ml, cups; "×"), Apply in the same row,
  tighter unit buttons and a different wrap, while Add to supply's box takes the row (`basis-32`) and its units wrap
  beside or under it.
- Settings → Brands rendered the list card first and the form second, so on a phone the form was under every brand.
- Recipes only sorted planned recipes last under Suggested (R6.11, this period only); other sorts mixed them in, and
  next period's plan wasn't looked at.

## Requirements covered

New: **R4.43** (Already in plan). Changed: R8.8 (the correction's box is Add to supply's), R11.7 (the form first).
PRD v0.18. Spec §12 (`<CollectionView>`, `<SupplyAdjust>`), §14.1, §15.

## Items

- [x] **1. Core**: `recipeIdsInPlan(items)` (meals not skipped) and `splitInPlan(items, ids)` (`collection.ts`). Unit
      tests.
- [x] **2. Recipes** (`RecipeBrowser.tsx`): the current period's plan items and the upcoming period's
      (`usePlanItems`); the planned ones in a second grid under an `h2` **Already in plan**, at the bottom, in the
      sort's order; the section is left out when empty.
- [x] **3. One amount box** (`components/supply/AmountEntry.tsx`, `ENTRY_UNITS` in `format.ts`): Add to supply and
      Supply's correction share it; the correction keeps its display unit first, adds the "= …" line for a unit that isn't metric, and moves Apply
      under the quick adjustments.
- [x] **4. Brands** (`settings/brands.tsx`): the form card first (left on a wide screen); Edit scrolls it into view.
- [x] **5. E2E**: recipes-browse (@R4.43), suggestions (@R6.11 now checks Already in plan), supply (@R8.8: the
      correction's units are Add to supply's, kg Apply), settings (@R11.7: the form before the list).
- [x] **6. Docs**: PRD v0.18, spec, README row, this plan.
- [x] **7. Screenshot check**: Recipes with Already in plan, Supply detail's correction, Settings → Brands, on phone
      (430×932) and desktop (1920×1080).

## Deviations

- **Cooked meals count as in the plan** (a meal not skipped), the same rule the suggestion score uses; leftovers and
  eating out name no recipe to cook.
- **On a wide screen the brand form is the left column** (the list beside it), rather than stacked above a short
  list.

## Verification

- Typecheck, lint: clean. Unit: core 802 → 804 (`recipeIdsInPlan`, `splitInPlan`), web 51. `pnpm e2e:coverage`: M32
  3/3 tagged.
- E2E (phone-android + desktop-1080p, local): recipes-browse, suggestions, supply, settings, a11y, offline,
  households, ingredients, plan, meals: 153 passed, 3 skipped. R4.3 had planned the recipe it checks as "can make"
  (now in Already in plan); it plans another rice recipe instead. `visual.spec.ts` fails on both Recipes and the
  untouched sign-in page with font anti-aliasing differences all over (baselines from 5 Nov): not from this change,
  baselines not regenerated.
- Screenshot check (dev emulator, 430×932 and 1920×1080): Recipes with Already in plan at the bottom, Supply's
  correction (12500.25 in full, Add to supply's nine units wrapping under the box on a phone, one row on desktop),
  Settings → Brands with the form first and Edit scrolling to it. Fixed: the "= …" line rounded a typed 12500.25 g to
  "= 13 kg"; it now shows only for a unit that isn't metric.

## Exit criteria

- A recipe planned this period or next shows only under Already in plan, at the bottom, under any sort or search.
- Supply's correction offers the same units in the same box as Add to supply.
- Settings → Brands shows Add a brand before the list.
