# M34 — No required ingredient left off the grocery list

Status: done (owner: plan the Tater Tot casserole on the phone; see the exit criteria)

## Goal

Owner report (2026-12-12): "I planned a Tater Tot casserole this week but then it never added Frozen Tater Tots to the
grocery list so now we can't make it... this seems to happen every once in a while." Asked for all three fixes below,
pushed and deployed.

## Root causes (verified in code; the live recipe couldn't be read from the session)

- A recipe line's `canonicalAmount` is 0 both when it's vague ("to taste") and when its amount doesn't convert: a
  container word ("1 bag", "2 cans": never converted since M21), a volume of an ingredient with no `densityGPerMl`, a
  count of one with no `unitWeightG`. `needsFor` skipped every `canonicalAmount <= 0` line, so a required ingredient
  could vanish from the list with no sign anywhere.
- `tater-tot` (like 28 other catalogue ingredients) allowed only weight and had no density or piece weight, so
  "4 cups tater tots" or "1 bag tater tots" was 0. The review check (`reviewReasons`) only asks for a density when volume
  is allowed, so these were never flagged.
- Done cooking deducts `mealRequirements` (= `needsFor`), so such lines were never taken out of Supply either: fixing
  only the list would leave the bought pack in Supply to cover the next week's line.

## Requirements covered

New: **R7.23** (no required ingredient left off; PRD v0.20). Changed text: R8.14 (optional and vague lines). Spec §4.2
(`amountUnknown`), §8 "Lines that don't convert", §15.

## Items

- [x] **1. The list counts what it can't weigh** (R7.23). Core `grocery/builder.ts`: `isUncounted(line)` (not optional,
      `canonicalAmount` 0, an amount as written, not vague; summary lines never), `assumedPacks` / `assumedAmount`
      (containers × the typical pack, else one pack, × the scale), `needsFor` adds the assumed amount (so
      `mealRequirements` and `finishCooking` deduct it), `uncountedFor` (`pack` or `some`), `lineFor(…, { unknown })`
      (`some`: one brand-mapped pack or one line of no amount and no price unless Supply + incoming exceed the counted
      need), `amountUnknown` on the line (schema), `incomingFrom` counts an ordered no-amount line as `SOME_INCOMING`,
      `costOfNeeds` / `itemCosts` / `addedCost` take the uncounted map (item costs still sum to the total),
      `copyLine` copies a no-amount line as `× 1`. `RecipeLines` lines carry `amount` and `measure` (stored recipes
      already have them). Web: the grocery line reads "recipe amount has no weight → 2 × 540 ml". Tests:
      `grocery.test.ts` (+5), `cooking.test.ts` (+1), e2e `grocery.spec.ts` (R7.23).
- [x] **2. Cup and piece weights for weight-only catalogue ingredients.** 23 of the 29 weight-only, non-free-use
      ingredients get a `densityGPerMl` and/or `unitWeightG`: tater tots 0.5 g/ml and 9 g; fries and sweet potato fries
      0.33 g/ml; onion rings 0.3 g/ml and 12 g; tortilla and potato chips 0.25 g/ml; brie 0.61 g/ml and a 200 g wheel;
      smoked salmon 0.57 g/ml and a 28 g slice; the seven ground meats 0.95 g/ml (2 cups cooked ≈ 1 lb raw); pizza dough
      a 454 g ball; puff pastry a 198 g sheet; flank steak, roasts, pork shoulder and a rack of side ribs one piece = their
      pack; salad kit one kit = 300 g. Six stay weight-only (spaghetti, whole wheat spaghetti, linguine, fettuccine, rice
      noodles, garlic bread): no cup or piece weight is honest for them, and item 1 covers "1 box". Live: `pnpm
      ingredients:upload`; the `ingredientRecipes` trigger recomputes recipes that use them.
- [x] **3. The recipe page and editor flag such lines** (R7.23). Recipe page (signed in): the line's hint says
      "no weight · grocery list counts N packs" (or "adds one" with no typical pack), replacing M21's container-only
      "needs a weight". Editor: under a line whose amount doesn't convert, "The grocery list can't weigh “cups” of …, so
      it counts 1 pack of 907 g. Use a weight, or give the ingredient the conversion." with an Edit ingredient link
      (`toCanonical` on the form's amount and unit; replaces the measure-mismatch note when both apply).
- [x] **4. Docs, screenshots, CI, deploy**: PRD v0.20, spec, this plan; phone and desktop screenshots of the grocery
      lines (a weighed tots line, "2 × 540 ml" cans, a "1, size unknown" jar), the recipe page hints and the editor
      notes, from a casserole dropped into the emulator. Typecheck, lint, unit (800 + 48), functions (98) and
      `pnpm e2e:coverage` pass locally; e2e runs in CI (no local e2e on the laptop). The push deploys; the catalogue goes
      live with `pnpm ingredients:upload`.

## Exit criteria

- A planned recipe with "4 cups tater tots" puts one 907 g bag on the list; "2 cans black beans" puts two cans on it.
- Done cooking takes those packs out of Supply.
- The recipe page and editor say which lines the list can't weigh and what it buys instead.
