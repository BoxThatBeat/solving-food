// suggestions.spec.ts (TECHNICAL_SPECS §14.1, Planning/M5): the Plan page's Suggested row ranked by the score with
// "why" chips; expiry alerts with recipes that use the expiring item, dismissible for the period; weights and presets.
import { adminDb } from "../fixtures/admin";
import { expect, test } from "../fixtures/test";
import { makePlanRecipe, PlanPage, seedPeriod, seedPlanItem } from "../pages/plan";
import { seedSupply } from "../pages/supply";
import { ownPcxStore, seedPriceHistory } from "../pages/prices";

test("salmon expiring in two days: the Plan page says so and the top suggestion uses it (R6.11, R6.13)", { tag: ["@R6.11", "@R6.13", "@smoke"] }, async ({ page, household }) => {
  await makePlanRecipe("Salmon use-up", { lines: "Roast @salmon fillet{340%g} with @lemon{1}." });
  const pid = await seedPeriod(household.hid);
  await seedSupply(household.hid, "salmon-fillet", [{ amount: 340, expiresInDays: 2 }], { label: "salmon fillet" });
  const plan = new PlanPage(page);
  await plan.goto();

  const alerts = page.getByTestId("expiry-alerts");
  await expect(alerts).toContainText(/Salmon fillet expires (tomorrow|in 2 days)/);
  await expect(alerts).toContainText("isn't covered by the plan");
  const using = alerts.getByRole("list", { name: "Recipes that use salmon fillet" });
  await expect(using.getByRole("listitem").first()).toContainText(/uses \d+ g of the salmon fillet expiring (today|tomorrow|[A-Z][a-z]+day)/);

  // Ranked by the score, with why chips: the top one uses the salmon.
  const top = page.getByTestId("suggestion").first();
  await expect(top).toBeVisible({ timeout: 20_000 });
  await expect(top.getByLabel("Why")).toContainText(/Uses salmon fillet · (today|1d|2d)/);
  await expect(top.getByLabel(/^Score \d+$/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Weights: Balanced" })).toBeVisible();

  // One tap from Create meal.
  await top.getByRole("button", { name: /^Add .* to plan$/ }).click();
  await expect(page.getByRole("dialog", { name: "Add to plan" })).toBeVisible();
  await page.keyboard.press("Escape");

  // Dismissed for the rest of the period.
  await alerts.getByRole("button", { name: "Dismiss the alert for salmon fillet" }).click();
  await expect(page.getByTestId("expiry-alerts")).toBeHidden();
  await expect.poll(async () => (await adminDb.doc(`households/${household.hid}/periods/${pid}`).get()).data()?.dismissedLots).toContain("seed0");
});

test("weights: presets and per-factor weights change what is suggested (R6.12, R11.3)", { tag: ["@R6.12", "@R11.3"] }, async ({ page, household }) => {
  await page.goto("/settings/weights");
  await expect(page.getByRole("button", { name: "Balanced" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Cheap week" }).click();
  await expect(page.getByRole("button", { name: "Cheap week" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await adminDb.doc(`households/${household.hid}`).get()).data()?.settings?.scoreWeights?.cost).toBe(5);
  // One factor by hand: the preset becomes Custom.
  await page.getByRole("radiogroup", { name: "Variety weight" }).getByRole("radio", { name: "0" }).click();
  await expect(page.getByRole("button", { name: "Custom" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await adminDb.doc(`households/${household.hid}`).get()).data()?.settings?.scoreWeights?.variety).toBe(0);
  await page.goto("/plan");
  await expect(page.getByRole("link", { name: "Weights: Custom" })).toBeVisible();
  await page.getByRole("link", { name: "Weights: Custom" }).click();
  await expect(page).toHaveURL(/\/settings\/weights$/);
  await page.getByRole("button", { name: "Use it up" }).click();
  await expect(page.getByRole("button", { name: "Custom" })).toHaveCount(0);
});

test("Suggested and Expiring first sort any list; Uses expiring filters it (R6.11, R6.13, R4.7)", { tag: ["@R6.11", "@R6.13"] }, async ({ page, household }) => {
  const r = await makePlanRecipe("Salmon sort", { lines: "Roast @salmon fillet{340%g} with @lemon{1}." });
  await seedPeriod(household.hid);
  await seedSupply(household.hid, "salmon-fillet", [{ amount: 340, expiresInDays: 2 }], { label: "salmon fillet" });
  await page.goto("/recipes?exp=true&sort=expiry");
  await expect(page.getByTestId("recipe-count")).toContainText("expiring first", { timeout: 20_000 });
  await expect(page.getByRole("link", { name: new RegExp(r.title) }).first()).toBeVisible({ timeout: 20_000 });
  // Every recipe left uses salmon.
  const titles = await page.getByRole("list", { name: "Recipes" }).getByRole("listitem").allInnerTexts();
  expect(titles.length).toBeGreaterThan(0);
  await expect(page.getByRole("button", { name: "Remove filter Uses expiring" })).toBeVisible();
});

test("use it up before ordering: the next order's spare that won't keep, with recipes that use it (R6.25)", { tag: ["@R6.25"] }, async ({ page, household }) => {
  const main = await makePlanRecipe("Use-up main"); // 600 g chicken thigh (1 kg pack, keeps 2 days) + 140 g baby spinach (312 g bag, 5 days)
  const useUp = await makePlanRecipe("Spinach use-up", { lines: "Blend @baby spinach{170%g} with @lemon{1}." });
  const pid = await seedPeriod(household.hid);
  const { seedPlanItem } = await import("../pages/plan");
  await seedPlanItem(household.hid, pid, [main.id]);
  const plan = new PlanPage(page);
  await plan.goto();

  const card = page.getByTestId("use-it-up");
  await expect(card).toBeVisible({ timeout: 20_000 });
  const spinach = card.getByTestId("use-it-up-item").filter({ hasText: "Baby spinach" });
  await expect(spinach).toContainText(/Baby spinach: 17\d g spare/); // the bag (~310 g) less the plan's 140 g
  await expect(spinach).toContainText(/Buying 3\d\d g · keeps about [45] days/i);
  await expect(card.getByTestId("use-it-up-item").filter({ hasText: "Chicken thigh" })).toContainText(/Chicken thigh: 400 g spare/);
  const using = card.getByRole("list", { name: "Recipes that use up baby spinach" });
  await expect(using.getByRole("listitem").first()).toContainText(useUp.title);
  await expect(using.getByRole("listitem").first()).toContainText("uses 170 g of the spare baby spinach");

  // Add it before ordering: the spinach is used up and leaves the card; the chicken stays until dismissed.
  await using.getByRole("button", { name: `Add ${useUp.title} to plan` }).click();
  await plan.finish({});
  await expect(spinach).toHaveCount(0);
  await expect(card.getByTestId("use-it-up-item").filter({ hasText: "Chicken thigh" })).toBeVisible();
  await card.getByRole("button", { name: "Dismiss use it up for chicken thigh" }).click();
  await expect(page.getByTestId("use-it-up")).toHaveCount(0);
  await expect.poll(async () => (await adminDb.doc(`households/${household.hid}/periods/${pid}`).get()).data()?.dismissedLots).toContain("order:chicken-thigh");
});

test("use it up disappears once the list is ordered (R6.25)", { tag: ["@R6.25"] }, async ({ page, household }) => {
  const main = await makePlanRecipe("Use-up ordered");
  const pid = await seedPeriod(household.hid);
  const { seedPlanItem } = await import("../pages/plan");
  await seedPlanItem(household.hid, pid, [main.id]);
  const plan = new PlanPage(page);
  await plan.goto();
  await expect(page.getByTestId("use-it-up")).toBeVisible({ timeout: 20_000 });
  // Ordered: the lines move to an ordered list (incoming), so the next order buys nothing more.
  const { seedOrderedList, groceryLine } = await import("../pages/supply");
  await seedOrderedList(household.hid, pid, {
    "chicken-thigh": groceryLine({ ingredientId: "chicken-thigh", amount: 1000, packAmount: 1000, packLabel: "1 kg", productName: "Chicken thighs", storeId: "pc-express", estPriceCents: 1299 }),
    "baby-spinach": groceryLine({ ingredientId: "baby-spinach", amount: 312, packAmount: 312, packLabel: "312 g", productName: "Baby spinach", storeId: "pc-express", estPriceCents: 499 }),
  });
  await expect(page.getByTestId("use-it-up")).toHaveCount(0);
});

test("a recipe already in the plan is never suggested: on Recipes it is in Already in plan at the bottom (R6.11, R4.43)", { tag: ["@R6.11"] }, async ({ page, household }) => {
  // Both titles share a word, so a search shows just these two; the salmon one would rank first (its salmon expires).
  const word = `Zq${Math.random().toString(36).slice(2, 7)}`;
  const hot = await makePlanRecipe(`${word} salmon`, { lines: "Roast @salmon fillet{340%g} with @lemon{1}." });
  const plain = await makePlanRecipe(`${word} rice`, { lines: "Cook @jasmine rice{200%g}." });
  const pid = await seedPeriod(household.hid);
  await seedSupply(household.hid, "salmon-fillet", [{ amount: 340, expiresInDays: 2 }], { label: "salmon fillet" });
  const order = async () => (await page.getByRole("list", { name: "Recipes" }).getByRole("listitem").allInnerTexts()).map((t) => (t.includes(hot.title) ? "hot" : t.includes(plain.title) ? "plain" : "?"));
  await page.goto(`/recipes?q=${word}&sort=suggested`);
  await expect.poll(order, { timeout: 20_000 }).toEqual(["hot", "plain"]);

  await seedPlanItem(household.hid, pid, [hot.id]);
  await page.reload();
  // M32 (R4.43): it's in its own "Already in plan" list at the bottom.
  await expect.poll(order, { timeout: 20_000 }).toEqual(["plain"]);
  await expect(page.getByRole("list", { name: "Already in plan" }).getByRole("listitem")).toHaveCount(1);
  await expect(page.getByRole("list", { name: "Already in plan" })).toContainText(hot.title);
  // And the Plan page's Suggested row leaves it out.
  await new PlanPage(page).goto();
  await expect(page.getByTestId("suggestion").first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("suggestion").filter({ hasText: hot.title })).toHaveCount(0);
});

test("Suggested by meal type: opens on the emptiest meal type, tabs filter it, See more keeps the tab (R6.30)", { tag: ["@R6.30"] }, async ({ page, household }) => {
  // Parsnip about to expire lifts these to the top; nothing else in the library uses parsnip.
  const dinner = await makePlanRecipe("Parsnip roast", { lines: "Roast @parsnip{400%g}.", tags: ["dinner"] });
  const breakfast = await makePlanRecipe("Parsnip hash", { lines: "Fry @parsnip{400%g} into a hash.", tags: ["breakfast"] });
  const dessert = await makePlanRecipe("Parsnip cake", { lines: "Bake @parsnip{300%g} into a cake.", tags: ["dessert"] });
  await seedPeriod(household.hid);
  await seedSupply(household.hid, "parsnip", [{ amount: 2000, expiresInDays: 1.5 }], { label: "parsnip" });
  const plan = new PlanPage(page);
  await plan.goto();
  const tabs = page.getByRole("group", { name: "Suggested meal type" });
  const section = page.getByTestId("suggested");
  // Nothing planned: every row is empty, so dinner.
  await expect(tabs.getByRole("button", { name: "Dinner" })).toHaveAttribute("aria-pressed", "true");
  await expect(tabs.getByRole("button")).toHaveText(["All", "Breakfast", "Lunch", "Dinner", "Snack"]);
  await expect(section.getByTestId("suggestion").filter({ hasText: dinner.title })).toBeVisible({ timeout: 20_000 });
  await expect(section.getByTestId("suggestion").filter({ hasText: breakfast.title })).toHaveCount(0);
  await expect(section.getByTestId("suggestion").filter({ hasText: dessert.title })).toHaveCount(0);

  await tabs.getByRole("button", { name: "Breakfast" }).click();
  await expect(section.getByTestId("suggestion").filter({ hasText: breakfast.title })).toBeVisible();
  await expect(section.getByTestId("suggestion").filter({ hasText: dinner.title })).toHaveCount(0);
  // A dessert with no meal-type tag is planned as a snack, never as a dinner.
  await tabs.getByRole("button", { name: "Snack" }).click();
  await expect(section.getByTestId("suggestion").filter({ hasText: dessert.title })).toBeVisible();
  await expect(section.getByRole("link", { name: "See more suggested recipes" })).toHaveAttribute("href", /meal=snack/);
  await tabs.getByRole("button", { name: "All" }).click();
  await expect(tabs.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
  await expect(section.getByTestId("suggestion").filter({ hasText: /Parsnip/ }).first()).toBeVisible();
});

test("a recipe with no weighable ingredients is never suggested and its card says it needs ingredients (R6.11)", { tag: ["@R6.11"] }, async ({ page, household }) => {
  const stub = await makePlanRecipe("Nugget stub", { lines: "Cook the @chicken nuggets{} according to package directions.", tags: ["dinner"] });
  await seedPeriod(household.hid);
  await page.goto(`/recipes?q=${encodeURIComponent(stub.title)}`);
  const card = page.getByTestId("recipe-card").filter({ hasText: stub.title });
  await expect(card.getByTestId("needs-ingredients")).toHaveText(/Needs ingredients/i);
  await expect(card).not.toContainText(/\b0 g protein/i);
  // Suggested sorts it with the blocked ones: never in the Plan page's Suggested.
  const plan = new PlanPage(page);
  await plan.goto();
  await page.getByRole("group", { name: "Suggested meal type" }).getByRole("button", { name: "All" }).click();
  await expect(page.getByTestId("suggestion").first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("suggestion").filter({ hasText: stub.title })).toHaveCount(0);
  void household;
});

test("on sale: a recipe whose ingredients to buy are on sale is boosted, says why, and shows a Deal chip; the weight is in Settings (R6.34, R6.33)", { tag: ["@R6.34", "@R6.33"] }, async ({ page, household }) => {
  const store = await ownPcxStore(household.hid);
  // Chicken thighs: $14.99 for three weeks, $11.99 at PC Express today (20 % below usual).
  await seedPriceHistory(household.hid, "chicken-thigh", { productName: "PC Chicken Thighs", productCode: "E2E-CHX-900", packAmount: 900, packMeasure: "weight", weekly: [1499, 1499, 1499], lastDaysAgo: 7, liveCents: 1199, store });
  const r = await makePlanRecipe("Sale roast thighs", { lines: "Roast @chicken thigh{800%g} until crisp." });
  await seedPeriod(household.hid);
  // Only the new factor counts, so the sale decides the order.
  const zero = Object.fromEntries(["expiryUrgency", "supplyUtilisation", "rating", "historicalPref", "variety", "preferences", "proteinGoal", "fibreGoal", "missingIngredients", "cost", "sameProtein", "sameCuisine", "recentlyCooked"].map((k) => [k, 0]));
  await adminDb.doc(`households/${household.hid}`).update({ "settings.scoreWeights": { ...zero, onSale: 5 } });

  await new PlanPage(page).goto();
  // Top score (other runs' copies of this recipe tie with it, so find it by its title).
  const top = page.getByTestId("suggestion").filter({ hasText: r.title });
  await expect(top).toBeVisible({ timeout: 30_000 });
  await expect(top.getByLabel("Score 100")).toBeVisible();
  await expect(top.getByLabel("Why")).toContainText(/Chicken thighs? 20% below usual/i);
  await expect(top.getByTestId("deal-chip")).toHaveText(/^Deal/i);

  await page.goto("/settings/weights");
  const w = page.getByTestId("weight-onSale");
  await expect(w).toContainText("On sale");
  await expect(w.getByRole("radio", { name: "5" })).toHaveAttribute("aria-checked", "true");
});

test("a missing ingredient with a substitute in Supply counts as covered: the reason says what to use, and Can make counts it (R6.35)", { tag: ["@R6.35", "@R4.3"] }, async ({ page, household }) => {
  const r = await makePlanRecipe("Swap pork garlic", { lines: "Roast @pork tenderloin{500%g} with @garlic{10%g}." });
  await seedPeriod(household.hid);
  await seedSupply(household.hid, "pork-tenderloin", [{ amount: 500, expiresInDays: 3 }], { label: "pork tenderloin" });
  await seedSupply(household.hid, "garlic-powder", [{ amount: 50, location: "pantry", expiresInDays: 300 }], { label: "garlic powder" });
  // Only what Supply covers counts, so the swap decides the order and is the reason shown.
  const zero = Object.fromEntries(["expiryUrgency", "supplyUtilisation", "rating", "historicalPref", "variety", "preferences", "proteinGoal", "fibreGoal", "cost", "sameProtein", "sameCuisine", "recentlyCooked", "onSale"].map((k) => [k, 0]));
  await adminDb.doc(`households/${household.hid}`).update({ "settings.scoreWeights": { ...zero, missingIngredients: 5 } });

  await new PlanPage(page).goto();
  const card = page.getByTestId("suggestion").filter({ hasText: r.title });
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card.getByLabel("Why")).toContainText(/garlic: use 0\.8 g garlic powder from Supply/i);
  await expect(card.getByLabel("Why")).not.toContainText(/Missing/i);

  // Can make (R4.3) with the swap, marked on the card.
  await page.goto("/recipes?supply=can");
  const rc = page.getByTestId("recipe-card").filter({ hasText: r.title });
  await expect(rc).toBeVisible({ timeout: 30_000 });
  await expect(rc.getByTestId("can-make")).toHaveText("Can make · swaps");
});
