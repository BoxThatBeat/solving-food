// supply.spec.ts (TECHNICAL_SPECS §14.1): starts empty; add via the ingredient picker in an allowed measurement;
// current (projected, only when the plan uses some) in the unit it was added in; Staples for free-use; per-lot expiry flags; expired lots excluded until
// Still good / Set the real date (learns the shelf life) / Used / threw out; freeze/thaw; ±5/±25 + Apply corrections (blank is 0);
// discard; filters; transaction history with
// infinite scroll; live for another member.
import { adminDb } from "../fixtures/admin";
import { expect, test } from "../fixtures/test";
import { makePlanRecipe, seedPeriod, seedPlanItem } from "../pages/plan";
import { commandsSettled, expectSupply, seedSupply, supplyDoc, SupplyPage } from "../pages/supply";
import { addDays, daysBetween, localDate } from "../../packages/core/src/index";
import { TZ } from "../pages/plan";

test("starts empty; add an ingredient in an allowed measurement; shown in the unit it was added in (R8.2, R8.3, R8.13)", { tag: ["@R8.2", "@R8.3", "@R8.13", "@R8.1", "@smoke"] }, async ({ page, household }) => {
  const supply = new SupplyPage(page);
  await supply.goto();
  await expect(page.getByText(/Supply starts empty/)).toBeVisible();
  await page.getByRole("button", { name: "+ Add" }).click();
  const sheet = page.getByRole("dialog", { name: "Add to supply" });
  await sheet.getByLabel("Ingredient").fill("dried red lent");
  await sheet.getByRole("option", { name: /dried red lentil/i }).first().click();
  // Lentils allow weight and volume: 2 cups at 0.81 g/ml = 383 g.
  await sheet.getByRole("button", { name: "cups" }).click();
  await sheet.getByLabel("Amount").fill("2");
  await expect(sheet.getByText("= 380 g", { exact: true })).toBeVisible();
  await sheet.getByRole("button", { name: /^Add 380 g/ }).click();
  await expect(supply.row("Dried red lentil")).toBeVisible();
  // Stored in grams, read back in the cups it was added in.
  await expect(supply.row("Dried red lentil").getByTestId("supply-current")).toHaveText("2 cups");
  await expectSupply(household.hid, "dried-red-lentil", 383.273);
  // Supply is written by the function only: the command doc is what the client wrote.
  expect(await commandsSettled(household.hid)).toEqual([]);
  const cmds = await adminDb.collection(`households/${household.hid}/commands`).get();
  expect(cmds.docs.map((d) => d.data().type)).toEqual(["addSupply"]);
});

test("current (projected after planned meals); expiry flags per lot; Staples group (R8.4, R8.5, R8.14, R8.10, R8.11)", { tag: ["@R8.4", "@R8.5", "@R8.14", "@R8.10", "@R8.11"] }, async ({ page, household }) => {
  const r = await makePlanRecipe("Supply projection");
  const pid = await seedPeriod(household.hid);
  await seedPlanItem(household.hid, pid, [r.id]); // 600 g chicken thigh, 140 g spinach
  await seedSupply(household.hid, "chicken-thigh", [{ amount: 1000, expiresInDays: 9 }], { label: "chicken thigh" });
  await seedSupply(household.hid, "baby-spinach", [{ amount: 100, expiresInDays: 2 }, { amount: 50, boughtDaysAgo: 6, expiresInDays: 8 }], { label: "baby spinach" });
  await adminDb.doc(`households/${household.hid}/cadence/olive-oil`).set({ avgIntervalDays: 30, lastPurchasedAt: new Date(Date.now() - 5 * 86_400_000), purchaseCount: 3 });
  await adminDb.doc(`households/${household.hid}/supply/leftover_x`).set({ label: "Chicken tikka", canonicalUnit: "count", canonicalAmount: 2, lots: [{ lotId: "x", amount: 2, location: "fridge", acquiredAt: new Date(), expiresFresh: new Date(Date.now() + 3 * 86_400_000) }], cookEventId: "x" });
  const supply = new SupplyPage(page);
  await supply.goto();
  const chicken = supply.row("Chicken thigh");
  await expect(chicken.getByTestId("supply-current")).toHaveText("1.0 kg");
  await expect(chicken.getByTestId("supply-projected")).toHaveText("(400 g)");
  await expect(chicken).toContainText(/Fresh · [89]D/i);
  const spinach = supply.row("Baby spinach");
  await expect(spinach.getByTestId("supply-projected")).toHaveText("(10 g)");
  await expect(spinach).toContainText(/Use soon · [12]D/i);
  await expect(spinach).toContainText(/2 purchases/i);
  // Leftovers are their own items (R8.11); free-use staples show when last bought, no amount (R8.14).
  await expect(page.getByTestId("leftover-row")).toContainText("Chicken tikka");
  await expect(page.getByTestId("staples")).toContainText("Olive oil");
  await expect(page.getByTestId("staples")).not.toContainText(/\d g/);
  // Exact amounts, no confidence indicator (R8.10).
  await expect(page.getByText(/confidence|approx/i)).toHaveCount(0);
  // Each purchase has its own expiry.
  const open = await supply.open("Baby spinach");
  await expect(open.getByTestId("lot")).toHaveCount(2);
});

test("an expired lot stops counting until Still good or Used / threw out; never discarded on its own (R8.15)", { tag: ["@R8.15"] }, async ({ page, household }) => {
  await seedSupply(household.hid, "milk", [{ amount: 1000, expiresInDays: -1 }], { label: "milk" });
  await seedSupply(household.hid, "egg", [{ amount: 300, expiresInDays: -2 }], { label: "egg" });
  const supply = new SupplyPage(page);
  await supply.goto();
  const prompts = page.getByTestId("expired-prompts");
  await expect(prompts.getByTestId("expired-lot")).toHaveCount(2);
  await expect(supply.row("Milk")).toContainText(/Expired/i);
  // Nothing planned uses milk: no bracket.
  await expect(supply.row("Milk").getByTestId("supply-projected")).toHaveCount(0);
  await prompts.getByRole("button", { name: "Milk is still good" }).click();
  await expect(supply.row("Milk")).not.toContainText(/Expired/i);
  await expect(prompts.getByTestId("expired-lot")).toHaveCount(1);
  await prompts.getByRole("button", { name: "Used or threw out the Egg" }).click();
  await expect(prompts).toHaveCount(0);
  expect(await commandsSettled(household.hid, 2)).toEqual([]);
  const milk = await supplyDoc(household.hid, "milk");
  expect((milk!.lots[0]!.expiryExtendedTo as { toMillis(): number }).toMillis()).toBeGreaterThan(Date.now() + 2 * 86_400_000);
  await expectSupply(household.hid, "egg", 0);
  const tx = await adminDb.collection(`households/${household.hid}/supply/egg/transactions`).where("kind", "==", "discard").get();
  expect(tx.size).toBe(1); // recorded for waste tracking (R8.9), not shown as a stat
});

test("freeze part of a lot, thaw it; correct with ±5/±25 + Apply; discard (R8.6, R8.8, R8.9)", { tag: ["@R8.6", "@R8.8", "@R8.9"] }, async ({ page, household }) => {
  await seedSupply(household.hid, "chicken-thigh", [{ amount: 1000, expiresInDays: 2 }], { label: "chicken thigh" });
  const supply = new SupplyPage(page);
  await supply.goto();
  let row = await supply.open("Chicken thigh");
  await row.getByRole("button", { name: "❄ Freeze" }).click();
  await row.getByRole("button", { name: "Decrease amount to freeze" }).click(); // 1000 → 950
  await row.getByRole("button", { name: /^Freeze 950 g/ }).click();
  await expect(row.getByTestId("lot")).toHaveCount(2);
  await expect(row.getByTestId("lot").filter({ hasText: "950 g" })).toContainText(/Frozen/i);
  await commandsSettled(household.hid, 1);
  const d = await supplyDoc(household.hid, "chicken-thigh");
  const frozen = d!.lots.find((l) => l.location === "freezer")!;
  expect(frozen.amount).toBe(950);
  expect((frozen.expiresFrozen as { toMillis(): number }).toMillis()).toBeGreaterThan(Date.now() + 200 * 86_400_000);
  expect(frozen.expiresFresh).toBeTruthy(); // both estimates kept

  await row.getByTestId("lot").filter({ hasText: "950 g" }).getByRole("button", { name: "Thaw" }).click();
  await expect(row.getByTestId("lot").filter({ hasText: "950 g" })).not.toContainText(/Frozen/i);

  // Correction: type, nudge, Apply.
  const box = row.getByLabel("Correct it · I actually have");
  await box.fill("800");
  await row.getByRole("button", { name: "Add 25 g" }).click();
  await row.getByRole("button", { name: "Take off 5 g" }).click();
  await expect(box).toHaveValue("820");
  await row.getByRole("button", { name: "Apply" }).click();
  await expectSupply(household.hid, "chicken-thigh", 820);
  await expect(row.getByTestId("supply-current")).toHaveText("820 g");

  // Discard a purchase.
  await supply.goto();
  row = await supply.open("Chicken thigh");
  await row.getByTestId("lot").first().getByRole("button", { name: /Used or threw out this purchase/ }).click();
  await commandsSettled(household.hid, 4);
  expect((await supplyDoc(household.hid, "chicken-thigh"))!.lots).toHaveLength(1);
});

test("filters: location, category, expiring soon, low stock, in a Filter sheet with no repeated options (R8.12)", { tag: ["@R8.12"] }, async ({ page, household }) => {
  await seedSupply(household.hid, "chicken-thigh", [{ amount: 900, frozen: { frozenDaysAgo: 3, expiresInDays: 200 } }], { label: "chicken thigh" });
  await seedSupply(household.hid, "baby-spinach", [{ amount: 50, expiresInDays: 1 }], { label: "baby spinach" });
  await seedSupply(household.hid, "jasmine-rice", [{ amount: 5000, location: "pantry", expiresInDays: 300 }], { label: "jasmine rice" });
  await seedSupply(household.hid, "canned-diced-tomato", [{ amount: 800, location: "pantry", expiresInDays: 300 }], { label: "canned diced tomato" });
  const supply = new SupplyPage(page);
  await supply.goto();
  const names = () => page.getByTestId("supply-row");
  await expect(names()).toHaveCount(4);
  // No filter chips on the page itself: one Filter button, like Recipes.
  await expect(page.getByRole("button", { name: "Expiring soon" })).toHaveCount(0);
  const sheet = page.getByRole("dialog", { name: "Filter" });
  const pick = async (group: string, name: string) => {
    if (!(await sheet.isVisible())) await page.getByRole("button", { name: /^Filter/ }).click();
    await sheet.getByRole("group", { name: group }).getByRole("button", { name, exact: true }).click();
    await sheet.getByRole("button", { name: /^Show \d+ items?$/ }).click();
    await expect(sheet).toHaveCount(0);
  };
  // "Pantry" is offered once, as a location; the pantry category isn't repeated.
  await page.getByRole("button", { name: /^Filter/ }).click();
  await expect(sheet.getByRole("group", { name: "Location" }).getByRole("button", { name: "Pantry" })).toBeVisible();
  await expect(sheet.getByRole("group", { name: "Category" }).getByRole("button", { name: "Pantry" })).toHaveCount(0);
  // M24: a draft, like Recipes: picking counts ("Show 1 item") but applies nothing until Show; closing discards it.
  await sheet.getByRole("group", { name: "Location" }).getByRole("button", { name: "Freezer", exact: true }).click();
  await expect(sheet.getByRole("button", { name: "Show 1 item" })).toBeVisible();
  await expect(page).not.toHaveURL(/loc=/);
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(names()).toHaveCount(4);
  await page.getByRole("button", { name: /^Filter/ }).click();
  await expect(sheet.getByRole("group", { name: "Location" }).getByRole("button", { name: "All", exact: true })).toHaveAttribute("aria-pressed", "true");
  await pick("Location", "Freezer");
  await expect(names()).toHaveCount(1);
  await expect(supply.row("Chicken thigh")).toBeVisible();
  await expect(page.getByRole("button", { name: "Filter, 1 filters on" })).toBeVisible();
  await page.getByRole("button", { name: "Remove filter Freezer" }).click();
  await pick("Category", "Grains");
  await expect(names()).toHaveCount(1);
  await expect(supply.row("Jasmine rice")).toBeVisible();
  await pick("Category", "Grains");
  await pick("Show", "Expiring soon");
  await expect(names()).toHaveCount(1);
  await expect(supply.row("Baby spinach")).toBeVisible();
  await pick("Show", "Expiring soon");
  await pick("Show", "Low stock");
  await expect(supply.row("Baby spinach")).toBeVisible(); // 50 g of a 312 g bag
  await expect(supply.row("Jasmine rice")).toHaveCount(0);
  await expect(page).toHaveURL(/low=true/);
});

test("transaction history: every change with date and who, loads more as you scroll (R8.7)", { tag: ["@R8.7"] }, async ({ page, household }) => {
  await seedSupply(household.hid, "jasmine-rice", [{ amount: 5000, location: "pantry", expiresInDays: 300 }], { label: "jasmine rice" });
  // 40 older changes so the list needs a second page.
  const ref = adminDb.collection(`households/${household.hid}/supply/jasmine-rice/transactions`);
  const b = adminDb.batch();
  for (let i = 0; i < 40; i++) b.set(ref.doc(`old${String(i).padStart(2, "0")}`), { delta: -10, kind: "cook", lotId: "seed0", uid: household.uid, note: `Meal ${i}`, createdAt: new Date(Date.now() - (i + 2) * 60_000) });
  await b.commit();
  await page.goto("/supply/jasmine-rice");
  const ledger = page.getByTestId("ledger");
  await expect(ledger.getByTestId("ledger-row")).toHaveCount(25);
  await expect(ledger.getByTestId("ledger-row").first()).toContainText("Cooked");
  await expect(ledger.getByTestId("ledger-row").first()).toContainText(household.displayName, { ignoreCase: true });
  await page.getByRole("button", { name: "Load older changes" }).scrollIntoViewIfNeeded();
  await expect(ledger.getByTestId("ledger-row")).toHaveCount(41, { timeout: 15_000 });
  await expect(ledger.getByTestId("ledger-row").last()).toContainText("Bought");
});

test("another member sees supply change without a reload (NFR5)", { tag: ["@NFR5"] }, async ({ page, household, secondMember }) => {
  await seedSupply(household.hid, "jasmine-rice", [{ amount: 2000, location: "pantry", expiresInDays: 300 }], { label: "jasmine rice" });
  const mine = new SupplyPage(page);
  await mine.goto();
  const theirs = new SupplyPage(secondMember.page);
  await theirs.goto();
  await expect(theirs.row("Jasmine rice").getByTestId("supply-current")).toHaveText("2.0 kg");
  const row = await mine.open("Jasmine rice");
  await row.getByLabel("Correct it · I actually have").fill("1500");
  await row.getByRole("button", { name: "Apply" }).click();
  await expect(theirs.row("Jasmine rice").getByTestId("supply-current")).toHaveText("1.5 kg", { timeout: 20_000 });
});

test("search filters Supply by name and alias, with the other filters (R8.17)", { tag: ["@R8.17"] }, async ({ page, household }) => {
  await seedSupply(household.hid, "chicken-thigh", [{ amount: 900, expiresInDays: 4 }], { label: "chicken thigh" });
  await seedSupply(household.hid, "baby-spinach", [{ amount: 50, expiresInDays: 1 }], { label: "baby spinach" });
  await seedSupply(household.hid, "jasmine-rice", [{ amount: 5000, location: "pantry", expiresInDays: 300 }], { label: "jasmine rice" });
  const supply = new SupplyPage(page);
  await supply.goto();
  const rows = () => page.getByTestId("supply-row");
  await expect(rows()).toHaveCount(3);
  const box = page.getByRole("searchbox", { name: "Search Supply" });
  await box.fill("SPIN");
  await expect(rows()).toHaveCount(1);
  await expect(supply.row("Baby spinach")).toBeVisible();
  await expect(page).toHaveURL(/q=SPIN/);
  // Combined with a filter: nothing in the freezer matches.
  await page.getByRole("button", { name: /^Filter/ }).click();
  await page.getByRole("dialog", { name: "Filter" }).getByRole("group", { name: "Location" }).getByRole("button", { name: "Freezer" }).click();
  await page.getByRole("dialog", { name: "Filter" }).getByRole("button", { name: /^Show/ }).click();
  await expect(rows()).toHaveCount(0);
  await page.getByRole("button", { name: "Remove filter Freezer" }).click();
  await box.fill("thai"); // an alias of jasmine rice
  await expect(rows()).toHaveCount(1);
  await expect(supply.row("Jasmine rice")).toBeVisible();
  await box.fill("zzz");
  await expect(page.getByText("No Supply matches “zzz”.")).toBeVisible();
  await page.getByRole("button", { name: "Clear search" }).click();
  await expect(box).toHaveValue("");
  await expect(rows()).toHaveCount(3);
});

test("any purchase's use-by date can be set by hand from a calendar (R8.18)", { tag: ["@R8.18"] }, async ({ page, household }) => {
  await seedSupply(household.hid, "italian-sausage", [{ amount: 500, expiresInDays: 1 }], { label: "italian sausage" });
  const supply = new SupplyPage(page);
  await supply.goto();
  const row = await supply.open("Italian sausage");
  const lot = row.getByTestId("lot").first();
  // The actions wrap as one row, below the lot's details on a phone (they used to squeeze the details to one word a line).
  const info = await lot.getByText(/use by/i).boundingBox();
  const setDate = await lot.getByRole("button", { name: /Set the use-by date/ }).boundingBox();
  const threw = await lot.getByRole("button", { name: /Used or threw out this purchase/ }).boundingBox();
  expect(Math.abs(setDate!.y - threw!.y)).toBeLessThan(2);
  if ((page.viewportSize()?.width ?? 1000) < 500) expect(setDate!.y).toBeGreaterThan(info!.y + info!.height - 1);
  await lot.getByRole("button", { name: /Set the use-by date/ }).click();
  const input = lot.getByLabel("italian sausage use by");
  await expect(input).toHaveAttribute("type", "date");
  // Ten days from today in the household's timezone.
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto" }).format(new Date(Date.now() + 10 * 86_400_000));
  await input.fill(day);
  await lot.getByRole("button", { name: "Save" }).click();
  await expect(lot).toContainText("date set");
  await commandsSettled(household.hid, 1);
  const d = await supplyDoc(household.hid, "italian-sausage");
  const until = (d!.lots[0]!.expiryExtendedTo as { toMillis(): number }).toMillis();
  expect(until).toBeGreaterThan(Date.now() + 9 * 86_400_000);
  expect(until).toBeLessThan(Date.now() + 12 * 86_400_000);
});

test("the use-by date can be set when adding to Supply (R8.18)", { tag: ["@R8.18", "@R8.2"] }, async ({ page, household }) => {
  const supply = new SupplyPage(page);
  await supply.goto();
  await page.getByRole("button", { name: "+ Add" }).click();
  const sheet = page.getByRole("dialog", { name: "Add to supply" });
  await sheet.getByLabel("Ingredient").fill("dried red lent");
  await sheet.getByRole("option", { name: /dried red lentil/i }).first().click();
  await sheet.getByLabel("Amount").fill("500");
  // The typical date for where it's kept shows until one is picked.
  await expect(sheet.getByTestId("add-useby-typical")).toContainText(/typical in the/i);
  await sheet.getByRole("button", { name: /Set the use-by date/ }).click();
  const input = sheet.getByLabel("Use by");
  await expect(input).toHaveAttribute("type", "date");
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto" }).format(new Date(Date.now() + 10 * 86_400_000));
  await input.fill(day);
  await sheet.getByRole("button", { name: /^Add 500 g/ }).click();
  await expect(supply.row("Dried red lentil")).toBeVisible();
  await commandsSettled(household.hid, 1);
  const d = await supplyDoc(household.hid, "dried-red-lentil");
  const until = (d!.lots[0]!.expiryExtendedTo as { toMillis(): number }).toMillis();
  expect(until).toBeGreaterThan(Date.now() + 9 * 86_400_000);
  expect(until).toBeLessThan(Date.now() + 12 * 86_400_000);
});

test("Set the real date on an expired lot teaches the ingredient its shelf life; its other purchases stop being expired (R8.19)", { tag: ["@R8.19"] }, async ({ page, household }) => {
  // Its own ingredient: the shelf life it learns is global (every household's next purchase uses it).
  const id = `learn-curd-${Math.random().toString(36).slice(2, 8)}`;
  await adminDb.doc(`ingredients/${id}`).set({ name: id.replace(/-/g, " "), aliases: [], category: "dairy", defaultLocation: "fridge", allowedMeasures: ["weight"], canonicalUnit: "g", shelfLifeDays: { fridge: 3 }, freezable: false, isStaple: false, freeUse: false, needsReview: false });
  await seedSupply(household.hid, id, [{ amount: 300, boughtDaysAgo: 6, expiresInDays: -3 }, { amount: 200, boughtDaysAgo: 4, expiresInDays: -1 }], { label: "learn curd" });
  const supply = new SupplyPage(page);
  await supply.goto();
  const prompts = page.getByTestId("expired-prompts");
  await expect(prompts.getByTestId("expired-lot")).toHaveCount(2);
  const first = prompts.getByTestId("expired-lot").filter({ hasText: "300 g" });
  await first.getByRole("button", { name: "Set the real date for Learn curd" }).click();
  // Good through four days from now: the shelf life from the day it was bought.
  const bought = localDate(Date.now() - 6 * 86_400_000, TZ);
  const day = addDays(localDate(Date.now(), TZ), 4);
  const days = daysBetween(bought, day) + 1;
  await first.getByLabel("Learn curd good until").fill(day);
  await expect(first.getByTestId("learn-note")).toContainText(`Learn curd: ${days} days in the fridge from purchase.`);
  await first.getByRole("button", { name: "Save" }).click();
  // The other purchase (two days younger) is estimated again from the learned shelf life, so neither is expired.
  await expect(prompts).toHaveCount(0);
  expect(await commandsSettled(household.hid, 1)).toEqual([]);
  await expect.poll(async () => (await adminDb.doc(`ingredients/${id}`).get()).data()?.shelfLifeDays).toEqual({ fridge: days });
  await expect(supply.row("Learn curd")).not.toContainText(/Expired/i);
  const row = await supply.open("Learn curd");
  await expect(row.getByTestId("ledger")).toContainText(`Real date set · ${days} days in the fridge`);
});

test("the correction box is Add to supply's box: the same units, the whole number shows on a phone; a blank box is 0 (R8.8, R12.3)", { tag: ["@R8.8", "@R12.3"] }, async ({ page, household }) => {
  await seedSupply(household.hid, "jasmine-rice", [{ amount: 5000, location: "pantry", expiresInDays: 300 }], { label: "jasmine rice" });
  const supply = new SupplyPage(page);
  await supply.goto();
  // The units Add to supply offers for rice…
  await page.getByRole("button", { name: "+ Add" }).click();
  const sheet = page.getByRole("dialog", { name: "Add to supply" });
  await sheet.getByLabel("Ingredient").fill("jasmine ri");
  await sheet.getByRole("option", { name: /jasmine rice/i }).first().click();
  const addUnits = await sheet.getByRole("group", { name: "Unit" }).getByRole("button").allInnerTexts();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  // …are the correction's (M32), whatever unit it starts in.
  const row = await supply.open("Jasmine rice");
  const units = row.getByRole("group", { name: "Unit" }).getByRole("button");
  expect((await units.allInnerTexts()).sort()).toEqual([...addUnits].sort());
  const box = row.getByLabel("Correct it · I actually have");
  await box.fill("12500.25");
  // Nothing is cut off, and the box isn't squeezed by the unit buttons.
  expect(await box.evaluate((el: HTMLInputElement) => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect((await box.boundingBox())!.width).toBeGreaterThanOrEqual(128);
  // Typed in a unit that isn't metric, it says what that is in Supply's unit before Apply.
  await units.filter({ hasText: /^lb$/ }).click();
  await box.fill("2");
  await expect(row.getByText(/^= \d/)).toBeVisible();
  await units.filter({ hasText: /^kg$/ }).click();
  await expect(row.getByText(/^= \d/)).toHaveCount(0);
  await box.fill("2.5");
  await row.getByRole("button", { name: "Apply" }).click();
  await expectSupply(household.hid, "jasmine-rice", 2500);
  // Deleting the number leaves the box blank (nothing snaps back); blank is 0, so Apply empties it.
  await box.fill("");
  await expect(box).toHaveValue("");
  await row.getByRole("button", { name: "Apply" }).click();
  await expectSupply(household.hid, "jasmine-rice", 0);
});

test("an opened Supply item lists the planned recipes that use it, this period's and the next period's, with the amount each needs (R8.20)", { tag: ["@R8.20"] }, async ({ page, household }) => {
  const chicken = await makePlanRecipe("Used in chicken"); // 600 g chicken thigh, 140 g spinach for 4
  const greens = await makePlanRecipe("Used in greens", { lines: "Wilt @baby spinach{100%g}." });
  const pid = await seedPeriod(household.hid);
  await seedPlanItem(household.hid, pid, [chicken.id]);
  await seedPlanItem(household.hid, addDays(localDate(Date.now(), TZ), 7), [greens.id], { servings: 8, mealType: "lunch", coverage: { lunch: 1 } });
  await seedSupply(household.hid, "chicken-thigh", [{ amount: 1000, expiresInDays: 9 }], { label: "chicken thigh" });
  await seedSupply(household.hid, "baby-spinach", [{ amount: 500, expiresInDays: 9 }], { label: "baby spinach" });
  await seedSupply(household.hid, "dried-red-lentil", [{ amount: 300, expiresInDays: null }], { label: "dried red lentil" });
  const supply = new SupplyPage(page);
  await supply.goto();

  const c = (await supply.open("Chicken thigh")).getByTestId("used-in");
  await expect(c.getByTestId("used-in-row")).toHaveCount(1);
  await expect(c.getByTestId("used-in-row")).toContainText(chicken.title);
  await expect(c.getByTestId("used-in-row")).toContainText("Dinner · 4 servings");
  await expect(c.getByTestId("used-in-row")).toContainText("600 g");

  // The next period's meals too, marked; only what the plan uses, scaled to the meal's servings.
  const s = (await supply.open("Baby spinach")).getByTestId("used-in");
  await expect(s.getByTestId("used-in-row")).toHaveCount(2);
  await expect(s.getByTestId("used-in-row").nth(0)).toContainText(chicken.title);
  await expect(s.getByTestId("used-in-row").nth(0)).toContainText("140 g");
  await expect(s.getByTestId("used-in-row").nth(0)).not.toContainText("Next period");
  await expect(s.getByTestId("used-in-row").nth(1)).toContainText(greens.title);
  await expect(s.getByTestId("used-in-row").nth(1)).toContainText("Lunch · 8 servings");
  await expect(s.getByTestId("used-in-row").nth(1)).toContainText("Next period");
  await expect(s.getByTestId("used-in-row").nth(1)).toContainText("200 g");

  const l = (await supply.open("Dried red lentil")).getByTestId("used-in");
  await expect(l).toContainText("No planned meal uses it.");
  await expect(l.getByTestId("used-in-row")).toHaveCount(0);

  // Each recipe is a link to its page.
  await supply.open("Chicken thigh");
  await supply.row("Chicken thigh").getByRole("link", { name: new RegExp(chicken.title) }).click();
  await expect(page).toHaveURL(new RegExp(`/recipes/${chicken.id}`));
});
