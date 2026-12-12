# Solving Food — Technical Specification

> Status: Draft v0.6 · Companion to `PRODUCT_REQUIREMENTS.md` (v0.20) · Last updated: 2026-12-12 (M34)

---

## 1. Architecture Overview

Everything runs on Firebase. The React PWA reads and writes Firestore directly and gets live updates between household members for free. **Cloud Functions do only what the client can't do safely or at all:** apply supply changes consistently, process the recipe drop folder, maintain the search index, purge trashed recipes and clean up after them, delete a household when its last member leaves, talk to PC Express (prices, product and store search), deliver timer push notifications, and import household data.

There are **no LLM calls inside the app**. Recipe import (from a URL or a photo) happens outside it: an external LLM following the Claude skill writes a Cooklang file and puts it in the drop folder.

```mermaid
flowchart TB
    subgraph client["Phone / Desktop"]
        spa["React SPA (PWA)<br/>shadcn/ui · Catppuccin · brutalist"]
        sdk["Firestore SDK<br/>offline cache · live listeners"]
        core["@solving-food/core<br/>units · scoring · optimiser<br/>grocery builder · cooklang export"]
        spa --- sdk
        spa --- core
    end

    subgraph firebase["Firebase (Blaze, $0 target)"]
        hosting["Hosting<br/>serves the SPA"]
        auth["Auth<br/>passwordless email link"]
        firestore[("Firestore<br/>recipes · meals · ingredients<br/>prices · households/*")]
        storage[("Storage<br/>recipe images · recipe-drop/ · imports/")]
        fcm["Cloud Messaging<br/>web push"]
        tasks["Cloud Tasks<br/>timer queue"]
        subgraph functions["Cloud Functions (TypeScript, 2nd gen)"]
            fnCmd["onCreate commands<br/>→ supply, cook events, stats, imports"]
            fnDrop["onFinalize recipe-drop<br/>→ parse Cooklang → recipe → delete file"]
            fnIndex["onWrite recipes · onDelete members<br/>→ search index · purge cleanup · empty-household cleanup"]
            fnPrice["scheduled weekly maintenance<br/>→ refresh PC Express prices · purge 30-day trash"]
            fnPcx["callable<br/>→ PC Express product / store search"]
            fnTimer["callable + task handler<br/>→ schedule / send timer push"]
        end
    end

    pcx["PC Express website endpoints<br/>(authenticated)"]

    hosting -- "app shell" --> spa
    spa -- "email-link sign-in" --> auth
    sdk <-->|"live queries / writes"| firestore
    spa -- "image / .cook uploads" --> storage
    firestore -- "commands" --> fnCmd
    fnCmd --> firestore
    storage -- "new .cook file" --> fnDrop
    fnDrop --> firestore
    firestore -- "recipe changed" --> fnIndex
    fnIndex --> firestore
    fnPrice --> pcx
    fnPrice --> firestore
    spa -- "search products / stores" --> fnPcx
    fnPcx --> pcx
    spa -- "timer started" --> fnTimer
    fnTimer -- "enqueue at fire time" --> tasks
    tasks -- "fire" --> fnTimer
    fnTimer --> fcm
    fcm -- "push notification" --> spa
```

**Design principles**

1. **The client is smart.** Suggestions, the optimiser, projected supply, the grocery list, expiry alerts, and period rollover all run in the browser from a shared TypeScript package. A household's data is small, so this is fast and works offline, and it keeps function calls well inside the free quota.
2. **Supply changes go through the server.** Clients never write supply amounts directly. They write a *command* document, and a function applies it inside a Firestore transaction (§6).
3. **One language.** TypeScript is used everywhere, and `packages/core` is shared by the web app and the functions.

---

## 2. Free-Tier Strategy

NFR2 asks for the free tier unless something paid is unavoidable. **Two required features can't run on the Spark (free) plan:**

- **Cloud Storage**, for recipe images and the drop folder. Since late 2024, new Storage buckets require the Blaze plan.
- **Cloud Functions**, for processing the drop folder and keeping the supply ledger consistent.

So the project uses the **Blaze (pay-as-you-go) plan, designed so the bill stays at $0**. Blaze keeps the same no-cost quotas as Spark. There's no automatic billing kill switch, only alerting. (Google documents a Pub/Sub-triggered function that detaches billing at a threshold; it was considered and **rejected** because it would take the app down. Alerts only.) Safeguards:

- A **budget alert at $1/month**.
- All resources in **`us-east1`**. Cloud Storage's always-free tier only applies in `us-central1`, `us-east1`, and `us-west1`, and keeping Firestore and Functions in the same region avoids cross-region charges.
- An **Artifact Registry cleanup policy** (`firebase functions:artifacts:setpolicy`), so old function container images don't build up past the free 0.5 GB.
- Image resizing to three WebP sizes (480 / 960 / 1920 px, ~400 KB total per image) so 4K screens get sharp images. Images uploaded in the app are resized in the browser before upload. Images downloaded from dropped recipes are resized by the drop function (`sharp`).

### Estimated usage at 3 households / 10 users

| Resource | No-cost quota | Expected use | Headroom |
|---|---|---|---|
| Firestore reads | 50,000 / day | ~3,000–6,000 / day (cache + listeners only pull changes) | ~10× |
| Firestore writes | 20,000 / day | < 1,000 / day | 20× |
| Firestore storage | 1 GiB | < 50 MB | 20× |
| Functions invocations | 2M / month | < 10,000 / month | 200× |
| Storage-trigger invocations (`dropFolder`) | counted in the 2M above | every finalized object fires it: each `.cook` and photo dropped, plus 3 per recipe image stored (480/960/1920) and 3 per photo added in the editor. ~10 per imported recipe; < 1,000 / month. Non-drop paths return in milliseconds | — |
| Firestore-trigger invocations (`recipeIndex`, `recipeCleanup`, `ingredientRecipes`) | counted in the 2M above | one per recipe or ingredient write; the one-off 475-ingredient seed upload was 475 | — |
| Weekly maintenance reads (M2: index summary refresh) | in the 50,000 reads / day | every active recipe + the index chunks once a week: ~30 now, ≤ 2,000 at the design scale | 25× on that day |
| Plan, rollover, grocery (M2) | no functions | client-only: listeners on the period's plan items, stores, rules, mappings, lists; rollover is a client transaction (§7); price estimates are bundled in the web app (no reads) | — |
| `sharp` image resizing in `dropFolder` | Cloud Run 180k vCPU-s, 360k GiB-s / month | 512 MiB, ~2–8 s per imported photo: < 500 GiB-s / month | 700× |
| Storage | 5 GB-month (US regions) | ~1 GB of images for 2,000 recipes | 5× |
| Storage egress | 100 GB / month (N. America) | < 5 GB (images cached by the service worker) | 20× |
| Hosting transfer | 360 MB / day | < 50 MB / day | 7× |
| Cloud Scheduler | 3 jobs / **billing account** | 1 (weekly maintenance: price refresh + trash purge) | 2 spare |
| Command trigger (`commands`, M3) | counted in the 2M above | one per supply change, cook, review, eaten: ~20–60 / day per household; each runs one transaction (~5–30 reads, ~5–40 writes) | — |
| Empty-household cleanup (`householdCleanup`, M4) | counted in the 2M above | one per member removal or leave: < 20 / month. Only an emptied household does work: a recursive delete of its documents (one write each; a year-old household is ~5,000) | — |
| Household import (`importHousehold` command, M4) | in the 20,000 writes / day | one delete per existing household document plus one write per imported document: a year-old household is ~5,000 + ~5,000 writes, a quarter of a day's free writes. Rare (manual, Settings → Data). An import of a household with more than ~9,000 documents should be split over two days (logged as `importHousehold` with `writes` / `deletes`) | ~2× at the worst |
| Household download (M4) | in the 50,000 reads / day | one read per document (the page shows the estimate first, from count queries: one read per 1,000 entries); a year-old household is ~5,000 reads. Rare | 10× |
| Commands function memory (M4) | Cloud Run 360k GiB-s / month | raised to 512 MiB / 300 s for imports; other commands still finish in ~1 s: ~60 / day × 0.5 GiB-s ≈ 1,000 GiB-s / month | 300× |
| Ingredient merge callable (`mergeIngredient`, M8) | counted in the 2M above | one per **Merge into…** (plus one dry run when the confirm opens): rare, < 100 / month after the one-off cleanup. Each reads the recipes and version snapshots that use the duplicate (array-contains queries), the saved meals, and per household ~6 small reads (supply rows, planned items, open grocery lists, keyed docs); writes one per changed doc plus the copied Supply history: < 200 reads and < 100 writes per merge at the design scale. 256 MiB, ≤ 300 s | — |
| Ingredients page names to decide (M15) | in the 50,000 reads / day | none extra: the waiting names come from the full ingredient list the Ingredients page already reads; `aiStatus` reads the household-made ingredients (~100) once per page view. The M8 needs-review listener (Settings count, Recipes banner, More sheet, Drop page) was removed | — |
| Gemini (M15, R4.27) | outside Firebase: the Gemini API free tier, key from a Google project **without billing** (so it can't be charged; at the limit a call fails and names wait) | one request per import with unknown names (≤ 20 names each) and per 20 names on Check with Gemini: < 100 / month. Callables `aiStatus`, `aiSetKey`, `checkIngredientNames` counted in the 2M above; outbound requests in the egress row below | — |
| Add with Gemini (M16, R4.37) | Gemini free tier as above; Storage 5 GB / 1 GB-day egress (us-east1); callable in the 2M invocations | one Gemini request per added recipe (plus one repair round when the file fails the checks), ~20 / month, each ~20k input tokens (the skill is the prompt); 10 per person per hour (`aiRate/{uid}`: 1 read + 1 write). Photos (up to 6 per recipe, shrunk to ≤ 2048 px in the browser, ~0.3–1 MB each, each image ~1–2k input tokens) live in `recipe-photos/{uid}/` only for the call (deleted after): no lasting storage. The function's own page fetch is ≤ 3 MB: < 100 MB / month egress-in. `addRecipeWithGemini` runs at 512 MiB for up to 240 s: ~20 × 60 s × 0.5 GiB = 600 GiB-s / month of the 360k | — |
| From a receipt (M25, R7.15) | Gemini free tier as above (key from a project without billing); callable `readReceipt` in the 2M invocations; Cloud Run 360k GiB-s | **one Gemini request per receipt** (no repair round): a photo downscaled in the browser to ≤ 2048 px on its long side, JPEG (~0.3–1 MB, ≤ 4 MB), sent inline in the call and in the Gemini request (an image is ~1–2k input tokens at that size; a pasted email ~2–5k), plus the instruction with the ordered lines (< 2k tokens); the JSON answer is ~1–4k output tokens. ~10 receipts / month per household, < 50 / month at the design scale, far inside the free tier's daily request cap. 10 per person per hour (`receiptRate/{uid}`: 1 read + 1 write). Reads per call: the member doc, the list, and the ingredient catalogue once per warm instance (~480 reads, cached 5 minutes, shared with the drop-folder importer). Writes nothing: the photo is never stored (no Storage, no Firestore). 512 MiB for up to 120 s, ~15 s typical: 50 × 15 s × 0.5 GiB ≈ 400 GiB-s / month. The confirm then sends the usual `receiveGroceries` command (+1 brand-mapping write per paid line that has a mapping) | — |
| Nutrition facts (M10, R4.30) | in the 1 GiB storage, 20,000 writes and 50,000 reads / day | ingredients gain `nutrients` (~250 bytes × 480) and recipes `nutrition` (~250 bytes each); the recipe index summaries are unchanged (the panel isn't on cards). The one-off `pnpm ingredients:upload` after deploy writes ≤ 480 ingredients; each fires `ingredientRecipes`, which re-derives the recipes using it (one query + one ingredient `getAll` per recipe): about recipes × ingredients-per-recipe × 11 reads, < 10,000 reads and one write per recipe at today's library (~50 recipes), done once | 5× on that day |
| Timer callables (`scheduleTimer`, `cancelTimer`, M3) | counted in the 2M above | one per timer start, pause, adjust, cancel: < 3,000 / month | — |
| Cloud Tasks (queue `timers`, created by the `timers` task function's deploy, M3) | 1M operations / month | < 2,000 (cooking timers: enqueue + delete) | 500× |
| Cloud Messaging (web push) | free | < 2,000 pushes / month | — |
| Secret Manager | 6 active secret versions, 10,000 accesses / month | None (PC Express runs signed out on its public API key since 2026-11-01) | ∞ |
| PC Express callables (`pcxSearchStores`, `pcxSearchProducts`, `pcxStatus`, M5; `pcxSetKey`, R6.28) | counted in the 2M above | Settings → Stores / Brands only: < 300 / month; searches are capped at 30 per member per hour (`pcxRate/{uid}`: 1 read + 1 write each) | — |
| Outbound requests from functions (PC Express, M5) | Cloud Run egress to the internet: 1 GiB / month free (North America) | one or two small JSON requests per search, plus one per mapped product per week (~50): < 2,000 requests, < 50 MB / month | 20× |
| Price writes (M5) | in the 20,000 writes / day | ≤ 12 per product search (each result's price) + one per mapped product per week; prices nobody refreshed for 60 days are deleted weekly | — |
| Price history (M27, R6.32) | in the 20,000 writes / day and 1 GiB | the weekly refresh also writes each brand mapping of a refreshed product once (its `priceHistory`, ≤ 16 entries, < 1 kB): ≤ one write per mapping per week (~50 at the design scale; the mappings were already read by the refresh, so no extra reads). A receipt's paid price joins the mapping it already updates (M25): no extra writes. The client reads nothing new: the mappings listener and the live prices it already has; the worker snapshot carries only the products on sale | — |
| Cook notes (M28, R4.38, R4.39) | in the 50,000 reads / day; one composite index (free) | one listener while mise en place, step mode, the review or a recipe page is open: `cookEvents` where `notedRecipeIds` array-contains-any the recipes on screen, newest 5 per recipe (≤ 5 reads per recipe, then only changes). The functions add the field to the event they already write: no extra writes | — |
| Suggestions and optimiser (M5) | no functions | client-only, in Web Workers; the scoring snapshot reuses the plan model's listeners plus cook events (shared with History) and `prices` at the household's store | — |
| Hands-free mode (M11, R4.31–R4.34) | no Firebase use | speech runs on the device. The speech model (M13: Moonshine base, ~63 MB q8; Whisper tiny.en ~41 MB before) comes from the Hugging Face Hub and ONNX Runtime's WASM (~5.5 MB) from cdn.jsdelivr.net, once per device, kept in the browser's Cache API; neither is on Hosting (the build drops onnxruntime-web's 27 MB WASM copy). Hosting serves only the ~550 kB worker script to those who switch it on (not precached): < 10 MB / month. M12: the service worker also keeps ONNX Runtime's WASM from jsDelivr (browser storage only, nothing on Firebase) | — |
| Cloud Build (function deploys) | 2,500 build-minutes / month | ~10 deploys × ~2 min | 100× |
| Artifact Registry | 0.5 GB storage | one image per function; cleanup policy deletes images older than 1 day | — |
| Weekly maintenance sweeps (M22: stuck commands, retention, orphaned uploads) | in the 50,000 reads / 20,000 writes per day; Storage Class A ops (5,000 / month free) | per household one query of open commands (~0–2 reads) and one of commands applied > 30 days ago (≤ ~400 reads and deletes a week per household at 60 commands a day); per user one query of old dismissed notifications (< 50 reads and deletes); three Storage listings (`recipe-photos/`, `imports/`, `recipes/`: ~1 list call per 1,000 objects, < 10 a week) plus one recipe `get` per image folder (~50 now, ≤ 2,000 at the design scale). The dispatcher's fast path adds one query (0–20 reads, normally 0–1) per command | 10× on that day |
| `system/maintenance` run record (M22) | in the free writes | one read + one write per weekly run | — |
| Firestore scheduled backups (M22) | **not free: the one accepted paid item (PRD NFR2).** Backup storage is billed per GiB-month (about US$0.03 / GiB-month in us-east1 at the time of writing; a restore is billed per GiB read) | one weekly backup kept 14 days: two copies of < 50 MB is < 0.1 GiB, **under one cent a month** at this size; the $1 budget alert still covers it | — |
| Cloud Monitoring alerts (M22: maintenance twice, Cloud Functions errors) | log-based metrics and alerting policies are free at this volume (log ingestion stays inside the 50 GiB / month Logging allotment) | two metrics, two email policies | — |
| Cloud Run (2nd gen functions run on it) | 2M requests, 180k vCPU-s / month | same as Functions invocations; 256 MiB, max 2 instances | 200× |

---

## 3. Tech Stack & Repo Layout

| Concern | Choice |
|---|---|
| Language | TypeScript (strict) everywhere |
| Monorepo | pnpm workspaces |
| Frontend | React 19 + Vite, shadcn/ui (Radix) + Tailwind CSS |
| Routing | TanStack Router |
| Data | Firestore SDK with a shared `useLiveQuery` / `useLiveDoc` hook layer |
| Forms / validation | react-hook-form + zod (schemas shared with functions) |
| PWA | `vite-plugin-pwa` (Workbox) for the app shell; Firestore persistent cache for data |
| Theme | The design prototype's Catppuccin `FLAV` / `ACCENTS` tables (Latte default) → CSS variables → Tailwind theme |
| Search | MiniSearch (client-side full-text) over the recipe index (§9) |
| Voice (M11) | Transformers.js (`@huggingface/transformers`, Whisper tiny.en) in a Web Worker for speech recognition; the Web Speech API's `speechSynthesis` for reading aloud |
| Backend | Cloud Functions for Firebase (2nd gen, Node 22), region `us-east1` |
| Cooklang | A TypeScript Cooklang parser in `packages/core` (evaluate `@cooklang/cooklang-ts`; write a small one if it lags the spec). Used **only** for drop-folder imports and `.cook` export. |
| Testing | Vitest, fast-check, Firebase Emulator Suite, `@firebase/rules-unit-testing`, Playwright |

```
solving-food/
├─ apps/web/                 React PWA
├─ functions/                Cloud Functions
├─ e2e/                     Playwright suite: specs, page objects, fixtures, seed data
├─ packages/core/            units, ledger math, scoring, optimiser, grocery builder, cooklang ⇄ recipe, taxonomy, types
├─ data/                     ingredient seed data, price-estimates.json
├─ firestore.rules · firestore.indexes.json · storage.rules · firebase.json
└─ .claude/skills/solving-food-skill/SKILL.md
```

---

## 4. Data Model (Firestore)

Household data is nested under `households/{hid}`, so a single membership check secures it. Global data (recipes, meals, ingredients, prices, the user directory) lives at the top level.

### 4.1 Global collections

```
users/{uid}                                       // private to the user
  email, activeHouseholdId, householdsCreated,    // ≤ 3; decremented by the function that deletes an emptied household
  theme: { flavour, accent }                      // M9: flavour is always "latte" when written; older values are
                                                  // tolerated (rules) and read as Latte (normalizeTheme)
  // No list of household IDs here: membership is read with a collection-group query on members (§10),
  // so a member removed by someone else never sees a stale list.

allowlist/{emailLower}                            // sign-up allowlist (R2.12); readable by its own address, writable by any signed-in user
  addedBy, addedAt, inviteHouseholdId?            // optional: household invite created alongside (R2.4)

directory/{uid}                                   // readable by every signed-in user, for invites
  displayName, displayNameLower

ingredients/{ingredientId}
  name, aliases[], category, defaultLocation,     // pantry|cupboard|fridge|freezer
  allowedMeasures: ("weight"|"volume"|"count")[],
  canonicalUnit: "g"|"count",
  densityGPerMl?, unitWeightG?, proteinPer100g?, fibrePer100g?,
  nutrients?: { kcal?, fatG?, satFatG?, transFatG?, carbG?, sugarsG?, sodiumMg?, cholesterolMg?, potassiumMg?,
               calciumMg?, ironMg? }, nutrientSource?,   // (M10) per 100 g, Canadian Nutrient File (§5)
  shelfLifeDays: { pantry?, cupboard?, fridge?, freezer? },   // all null → never expires
  defaultPackAmount?, defaultPackMeasure?,        // pack rounding when there's no brand mapping (§8)
  defaultCadenceDays?,                            // staples cadence before the household has bought it twice (§8)
  freezable, isStaple, freeUse, needsReview      // freeUse → tracked by staples cadence only (§5)
  side?: { portion }                              // (M6) a side (R5.9): eaten as is; portion per person, canonical
                                                  // (g, or count for count-canonical items). Seeded or set in the
                                                  // ingredient editor; never on a freeUse ingredient
  nameCheck?: "new" | "unsure"                    // (M15, R4.27) what the LLM judge made of a household-made name:
                                                  // "unsure" waits under Names to decide (R4.35); absent on the
                                                  // catalogue and on ingredients made by hand
  mergedInto?                                     // (M8) a duplicate merged by the mergeIngredient function (§6
                                                  // "Merging ingredients"): a tombstone, needsReview false, hidden
                                                  // from pickers and the Ingredients list; its names resolve to the
                                                  // target. Clients can't write it (rules: not in validIngredient)
  // aliases[] also learn: a merge adds the duplicate's name and aliases to the target's (≤ 40, the rule's cap)

recipes/{recipeId}                                // source of truth (structured)
  title, slug, servings, prepMin, cookMin, cuisine, mainProtein, tags[], tools[],   // cuisine/mainProtein from fixed lists
  ingredients: [{ id, ingredientId, amount, measure, canonicalAmount,   // canonical = g or count
                  displayText, optional }],
  steps: [{ text, ingredientRefs[], timerSeconds? }],    // refs → inline amounts (R4.11)
  prepTasks: [{ text, ingredientRefs[] }],               // mise en place (R4.12)
  defaultLeftoverPortions, leftoverMealType?,          // e.g. 4 portions → lunch
  proteinPerServingG?,                                 // derived on save (§5)
  fibrePerServingG?, fibreApproximate?,                // (M9) derived like protein
  nutrition?, nutritionApproximate?,                   // (M10) per serving, same keys as ingredient nutrients (§5)
  sourceUrl?, sourceUrlCanonical?, fingerprint, ingredientIds[],
  imagePaths[], indexChunk,                            // which recipeIndex chunk holds its summary (§9)
  status: "active"|"pendingDuplicateReview"|"trashed", possibleDuplicateOf?,
  trashedAt?, trashedBy?,                              // Trash (§4.4); purged 30 days after trashedAt
  createdBy, updatedBy, version, createdAt, updatedAt
recipes/{recipeId}/versions/{version}             // full snapshot + editedBy, editedAt

recipeIndex/{chunkN}                              // ~100 compact summaries per doc (§9); from M2 each also has
                                                  // tools[] and lines {ingredientId: canonical per serving} (a map:
                                                  // Firestore can't store nested arrays) for the tools and cost filters

meals/{mealId}                                    // SAVED meals only (R5.2); unsaved meals live inside plan items
  name, recipes: [{ recipeId, servingsMultiplier }],   // 1..12 recipes, multiplier 0.5–10
  sides?: [{ ingredientId, portion }],                 // (M6) ≤ 12; portion per person, canonical, snapshotted (R5.10)
  createdBy, updatedBy, createdAt, updatedAt

prices/{pcxStoreId}_{productCode}                 // PC Express price at one store
  productName, priceCents, packAmount, packMeasure, pcxStoreId, productCode, fetchedAt
                                                  // as built (M5): keyed by the store ID the household stores (the
                                                  // default placeholder included), written by the product search and the
                                                  // weekly refresh; deleted after 60 days without a refresh
aiRate/{uid}                                      // function-only (M16, R4.37): Add with Gemini this hour
receiptRate/{uid}                                 // function-only (M25, R7.15): receipts read this hour
aiSession/config                                  // function-only (R4.36): { apiKey, updatedAt, updatedBy }, the
                                                  // Gemini API key the owner saved
pcxSession/config                                 // function-only (R6.28): { apiKey, updatedAt, updatedBy }, the
                                                  // PC Express public API key the owner saved
pcxSession/state                                  // function-only (M5): resolved default store ID, last
                                                  // error, consecutive refresh failures
pcxRate/{uid}                                     // function-only (M5): PC Express searches this hour

users/{uid}/notifications/{id}                    // bottom-banner notifications (§12)
  kind: "info"|"success"|"error", message, link?, createdAt, dismissedAt?,
  link2?: { to, label }                           // (M8) a second link: an import that created ingredients
                                                  // also links to "Review ingredients" (/ingredients?view=review)
users/{uid}/devices/{fcmToken}                    // web-push targets for timers
  platform, createdAt, lastSeenAt
users/{uid}/timers/{timerId}                      // function-written: the running timer's push (M3)
  endsAt, label, title, link, taskId              // the task handler fires only for the current taskId
```

Recipe ratings and stats are **not** stored on global documents, because households are invisible to each other.

### 4.2 Household collections (`households/{hid}/…`)

```
households/{hid}                 name, createdBy, periodDays, budgetCents, currency,
                                 timezone,                                 // IANA, default America/Toronto (R11.11)
                                 defaultServings?,                         // legacy, unread (M30: plan items take the recipe's servings as written, R11.12)
                                 plannedMealTypes: ("breakfast"|"lunch"|"dinner")[],   // default all three (R11.13)
                                 pcxStoreId,                               // PC Express store for prices; default Loblaws Greenbank Road
                                 pcxStoreName?,                            // as built (M5): the picked store's name
                                 defaultStoreId,                           // store for items no mapping or rule sends elsewhere (§8);
                                                                           // set with the default stores (M2)
                                 currentPeriodId, settings: { scoreWeights{}, tools[],
                                 preferences: { likes[], dislikes[], diets[] },
                                 proteinGoals: { breakfast?, lunch?, dinner?, snack? },    // g per serving; absent = off
                                 fibreGoals?: { breakfast?, lunch?, dinner?, snack? },     // (M9, R6.26) g per serving; absent = off
                                 nutrition?: boolean,                       // (M9, R6.27) false hides protein and fibre
                                                                           // everywhere and turns the goal factors off;
                                                                           // absent = on; goals are kept either way
                                 chatgptInstructions?: string,              // (M17, R7.5) ≤ 1000, added to the Copy text
                                 substitutions?: boolean,                   // (M28, R11.20) false: no swaps or hints
                                                                           // anywhere; absent = on
                                 sides?: { [ingredientId]: { portion } } }  // (M6) household-flagged sides and portion
                                                                           // overrides (R11.14); effective portion =
                                                                           // settings.sides[id] ?? ingredient.side
  members/{uid}                  uid, displayName, joinedAt                // no roles; uid duplicated for the collection-group query
  invites/{inviteeKey}           inviteeUid? | inviteeEmailLower?, householdName, invitedBy, invitedByName, createdAt
                                 // key = uid for directory invites, or the lower-cased email for email invites (R2.4)
                                 // invitedByName (M4): the invitee can't read the household, so the invite carries who
                                 // asked; householdName must equal the household's name when written

  stores/{storeId}               name, kind: "pcExpress"|"inStore", bulk: bool   // Costco: inStore, bulk
                                 // seeded as stores/pc-express and stores/costco with the household (or by the client
                                 // bootstrap for households created before M2)
  sourcingRules/{id}             // id = cat_<category> or ing_<ingredientId>: one rule per target
  sourcingRules/{id}             match: { category? | ingredientId? }, storeId
  brandMappings/{ingredientId}   productName, productCode?, packAmount, packMeasure, storeId,
                                 lastPaidCents?, lastPaidAt?   // M25: one pack's paid price from a receipt (function-written)
                                 priceHistory?: [{ atMs, cents, source: "pcx"|"receipt" }]   // M27 (R6.32): one pack's
                                     // price, oldest first, ≤ 16 (PRICE_HISTORY_MAX): the weekly refresh and receipts.
                                     // Function-written; a member's save of the same product (code and pack) merges and
                                     // keeps these three fields, a different product replaces the doc and drops them
                                     // (rules: kept unchanged or absent, never set by a client)

  favourites/{type_targetId}     type: "recipe"|"meal", targetId
  notes/{recipeId}               text, updatedBy                            // household's recipe notes
  stats/{type_targetId}          timesCooked, lastCookedAt, ratingSum, ratingCount   // function-maintained

  periods/{periodId}             start, end, budgetCents,                   // snapshot at creation; follows a budget change
                                 dismissedLots?                            // (M5) lot IDs whose expiry alert was dismissed
                                                                           // made in Settings during the period. ID = local
                                                                           // start date ("2026-10-05"), so rollovers are idempotent
  planItems/{itemId}             periodId, kind: "meal"|"leftover"|"out", mealType, servings,
                                 recipes: [{ recipeId, servingsMultiplier }],   // kind=meal: the meal itself (R5.1), 1..n recipes
                                 sides?: [{ ingredientId, portion }],        // (M6) kind=meal only, ≤ 12; portion snapshotted
                                                                             // at creation, so Settings changes don't move it
                                 savedMealId?, name?,                        // set when created from / saved as a Meals-list meal (R5.8)
                                 leftoverSupplyId?, sourcePlanItemId?,       // kind=leftover → the batch they came from
                                 coverage: { breakfast?, lunch?, dinner? },   // slots it fills (R6.2)
                                 status: planned|cooked|skipped|eaten, carriedFromId?, addedBy, addedAt
                                 // kind=out (M9, R6.23): eating out. recipes [] (rules: none allowed), no sides, servings 1,
                                 // coverage { <mealType>: 1 } (none for a snack), optional note in `name`, status stays
                                 // planned. A kind rather than a flag, so every recipe-reading path (builder, budget,
                                 // cooking, scoring) already skips it; the strip draws it hatched and counts it covered;
                                 // `carriesOver()` leaves it behind at rollover and restart
                                 // carried copies have ID <newPeriodId>_<fromItemId>; the original stays in its period
                                 // M26 (R3.2): periodId may be the upcoming period's ID (its start date, computed from
                                 // the current period's end; no periods/ document until the rollover creates it); the
                                 // rollover adopts these as they are, a restart rewrites periodId to the new upcoming ID

  cookEvents/{eventId}           planItemId?, recipeIds[], titles[], cookedBy, cookedAt,   // titles survive recipe deletion
                                 used: [{ ingredientId, canonicalAmount }], leftoverPortions,
                                 reviewStatus: "pending"|"done", ratedBy[]
                                 // as built (M3): + title, periodId?, savedMealId?, mealType, servings, defaults[] (recipe
                                 // amounts at the planned servings), deducted[] (what the ledger took), takes[] (per lot),
                                 // leftoverSupplyId?, leftoverPlanItemIds[], reviewedBy?, note?, sides? (M6, as cooked).
                                 // M28: stepNotes? [{ recipeId, step, text }] (R4.39: this cook's step notes, carried
                                 // forward, "" = cleared), notedRecipeIds? (recipes with a review note or step notes: the
                                 // "Last time" query), substitutions? [{ ingredientId, withIngredientId, amount }] (R4.40)
                                 // `used` = defaults until a
                                 // review confirms amounts. ID chosen by the client (in the finishCooking payload)
  ratings/{ratingId}             uid, cookEventId, targetType: "recipe"|"meal", targetId, score, createdAt
                                 // ID <eventId>_<uid>_<type>_<targetId>: one per person and target; re-rating replaces

  groceryLists/{listId}          periodId, status: draft|ordered|received, storeId? (M18: the store an order is for),
                                 createdAt, orderedAt?, orderedBy?, receivedAt?,
                                 items: { [itemId]: { ingredientId?, freeText?, amount, measure,   // amount: canonical bought
                                          need?, packAmount?, packLabel?,                        // shortfall, pack (canonical), "400 g"
                                          packs, productName, storeId, estPriceCents, priceSource?,
                                          source: plan|manual|cadence|staple, checked, checkedBy?,
                                          removed?,                                              // M17: taken off with its ×
                                          amountUnknown?,                                        // M34: a recipe amount that
                                                                                                 // doesn't convert (R7.23)
                                          receivedAmount?, receivedIngredientId?,                  // set on receiving (M3)
                                          paidCents? } }                                           // M25: line total paid
                                 // received lists also have receivedBy and receivedCents (estimated cost of what arrived:
                                 // the period's spend, R10.3); clients can't edit or delete a received list
                                 // M25 (R7.16, R7.17), when a receipt filled the confirmation: paidCents (Σ paid),
                                 // spendCents (paid where known, the estimate elsewhere: History's spend), paidComplete
                                 // (every arrived line paid → "actual"), receiptTotalCents, receiptExtras: { [receipt-n]:
                                 // { name, ingredientId?, receivedAmount, paidCents? } } (lines not on the list, added)
                                 // the current draft is groceryLists/draft, the next period's groceryLists/draft-next
                                 // (M26, R7.18; periodId = the upcoming ID); an ordered list's periodId is the period it
                                 // was ordered for, so a next-period order belongs to the next view until the rollover;
                                 // ordering a store (M18, R7.14: Copy or Mark
                                 // ordered for PC Express, Done shopping for an in-store store) moves that store's lines
                                 // into a new list with status ordered and its storeId (Undo moves them back and deletes it)
                                 // status → ordered when the Copy button is used (R7.5); items on ordered lists count as "incoming" (§8)
                                 // the draft also has dismissedStaples? (M10) and keeps removed lines (removed: true, M17,
                                 // R7.13) through regeneration and orders; the Regenerate button clears both

  supply/{supplyId}              // ingredientId, or "leftover_{eventId}"
    ingredientId?, label, canonicalAmount, canonicalUnit,
    lots: [{ lotId, amount, location, acquiredAt, expiresFresh?, expiresFrozen?, frozenAt?,
             expiryExtendedTo? }],                                        // set by "Still good" (R8.15)
    nextExpiry?, shortAt?, cookEventId?, leftoverMealType?, updatedAt     // shortAt: "check the amount" (§6)
    mergedInto?                                                           // (M8) row of a merged ingredient: amount 0,
                                                                          // no lots, kept for its history, not shown
  supply/{supplyId}/transactions/{txId}
    delta, kind: purchase|cook|correction|discard|freeze|thaw|leftover|eaten|extendExpiry|merge|shelfLife,
    mergedFrom?                                                           // (M8) copied from a merged ingredient's row
    lotId, ref?: { type, id }, uid, note?, commandId, createdAt

  commands/{cmdId}               type, payload, uid, createdAt, status: pending|running|applied|failed, error?, result?, appliedAt?
                                 // running (M4): an importHousehold the function has claimed (it runs outside one transaction)
  cadence/{ingredientId}         avgIntervalDays (null until bought twice), lastPurchasedAt, purchaseCount, snoozedUntil?
```

**Notes**

- **Function-only collections.** Clients can read but never write `supply/**`, `stats`, `cookEvents`, `ratings`, and `cadence`. They change only through commands (§6), so a cook event can't exist without its supply deductions and a rating can't be forged for another user. Everything else under the household is read/write for members.
- **Drop imports awaiting a duplicate decision** are simply recipes with `status: pendingDuplicateReview`; the Recipes page lists them with a query on that field. There is no per-household review collection, because recipes are global.
- **Cook notes (M28).** The "Last time" notes (R4.38, R9.6) and step notes (R4.39) come from one query,
  `cookEvents where notedRecipeIds array-contains-any [recipes on screen] orderBy cookedAt desc limit 5 × recipes`
  (composite index `notedRecipeIds CONTAINS, cookedAt DESC` in `firestore.indexes.json`, the project's first).
- **Bounded reads (M23).** Collections that only grow are never followed whole by the client: History follows the newest 100 cook events and adds 100 with **Show more**, the newest 500 ratings (per-cuisine averages), the newest 60 received grocery lists (`orderBy receivedAt`, which only received lists have) and the newest 12 periods (spend per period shows six); suggestions read the newest 300 cook events; the review and Pending reviews read only their events' ratings (`cookEventId in …`); pending reviews come from two small queries (`reviewStatus == "pending"`, and the last week by `cookedAt`); the user directory is capped at 500. None needs a composite index (M28's cook notes query is the one that does).
- **Grocery items are a map keyed by item ID**, not an array, so two people ticking items at the same time update different fields instead of overwriting each other (§11).
- **Lots live inside the supply document**, so one transaction updates the amount and the lots together. An ingredient rarely has more than a handful of active lots.
- **Discards** are ordinary `discard` transactions. Waste is tracked internally and no UI exposes it (R8.9).

### 4.3 Fixed taxonomies

`cuisine` and `mainProtein` come from **fixed lists** defined once in `packages/core/taxonomy.ts`. The manual-entry form's dropdowns, the drop-folder validator, and the Claude skill (which embeds the lists) all use this one source, so the variety penalties compare clean values. Proposed starting lists, which are easy to extend in code:

- **Cuisine:** american, british, canadian, caribbean, chinese, french, greek, indian, italian, japanese, korean, mediterranean, mexican, middle-eastern, nordic, spanish, thai, vietnamese, other.
- **Main protein:** beef, pork, chicken, turkey, lamb, fish, seafood, eggs, tofu, legumes, dairy, none.
- **Meal type (course) tags** (`RECIPE_COURSES`, M9): breakfast, lunch, dinner, snack, and **side** (R4.28). They live in a recipe's `tags`; the meal type filter is the first group of the filter sheet. `isSideOnly()` (tagged side and nothing else) marks a recipe `blocked` ("Side dish") in scoring, so it's never in Suggested, the optimiser or expiry/use-it-up proposals and sorts last by Suggested; `combinedSuggestion()` ignores it inside a meal with a main.

### 4.4 Deleting a recipe (Trash)

Any user can delete a global recipe, but deletion is **soft** (R4.26). A **confirmation dialog** warns: *"This removes the recipe for everyone, in every household. It stays in Trash for 30 days."* The client then sets `status: "trashed"`, `trashedAt`, `trashedBy` as a normal versioned save. Rules forbid clients from deleting recipe documents outright.

**While trashed:**

- The index function drops it from `recipeIndex`, so it disappears from search, lists, and suggestions.
- The client refuses to add a trashed recipe to a plan or meal. Existing plan items and meals that reference it still render (they read the document directly) with a *recipe in Trash* badge, and can still be cooked.
- `/recipes/trash` lists trashed recipes with a **Restore** button. Restoring sets `status: "active"` as a new version, and the index function puts it back.

**Purge:** the weekly maintenance function (§8, §13) finds recipes with `trashedAt` older than 30 days and deletes each document. An `onDocumentDeleted(recipes/*)` function then cleans up:

- Deletes `versions/*` and the recipe's images in Storage.
- Removes it from every saved meal that includes it. A saved meal left with no recipes is deleted.
- In every household: removes it from the `recipes` list of `planned` plan items (an item left with no recipes is deleted), plus its favourites, notes, and stats.
- Keeps `cookEvents`, ratings, and history entries, which show the stored title marked *(deleted)*.

The same cleanup runs for the only other hard delete: a new drop import discarded with **Keep existing** during duplicate review (§9), which was never visible to anyone.

---

## 5. Units & Measurements

Each ingredient declares the **measurements it allows** (R8.3) and one **canonical unit** for storage. Everything that has a weight, or can be converted to one, is stored in **grams**. Count is the canonical unit only when there's no unit weight (e.g. "1 bay leaf").

| Input | Conversion to canonical | Requires |
|---|---|---|
| Weight (`g`, `kg`, `oz`, `lb`) | static table | — |
| Volume (`tsp`, `tbsp`, `cup`, `ml`, `L`, `fl oz`) | → ml × `densityGPerMl` | `volume` allowed + density |
| Count ("2 potatoes") | × `unitWeightG` | `count` allowed + unit weight |
| Vague ("to taste", "a pinch") | none; `optional: true`, no supply effect | — |
| Package or bundle ("1 can", "2 jars", "1 bunch"; `CONTAINER_WORDS` in `units.ts`, M21) | none: `toCanonical` reports `container`, so the line keeps its wording but has `canonicalAmount` 0 (no Supply deduction, no grocery need, protein approximate). The importer warns and the recipe page marks the line **Needs a weight**; the editor asks for another unit. Natural pieces ("clove", "slice", "stalk", "head") stay counts | — |

```
"2 medium potatoes" → potato (unitWeightG 213)  → 426 g
"1 cup flour"        → 236.6 ml × 0.53 g/ml     → 125 g
"500 ml milk"        → 500 ml × 1.03 g/ml       → 515 g
```

- **Entering amounts:** the Supply add/correct form and the recipe editor show only an ingredient's allowed measurements. The amount is converted on save, and the original value is kept for display.
- **Quick-adjust buttons** (R8.8) step by measurement: ±5 g / ±25 g for weight, ±5 ml / ±25 ml for volume, ±1 for count.
- **Ingredient picker:** a typeahead over `name` + `aliases` ("chicken" → chicken breast, chicken thighs, whole chicken…). Creating a new ingredient asks for a category, its allowed measurements, and the conversions it needs. Anything incomplete is flagged `needsReview`.
- **Seed data:** about 500 common ingredients with densities, unit weights, **protein per 100 g**, and shelf lives, prepared once from USDA FoodData Central (portion weights and nutrients) and the USDA FoodKeeper dataset, and shipped in `data/`.
- **Protein per serving** = Σ (canonical grams × `proteinPer100g` / 100) ÷ servings, recomputed whenever a recipe or one of its ingredients changes. Ingredients stored by count use `unitWeightG`. If any non-optional ingredient has no protein value, the recipe shows the protein as approximate ("~32 g"), and the missing ingredient is flagged `needsReview`.
- **Fibre per serving** (M9, R6.26) is derived the same way from `fibrePer100g` (total dietary fibre, USDA FoodData Central, on all 480 seed ingredients) by `nutrientPerServing()` into `fibrePerServingG` / `fibreApproximate`, and recomputed with protein (`conversionChanged` includes `fibrePer100g`). A missing fibre value only makes the figure approximate; it is not a review reason (in-app ingredients created before M9 would otherwise all need review). Fibre comes from the ingredient list, so the `.cook` format and the Claude skill need nothing new. After deploy, `pnpm ingredients:upload` writes the seed's fibre values (in-app-edited ingredients are kept) and the ingredient trigger recomputes every recipe's fibre.
- **Nutrition facts** (M10, R4.30): ingredients carry `nutrients` per 100 g (`kcal`, `fatG`, `satFatG`, `transFatG`,
  `carbG`, `sugarsG`, `sodiumMg`, `cholesterolMg`, `potassiumMg`, `calciumMg`, `ironMg`; `NUTRITION_KEYS` in
  `packages/core/src/nutrition.ts`) and `nutrientSource`. Seed values come from Health Canada's **Canadian Nutrient
  File** (CNF food codes per ingredient in `data/nutrition-sources.json`, `pnpm nutrition:write`; reference values
  where CNF has nothing fitting, see `data/README.md`). `deriveRecipe()` stores `nutrition` per serving (every key
  through the generalised `nutrientPerServing(recipe, lookup, nutrient)`, which also serves protein and fibre) and
  `nutritionApproximate` (the keys a non-optional ingredient lacked: shown "~"); a key no ingredient has is left out,
  and a recipe whose ingredients have no nutrients has no `nutrition` (the panel says so). Recomputed with protein
  (`conversionChanged` includes `nutrients`), so after deploy `pnpm ingredients:upload` writes the seed's nutrients
  (an ingredient edited in the app keeps its edits and gets the seed's nutrients only if it has none) and the ingredient
  trigger gives every existing recipe its panel. `nutritionFacts()` turns a recipe into the rows of a Canadian Nutrition
  Facts table: Health Canada rounding (calories to 1/5/10, fats to 0.1/0.5/1 g, carbohydrate, fibre, sugars and protein
  to 1 g, sodium and potassium to 1/5/10 mg, cholesterol to 5 mg, calcium to 5/10 mg, iron to 0.1 mg) and % daily values
  (fat 75 g, saturated + trans 20 g, fibre 28 g, sugars 100 g, sodium 2,300 mg, potassium 3,400 mg, calcium 1,300 mg, iron
  18 mg; none for carbohydrate, protein or cholesterol). The panel is display only: nothing but protein and fibre is
  tracked (goals, filters, scoring), and the recipe index summary doesn't carry it. The ingredient editor and the
  new-ingredient form have optional per-100 g fields (an edited value sets `nutrientSource` to "Entered in the app").
- **Display (R8.13, rule v3).** Recipe pages show one unit system per amount via `formatRecipeAmount()`: imperial weights convert to metric only ("2 lb" → "900 g", "8 oz" → "225 g"; 250 g–1 kg rounded to 25 g, otherwise `formatGrams()` rounding, so "4 lb" → "1.8 kg"); fl oz / pints / quarts / gallons convert to ml or L only (`formatMl()`: "2 pints" → "950 ml"); cups, tbsp and tsp read as written with no conversion ("1 cup", "2 tbsp"); counts, metric and vague amounts as written. `fahrenheitOnly()` rewrites step, prep and note text so temperatures are Fahrenheit only: "220°C" → "430°F" (rounded to 5), "350°F (175°C)" → "350°F", "180°C (350°F)" → "350°F". Supply (the list, lots, corrections, the item page) reads in the unit the item was last added in by hand (`displayUnit` on the supply doc, set by `addSupply`'s `unit`, deleted by `receiveGroceries`), else the ingredient's `defaultPackMeasure` (g / ml / count), via `formatInUnit()`; amounts stay canonical underneath. Everything else (grocery, receive, History, notifications, cook review, the Copy text) is metric only via `formatGrams()` / `formatMl()` / `formatAmount()` / `formatCanonical()`: "Rice 2.0 kg (1.2 kg)", "3 (640 g)". Imperial units, cups and spoons remain valid input (Cooklang files, pack sizes, the supply pickers' oz/lb/cup) and are stored canonically through `toCanonical()`, so Supply deduction and the grocery builder still convert them. All formatting lives in `packages/core`.

### Free-use ingredients

Ingredients used freely and often outside recipes have `freeUse: true` (they're also `isStaple`). Examples: cooking oils, salt, pepper, butter, sugar, and condiments. **Spices are not free-use**: they're tracked by amount like any other ingredient.

- They're shown in recipes as normal but **skipped in supply math**: cooking doesn't subtract them, the grocery builder doesn't add them from planned meals, and "can make with supply" ignores them.
- They're managed **only by the staples cadence** (§8). Purchases record the date (for the cadence) but don't create tracked amounts. Since M10 they reach the grocery list as **staple lines** (§8 "Staples on the list"): when due by the cadence, or when a planned meal uses one (with an amount) that the household has never bought.
- On the Supply page they appear in a **Staples** group showing when each was last bought and when the cadence expects it to run out, with no amount.
- The flag is part of the ingredient seed data and can be changed in the ingredient editor.

---

## 6. Supply Ledger

Supply is **event-sourced**. Every change is a transaction. `canonicalAmount` is a cached sum that **only functions** write.

### Command pattern (works offline)

Firestore writes queue up offline, but callable functions don't. So every action that changes supply is written as a **command document** in `households/{hid}/commands`. An `onDocumentCreated` trigger validates the payload with zod and applies it in a **Firestore transaction**, then marks the command `applied` or `failed`. While a command is pending, the client applies its effect optimistically for display.

| Command | Effect |
|---|---|
| `addSupply` | Manual add (R8.2): `purchase` (+) lot with estimated expiry, or `until` (ms, optional) as its use-by when picked in the sheet (R8.18; stored as `expiryExtendedTo`) |
| `receiveGroceries` | `purchase` (+) per confirmed item → new lots; optional `freeze` split (R7.9); grocery list → received; update cadence. M25: optional per-line `paidCents`, extra lines (`extra: true`, `name`, item ID `receipt-<n>`) and `receipt.totalCents` from a receipt (R7.16, R7.17) |
| `finishCooking` | Issued by **Done cooking**, before any review (R9.3). `cook` (−) per recipe ingredient at the planned servings and per side at portion × servings (M6, R5.10; the payload's `sides`, else the plan item's) (FEFO, skipping free-use ingredients); `leftover` (+) lot of `defaultLeftoverPortions`; leftover plan items (§7); plan item → cooked; cook event with `reviewStatus: pending`. M28: optional `substitutions` [{ ingredientId, withIngredientId, amount }] (R4.40: `applySwaps` deducts `amount` of the substitute in place of `amount / ratio` of the original; pairs not in the table, free-use substitutes, ingredients the meal doesn't use and a second swap of one ingredient are ignored; the event's `defaults`, `used`, `deducted` hold the substitute and `substitutions` what was applied) and `stepNotes` [{ recipeId, step, text ≤ 200 }] ≤ 60 (R4.39, stored for the recipes cooked, with `notedRecipeIds`) |
| `submitReview` | Per-user rating for the meal and/or its recipes; updates `stats/*`. A `note` (M28) also adds every recipe of the meal to the event's `notedRecipeIds` (R4.38). When the reviewer also confirms **used amounts and leftovers**, the function writes `correction` (±) transactions for the difference between the recipe defaults already deducted and the confirmed amounts, adjusts the leftover lot and its plan items to the confirmed count, marks the review `done`, and (M9, R9.5) sets the cooked plan item to `eaten` (status only; no Supply change). Later ratings from other members only add ratings |
| `correctSupply` | `correction` (± delta to reach the stated amount). Recorded as-is: the app doesn't ask why or try to infer unplanned consumption |
| `discard` | `discard` (−) on a lot: **Used / threw out** on a Supply lot or an expired lot (R8.8, R8.15; M31: one action, since nothing tells the two apart, R8.9). No note; the ledger row reads "Used / threw out" |
| `extendExpiry` | **Still good** on an expired lot (R8.15), or **Set date** on any lot (M18, R8.18): 0-delta transaction that sets `expiryExtendedTo` (default +3 days, or a chosen date after now: the midnight after the picked use-by day), which then is the lot's expiry (`activeExpiry`) |
| `learnExpiry` | (M31, R8.19) **Set the real date** on an expired lot: `{ supplyId, lotId, until }` (the midnight after the picked good-until day). `applyShelfLife` (core `expiry.ts`): the shelf life where the lot is kept (the freezer, counted from `frozenAt`, for a frozen lot; else its location, from `acquiredAt`) becomes the whole days to `until` (1..`SHELF_LIFE_MAX_DAYS`), written to the global ingredient's `shelfLifeDays.<location>` (with `updatedBy`, `updatedAt`) in the command's transaction; every lot of the same kind in the doc is estimated again from it (the lot itself with any `expiryExtendedTo` cleared; others keep a date set by hand, and thawed lots, `!frozenAt && expiresFrozen`, are left alone); a 0-delta `shelfLife` transaction on the lot ("14 days in the fridge"). A date already past leaves the lot expired. A leftover (no ingredient) or a thawed lot learns nothing: the date is set as with `extendExpiry` (a day to come only; result "date set") |
| `freeze` / `thaw` | 0-delta transaction; moves the lot and switches its active expiry |
| `markEaten` | `eaten` (−) on a leftover portion or snack (with its sides); leftover plan item → eaten |
| `importHousehold` | Replaces the household's data from an uploaded export file (§13) |

### Rules

- **FEFO:** consumption takes from the lot that expires first, so per-lot expiry (R8.5) stays accurate without the user choosing a lot. Expired lots are skipped unless nothing else is left.
- **Expiry:** `expiresFresh = acquiredAt + shelfLifeDays[location]`. Freezing sets `expiresFrozen = frozenAt + shelfLifeDays.freezer`. Both values are kept. The active expiry is `expiryExtendedTo` if set, else frozen or fresh depending on `frozenAt`. Freezing clears `expiryExtendedTo` on the frozen lot (a Still good or Set date was about the fresh food; the fresh part of a split keeps it), and thawing clears it too (M21). Ingredients with no shelf life never expire. Dates are compared in the household's `timezone`.
- **Leftover lots** use fixed shelf lives from `packages/core` config: 4 days in the fridge, 90 days frozen (R6.10).
- **Expired lots** (R8.15) are excluded from every client-side calculation: available supply, projected supply, "can make", ingredient badges, the grocery builder, and `supplyUtilisation` / `missingIngredients` in scoring. They stay in the document until the user answers the **Still good / Threw it out** prompt (`<ExpiredLotPrompt>`, §12). Nothing discards them automatically.
- **Projected supply** (the bracketed number in R8.4) = `Σ unexpired lots − Σ requirements of planned, uncooked items in the current period`. It's computed on the client from live data.
- **Transaction history** uses a paginated query (`orderBy(createdAt desc).limit(25)` + `startAfter`) with infinite scroll (R8.7).
- **Negative supply (as built, M3):** a lot never goes below zero. Consumption beyond what the lots hold takes what there is, notes "short by n" on the transaction, and sets the supply doc's `shortAt`, which shows a "check the amount" flag until a correction or purchase clears it. A stored deficit was dropped because the next purchase would either pay it off (wrong: the new bag is full) or keep it forever.
- **Double-finish guard:** `finishCooking` is a no-op if the plan item is already `cooked`, e.g. when two members finish the same meal.

**As built (M3):** `functions/src/commands/` (dispatcher `commands`, `onDocumentCreated`, `retry: false`). The handler re-reads the command inside the transaction and skips anything not `pending`, so a command applies at most once; no-op outcomes ("already cooked", "already received") are stored in the command's `result`. Failures set `status: failed` and `error` and post an error banner to the issuer. Command payloads use canonical amounts and epoch-ms instants (`packages/core/commands.ts`); `finishCooking` carries a client-chosen `cookEventId` so the cook view can open the review at once. The ledger math is `packages/core/ledger.ts` (FEFO, corrections, discards, freeze/thaw splits `<lotId>-f<n>` / `-t<n>`, Still good, refunds). Details:

- `finishCooking` stores on the cook event `defaults` (the recipe amounts at the planned servings, which the review pre-fills), `deducted` (what the ledger actually took) and per-lot `takes`; `submitReview` corrects against `deducted` (used more → FEFO take; used less → put back into the lots it came from). It also bumps `stats/*.timesCooked` and `lastCookedAt` at cooking time, so "made n times" doesn't wait for a review; ratings update `ratingSum`/`ratingCount` (re-rating replaces).
- Leftover plan items have `recipes: []` (their food is already cooked, so they add nothing to the grocery list or budget), `name` = the meal's title, `leftoverSupplyId`, ID `<cookEventId>_lo<n>`, and go into the household's current period.
- `markEaten`: leftover → one portion out of its lot; cooked meal → status only (since M9 the review does this; the Plan card offers Mark eaten only for a cooked meal whose review is already done, i.e. older data); a planned snack → its recipe amounts come out of supply (kind `eaten`); a planned non-snack meal is refused ("cook it first").
- `receiveGroceries`: lines not mentioned arrived as listed (R7.8); missing lines have amount 0. Each bought tracked ingredient gets a lot `<commandId>-<itemId>` in its default location (frozen from the start when that is the freezer), plus the freeze split. The list gets `receivedAt`, `receivedBy`, `receivedCents` (estimated cost of what arrived, pro rata) and per-line `receivedAmount`. Cadence keeps `purchaseCount` alongside the EMA; `avgIntervalDays` is null until the second purchase.
- `receiveGroceries` from a receipt (M25): a line's `paidCents` is stored as the line's `paidCents` (only when something
  arrived); the list gets `paidCents`, `spendCents` (Σ paid, else the line's pro-rata estimate), `paidComplete` and
  `receiptTotalCents`. Extra lines (`extra: true`, an ID that isn't a list key) go into Supply like any line and are
  recorded under `receiptExtras`. A paid line that arrived as ordered (same ingredient, a pack size on the line) sets the
  household's existing brand mapping's `lastPaidCents` (paid × pack ÷ amount) and `lastPaidAt`; the mappings are read
  with the other reads, before any write. Commands without these fields behave as before. Rules: `receipt` is an allowed
  payload key.
- Thawing gives the lot a fresh expiry of 2 days from thawing (the original fresh date has usually passed); the frozen expiry stays on the lot.
- **Payload IDs (M22)** are document IDs: 1–200 characters, no `/`, not `.` / `..` or `__…__`
  (`COMMAND_ID_PATTERN` in `packages/core/src/commands.ts`), since many become path segments (`supply/{ingredientId}`,
  `cookEvents/{cookEventId}`). `firestore.rules` (`validCommandIds`) checks the top-level ones too.
- **Long grocery lists (M22).** A list holds at most 400 lines, and one line can write four documents (its Supply row and
  cadence, a purchase and a freeze transaction), so a whole list in one transaction could pass Firestore's 500-write
  limit. `receiveChunks` splits the lines into chunks of at most `RECEIVE_CHUNK` = 100 (≤ 402 writes), keeping each
  ingredient's lines together; the dispatcher applies one transaction per chunk, recording `receivedParts` on the
  command, and only the last chunk marks the list received (with every line's `receivedAmount` and the cost) and the
  command applied. A part already applied is skipped if the command is dispatched again; cadence counts an ingredient
  once. A list of ≤ 100 lines is still one transaction. A failure in a later part leaves the earlier parts in Supply
  and fails the command (its error banner says so); the client sends one command either way.
- **Stuck commands (M22).** The trigger runs with `retry: false`, so a timeout or crash before it marks the command
  leaves it `pending` (or an import `running`) and the client's optimistic projection would keep showing it. After
  applying a command the dispatcher looks at up to 20 of the same household's `pending` / `running` commands and fails
  any created more than 2 hours ago (`STUCK_AFTER_MS`; re-checked in a transaction) with "it didn't finish on the
  server; check Supply, then try again", posting the usual error banner to its issuer; the weekly maintenance does the
  same for every household (§13). A failed command leaves the projection, so the screen shows what Supply really holds.

### Merging ingredients (M8, R4.27, R8.16)

Ingredient IDs are referenced from recipes, their version snapshots, saved meals and every household's Supply, plan,
grocery lists and settings, and Supply is function-only, so **Merge into…** is a callable, `mergeIngredient({ fromId,
intoId, dryRun? })` (`functions/src/ingredients.ts`; the pure decisions are `packages/core/src/ingredientMerge.ts`).
**The app's owner only** (M22, `OWNER_UID`: a merge rewrites every household's Supply, plan and grocery lines), signed
in with a verified, allowlisted address. The client passes its current household as `hid`, which only the emulator's stub
owner uses (§10 "Callables"); anyone else gets "Only the app's owner can merge ingredients", which the Ingredients page
shows (R4.35). `dryRun` reads and counts only.

1. **Refusals** (`mergeRefusal`): itself, unknown IDs, a target that was itself merged ("merge into that one"), a
   duplicate already merged elsewhere, a shipped catalogue ingredient (no `createdBy`) into one that isn't, and a
   counted ingredient into a weighed one (or the reverse) when neither has a weight per piece. Gram ↔ count merges
   convert amounts with the unit weight (`mergeFactor`).
2. **Recipes** using it (`ingredientIds array-contains`, every status): lines repointed, then the derived fields
   recomputed with the target's conversions (`derivedUpdate`), **without a version bump**: the content didn't change,
   only which ingredient a line points at. The `recipeIndex` trigger refreshes the search index.
3. **Version snapshots** (collection-group query on `versions.ingredientIds`, an index declared in
   `firestore.indexes.json`): lines and `ingredientIds` repointed, version numbers untouched, so restoring an old
   version can't bring the duplicate back.
4. **Saved meals' sides** (the whole small collection is scanned: no query can look inside side objects).
5. **Per household:** in one transaction, the duplicate's lots are appended to the target's row (`moveLots`: a clashing
   lot ID gets `-m<n>`; the target row is created if the household had none), its transactions are copied onto the
   target's history (doc ID `m_<fromId>_<txId>`, `mergedFrom`, deltas converted) plus one `merge` transaction for
   whatever the copies don't explain (0 when the ledger was consistent), so **Σ transactions == amount** holds on the
   target; the duplicate's row keeps its history, gets one `merge` (−) transaction per lot, amount 0, no lots and
   `mergedInto`. Rows are never deleted. (Histories over 400 transactions aren't copied, to stay under the 500-write
   transaction limit; the target then gets one `merge` transaction for the whole amount.) Then, in a batch: planned
   (not cooked) plan items' sides, draft and ordered grocery lists (`mergeGroceryItems`: the duplicate's plan line joins
   the target's line at the same store, amounts, packs and estimate added), the brand mapping, the sourcing rule
   `ing_<id>`, cadence, likes/dislikes entries `ingredient:<id>` and `settings.sides` move to the target's ID when the
   target has none (otherwise the target's wins and the duplicate's is removed). Received lists, cook events and ratings
   are history and keep the old ID; the tombstone still names it.
6. **Last, the ingredient docs** (`mergedTarget`): the target learns the duplicate's name and aliases as aliases
   (alias learning; capped at 40) and takes any density, unit weight or protein it lacks (`needsReview` recomputed); the
   duplicate gets `mergedInto` and `needsReview: false`. Writing these last means a failure part-way leaves the
   duplicate visible, and running the same merge again finishes it: every step is a no-op the second time
   (`alreadyMerged` in the report).

Clients follow `mergedInto` too: `useAllIngredients().list` and the pickers leave tombstones out, `buildIngredientIndex`
maps their names to the target, the Supply page hides rows with `mergedInto`, and a command that names a merged
ingredient (queued offline before the merge) is applied to the target.

---

## 7. Planning, Suggestions & Optimiser (client-side)

### Periods & rollover

`households/{hid}.currentPeriodId` points to the active period. When any member opens the app after `period.end` (midnight in the household's `timezone`), the client runs a **Firestore transaction**. It creates the next period (length `periodDays`, with a budget snapshot), copies uncooked `planned` items into it with `carriedFromId`, and advances `currentPeriodId`. The transaction makes this idempotent, so two members opening the app at once can't create two periods. No scheduler is needed. Transactions need a connection, so a device that is offline keeps showing the ended period with a "period ended, will roll over when online" note, and all its other actions still work.

Implementation (M2, `apps/web/src/data/plan.ts` `bootstrapHousehold`, periods in `packages/core/period.ts`): the check runs on app open, on focus, when the connection returns, and at the moment the period ends. A period runs from local midnight on its start date for `periodDays` days (DST-safe: a 7-day period can be 167 or 169 hours; where DST skips midnight, as in Santiago or Havana, the day starts at the transition, 01:00, M21) and its document ID is the start date, so concurrent rollovers write the same document. When nobody opened the app for a while, the next period is the one containing now, aligned to the old boundaries. Carried items get the ID `<newPeriodId>_<fromItemId>` and the originals stay in their period as history. The household's first period is written in its creation batch; households created before M2 get it (and the default stores) from the same bootstrap. A new period length applies from the next period; a budget change in Settings also updates the current period's snapshot.

**Restart period (R3.1, M7):** Settings → Household → Restart period → Today / Tomorrow runs `restartPeriod()` (`apps/web/src/data/plan.ts`), one client transaction that shares the rollover's carry helpers (`plannedCandidates`, `readCarry`, `writeCarry`: same re-checks, leftovers only while good, deterministic `<newPeriodId>_<fromItemId>` IDs, budget snapshot). Core `planRestart(current, now, day, periodDays, tz)` decides: **noop** when the current period already starts on the chosen day; **move** when the current period hasn't started yet (an earlier "Tomorrow"), which rewrites its own `start`/`end`/`budgetCents` and carries nothing; otherwise **new**: a period of `periodDays` from local midnight of the chosen day, the old period's `end` set to the new start (`min(old end, new start)`, so periods never overlap and History's spend per period counts a receipt once), uncooked `planned` items carried, `currentPeriodId` advanced. The new ID is the start date, or `date-2`, `date-3`… when an earlier restart already used that date (`periodIdFor`); nothing parses period IDs. The transaction aborts (nothing written) when `currentPeriodId` changed since it was read. The grocery draft belongs to the household (`groceryLists/draft`) and follows the current period's planned items, so it keeps working unchanged. M26: a restart also moves the next period (below). Offline the buttons are disabled with a note. The existing periods rule (keys `start`, `end`, `budgetCents`, `dismissedLots`; `end > start`) already allows these writes.

### The next period (M26, R3.2–R3.4, R7.18)

Orders go in before a period starts, so the Plan and Grocery pages have **This period · Next period** (`<PeriodSwitch>`, `?period=next` on `/plan` and `/grocery`).

- **Its ID is computed, not stored.** `upcomingPeriod(current, periodDays, tz)` (core `upcoming.ts`) is the period starting on the current period's end date with the household's `periodDays` (a new length applies from the next period, R11.5); its ID is that date, which is the ID the rollover gives it. Plan items, the next draft and next-period orders carry it as `periodId`; no `periods/` document exists until the rollover creates one, so nothing is written to plan ahead beyond the items and lists themselves, the view shows the computed dates and `household.budgetCents`, and two members planning ahead at once can't race on a period document. Decision: computed rather than created lazily, because the rollover already creates the period (with the budget snapshot) in its transaction, and a document created early would need its own budget, dismissals and clean-up when a restart moves the period.
- **Rollover adopts it.** `bootstrapHousehold` uses `rolloverTarget(current, periodDays, tz, now)`: when the new period is the upcoming one (`adopts`), its plan items are already the new period's items (no copy; carried leftovers and uncooked meals from the old period are still copied in beside them with `carriedFromId`, as before) and, in the same transaction, `groceryLists/draft-next` becomes `groceryLists/draft` (`adoptDraft`: the next draft's lines, ticks, removed lines and dismissed staples, plus the old draft's hand-added lines; the old generated lines go) and `draft-next` is deleted. Next-period orders need no write: their `periodId` is now the current ID. When nobody opened the app for the whole next period (`adopts` false), its still-planned items are carried with `readCarry`/`writeCarry` like the old period's.
- **Restart moves it.** `restartPeriod` (R3.1) computes `restartUpcoming(current, plan)`: when the restart changes where the current period ends (a `new` or `move` restart), the next period's plan items, its draft and its orders still on their way are re-keyed (`periodId` only) from the old upcoming ID to the new one in the restart's transaction (candidates queried first, each re-read inside it), so they stay the next period's and never mix into the restarted period.
- **Its model.** `useNextPlanModel()` (`data/planModel.ts`) is the current model's shape for the next period, computed in `<PlanModelProvider>` only while a component that shows it is mounted: one extra plan-items query (`periodId == upcomingId`) and the `draft-next` document; recipes and ingredients by ID as for the current period; nothing for other periods. Its Supply is `supplyAtStart(lots, currentNeeds, currentIncoming, nextIncoming, now, start)`: this period's uncooked meals take the soonest-expiring lots first (FEFO, as cooking does) and then this period's incoming orders; lot remainders that expire before the start drop out; orders placed for the next period are added whole. Its builder context has that as `supply` and no `incoming` (folded in). Expiring spare and the "use it up" numbers count from its start. Pack rounding on this period's order isn't counted as spare.
- **What stays current.** The current model, every badge, Supply's projected amounts, expiry alerts (R6.13, R6.25, R8.15), pending reviews and the landing page read the current period only. Next-period items show *Next period* instead of *To cook* and have no Cook or Ate it button (`finishCooking` records leftovers in the current period).
- **Orders by period.** `listsForView(ordered, upcomingId, view)`: an ordered list with the upcoming `periodId` belongs to the next view (shown under *Ordered for the next period*, incoming for the next period only); every other ordered list belongs to the current view. Decision: a next-period order isn't incoming for this period's list, because otherwise this period's list would leave out what the next order is buying for next week and the next list would add it back once ordered. Receiving (R7.8) is unchanged.
- **Suggestions and the optimiser** run on the same plan worker with the next model's snapshot (`useSuggestions("next")` starts a second engine only while used); `ScoringSnapshot.period = { view: "next", fromMs: start }` makes recency count from the start, and the current period's planned and cooked recipes count as recent for variety. The optimiser's Accept and Create meal (`CreateMealRequest.period`) write with the upcoming ID.
- **The note.** In place of the alerts column the next view has one line, *Projected at period start*, from `atStartSummary(expiring)`: lots left at its start that expire within it (or within `USE_SOON_DAYS`) and no next-period meal uses, and the two largest.
- **Rules** are unchanged: `periodId` is a 1–200 character string on plan items and lists, and nothing requires a period document, so the next period's writes (and a restart's `periodId` updates) pass the same validation (rules test "the next period").
- **Move to next period** (M31, R3.5, R7.21): `moveToNextPeriod(hid, { list })` (`data/plan.ts`), one client transaction like the restart (candidates queried first, each re-read inside it; "changed" when the current period changed meanwhile; offline does nothing). Every still-planned meal and eating-out item of the current period (`movesToNext`: leftover items stay, they are food in the fridge now) gets the upcoming ID as its `periodId` (no copies). With `list` (the Grocery page) the current draft's lines go to `draft-next` too (core `moveDraft`): every line with its tick and removed flag, the next draft's own line winning on a collision (ticked if either was), staple lines kept off the current draft until the next period starts (`dismissedStaples[id] = start`, which Grocery doesn't count as "removed"; Regenerate on this list puts them back), dismissals running past the start copied to the next draft; a `draft-next` of another period starts again. Plan lines then follow the moved meals by regeneration on both lists. The result carries `undo()` (the banner's Undo): the items still in the next period and still planned go back, and the lines and dismissals as they were at the move (`unmoveDraft`), in one transaction.

**Creating meals (R5.7, R5.8):** every `kind: "meal"` plan item is created by `<CreateMealSheet>`: multi-select recipes (via `<CollectionView>` with Suggested first) or pick a saved meal, choose `mealType` and `servings` (default: the first picked recipe's `servings` as written, R11.12, M30; up to `SERVINGS_MAX` = 100), optionally name it and tick "Save as meal", which also writes a `meals/{id}` document and sets `savedMealId`. "Add to plan" on a recipe opens the same sheet with that recipe preselected. Each recipe is scaled by `servings × servingsMultiplier`. The user can change servings and meal type on the plan item afterwards (which recomputes its coverage). The sheet has two steps: pick (recipes with multipliers, or a saved meal) and details (meal type, servings, name + Save as meal, budget impact). Ratings and `stats` for meals key on `savedMealId`, so unsaved meals only rate their recipes.

### Coverage & leftovers

Each plan item has a `coverage` map: how many slots of each meal type it fills. This drives the period coverage strip (R6.2) without assigning anything to a day. The strip shows one row per entry in `household.plannedMealTypes` (R11.13); a plan item for a meal type that's turned off still exists and still counts in the list, it just has no row.

- An ordinary dinner covers `{ dinner: 1 }`. A snack covers nothing (snacks have no row).
- Leftover portions are summed across the meal's recipes and not scaled by servings (the recipe's own estimate; M3 confirms the real count).
- A **meal-prep recipe** with `defaultLeftoverPortions: 4, leftoverMealType: "lunch"` covers `{ dinner: 1, lunch: 4 }` as soon as it's planned, so the strip shows the lunches as planned straight away.
- **Snack recipes track no leftovers** (M30, R6.36): `tracksLeftovers(recipe)` is false for a recipe tagged `snack` or with `leftoverMealType: "snack"`, and `leftoverPortionsOf()` gives it 0 whatever its estimate. `coverageFor` and `leftoverPortionsByType` both read it, so a snack fills no slots when planned and `finishCooking` adds no leftover lot or leftover plan items. (Before M30, `leftoverPortionsByType` sent any non-plannable leftover type to lunch, so a batch of snacks became lunches.) The review of a meal of only snack recipes has a notes-only step 3 and sends no `leftoverPortions`; the editor shows a note in place of the leftover fields.
- When the batch is cooked, `finishCooking` uses the **confirmed** leftover count. It creates one plan item per portion (`leftoverSupplyId`, `sourcePlanItemId`, `coverage: { lunch: 1 }`) and moves the batch's own coverage back to `{ dinner: 1 }`. Leftovers therefore **fill slots automatically** and are never tied to a day.
- Marking a leftover eaten sets its plan item to `eaten`, which shows as a solid cell in the strip. Leftovers still uneaten at period end roll over like any other planned item, as long as they haven't expired.

### What the Plan list shows, and cooking a planned recipe from elsewhere (M29, R6.1, R9.5, R9.7)

- **The list is what's left to cook or eat.** `listedOnPlan(status)` (core `plan.ts`) keeps only `planned` items; `cooked`,
  `eaten` and `skipped` ones leave the list (a pending `finishCooking` / `markEaten` hides one at once, §6 optimistic
  view). They still fill the strip (accent cells), count in History and the budget as before. A cooked meal's review is
  offered by **Pending reviews** above the strip (R9.4), so the cards no longer carry a Review button or a cooked-meal
  Mark eaten; leftovers and snacks keep **Ate one** / **Ate it** until eaten. With items but none listed, the list says
  "Everything planned this period is cooked" with + Create meal.
- **A planned recipe cooked from its page is the plan item.** `plannedMealFor(items, start, soonDays)` (core) picks the
  current period's planned meal (`kind: "meal"`, `status: "planned"`, with recipes; never eating out, leftovers or a
  next-period item) for `{ recipeId }` (the recipe page: any meal containing it) or `{ savedMealId, recipeIds }` (the
  Meals page: the item made from the saved meal, or one with the same recipes). Exact matches first (a meal of just
  this recipe, the saved meal itself), then the Plan page's order: meal type, soonest-expiring ingredient (the
  default sort, R6.24; ties don't use the Suggested score, which lives in the worker), then document order.
  `usePlannedMeal()` (web) locks the first match for the session ("not planned" is re-checked, since the first snapshots can be the cache's older period; no period: off the plan; items whose
  `finishCooking` is still queued offline don't count), and `/recipes/:id/cook` and `/meals/:id/cook` then run the
  plan item's session (`planCookTarget`: all its recipes, its servings and sides, key `plan-<itemId>`, so progress is
  shared with `/plan/:itemId/cook`), sending `planItemId` with Done cooking. The `finishCooking` payload is unchanged.

### Budget

`spent = Σ marginal cost of planned items`, where marginal cost prices only the **shortfall packs** the grocery builder would buy (§8). Ingredients already in supply, or **incoming** on an ordered-but-not-received list, cost nothing. Manual and staple items are excluded (R6.4). The meter shows `budget − spent` and turns red below zero. Adding meals is never blocked.

By design the meter is a *"what will the next order cost"* gauge (R6.3): after a grocery list is confirmed as received, the planned meals are covered and `spent` drops back toward zero. Pack rounding makes the cost order-dependent (the first recipe that needs flour pays for the whole bag), which is accepted. Each plan item shows its own share in `addedAt` order ("+$3.91 to buy"); the shares sum to `spent`. Actual spend for a period is the Σ of the period's received lists, each its `spendCents` when a receipt filled its confirmation (M25: paid prices, estimates for lines without one) else its `receivedCents` estimate (`listSpend`, `spendPerPeriod` in core `history.ts`), and is shown on History (R10.3) labelled actual / estimated / part actual. The meter itself keeps using estimates and live prices; a paid price joins the brand mapping's price history (M27, §8 "Price history and deals"), where it counts toward the usual price.

### Suggestion score

This runs in a Web Worker using `packages/core/scoring`.

```
score(r) = Σ wᵢ · fᵢ(r, plan, supply)     each fᵢ ∈ [0, 1]
```

| Factor | Computation (sketch) | Sign |
|---|---|---|
| expiryUrgency | Σ grams used from lots expiring within the period, weighted by 1/daysLeft | + |
| supplyUtilisation | fraction of the recipe's canonical amount already in projected supply | + |
| rating | household average / 10 (Bayesian prior for unrated) | + |
| historicalPref | frequency × recency decay; favourite bonus | + |
| variety | novelty vs. the last N periods | + |
| preferences | likes matched; dislikes/diets act as a strong penalty or filter | ± |
| proteinGoal | 1 if `proteinPerServingG` ≥ the goal for the meal type, scaled down linearly below it; skipped when the goal is off | + |
| fibreGoal (M9) | the same for `fibrePerServingG` and the fibre goal; both goal factors are skipped while nutrition tracking is off (R6.27) | + |
| onSale (M27) | share of the recipe's to-buy cost (shortfall against projected supply × the list's price per unit, unrounded) that is on sale (§8 "Price history and deals"); skipped while nothing is on sale | + |
| missingIngredients | share not covered by supply; a substitute in Supply counts 0.25 (M28, R6.35, "Substitutions" below) | − |
| cost | marginal cost / remaining budget | − |
| sameProtein / sameCuisine | already present in the plan | − |
| recentlyCooked | cooked within the last N days | − |
| missingTools | hard filter | − |

**Breakdown (M30, R6.37):** `score()` also returns `details` (one line per factor: its reason label, or for a lowering factor and the "fired" ones only when the value is above 0.05), and `scoreBreakdown(result, weights)` splits the score into points per factor, `100 · sign · w · f ÷ Σ w over the raising factors that apply`, so the points sum to the score before rounding and the 0..100 clamp; it also lists `skipped` (no value: no goal, nothing on sale) and `off` (weight 0) factors. `<SuggestionScore>` on the recipe page reads the current period's `useSuggestions().byId` and the household's `resolveWeights(settings.scoreWeights)`, shows rows of at least half a point (the rest named in one line), and is hidden for a recipe the index doesn't have. Scores count every recipe at its servings as written (M30: `ScoreContext.servings` is optional and the web snapshot leaves it out).

The **Suggested sort** (§3 of the PRD) applies the same scoring to any filtered list. A recipe in the current plan (`ctx.plannedRecipeIds`) gets `planned: true` on its `ScoreResult` (M18, R6.11): `suggest()` drops it, `rank()` orders suggestions, then blocked, then planned, and the collection's `bySuggestion` puts `suggestion.planned` below blocked ones (`combinedSuggestion` marks a saved meal planned when all its recipes are). The Plan page's own list of planned meals doesn't pass the flag, since all of them are planned. Weights and presets are stored in `households/{hid}.settings.scoreWeights`.

**As built (M5; M23: one `apps/web/src/workers/plan.worker.ts` entry for scoring and the optimiser, chosen by the message's `kind`, importing core through the `@solving-food/core/scoring`, `/optimiser`, `/grocery`, `/cooking` and `/collection` subpath exports, zod-free, with the ingredient seed from the build-time `virtual:sf-seed-ingredients` module that keeps only the fields scoring and costing read: ~180 kB instead of two ~495 kB workers):** `packages/core/src/scoring/` (factors, weights, presets) runs in `apps/web/src/workers/scoring.worker.ts`
on a snapshot of the household (plan, projected supply, spare expiring supply, stats, favourites, cook events of the last
four periods, preferences, tools, protein goals, prices), debounced 300 ms; the engine only runs while a page shows
scores. Weights are 0–5 per factor (Balanced is the default; presets from the prototype: Use it up, Cheap week,
Adventurous). Ranking uses `raw = Σ w·f(raising) − Σ w·f(lowering)`, monotone in every weight; the card shows
`100 · raw / Σ w(raising)`, clamped. Details: expiryUrgency = Σ (share of the spare expiring amount the recipe uses) ×
1/(1 + daysLeft/3), where "spare" is what planned meals won't use (FEFO), within the period or the next four days;
spare below `minSpare()` (10 g, 0.5 for counts; `ALERT_MIN_GRAMS` / `ALERT_MIN_COUNT` in core `expiry.ts`, the alerts'
threshold) doesn't count, and neither does a recipe using less than that of it (M21), so the "Uses …" chip, the alert's
suggestions (`recipesUsing`) and Use it up never offer a recipe for a sliver of the expiring food;
rating is Bayesian (as if two people rated it 6); historicalPref = (1 − e^(−made/5)) × (0.4 + 0.6 e^(−days/120)) + 0.4
for a favourite; variety is half recipe novelty over four periods and a quarter each for the cuisine's and protein's
share of recent cooks; preferences = likes matched (0, 0.6, 0.8, 1); cost = marginal cost / (a quarter of the budget
left), 1 when over budget; sameProtein/sameCuisine = other planned meals with it / 2; recentlyCooked = 1 within a week,
0 after three; a recipe with nothing tracked counts half missing. Missing kitchen tools (when tools are set), dislikes,
and diets (vegetarian, vegan, pescatarian, gluten-free, dairy-free, nut-free, no pork, no shellfish; by main protein,
ingredient category, and ingredient ID) are hard filters: never suggested or offered to the optimiser, and last in a
Suggested sort. Likes and dislikes are typed strings (`cuisine:`, `protein:`, `ingredient:`, `text:`). "Why" chips: the
expiry factor first when it counts, then the strongest raising factors (two in all), and the strongest lowering one.
Collections also sort by **Expiring first** and filter **Uses expiring**; a saved meal or plan item scores as the mean
of its recipes.

**M27 (R6.33, R6.34).** `onSale(needs, ctx)` and `saleUses` in `scoring/factors.ts` read two optional context fields:
`deals` (on-sale ingredient → `dealPct`) and `centsPerUnit` (the worker's `linePricing(id, build).centsPerUnit`, i.e. the
live sale price for a mapped product). The snapshot carries only `deals: [id, { dealPct }]` for products on sale (a
handful), never the history. Weight `onSale`: Balanced 2, Use it up 1, Cheap week 4, Adventurous 1; stored weights
without it (or without fibreGoal) take it from the preset the rest matches (`LATER_FACTORS`). Its reason reads
"Chicken thighs 20% below usual" (the biggest share). `ScoreResult.deal` is the card's Deal chip: an on-sale ingredient
to buy that is meat or fish (`PROTEIN_CATEGORIES`) or the costliest to buy; planned meals get theirs from `mealDeal`
over the built list's lines.

**M24.** *Stub recipes:* `needsIngredients(summary)` (core `collection.ts`) is true when the summary's `lines` (canonical
amount per serving of every non-optional line with an amount) has nothing above zero, i.e. only vague, package
(`1 can`, R8.13) or empty lines; summaries without `lines` (before M2) aren't stubs. `score()` blocks such a recipe
("Needs ingredients", `stub: true`), so Suggested, the optimiser (`dropBlocked`), the alerts' proposals and Use it up
leave it out and the Suggested sort lists it with the blocked ones; inside a meal with a real recipe it doesn't block
the meal (`combinedSuggestion`, like a side). `<RecipeCard>` reads "Needs ingredients" instead of protein and fibre.
*Meal types:* `plannedMealTypesOf(r)` = its meal-type tags without "side", else `snack` for an untagged recipe tagged
dessert / appetizer / baking / treat / cookie(s), else `dinner` (side-only recipes: none). The Plan page's Suggested
tabs (`<MealTypeTabs>`: All, the household's `plannedMealTypes`, Snack; R6.30) filter `ranked` with it, opening on
`emptiestMealType(stripModel(…))` (core `plan.ts`: most open cells, ties dinner > lunch > breakfast, null = All when
full); See more links to `/recipes?sort=suggested&meal=<tab>`. The optimiser's meal-type pool uses the same function.

### Substitutions (M28, R6.35, R4.40, R7.20, R11.20)

`packages/core/src/substitutions.ts` holds `SUBSTITUTIONS`: 57 curated swaps keyed by seed ingredient IDs (50 work
both ways), each `{ from, to, ratio, basis, both?, cookingOnly?, note? }`. `ratio` is grams of `to` per gram of `from`
(every seed ingredient is weighed in grams); `basis` is the kitchen rule it comes from (`[1, "each", 0.125, "tsp"]`:
one clove of garlic → ⅛ tsp garlic powder; `[3, "tsp", 1, "tsp"]`: fresh : dried herbs 3 : 1 by volume; `[1, "g",
1, "g"]`: shallot ↔ onion), and a unit test recomputes every ratio from it with the seed's densities and unit weights
(within 1 %) and checks every ID exists in `data/ingredients` (through `data/scripts/ingredients.ts`' loader). The
reverse of a `both` entry has ratio `1 / ratio`. Stored ratios keep the worker free of conversion data.

- `findSwaps(needs, have, { baking })`: for each needed ingredient `have` doesn't cover, the first substitute in table
  order whose spare (`have` − what the same needs ask of it − earlier swaps) covers shortfall × ratio. Only the
  shortfall is swapped. `cookingOnly` swaps (butter ↔ oil; inert today, both are free-use) are skipped for a baking
  recipe (`isBaking`: tags baking, dessert, cake, cookie(s), bread, muffin(s), pastry, pie, treat).
- **Suggestions**: with `ScoreContext.substitute` (the snapshot's, from `settings.substitutions`), `score()` runs
  `findSwaps` over projected Supply; `missingIngredients(needs, ctx, swaps)` counts a swapped ingredient `SWAP_PENALTY`
  (0.25) of a missing one. Supply utilisation, cost and the optimiser's costs are unchanged (substitutes aren't bought).
  The reason reads `Missing lemon · garlic: use 0.8 g garlic powder from Supply` (`swapText`, metric); `ScoreResult.swaps`.
- **Can make** (R4.3): `supplyCoverage(lines, projected, freeUse, { substitute, baking })` counts swapped amounts as
  covered and returns `swaps`; `useHouseholdFacts` sets `facts.swaps`, and the card's badge reads CAN MAKE · SWAPS.
  No separate filter: the simpler choice; the badge is the note.
- **Mise en place** (R4.40): `CookSession` runs `findSwaps` on the whole meal's needs (`mealRequirements`, sides
  included) against unexpired Supply now; each recipe's mise en place lists the swaps of its ingredients with **Use
  it** / **Undo**; accepted ones (kept in the session's progress) go in `finishCooking.substitutions`. The review's
  pending-command path applies `applySwaps` too, so it pre-fills what the function will deduct.
- **Grocery** (R7.20): `substituteInSupply(id, need, projected)` per plan or staple line (the line's own ingredient
  ignored); a hit shows **Have onion** under the line. Nothing else changes.

### Expiry badges & alerts

For each planned item, the client finds the earliest-expiring lot among its ingredients that the item would use, and shows a badge when it expires within the period (R6.7). **Plan order (M9, R6.24):** the Plan list's default sort is *Expiring first* over the same lookup, at any horizon: `soonestUseDays()` (core `cooking.ts`, fractional days to that lot's expiry, null when nothing it uses expires) feeds `expiryDays`, compared ascending with nulls last, ties by the combined suggestion score, then title; `<CollectionView defaultSort>` makes Expiring first the sheet's default on that page. Supply expiring with no planned use raises an alert with suggestions sorted by `expiryUrgency` (R6.13).

### Use it up before ordering (M9, R6.25)

The "Use it or lose it" alert (R6.13) only sees food once it's in Supply, too late to plan for it. `orderSpare()` (core
`alerts.ts`) applies the same rule to Supply as it will be when the next order arrives:

```
order     = the grocery builder's plan lines (what Copy would order: shortfall rounded up to packs), per ingredient
lot       = newLotFor(amount, ingredient.defaultLocation, shelfLifeDays, now)    // bought now, its usual shelf life
until     = max(period end, now + USE_SOON_DAYS + 1 days)                      // as the expiry alerts
spare     = expiringSpare(lots + lot, plannedNeeds, until) − expiringSpare(lots, plannedNeeds, until)   // FEFO
flag when spare ≥ 10 g (0.5 for counts), the ingredient isn't free-use, and the lot expires by `until`
```

Only the spare the order adds counts (what's already in Supply is the existing alert's). The Plan page's
`<UseItUp>` card (right column under the expiry alerts on wide screens, near the top on phones) lists the flagged
ingredients soonest first with the spare amount, the amount bought and roughly how long it keeps, and the top two
`recipesUsing()` (not planned, not blocked: no side dishes), each + opening Create meal. Dismiss writes
`order:<ingredientId>` into the period's `dismissedLots` (the alerts' field; no new data). Once the list is ordered its
lines are incoming, the builder buys nothing more, and the card empties; when the order arrives the lots are the
expiry alert's.

**Folding (M24, R6.31).** Below `lg` the Plan page puts the expired-lot prompts, the expiry alerts and Use it up in one
`<PlanAlerts>` block above the strip. It keeps a set of alert keys per household in `localStorage` (`sf.planAlertsSeen`:
`x:<supplyId>/<lotId>`, `e:<ingredientId>:<lotIds>`, `u:<ingredientId>`, newest 300). Keys seen when the page opened fold
the block into one `aria-expanded` summary button ("1 lot expired · 3 expiring soon · 2 things to use up"); any key not
seen before shows the block in full, and everything shown is recorded for next time. Wide screens never fold. Recipe
rows read "uses 450 g of the salmon fillet expiring tomorrow" (`expiringWhen()`, core `expiry.ts`: today, tomorrow, a
weekday within the week, else a date) and "uses 170 g of the spare baby spinach". Client-only; no reads beyond the plan model's listeners. Approximation: expiry is estimated from now,
not the delivery day.

### Optimiser ("n dinners under $x")

1. **Set score:** Σ suggestion scores + an *ingredient-overlap bonus* (a shared spinach bag makes the second spinach recipe nearly free) − penalties for repeated cuisine or protein. Hard constraints: total marginal cost ≤ x, exactly n recipes, and caps per cuisine and protein.
2. **Quality threshold:** a set is **good** if it meets the hard constraints and its set score is ≥ 80% of the best set found (the ratio is configurable in `packages/core`). There's **no fixed number of sets**. The optimiser offers every good set it can find.
3. **Search:** in a Web Worker, run greedy construction plus local-search swaps from many randomised starting points. Keep each new good set that differs enough from the ones already found (recipe Jaccard similarity < 0.5). Results stream in sorted best-first. Search stops when a run of attempts (e.g. 200) in a row finds no new good set, or after a time budget of a few seconds, with the remaining space continued lazily as the user presses Next.
4. **Next / Back:** Next shows the next good set. Back returns to earlier ones instantly from memory. When the good sets run out, the sheet says *"No more good combinations"* and offers to relax the budget or caps.
5. **Accept:** writes all of the set's plan items in one batch.

An optional **"meets protein goal"** toggle turns the protein goal into a hard filter for the optimiser.

**As built (M5):** `packages/core/src/optimiser.ts` in `apps/web/src/workers/optimiser.worker.ts` (M23: `plan.worker.ts`, `kind: "optimise"`). Candidates: the meal
type's recipes (untagged ones count as dinners), not planned, not blocked, each under the budget alone, the best 80 by
score. Set score = Σ score/100 + 0.08 per shared ingredient (up to 4) − 0.12 per repeated cuisine or protein − 0.25 ×
cost/budget; caps default to ⌈n/2⌉ per cuisine and per protein ("other" and "none" uncapped); cost = the grocery
builder's marginal cost of the set on top of the plan (`marginalCostFn`: shared packs are bought once). Each attempt
leaves out half of every shown set at random, so Next finds genuinely different sets; the first call makes 40 attempts
before showing anything, every call has a 2.5 s budget, and 200 fruitless attempts in a row end the search. Relax
options: +$10, one more per cuisine/protein, any protein. Shown as a card on the Plan page (as the prototype draws it).
Accept writes one plan item per recipe in a batch.

### Protein summary

The Plan page shows, for each meal type, the average `proteinPerServingG` of the planned items next to the household goal (R6.17): per person, each meal is Σ over its recipes of per-serving × `servingsMultiplier` (fibre the same; M21 fixed the multiplier being ignored). This is computed on the client. As built (M5): a bar per meal type (accent at or above the goal, peach below); goals are set in Settings → Nutrition goals (Settings → Preferences before M20) with an on/off switch each (a missing key is "off"). M7: the card sits at the bottom of the page, directly above the optimiser. M9: the card is "Protein & fibre / serving" with a fibre bar under each protein bar (`fibre-<type>`), against `settings.fibreGoals` (R6.26).

### Nutrition tracking switch (M9, R6.27)

One household switch, `settings.nutrition` (absent = on), Settings → Nutrition goals (`/settings/nutrition`, on Preferences before M20) → *Protein and fibre* → **Track protein and fibre**. The web app reads it through `NutritionContext` (`apps/web/src/data/nutrition.ts`, one provider in the signed-in shell; signed-out share pages show nutrition). Off hides: protein and fibre on recipe cards, the recipe page tiles, plan rows, Create meal rows, Suggested, saved meals and duplicate review (`<NutritionText>`); the Plan page's summary card; the optimiser's goal filter; the protein and fibre filter groups, the "Most protein" / "Most fibre" sorts and their chips (`withoutNutrition()` also drops them from an old URL before `applyCollection`); the goal cards in Settings and the two goal weights on the Weights page. The scoring snapshot sends no goals while off (`activeGoals()`), so the goal factors are skipped. Nothing is deleted: goals, weights and recipe numbers stay and come back when it's switched on. One switch for both nutrients was chosen over two (the owner asked for "all features related to protein tracking" and for fibre "in the same way").

---

## 8. Grocery List & Prices

### Builder (client-side)

```
needs     = Σ requirements of planned, uncooked items (scaled by servings), excluding free-use ingredients
            + Σ side.portion × item.servings over each planned item's sides (M6, R7.11; free-use sides skipped)
            + Σ assumed amounts of required lines that don't convert (M34, R7.23; below)
incoming  = Σ amounts on this household's grocery lists with status "ordered" (copied, not yet received)
shortfall = max(0, needs − unexpired supply − incoming)
packSize  = brandMapping.packAmount ?? ingredient.defaultPackAmount ?? shortfall   // no rounding if unknown
packs     = ceil(shortfall / packSize)
+ manual items + staple lines (M10: staples that are due and not on a list; §8 "Staples on the list")
→ store: brandMapping.storeId → ingredient sourcing rule → category sourcing rule → household default store
```

**Lines that don't convert (M34, R7.23):** a recipe line's `canonicalAmount` is 0 when it is vague *or* when its
amount doesn't convert (a container word, "1 bag"; a volume with no `densityGPerMl`; a count with no `unitWeightG`).
Until M34 the builder skipped both, so a required "4 cups tater tots" never reached the list. `isUncounted(line)` tells
them apart: not optional, `canonicalAmount` 0, an `amount` > 0 as written and a measure that isn't vague (summary lines,
which have no `amount`, never are). `needsFor` counts such a line at `assumedAmount` = `assumedPacks` × the
ingredient's typical pack (`defaultPackAmount`, canonical): the line's own amount for a container ("2 cans" → 2
packs), else 1, × the item's scale. Because `mealRequirements` is `needsFor`, `finishCooking` deducts the same amount
(R9.3), so the bought pack doesn't sit in Supply and cover the next week's line. `uncountedFor(items)` marks those
ingredients `pack`, or `some` when the ingredient has no typical pack: then nothing is assumed, and `lineFor(…,
{ unknown: "some" })` lists it whenever Supply + incoming don't exceed the counted need, as one brand-mapped pack or as
one line of `amount` 0, no price (`copyLine`: `- <product> × 1`). Every such line has `amountUnknown: true` (the
Grocery page: "recipe amount has no weight → 1 × 907 g"). An ordered `amountUnknown` line of no amount counts as
`SOME_INCOMING` (1 mg) so the draft doesn't list it again while it's on its way. `itemCosts` and `addedCost` pass
`uncountedFor` to `costOfNeeds`, so item costs still sum to the total; `marginalCostFn` (the optimiser) reads canonical
snapshot lines and leaves them out. The recipe page hints "no weight · grocery list counts N packs" on such a line
(signed in) and the editor explains it with a link to the ingredient (`toCanonical` on the form's amount and unit).
The catalogue (M34) gives 23 weight-only ingredients a `densityGPerMl` or `unitWeightG` (tater tots 0.5 g/ml and 9 g,
ground meats 0.95 g/ml, roasts and steaks one piece = their pack); the `ingredientRecipes` trigger recomputes the
recipes that use them on upload. Six stay weight-only on purpose (four long pastas, rice noodles, garlic bread: no
honest cup or piece weight).

Regenerating keeps manual items, checked-off state, and removed lines (M17; the Regenerate button puts removed lines back). The list is a Firestore document, so every member sees ticks live, which matters at Costco.

Implementation (M2, `packages/core/grocery.ts`, split in M21 into `packages/core/src/grocery/` `builder.ts` · `staples.ts` · `draft.ts` · `copy.ts` behind an `index.ts`; Grocery page): the current draft is `groceryLists/draft`. While the Grocery page is open it writes the field-level difference between the stored draft and the generated plan lines (`mergeDraft`); plan lines are keyed by ingredient ID, manual ones `manual_<id>`. Manual lines are free text or an ingredient bought in whole packs; they don't count against the budget (R6.4). Store resolution falls through a rule or mapping that points at a deleted store. Expired lots don't count as supply (R8.15), so the builder buys replacements for them.

**A draft per period (M26, R7.18):** the next period's list is `groceryLists/draft-next` (`NEXT_DRAFT_ID`), built from the next period's items against the Supply projected at its start (§7 "The next period"); every draft write (`syncDraft`, `addLine`, `addManualItem`, `dismissStaple`, `setLineRemoved`, `orderDraft`, `undoOrder`) takes the draft ID of the view it was made in, so removed lines (M17), dismissed staples and per-store orders (M18) are per period. Its staples are the ones due at the next period's start (`stapleLines` with `nowMs = start`), minus any ingredient on this period's list or its orders, so a staple is never on both. The rollover turns `draft-next` into `draft` (`adoptDraft`).

**Removing a line (M17, R7.13):** every line has an × (`Remove <product>`). A manual or cadence line is deleted from the draft; a staple line is deleted and dismissed (below); a **plan line stays on the stored draft with `removed: true`** (`setLineRemoved`; a line not stored yet is written whole with the flag). `mergeDraft` carries the flag through regeneration like a tick (a generated line never brings one of its own), so the automatic sync doesn't add it back. Removed lines are not shown, copied, or ordered: `orderDraft` leaves them on the emptied draft so they don't return after an order. The Plan model's budget meter and Use it up (R6.25) read `withoutRemoved(built, removedLineIds(draft.items))`, so the meter answers what the next order will buy; the raw `built` still feeds regeneration. The **Regenerate** button runs `syncDraft(…, { restore: true })`: `mergeDraft(…, { restore: true })` drops every `removed` flag and the transaction deletes `dismissedStaples`, so every removed line and staple comes back; a draft moving to a new period is restored the same way. Removing never touches Supply (no command). Rules: the groceryLists rule doesn't validate item fields, so the flag needs no rule change (rules test covers it). Decision: a flag on the line, not a list of removed ingredient IDs, because the line is already keyed by ingredient ID and merges, ticks and orders already work per line.

Store resolution starts with the brand mapping because a mapping pinned to a specific PC Express product must never be sent to Costco by a broader category rule.

**Copy button:** copies only the `pcExpress` store items and sets the list's `status` to `ordered` (R7.5), with an **Undo** in the confirmation toast that sets it back to `draft`. Since M18 (R7.14) **each store is ordered on its own**: `orderDraft(hid, periodId, storeId, lines, uid)` moves only that store's lines into a new list document with `status: ordered`, `storeId`, `orderedAt`, `orderedBy`, deleting just those fields from the draft (other stores and removed lines stay). PC Express is ordered by Copy (or *Mark ordered without copying*); an in-store store's card has **Done shopping · confirm**, which orders its lines and opens the confirmation sheet at once. Each order is received or undone on its own; lists from before M18 have no `storeId` and show every store they hold. Undo moves the lines back. If the browser refuses the clipboard, a sheet shows the text to copy by hand. Lines read `- <product>, <pack> × <packs>`, or `- <product>, <grams>` without a pack. The first line names the household's PC Express store (`pcxStoreForCopy`: `pcxStoreName`, else "Loblaws Greenbank Road (Ottawa)" for the default store) so ChatGPT doesn't ask to pick one; the household's `settings.chatgptInstructions` (the "Instructions for ChatGPT" box above Copy and in Settings → Stores since M20, `<ChatgptInstructions>`, saved on blur, ≤ 1000 characters; empty removes it) is the last line:

```
Please add these to my PC Express cart at the Loblaws Greenbank Road (Ottawa) store (use this store; don't ask me to pick one):
- Mutti Polpa chopped tomatoes, 400 g can × 2
- Organic baby spinach, 312 g clamshell × 1
- Lactantia 2% milk, 4 L × 1
Substitutions: closest equivalent size; skip if unavailable.
Default to No Name or President's Choice brands if not specified.
```

**Confirming a purchase** (R7.8): the confirmation screen lists the items as bought. Edits are optional. When a confirmed item comes from a `bulk` store and its ingredient is `freezable`, the screen asks how much to freeze (R7.9). Everything is submitted as one `receiveGroceries` command.

**From a receipt** (M25, R7.15–R7.17; `<ReceiveSheet>`'s receipt step, `functions/src/ai/receipt.ts`,
`packages/core/src/receipt.ts`): the confirm sheet's **From a receipt** opens a step with Upload a photo, Take a photo
(`capture="environment"`) and a box for the order email's text. A photo is shrunk in the browser (`photoForGemini` in
`lib/images.ts`: long side ≤ 2048 px, JPEG ≤ 4 MB; an undecodable HEIC goes as it is when small enough) and sent
**inline** to the callable `readReceipt({ hid, listId, image: { mimeType, data } } | { …, text })` (allowlisted,
members of the household, a list still `ordered`, Gemini set up, `RECEIPTS_PER_HOUR` = 10 per person per hour in
`receiptRate/{uid}`, 512 MiB, 120 s). The photo lives only in the function's memory and the one Gemini request; nothing is
uploaded or written. Gemini (`geminiJson`: `generateContent` with `receiptGenerationConfig()`, a JSON response schema,
temperature 0) gets `receiptInstruction(ordered)`: what to list (product lines only; discounts folded into their line;
subtotals, tax, deposits, payments left out), the fields (`description`, `name`, `quantity`, `packSize`, `unitPrice`,
`lineTotal`, `substitutedFor`, `notAvailable`, `listLine`; `store`, `date`, `total`) and the ordered lines as `L1…Ln`.
`readReceipt()` normalises the answer (dollars → cents, a missing total from unit price × quantity, a bare negative
discount line folded into the line above, ≤ 150 lines). `matchReceipt()` matches each line to an ordered line: the
product name on the list (`productScore`: every word of the shorter wording in the longer, or ≥ 0.6 shared words), then
`matchIngredient` on Gemini's plain `name` (else the printed description) → the list line with that ingredient, then
Gemini's `listLine` if it is a real key; a substitution is matched by what it replaced, and its own ingredient becomes
the swap. Ordered lines no arriving line covers are `missing`. Logged: counts only (`receipt read`: lines, matched, not on
the list, missing). The sheet then prefills (`receiptArrival()`: the printed sizes × quantities in canonical units, whole
packs within 10 %, else the exact amount; quantities as packs without sizes; Σ line totals as the paid price), marks each
field it set **From receipt** (a peach chip naming them and a dashed outline on the control; an edit removes the mark),
adds an editable **Paid $** field per line, and lists the rest under **Not on the list** (`extraAmount()`: printed size,
else the ingredient's default pack, else a count; **Add to Supply** toggles one in, the default is ignored; a line without
a matched ingredient can pick one). Confirm sends `receiveGroceries` with `paidCents`, the extras and `receipt.totalCents`.
Under the emulator the stub answers `_stubLlm/{uid}` (or `config`) `receipt` (an object or JSON text; none = no lines).

**Staples cadence:** the `receiveGroceries` handler updates `cadence/{ingredientId}.avgIntervalDays` (an exponential moving average of the gaps between purchases). Until an item has been bought twice there's no gap to average, so the client uses `ingredient.defaultCadenceDays` from the seed data (e.g. milk 7, eggs 14, olive oil 60). The client raises an "Are you out of X?" prompt when `daysSinceLastPurchase ≥ 0.85 × interval`. *Yes* adds the item to the draft list; *Not yet* snoozes it.

### Prices

PC Express has **no official public API**. Third-party scrapers exist, but they're paid, which rules them out under NFR2. The app uses the **same undocumented JSON endpoints the PC Express website calls**. The owner accepts the risk that they may change or break, and that this may not be permitted by PC Express's terms.

**Authentication:** none. The store list, product search, and shelf prices are public on the website, so the functions call them signed out, with the website's public `x-apikey`. There is no PC Express account and no secret (2026-11-01: the account sign-in with `PCX_EMAIL` / `PCX_PASSWORD` in Secret Manager was removed; the website's real sign-in is a PC iD browser flow a function can't replay, and nothing the app reads needs it). **The key is a setting (R6.28):** the owner (`OWNER_UID`) pastes it in Settings → Stores; callable `pcxSetKey({ hid, apiKey })` (owner only, rate limited with the searches) saves it to the function-only `pcxSession/config` and tries it with a store lookup; `""` clears it, which turns the module off. Every PC Express call reads the saved key, so a rotated key needs no deploy. `pcxStatus` tells the owner `canEditKey` and the key's last four characters. Loblaw can rotate the key; a rotated key shows up as a failed refresh (the owner's banner links to Settings → Stores). Under the emulator the stub refuses any key but its own (403), the saved key is per household (`pcxSession/config_{hid}`) and never used for calls, and a test names its owner in `_stubPcx/{hid}.ownerUid`. A module `functions/src/pcx/` wraps product search, store search, and price lookup. If the endpoints change, this is the only module to fix.

**Store selection:** each household picks its **PC Express store** in Settings → Stores, using an in-app store search (callable `pcxSearchStores`). The default is **Loblaws Greenbank Road** (Ottawa), which is set when the household is created (R6.22). Its PC Express store ID is looked up once with the store search and kept in `packages/core` config.

**Linking products:** the brand mapping page has an **in-app product search** (callable `pcxSearchProducts(query, pcxStoreId)`). Results show the name, pack size, image, and current price at the household's store. Picking one saves `productCode`, `productName`, `packAmount`, and `packMeasure` on the mapping, and writes the price to `prices/*`.

**Price refresh & resolution:**

1. A **weekly scheduled maintenance function** (the project's one Cloud Scheduler job, shared with the trash purge in §4.4) collects every distinct `(pcxStoreId, productCode)` pair across households and refreshes `prices/{pcxStoreId}_{productCode}`, then appends the price to the `priceHistory` of each brand mapping of that product (M27, "Price history and deals" below).
2. Prices are resolved in this order: **live price** for the household's store (fetched ≤ 14 days ago) → **`data/price-estimates.json`** (per-ingredient price of a pack: `priceCents`, `packAmount`, `packMeasure`, plus a derived `centsPerUnit`) → unknown. Unknown prices count as $0, and the item is marked "price unknown" on the meter. The estimates are bundled into the web app (no Firestore reads, works offline); `pnpm prices:check` keeps them complete for the seed.
3. If a fetch fails, the function logs it, leaves old prices in place, and posts an error notification to the **project owner**, whose uid is set in the function's config (`OWNER_UID` parameter). The app falls back to estimates automatically as prices age.

**As built (M5):** `functions/src/pcx/`: `endpoints.ts` (URLs, headers, defensive response parsing; the public web API
key is the owner's setting, R6.28), `client.ts` (requests with the API key only; the default store placeholder
is resolved by searching for "Greenbank" once and cached), `stub.ts` (fixtures and failure modes, used under the
emulator and in tests), `index.ts` (callables and `refreshPrices`). The module is on only while a key is saved
(`pcxSession/config`); otherwise everything answers "not connected" and estimates are used.
The product search writes each result's price (with a readable pack) to `prices/*`, so a picked product is priced at
once; the weekly refresh walks every household's mapped products (M27: and appends each price to the mappings' price history), keeps old prices on failure, notifies the owner, and
logs `pcx refresh failed twice` on a second bad week in a row (the log-based alert, SETUP.md). The Loblaws Greenbank
Road store ID is not committed: it is resolved at runtime (deviation from "kept in `packages/core` config"). The budget
meter shows the source mix ("3 live · 9 estimated · 1 price unknown"); brand rows show the live price and its age.

### Price history and deals (M27, R6.32–R6.34, R7.19, R10.4)

`packages/core/src/priceHistory.ts`. Each brand mapping keeps `priceHistory` (§4.2): one pack's price per observation.
**Writers:** `refreshPrices` (weekly maintenance) appends `{ atMs: now, cents: priceCents, source: "pcx" }` to every
mapping of each refreshed (store, product) pair (`appendObservation`: a PC Express price within 3 days of the previous one
replaces it, so a re-run counts once; oldest dropped past `PRICE_HISTORY_MAX` = 16); `receiveGroceries` appends the paid
price per pack (`lastPaidPerPack`, source `receipt`) in the same update as `lastPaidCents`. **Usual and deal**
(`priceDeal(history, current?, now)`): the current price is the live price at the household's store (`prices/*`, fetched ≤
14 days ago), and the observations before it count; without one, the newest observation is current and the rest count.
`usualCents` = median of the counted ones; `dealPct = (usual − current) / usual`; **on sale** when `dealPct ≥
DEAL_THRESHOLD` (0.15), observations (current included) ≥ `DEAL_MIN_OBSERVATIONS` (4), the current price ≤ 14 days old and
from PC Express (a receipt is what was paid then, so it counts toward usual but is never "on sale"). **Use:** the plan
model computes `deals = dealsFromMappings(mapping docs, live prices, now)` once for both views (every 10 minutes);
`<DealChip>` ("20% below usual · usual $1.99") on Settings → Brands rows and the grocery list's lines; the Deal chip on
suggestion cards (`ScoreResult.deal`) and planned meals (`mealDeal`); the scoring factor (§7). **Budget and optimiser:**
nothing changes: the builder already prices a mapped product at its live (sale) price, and `marginalCostFn` (the
optimiser's set cost) uses the same lines (core test "deal prices reach the budget and the optimiser").
**History → Prices** (`priceMovers`): mappings whose current price is ≤ 7 days old with ≥ 4 observations, sorted by
|current − usual| / usual, top five; from the mappings and live prices the shell already loads (no reads).
**Staples on sale (R7.19):** `stapleLines` takes `sale: { deals, periodDays, headroomCents }`; a bought staple with a
known interval, on sale, and `isDue` at `now + SALE_PULL_PERIODS (2) × periodDays` is due with reason `sale` (after every
other due staple); its line is kept only while its price fits `headroomCents` (the meter's `remainingCents`), shared by
every staple pulled forward in list order. It is not in the budget, like every staple.

**Staples on the list (M10, R7.12, R7.7, R8.14):** `dueStaples()` / `stapleLines()` in `packages/core/src/grocery/staples.ts`.
A staple (`isStaple` or `freeUse`) is due when (1) **cadence**: bought before and `isDue()` (85 % of the interval since
the last purchase); (2) **plan**: free-use, a planned uncooked meal uses it with an amount (not "to taste"), and the
household has no purchase on record; or (3) **out**: a tracked staple bought before with no unexpired Supply left. A
staple already on a list (any draft line but a staple line, the plan lines, any ordered list), snoozed by a pre-M10
"Not yet", or dismissed is skipped. Each due staple is a generated line keyed `staple_<id>` (source `staple`,
`stapleReason`), one default pack through `manualItem()` (brand mapping, price, store). The Grocery page computes them
from the cadence docs (`useStapleLines`) and regenerates them with the plan lines (`mergeDraft` manages both sources:
ticks kept, stale lines removed); they sort after the plan lines under a "Staples" divider in each store card, are
copied for ChatGPT like any PC Express line, and are excluded from the budget (only plan lines are priced into
`spent`). Removing one writes `dismissedStaples.<id> = until` on the draft with the line's deletion
(`stapleDismissUntil`: now + its interval, at least to the period's end; expired entries are pruned on the next
dismissal). This **replaces** the M5 prompt: the "Are you out of X?" card (Grocery and Plan pages) is gone; old
`cadence_<id>` lines and `snoozedUntil` are still honoured. Decision: adding every staple in the catalogue (113 seed
ingredients) to every list would bury it, so "auto appear" is read as "appear when the household probably needs it".

**Staples cadence as built (M5):** `packages/core/src/cadence.ts` (the prompt helpers `duePrompts` / `snoozeUntil` were removed in M21; `updateCadence`, `cadenceInterval` and `isDue` remain). Prompts are for staples and free-use ingredients
only, at most one at a time (most overdue first), not for anything already on the draft, the plan lines, or an
ordered list. (M5–M9; retired in M10, see above) Yes added a `cadence_<ingredientId>` line (source `cadence`) to the draft; Not yet sent a `snoozeCadence`
command (cadence is function-only) for a quarter interval, at least a day; the next purchase clears the snooze. Shown on
the Grocery and Plan pages.

---

## 9. Recipes: Storage, Search, Drop Folder & Dedupe

### Source of truth

The **structured Firestore document** is the source of truth (§4.1). The manual editor reads and writes it directly. Cooklang is used only to **get recipes in** (drop folder) and **get recipes out** (`.cook` export, generated client-side by `packages/core`).

### Versioning

Every save writes the recipe and a `versions/{n}` snapshot in **one batch**. Rules require `version == previous + 1`. Restoring an old version is just saving its snapshot as a new version. Every path that creates a recipe (editor, drop folder, household import) writes `versions/1` in the same batch, so the first edit can always be undone. The Version history sheet merges its live listener with one `getDocsFromServer` read when it opens and says "Checking for older versions…" until the server has answered, so a phone whose cache holds only the snapshot it wrote never shows that as the whole history (M7). `scripts/repair-versions.ts` (dry run by default, `--write`, create-only) adds a missing snapshot of a recipe's current version from the recipe document.

### Search

Firestore has no full-text search. An `onDocumentWritten(recipes/*)` function maintains `recipeIndex/{chunk}` documents, each holding about 100 compact summaries (`CHUNK_CAPACITY`, a soft cap; 500 until M9): `{id, title, tags, cuisine, mainProtein, proteinPerServingG, ingredientIds, totalMin, thumb}`. A recipe is assigned a chunk on creation (`indexChunk`: a chunk with room, found by one query, else a new one) and stays there. No transaction touches a chunk: a summary is written with a merge set of its own map key, the count with an increment, and the only transaction is on the recipe document, to claim its chunk once. A recipe write that can't change the index (stats, timestamps, the `indexChunk` echo: same summary, same indexed status) is skipped without a read. (M9: the earlier read-and-rewrite transaction per write put every recipe write of the e2e suite's two workers on one chunk's lock; the Firestore emulator's basic locking then took seconds per write and stalled every test for a minute.) Recipes with `status: trashed` or `pendingDuplicateReview` are left out of the index. The client loads a few chunk documents (cached offline), builds a **MiniSearch** index (ingredient names resolved from the `ingredients` collection, household notes merged in), and applies every filter in memory: supply, tools, favourites, cooked before, and cost. Meals use the same approach with a smaller index.

### Drop folder

```mermaid
flowchart TD
    file["recipe-drop/{uid}/{filename}.cook<br/>(Cloud Storage)"] -- onObjectFinalized --> parse["Parse Cooklang<br/>(packages/core)"]
    parse --> validate["Validate (zod)"]
    validate --> resolve["Resolve ingredients<br/>convert units"]
    resolve --> image["Download front-matter image into Storage<br/>resize to 480 / 960 / 1920 px WebP"]
    image --> dedupe{"Possible<br/>duplicate?"}
    dedupe -- no --> active["Create recipe<br/>status: active"]
    dedupe -- yes --> pending["Create recipe<br/>status: pendingDuplicateReview"]
    active --> del["Delete .cook file"]
    pending --> del
    active --> note["Notification to uploader:<br/>imported (or needs duplicate review)"]
    pending --> note
    parse -. error .-> err["Error notification to uploader<br/>(file name + reason)"]
    validate -. error .-> err
    resolve -. error .-> err
    err --> del
```

- **Trigger scope:** 2nd-gen Storage triggers fire for **every** object in the bucket, including image uploads and import files. The function returns immediately unless the path starts with `recipe-drop/`. These no-op invocations are counted in the §2 estimate.
- **Getting files in:**
  1. An in-app **"Drop recipes"** area (drag and drop or file picker, several files at once) uploads to `recipe-drop/{uid}/`. This works for anyone signed in.
  2. The project owner can run `gcloud storage cp *.cook gs://<bucket>/recipe-drop/<uid>/` from a terminal, which lets Claude Code drop files directly.
- **Matching ingredient names (M8)** (`packages/core/src/ingredientMatch.ts`, `matchIngredient` →
  `{ id, confidence }`; `resolveIngredientName` returns its `id`). Tiers, the weakest one used is the confidence:
  **exact** (normalised wording, `normalizeName`: lower-case, accents, punctuation, every word singular, is a name or
  alias) → **variant** (spelling and regional variants folded on both sides, `variantKey`: chile/chili/chilli, m&m's/
  m&ms, yoghurt, aubergine, courgette, coriander leaf, scallion/spring onion, capsicum, garbanzo, caster/superfine and
  icing/powdered/confectioners' sugar, cornflour, rocket, prawn, beef/pork/lamb/chicken/turkey mince and minced …) →
  **soft** (qualifiers after a comma or in brackets dropped, then `PREP_WORDS` anywhere: fresh, large, chopped,
  minced, diced, sliced, boneless, skinless, shredded, grated, crushed, crumbled, ripe, packed, thawed, peeled, seeded,
  pitted, halved, quartered, cubed, julienned, trimmed, softened, melted, divided, plus, optional, extra, finely,
  roughly, thinly, coarsely, lightly, about, mild, room temperature, to taste, for serving, for garnish…; then
  `STATE_WORDS` (ground, dry, dried, canned, tinned, frozen, uncooked) when the rest names an ingredient). A state word
  is never dropped onto an ingredient whose name says fresh or raw ("dried mint" ≠ fresh mint), and "ground" never
  onto meat or fish. "Cooked" is not a state word ("cooked rice" ≠ rice). Matching never strips words from catalogue
  names, only from the recipe's wording. When two ingredients claim a name, a reviewed one beats one that needs
  review; merged ones resolve to their target.
- **LLM judge** (M15, R4.27): `prepareCookRecipe` parses the file once to collect the wordings the matcher can't
  place, and sends them in one request (`packages/core/src/ingredientJudge.ts`: each name with its candidates,
  `suggestIngredients` top 6, and the rules: same product, recipe could use either; different forms differ) to Gemini
  (`functions/src/ai/gemini.ts`: `generateContent` on `gemini-3.5-flash-lite` or `GEMINI_MODEL`, temperature 0, JSON
  response schema, 20 s timeout; the key from `aiSession/config`). Each answer is `same` + a candidate ID, `new`, or
  `unsure`; an ID that wasn't a candidate, a missing name, or an unreadable answer reads as `unsure`, so a bad answer
  never merges anything. Then it parses again: `same` wordings resolve to that ingredient and are added to its aliases
  (≤ 40); the rest are created (below) with `nameCheck` `new` or `unsure`. No key or a failed call: all unsure, and the
  notification says the names weren't checked. Not Firebase AI Logic: it's a client SDK and bills through this Blaze
  project; the key must come from a Google project without billing. Under the emulator the stub answers from
  `_stubLlm/config` (`answers` by lower-cased name, `mode: "down" | "off"`).
- **Unknown ingredients** found in a dropped file are created with defaults inferred from the category (`guessCategory`
  from the name; since M18 "canned", "tinned", "jarred" names are pantry first, so "canned chicken" isn't raw meat with
  2 fridge days) (`needsReview`
  when conversions or protein are missing) and `nameCheck`. The new ingredient's name drops pure preparation words
  (`cleanIngredientName`: "diced green chilies" → "green chilies", the wording kept as an alias) and its ID is the
  variant key (`newIngredientId`), so spelling variants of one new name create one ingredient (`green-chile`). The
  import's notification lists what Gemini matched, the new ingredients, and the names it wasn't sure about.
- **Names to decide** (R4.27, R4.35): household-made ingredients with `nameCheck: "unsure"`, or flagged `needsReview`
  before M15 with no `nameCheck` (`isNameWaiting`). The owner's **Check with Gemini** is the `checkIngredientNames`
  callable (owner only, 40 per call, 5 minutes): `same` → the `mergeIngredient` code (§6 "Merging ingredients"),
  following merges made earlier in the run; a refused merge stays unsure; `new` → `nameCheck: "new"`. **Copy for
  Claude** builds the same prompt client-side (`claudePrompt`) and **Paste Claude's answer** reads the first JSON in the
  reply (`parseClaudeAnswer`), then applies merges with the `mergeIngredient` callable and `new` with a client write
  of `nameCheck` (rules allow only `new` / `unsure`).
- **Add with Gemini** (M16, R4.37): callable `addRecipeWithGemini({ source: "link", url } | { source: "photo", paths, text? })`,
  allowlisted callers, 10 per person per hour (`aiRate/{uid}`). A link must be a public http(s) address
  (`safeRecipeUrl`: no localhost, private or link-local IPs, single-label or `.internal` hosts; a redirect is checked
  again); the function fetches it (15 s, ≤ 3 MB, HTML) and sends Gemini the page's schema.org Recipe JSON-LD
  (`extractRecipeJsonLd`, also inside `@graph`), or else its visible text (`htmlToText`, ≤ 30k chars). Photos (1 to
  `MAX_RECIPE_PHOTOS` = 6, distinct; the pages of a recipe that runs over several and the finished dish) are shrunk by
  the client (`shrinkPhoto`: ≤ 2048 px, JPEG, ≤ 4 MB), uploaded to `recipe-photos/{uid}/{random}.{ext}` (image,
  ≤ 10 MB each), sent inline (`inlineData`, each after a "Photo n:" label when there are several; ≤ 14 MB together,
  under Gemini's 20 MB request once base64'd) and all deleted after the call, also when it fails. A one-photo request's
  `path` (a sheet loaded before M16's multiple photos) still works. Photos may carry the recipe's text (≤ 30k chars,
  `cleanRecipeText`; the sheet takes pictures pasted into it too). The frame numbers the photos, says pages continue in
  order, and asks Gemini to start with `DISH: <n>` (the photo of the prepared food itself, not a page with a printed
  picture) or `DISH: none` (`dishPhotoIndex`, which also reads the older `PHOTO: dish`); that photo is stored as the
  recipe's image (`importCook`'s `imageData`). One request counts once against the hourly limit, however many photos. A page answering 401, 403, 429 or 451
  (`siteRefusesApps`: bot protection on servers) gets a message pointing to a photo with the text; the app never
  disguises its fetch. Every failed call is logged (`add with Gemini failed`: uid, source, host, message; never the
  page, photo or text). The system instruction is the Claude skill itself (`SKILL_TEXT` in
  `functions/src/ai/skillText.generated.ts`, written by `pnpm gen:skill` from SKILL.md and the syntax, conventions,
  taxonomy and ingredients references; `skill.test.ts` fails when it's stale) with a frame (`recipeInstruction`: skip
  the delivery step, answer with one ```cooklang block, or NOT A RECIPE; for a link use it as `source` and the page's
  image URL as `image`; for photos no `image`, and `source` only from the text). The answer's file (`extractCook`) goes to `importCook`, the
  drop folder's importer, under the link's host name or "your photo(s)" as the file name; a `CooklangError` goes back to
  Gemini once with the reason, then the call fails with it. A photo of the recipe itself never becomes the recipe's
  image, and a relative `image:` is dropped (`dropLocalImage`). Under the emulator Gemini and the page fetch are stubs: `_stubLlm/{uid}` (or `config`)
  `{ pages: { url: html | "!status" }, recipe: string | string[], mode }`.
- **Images** referenced in front matter are always **downloaded into Storage** (never hot-linked) and resized to the three standard sizes. If the download fails, the recipe is still imported without an image, and the notification says so.
- **Results** are reported through the notification system (§12): a success or error banner appears at the bottom of **whatever page the uploader is on**, linking to the new recipe or describing the error.

- **Bulk loads** (`pnpm drop:recipes`, `scripts/lib/drop.ts`) send a few recipes at a time, each photo just before its
  `.cook`, and re-upload a `.cook` that hasn't been picked up after a minute or two (a new object generation fires a
  new event; the function de-duplicates by generation). Image variant uploads retry transient failures.

Firebase supports a drop folder (Storage + a trigger), so **no REST API is built** (as the PRD specifies).

### Claude skill (`.claude/skills/solving-food-skill/SKILL.md`)

- Cooklang syntax: ingredients (incl. multi-word), cookware, timers, front matter, comments, sections.
- **Required front matter:** `title`, `servings`, `cuisine`, `main_protein`, `prep_time`, `cook_time`, `tags`. `cuisine` and `main_protein` must come from the fixed lists (§4.3), which the skill embeds (generated from `packages/core/taxonomy.ts`). Optional: `source`, `image`, `leftover_portions`, `prep` (mise en place tasks).
- House conventions (the same as `data/recipes/README.md`): keep the recipe's own units (the app shows cups and
  spoons as written, converts imperial weights to metric only, and converts everything to grams for Supply), ingredient names the app knows (a generated list of the seed's names and aliases ships with the
  skill), salt and pepper as separate tokens, preparation words outside the token, and how to describe count-based
  ingredients.
- **Strict ingredient names (M8):** SKILL.md step 6 is a mandatory validation before delivery: every `@ingredient{}`
  token must be a catalogue name or alias from `references/ingredients.md` after stripping the preparation words
  (listed there, generated from `PREP_WORDS`, with the state words and the spelling-variant table from core); a new
  name is allowed only when nothing listed means the same thing, and the delivery message lists each new ingredient
  with a one-line reason. SKILL.md has a wrong → right table.
- **Crowded steps (M10, R4.17):** `references/conventions.md` → Body, "Split a crowded step": a source step of several
  sentences that are separate actions is written as one step per action (original order and wording); one action is
  never split, qualifying sentences and timers stay with their action. Hand-written (not generated), with a
  before/after example; SKILL.md step 4 and the checklist point at it.
- How to deliver files: write the `.cook` files and upload them with `gcloud storage cp`, or save them locally for the user to drag into the app.
- The lists and ingredient names are generated by `pnpm gen:skill`; a unit test fails when they're stale and imports every example in the skill.
- Worked examples, including converting a recipe web page and a photographed recipe.
- **Getting the skill:** the Add recipe sheet's "Let AI add for me" entry opens the Drop page, whose "Download skill (.zip)" button zips the skill folder in the browser (every Markdown file under `.claude/skills/solving-food-skill/` is bundled at build time with `import.meta.glob`, so the download always matches the deployed importer). The page says where to unzip it (Claude Code: `~/.claude/skills/solving-food-skill/` or a project's `.claude/skills/`; Claude.ai / desktop: Settings → Capabilities → Skills) and that from then on the user just pastes a recipe link and says "add this recipe" (as built 2026-10-11).

```cooklang
---
title: Sheet-Pan Salmon with Potatoes
servings: 4
cuisine: nordic
main_protein: fish
leftover_portions: 2
prep_time: 15 minutes
cook_time: 30 minutes
source: https://example.com/salmon
image: https://example.com/salmon.jpg
tags: [weeknight, one-pan]
---

Preheat the #oven to 220°C.

Toss @baby potatoes{600%g} with @olive oil{2%tbsp} and @salt{} on a #sheet pan{}. Roast ~{15%minutes}.

Add @salmon fillet{600%g} and @lemon{1}, sliced. Roast ~{12%minutes} more.
```

### Kitchen tools: names and matching (M7, R11.1, R4.14)

Recipes name cookware freely and households list what they own, so the same tool turns up under many names (the live
library had 120 spellings for about 50 tools). Tool names are **shown lower-case everywhere** (`toolLabel()`: Settings →
Kitchen tools, the recipe page's tool chips and missing-tool alert, mise en place, the editor's chips, the "Needs …"
suggestion reason) and **compared by `toolKey()`** (`packages/core/src/tools.ts`): lower-case, accents and punctuation
dropped, sizes removed (`9x13-inch`, `12-cup`, `3.5-quart`, `10-oz`), size and material qualifiers removed (`large`,
`small`, `mini`, `rimmed`, `round`, `oven-safe`, `nonstick`, `metal`, `glass`, `disposable`, `digital`, `sharp`…), the last
word made singular (`tongs` and `scissors` stay), then the synonym table (`TOOL_SYNONYMS`). A bare "pan" that had a size
is a baking dish; without one it is a skillet. `toolKey` is idempotent and case-insensitive (unit-tested with properties).
Stored names are never rewritten.

| Canonical | Also matches |
|---|---|
| instant pot | pressure cooker, multicooker |
| slow cooker | crockpot |
| sheet pan | baking sheet, half sheet pan, baking tray, cookie sheet, tray |
| skillet | frying pan, fry pan, pan, sauté pan, high sided pan, cast iron skillet / pan |
| pot | saucepan, soup pot, stock pot |
| bowl | mixing bowl, serving bowl, microwave safe bowl |
| baking dish | casserole dish, baking pan, square pan, aluminum pan, any sized "pan" (9x13 pan) |
| muffin tin | muffin pan, muffin tray, cupcake pan |
| loaf pan, cake pan, pie dish | loaf tin; round cake pan; pie plate, pie pan |
| wire rack | cooling rack |
| stand mixer | mixer, electric mixer (hand mixer stays separate) |
| blender / immersion blender | high speed blender / hand blender, stick blender |
| grater, strainer, spatula, scoop | box grater; colander, sieve; rubber spatula; ice cream scoop, cookie scoop |
| thermometer, knife, jar, fridge, foil, skewer | meat thermometer; chef knife; mason jar; refrigerator; aluminum foil; wooden skewer |
| food processor, air fryer, dutch oven, hand mixer, whisk, cutting board | (mini food processor via "mini"); chopping board |

Uses: `missingTools()` (the recipe page flag, mise en place, the "Have the tools" filter via `hasAllTools`, and the
suggestion score's hard filter) compares keys, so owning "Skillet" satisfies "frying pan". Settings → Kitchen tools shows
one suggestion chip per key (`groupTools()`: label = the key, "also: frying pan, pan, large skillet +n" underneath, most
common spellings first), hides every spelling of a tool the household owns, and adding another spelling of an owned tool
says it's already covered instead of storing a duplicate. `TOOL_SUGGESTIONS` lists canonical names. The Claude skill
writes canonical names (`references/taxonomy.md` "Cookware names" is generated from `TOOL_SYNONYMS` by `pnpm gen:skill`).

### Deduplication

A recipe is flagged as a possible duplicate if any of these hold:

- Same `sourceUrlCanonical` (tracking parameters stripped).
- Title trigram similarity > 0.8 **and** ingredient-set Jaccard similarity > 0.7.
- Same `fingerprint`: a hash of sorted ingredient IDs plus rounded amounts per serving.

**Resolution** (R4.20):

- **Keep existing:** delete the new recipe (a hard delete, allowed by rules only while `status == pendingDuplicateReview`).
- **Keep new:** copy the new content **onto the existing recipe's ID** as a new version, then delete the new document the same way. History, favourites, and plans in every household keep working.
- **Keep both:** set the new recipe to `active`.

The manual editor runs this check before saving. Drop imports are flagged `pendingDuplicateReview` and listed on the Recipes page.

---

## 10. Authentication, Households & Security

### Sign-in

- Firebase Auth **email link** (passwordless). Firebase sends the email for free.
- **iOS PWA caveat:** a link tapped in Mail opens Safari, not the installed PWA, which has separate storage. The free fix: the sign-in screen also has a **"Paste sign-in link"** field. `signInWithEmailLink(auth, email, pastedLink)` accepts a pasted link, so no extra function or email service is needed.
- **Allowlisted sign-up (R2.12):** Firebase Auth itself can't restrict who completes an email link without the paid Identity Platform blocking functions, so the gate is in **Firestore rules** instead. Every rule that grants a signed-in user anything requires `allowed()`: an `allowlist/{email}` document exists for `request.auth.token.email` (lower-cased). Someone not on the list can complete the Firebase sign-in, but the app can't create their `users/{uid}` or `directory/{uid}` documents and can't read anything, so it shows *"This address hasn't been invited"* and signs them out. An orphaned Auth account with no data is harmless; the owner can prune them in the console.
- Any signed-in user can add an address to the allowlist (that's how invites by email work, R2.4). Rules let a user read only their own allowlist entry.
- On first sign-in, the user sets a display name, which creates `users/{uid}` and `directory/{uid}`.

### Households & invites (one function)

- **Create:** a batch writes `households/{hid}`, `members/{uid}`, and increments `users/{uid}.householdsCreated`. Rules use `getAfter()` to require that the counter goes up by exactly 1 and stays ≤ 3 (R2.3), and allow the creator's own `members/{uid}` document when `households/{hid}.createdBy == uid` in the same batch.
- **Which households am I in:** a **collection-group query** on `members` where `uid == me`. There is no list on the user document, so a member removed by someone else drops out of the list immediately (§11). The session counts only memberships the server has acknowledged (the shell's household listeners are refused by the rules until the creation or join batch is committed), with one shortcut: when this device's own join or create batch resolves, the session adds that household at once (`membershipCommitted`) instead of waiting for the listener to catch up, which on a phone took ~10 s and left first run sitting on the create form after the invite was gone (as built 2026-10-11).
- **Invite by name:** a member searches `directory` by name (with 10 users, the client just loads it all) and writes `households/{hid}/invites/{inviteeUid}`.
- **Invite by email:** a member writes `allowlist/{emailLower}` (if missing) and `households/{hid}/invites/{emailLower}` with `inviteeEmailLower` in one batch.
- **See invites:** two collection-group queries on `invites`: `inviteeUid == me` and `inviteeEmailLower == my email`.
- **Accept:** the invitee creates their own `members/{uid}` document in a batch that deletes the invite. Rules allow this only when an invite keyed by their uid **or** their email exists.
- **Remove or leave:** any member can delete any `members/*` document (no roles, R2.5). Before a user deletes their **own** document, the client checks whether they're the last member and shows the warning from R2.13.
- **Empty household cleanup:** an `onDocumentDeleted(households/*/members/*)` function checks whether any members remain. If none do, it deletes the household document and all of its subcollections (`recursiveDelete`) and decrements `users/{createdBy}.householdsCreated`. It's the only household-level function besides commands, and it's idempotent, so two simultaneous leaves are safe.

**As built (M4):**

- **Invite by email when the address is already allowlisted:** rules only let you read your own allowlist entry, so the client can't check "if missing". It writes the batch (allowlist entry + invite); if the rules refuse it (the entry exists, so the create is an update), it writes the invite alone (`apps/web/src/data/households.ts`).
- **Accept** deletes both possible invite keys (uid and address) for that household and sets `activeHouseholdId` to it, in the same batch as the member doc. Invites for a household you're already in are hidden (`inviteInbox` in core). Invites can't be edited; members cancel them, the invitee declines by deleting.
- **Invite rules:** `invitedBy == me`, `invitedByName` a display name, `householdName ==` the household's name, key = `inviteeUid` (not yourself, not an existing member) or a lower-cased address = `inviteeEmailLower`. Collection-group reads check the `inviteeUid` / `inviteeEmailLower` fields the queries filter on (single-field collection-group index overrides in `firestore.indexes.json`).
- **Leaving** sets `activeHouseholdId` to another membership (or null) before deleting the member doc. Removal elsewhere shows "You're no longer a member of X" and the shell switches; with no household left the router goes to `/welcome/household`, which lists invites above the create form. That page also creates further households from the household sheet ("+ New household (n of 3 created)"); at 3 the sheet and the page explain the limit, and a rules refusal shows the same message.
- **Cleanup** (`functions/src/households.ts`, trigger `householdCleanup`): only the transaction that still finds the household document deletes it and decrements the creator's counter (floor 0); then `recursiveDelete` removes the subcollections and the Storage prefix `imports/{hid}/` is emptied. A member joining meanwhile keeps the household.

### Security rules (sketch)

```
function email()    { return lower(request.auth.token.email); }
function allowed()  { return request.auth != null
                        && request.auth.token.email_verified == true                 // see note below
                        && exists(/databases/$(db)/documents/allowlist/$(email())); }   // R2.12
function isMember(hid) { return allowed()
                        && exists(/databases/$(db)/documents/households/$(hid)/members/$(request.auth.uid)); }
function me()       { return request.auth.uid; }

// Function-only household collections: readable by members, never written by clients.
FUNCTION_ONLY = ['supply', 'stats', 'cookEvents', 'ratings', 'cadence']

match /allowlist/{emailLower} { allow get: if request.auth != null && emailLower == email();
                                allow create: if allowed(); }                          // invite by email

match /households/{hid} {
  allow read, update: if isMember(hid);
  allow create: if allowed() && request.resource.data.createdBy == me()
                && householdsCreatedBumpedByOne() && getAfter(/users/$(me())).data.householdsCreated <= 3;   // R2.3

  match /members/{uid}       { allow read: if isMember(hid);
                               allow delete: if isMember(hid);                           // remove or leave (R2.5, R2.13)
                               allow create: if uid == me() && request.resource.data.uid == me() && (
                                    getAfter(/households/$(hid)).data.createdBy == me()   // creator, same batch
                                 || exists(/households/$(hid)/invites/$(uid))             // invite by name
                                 || exists(/households/$(hid)/invites/$(email()))); }      // invite by email
  match /invites/{key}       { allow read: if isMember(hid) || key == me() || key == email();
                               allow create: if isMember(hid);
                               allow delete: if isMember(hid) || key == me() || key == email(); }
  match /commands/{id}       { allow read: if isMember(hid);
                               allow create: if isMember(hid) && request.resource.data.uid == me()
                                                && validCommand(request.resource.data); }
  match /supply/{doc=**}     { allow read: if isMember(hid); }                           // write: functions only
  match /{coll}/{id}         { allow read: if isMember(hid);
                               allow write: if isMember(hid) && !(coll in FUNCTION_ONLY); }
  // As built (M2): each household collection has its own match with shape checks. Periods, plan items, and stores
  // use isMemberAfter(hid) (existsAfter on the member doc) for writes, so the creation batch can write the first
  // period and the default stores. Clients create plan items as planned and can't change their status (M3's commands
  // do). Grocery lists are draft or ordered (with orderedAt and orderedBy); received is set by the command function.
  // As built (M3): validCommand checks the envelope (type in the command list, payload a map whose keys are that type's,
  // uid == me, status pending, createdAt == request.time, no other fields); commands are never updated or deleted by
  // clients. supply/** (with transactions), stats, cookEvents, ratings, cadence: member read, no client writes. Received
  // grocery lists can't be updated or deleted. users/{uid}/devices: the user's own; users/{uid}/timers: read only.
}
match /{path=**}/members/{uid} { allow read: if allowed() && resource.data.uid == me(); } // "my households" query (filters on the uid field)
match /{path=**}/invites/{key} { allow read: if allowed() && (key == me() || key == email()); }

match /recipes/{id}      { allow get: if true;                // share links work without an account
                           allow list, create: if allowed();
                           allow update: if allowed() && validVersionBump();           // includes trashing & restoring
                           allow delete: if allowed() && resource.data.status == 'pendingDuplicateReview';   // dedupe only; purge is a function
                           match /versions/{v} { allow read: if allowed();
                                                 allow create: if allowed() && v == getAfter(/recipes/$(id)).data.version; } }
match /meals/{id}        { allow get: if true; allow list, create, update, delete: if allowed(); }
match /ingredients/{id}  { allow get: if true;                // share-link recipe pages resolve ingredient names
                           allow list, create, update: if allowed(); }
match /directory/{uid}   { allow read: if allowed(); allow write: if uid == me() && allowed(); }
match /users/{uid}       { allow read, write: if uid == me() && allowed();
                           match /notifications/{id} { allow read, update, delete: if uid == me(); }   // functions create
                           match /devices/{token}    { allow read, write: if uid == me(); } }
match /recipeIndex/{id}  { allow read: if allowed(); }       // write: functions only
match /prices/{id}       { allow read: if allowed(); }       // write: functions only
```

**Verified email (M0 decision):** `allowed()` also requires `email_verified`. The Email/Password provider must be enabled for email-link sign-in, which would otherwise let anyone register an allowlisted address they don't own with a password. Email-link sign-in always verifies the address, so real users are unaffected. The collection-group `members` rule checks the duplicated `uid` *field* rather than the document ID, because Firestore can only prove a query safe from the fields it filters on. A collection-group single-field index on `members.uid` is declared in `firestore.indexes.json`.

**Callables (M22):** every callable (`scheduleTimer`, `cancelTimer`, the PC Express and Gemini callables,
`addRecipeWithGemini`, `readReceipt` (M25), `mergeIngredient`) first runs `requireAllowed` (`functions/src/ingredients.ts`): a verified token
**and** an allowlisted address. A verified token alone isn't enough, since email-link sign-in verifies any address.
Owner-only callables (`pcxSetKey`, `aiSetKey`, `checkIngredientNames`, `mergeIngredient`) then compare the caller with
the `OWNER_UID` param (`functions/src/owner.ts`). The emulator's per-household stub owner (`_stubPcx/{hid}.ownerUid`) is
honoured only when `FUNCTIONS_EMULATOR === "true"` (set by the emulator itself), never because of `PCX_STUB`, which only
picks the PC Express and Gemini stubs.

**Rules tightened in M22:** a plan item's `addedBy` is the creator (`me()`), or for a carried copy (rollover, restart) the
`addedBy` of the item named by `carriedFromId`, and never changes on update; a grocery list's `createdAt` is a timestamp
equal to `request.time` or the stored value (the draft's merge write stamps it again); a recipe version snapshot may hold
only fields of the recipe as written in the same batch, none with a different value, plus `editedBy` / `editedAt`
(`snapshot.diff(recipeAfter)`: no added keys but those two, no changed keys); a command's top-level payload IDs are
path-safe (§6).

**Outbound fetches (M22):** the functions fetch two kinds of URL people supply: the recipe page behind Add with Gemini's
link and a recipe's `image:` URL (stored publicly in the bucket). Both go through `functions/src/safeFetch.ts`: http(s)
only, no credentials in the URL, no obviously internal names (`localhost`, `*.local`, `*.internal`, single labels); the
hostname is resolved by the helper itself (every address) and refused if **any** address is private, loopback,
link-local (incl. the metadata server 169.254.169.254), CGNAT, multicast or reserved, in IPv4 or IPv6 (unique-local,
link-local, IPv4-mapped / -compatible, NAT64 and 6to4 forms are checked by their embedded IPv4); the connection uses the
addresses it checked (a custom `lookup`, so DNS can't change in between); redirects are followed by hand, at most 5, each
hop checked again; a timeout and a size cap (3 MB pages, 15 MB images) stop the read. PC Express and Gemini calls go to
fixed hosts and use plain `fetch`.

**Merged ingredients (M8):** `mergedInto` is not among `validIngredient`'s keys, so clients can neither set it nor edit
a merged ingredient (which carries it); only the `mergeIngredient` function writes tombstones. Supply stays
function-only, so the merge's Supply moves happen in the function.

**Sides (M6):** `validIngredient` accepts `side` only as `{ portion: number > 0 }`; `validMeal` and `validPlanItem` accept `sides` as a list of at most 12, and a plan item may carry `sides` only when `kind == 'meal'`; the `finishCooking` payload may carry `sides`. Entry shapes are checked by the client's zod schemas and again by the function (§6), which ignores malformed entries.

Share links work for both recipes and meals: `allow get: if true` on both, and a meal page reads its recipes the same way. Public `get` on single documents can't be enumerated, so the exposure is limited to someone who already has a link.

Storage rules: `recipe-drop/{uid}/**` can only be written by that user, with a size limit of 1 MB and `.cook` files only. Image uploads under `recipes/{recipeId}/**` are capped at 2 MB per file and allowed for allowlisted users, and (M22) only for a recipe that exists (`firestore.exists`), so a new recipe's photos wait in the editor (shown from the file) and are uploaded right after the recipe is created, under the base path already in its `imagePaths` (a photo that then fails to upload is taken out again, version 2); **reads of recipe images are public**, so share-link pages render them. `recipe-photos/{uid}/{file}` (M16) can be written by that allowlisted user, images only, ≤ 10 MB, a plain random file name, and read by nobody but functions. `imports/{hid}/**` can be written by household members, JSON or zip only, ≤ 20 MB, and read by nobody but functions.

---

## 11. Live Sync & Concurrency

Live sync (NFR5) comes from Firestore listeners and adds little complexity. A few patterns keep it correct:

| Concern | Approach |
|---|---|
| Subscription cleanup | All reads go through `useLiveQuery` / `useLiveDoc` / `useLiveDocs` (`apps/web/src/data/live.ts`), which unsubscribe on unmount. M23: `useLiveDocs(path, ids, toValue)` keeps one listener per document ID in a `KeyedSubscriptions` map and diffs it when the IDs change (only added IDs subscribe, only removed ones unsubscribe), so one new ingredient on a plan doesn't reopen 40 listeners. Every listener is registered with `tracked()` (`firebase/listen.ts`); dev and emulator builds expose the open count as `window.__sfListeners` |
| Metadata snapshots | Off by default (M23): `includeMetadataChanges` is opt-in (`{ metadata: true }`) for the places that show pending or cache state (the version history's server check, the connectivity probe, the session's own listeners), so a write acknowledgement doesn't re-render every list twice |
| Listener errors | Never treated as "missing" (M23): every listener reports to `reportListenerError` (`data/listenErrors.ts`). Dev builds log them; `permission-denied` shows a non-blocking error banner and `unavailable` an info one (R12.1), one of each at a time, except for a household the person has just left. `LiveDoc.error` keeps the last data; a recipe that failed to load says so instead of "doesn't exist" |
| Connectivity | `navigator.onLine` reads true on a dead network, so the app also follows the household document with metadata changes (`<ConnectivityProbe>` in the shell): when Firestore has answered only from the cache for 5 s while the browser says online, `useOnline()` / `isOnline()` (`hooks/useOnline.ts`) say offline. Writes never wait on it: household writes (plan items, Create meal, optimiser sets, grocery lines, notes, settings, sides, brand mappings, saved meals) rely on latency compensation, close their sheet on the local write and only report a failure. The offline banners and the actions that need the server (restart period, rollover, recipe saves, uploads) read it |
| Shared plan model | `usePlanModel()` reads one model computed in the shell (`<PlanModelProvider>`, M23) for the Plan, Grocery, Supply and Recipes pages, Create meal (which loads its picked recipes itself), the suggestions engine and the nav badges. Only the navigation for the current width is mounted (phone tabs, md rail, lg side nav), so a phone opens no badge listeners. Measured on the dev seed (28 recipes): the Plan page went from 108 open listeners to 56 on a phone (60 on a desktop) |
| Clock | `useNow()` (`hooks/useNow.ts`) ticks every minute and on `visibilitychange`/focus, so the Plan page's day, pending reviews, the recipe page's Trash countdown and Supply expiry are right in an installed app left open overnight |
| Concurrent edits to lists | Grocery items are a **map keyed by ID**, updated field-by-field (`items.<id>.checked`) instead of rewriting an array |
| Supply consistency | Only functions write supply, one transaction per command |
| Duplicate actions | Commands are idempotent per target (e.g. finishing an already-cooked plan item does nothing) |
| Editors | The recipe editor and the review sheet work on a copy taken when they open. If the version changes underneath, the user sees "edited elsewhere — reload or overwrite?" |
| Offline recipe edits | A recipe save queued offline is rejected by the version-bump rule on reconnect if someone else saved first, and the SDK drops it silently. So the editor **requires a connection to save**: offline, it keeps the draft in IndexedDB and shows "will save when online", then re-checks the version before writing (M23: in a transaction, which reads the server copy; `getDocFromServer` could answer from the editor page's own listener before another member's save reached it). Household data (commands, plan, grocery ticks) has no such rule and syncs normally |
| Membership | "My households" is a live collection-group query on `members`, so being removed takes effect on the next snapshot and the app switches to another household or the "no household" screen |
| Period rollover | Done in a transaction, so concurrent openings are safe (§7). Not possible offline; the client waits for a connection |
| Recalculation | Updates are debounced ~300 ms before suggestions or projected supply recompute in the worker |
| Pending writes | Pending commands (`status == "pending"`, latency-compensated) drive the "syncing" indicators for offline commands |
| Ordering a store | Marking a store ordered and Undo are transactions (M23): the order re-reads the draft and takes only the lines still on it (core `orderableLines`), so two members pressing at once can't put the same lines on two ordered lists; Undo leaves a list already undone or received alone |

---

## 12. Frontend

### Routes

```
/                → redirect: /plan if the current period has items, else /recipes (M23: from what this device last saw,
                   remembered by the shared plan model in localStorage `sf.landing`; a first visit asks for ≤ 1.5 s)
/plan (?period=next, M26)  /recipes  /recipes/new  /recipes/trash  /recipes/:id  /recipes/:id/edit  /recipes/:id/cook
/meals  /meals/:id  /meals/:id/cook  /supply  /supply/:id  /grocery (?period=next)  /history       (/meals/:id renders signed out too)
/plan/:itemId/cook  (cook a planned meal)   /review/:eventId  (the review flow for a cook event)       (M3)
/settings  (M20: search + grouped sections)
/settings/{household,members,brands,stores,sides,tools,preferences,nutrition,weights,gemini,account,theme,data}
/welcome/household  (first run: join by invite or create; signed in: create another household, M4)
/drop            (upload .cook files, see import results)
/ingredients     (M8: the catalogue; opens on the review list while anything needs review, ?view=review|all)
/ingredients/:id (the ingredient editor; for one that needs review a "Merge into…" panel, for a merged one a notice)
/not-invited     (signed in with an address that isn't on the allowlist)
```

`/settings/household` holds period length, Restart period (R3.1), budget, timezone, and planned meal types (M30: no default servings). `/settings/members` holds the member list, invite by name or email (which writes the allowlist), remove, and leave.

**Settings page (M20, R11.16–R11.19):** `apps/web/src/routes/_app/settings/index.tsx` keeps one `SETTINGS_GROUPS` table: five groups (Household; Food & planning; Shopping; Recipes & ingredients; You & data), each section with `to`, `label`, `sub` (the one-line description) and `keywords` (card titles, fields and words people search for). The groups render as `<section>`s with a `kicker` `<h2>` inside one `<nav aria-label="Settings sections">`, in a CSS grid that puts them side by side from `lg` (`repeat(auto-fill,minmax(20rem,1fr))`) and stacks them on phones. The search box (`role="search"`, "Search settings") filters client-side: a section matches when every word of the query (lower-cased, accents stripped) is a substring of its label, description and keywords; empty groups are hidden, nothing left shows "No settings match", Enter navigates to the first match. `/settings/account` holds the Account card (signed in as, Sign out) and an Invites card (`<InviteList>` or "No open invites."). The shell's `<InviteBanner>` shows on every page while an invite is open, Settings included, except `/settings/account` (which has the card). `/settings/nutrition` holds the tracking switch and the protein and fibre goal cards; `/settings/preferences` keeps likes, dislikes and diets. `<ChatgptInstructions>` (`apps/web/src/components/grocery/ChatgptInstructions.tsx`) is the "Instructions for ChatGPT" box, saved on blur by `saveChatgptInstructions()` to `settings.chatgptInstructions`; the Grocery page's PC Express footer and Settings → Stores' ChatGPT card both render it from the live household doc, so they stay in sync.

`/recipes/:id` and `/meals/:id` also render for signed-out visitors (share links). These pages show only the global recipe content, without supply badges, notes, or stats.

### Key components

- **`<CollectionView>`**: shared search, filter, and sort for Recipes, Meals, Plan, and History, with a **Suggested** sort. Filter state lives in the URL. On Recipes and Meals the cards sit in `<SettlingGrid>` with `useSettling()` (M7): while a score sort (Suggested, Expiring first) waits for its first scores (`ranked === null`, given up after 4 s), and for at least 150 ms whenever the order of the cards changes (sort, filters, new scores; not while typing a search), the grid shows same-size skeleton cards with no text and `aria-busy`, so a tap never lands on a card that is moving. Focus on a card moves to the list while busy and back to that card after. M32 (R4.43): on Recipes, `<RecipeBrowser>` splits the collection's result with core `splitInPlan()` against `recipeIdsInPlan()` of the current period's plan items and the upcoming period's (`usePlanItems(hid, upcoming.id)`): the planned ones leave the "Recipes" grid for a second grid, "Already in plan" (an `h2` section at the bottom), each in the sort's order. The count line still counts both.
- **Recipe page actions** (M7, revised 2026-10-12): the header row holds ☆ Save, + Plan and Cook →; the text links at the bottom of the page hold Copy link · Version history · Edit · Delete (signed-out visitors see Copy link only). The footer line above them reads `V{version} · EDITED BY … · date` (no "Shared library" label). There is no `.cook` download (R4.22 withdrawn).
- **Recipe page layout** (2026-10-12): meta tiles (Total / Active / Cook / Protein), the household stats row only when the household has cooked it (R4.5), tools (a red alert for missing tools, a note when the household has none configured, nothing when everything is on hand), then the servings control directly above the ingredients (R4.13), prep, steps, notes, household notes, the household suggestion score (M30, R6.37: `<SuggestionScore>`), footer.
- **Recipe durations** show as `45m`, `1h 20m`, `2h` everywhere a recipe's time appears (recipe page tiles, cards, plan items, Create meal, meals, cooking order, duplicate review), formatted by `formatMinutes()` in `packages/core/src/timers.ts`. In uppercase meta lines the duration stays lower case. Step timers keep their own labels (`10 MIN`, "Start 10 min timer").
- **`<CreateMealSheet>`**: the Plan page's primary action (R5.7). Tabs *Recipes* (multi-select `<CollectionView>`, Suggested sort first, selected recipes pinned at the top with per-recipe multiplier), *Saved meals*, and *Eating out* (M9, R6.23: meal type + optional note, `addEatingOut()` → `buildEatingOut()`); then meal type, servings, sides (M6, `<SidePicker>`), optional name + "Save as meal" (R5.8); Add to plan.
- **`<SidePicker>`** (M6, R5.9): a combobox over the household's effective sides (`useSides()`: `ingredient.side` ∪ `settings.sides`, ranked by `searchIngredients`), options show the portion per person in metric (`formatPortion`: "150 g", "1 (55 g)"), picked sides are chips with "Remove X" buttons and the meal total (× servings). Used by Create meal, the plan item sheet, and the saved meal page. Picking snapshots the current portion onto the meal.
- **Settings → Sides** (M6, R11.14): the effective side list (name, portion, Shipped / Changed / Household badge) with Change (grams, or pieces for ingredients with a unit weight), Reset for a changed shipped side, Remove for a household-flagged one; "Flag an ingredient" uses `<IngredientPicker>` (its create-new path covers new ingredients) then a portion. Free-use ingredients are refused with an explanation. Writes `settings.sides` whole.
- **`<BudgetMeter>`**: sticky on the Plan page (a compact bar on phones, a card in the desktop's right column); turns red below zero; shows "n prices unknown".
- **`<RecipeThumb>` / `<MealThumb>`** (M10, R4.29): the Suggested card's 4 rem framed image (`RecipeImage` at `sizes="4rem"`, so the 480 px WebP; cuisine stripes without a photo), decorative (`aria-hidden`; the row's text names the recipe), next to every recipe name in a row. `MealThumb` shows a meal's first recipe with "+N". Rows get the base path from the index summary's `thumb` or a stored recipe's `imagePaths[0]` (`thumbOf`); pending reviews read the recipe index for it.
- **`<SupplyBadge>`**: the "have / need" chip next to recipe ingredients. As built (M3): "have 250 g", "have 250 g ⚠" (not enough at the shown servings), "none", or "staple"; unexpired supply only. Recipe cards show **Can make** when projected supply covers every tracked ingredient and ALMOST at ≥ 85 % of the tracked grams ("Use what's left", R4.4, uses the same threshold).
- **`<MoveToNextPeriod>`** (M31, R3.5, R7.21): a secondary **Move to next period** button under the Plan page's list (current view, when something would move) and beside Regenerate on the Grocery page (current view); a `<ConfirmDialog>` with the counts and the next period's dates ("Move 2 meals", "Move 13 lines and 2 meals"), then a success banner with Undo. Disabled offline.
- **`<PeriodSwitch>`** (M26, R3.2, R7.18): **This period · Next period** under the Plan page's header and the Grocery page's title, two toggle buttons (`aria-pressed`, at least 44 px) in a `group` named "Period", each with its dates; the chosen one in the accent (the Create meal sheet's segmented tabs; the prototype has no next period). The choice is the `period=next` search parameter.
- **`<CoverageStrip>`**: the period coverage view (R6.2). One row per meal type, one cell per day, filled left to right from plan items' `coverage`. Cooked or eaten cells are filled with the accent (`bg-acc`), eating-out cells (M9) hatched, planned cells are white outlined squares (`bg-base`, `border-line`), and overflow shows as "+n". Cells aren't interactive. M29: the cells are unchanged; a recipe cooked from its page now marks its plan item cooked (§7), which is what turns the cell.
- **`<ExpiryBadge>`**: on planned meals (R6.7).
- **`<ProteinSummary>`**: average protein per serving vs. goal for each meal type, on the Plan page. M7: at the bottom, directly above the optimiser card, in the optimiser's column at every width (phone: after Suggested; lg: right column under Suggested; xl: middle column).
- **Plan page header and Suggested** (M7, owner review): the header holds the period kicker, the title and **+ Create meal** only (no Grocery list button; the Grocery tab remains). `<CoverageStrip>` has no "not a schedule · cook in any order" hint. Under the Suggested rows a small **See more →** link (accessible name "See more suggested recipes") opens `/recipes?sort=suggested`.
- **`<OptimiserSheet>`**: n / $x inputs, Next / Back / Accept.
- **`<MealCookView>`**: the plan item's recipes with their durations; the user picks the order and checks recipes off. When all are checked, it opens the review. One-recipe meals skip the ordering step.
- **`<StepMode>`**: full-screen, swipe between steps, inline amounts, Screen Wake Lock API, inline timers (§12 Cooking timers). Adapts to orientation and size (§12 Cooking layouts). M9: the step text is its own scroll area (`min-h-0 flex-1 overflow-y-auto`, focusable) inside the card; ingredients (capped at a third of the card, scrolling), timers and the Back / Next row are `flex-none`, so a long step never pushes or covers them.
- **Cook phase history** (M9, R4.12): the cook routes take `?mode=mise|steps`; moving forward (order → mise en place → step mode) pushes an entry, the back button pops it and the phase follows the URL; finishing a recipe of a meal pops back to the order list (`history.go(-n)`), so Back from there leaves the cook view. A plan item that's no longer planned (Back from the review) shows "This meal is already cooked" instead of a new cook session.
- **`<MiseEnPlace>`**: the prep checklist shown before step mode. M28: the last cook's note (`<LastTimeNotes>`, R4.38)
  and the meal's swaps from Supply (`MiseSwap`: the text, a tip, **Use it** / **Undo**, R4.40) above the prep list.
  M29: a **Back** button at the top left (the recipe page's back chip, 44 px; R4.41) goes to `/recipes/:id` in a
  one-recipe session and pops back to the order list in a meal (R4.12's history). Each prep task renders with
  `renderPrepTask()` (core `prepTask.ts`, R4.42): editor tasks with `{{ing:…}}` placeholders like steps; imported plain
  tasks get the recipe's ingredient names found in the wording (the display text, without preparation words, singular
  too; longest first; whole words), a quantity written in front ("5", "0.25 cup", "1 1/2 cups") and a count noun after
  ("garlic cloves") becoming the badge, scaled by the session's factor and formatted by `amountText` (R8.13); a name
  with nothing in front gets the line's amount. The badges are step mode's inline amount chips. The cook header's
  kicker says **Planned** (**Planned dinner** from `sm`) for any plan item session (R9.7).
- **`<CreateMealSheet>` period choice** (M29, R3.2): opened outside `/plan` (recipe page **+ Plan**, a saved meal,
  Suggested elsewhere), the sheet shows `<PeriodSwitch>` at the top of both steps, `current` first; its choice is the
  sheet's `view` state, which picks `useViewModel(view)` (the M26 next-period model: its `periodId`, budget and
  projected Supply), so Next adds to the next period exactly as the Plan page's Next view does. On `/plan` the
  request's `period` (the page's switch) decides and no control shows. Hidden until the current period has loaded.
- **Cook notes** (M28, R4.38, R4.39, R9.6): `useCookNotes(hid, recipeIds)` (`data/cookNotes.ts`) is the one bounded
  query (§4.2 "Cook notes"); `recipeNotes` / `latestStepNotes` (core `cookNotes.ts`) pick what shows. `<LastTimeNotes>`:
  a dashed card "Last time (12 Oct, Aaron): …" (`noteWhen`: the date in the household's zone, the cook's first name)
  with **Show earlier (n)** for up to four more; on mise en place and the recipe page under the stats row. Step mode:
  a **Note** / **Edit note** chip next to the step badge opens a sheet (one 200-character field, Save note, Remove);
  the note shows under the step text in a dashed box. `CookSession` keeps the edits in its session progress and sends
  `stepNotesToSend(shown, edits)` per recipe with Done cooking, so notes carry forward until removed. The review's step
  3 shows the previous note (this event excluded) with **Keep this note**.
- **`<HandsFreeToggle>`** (M11, R4.31): in the cook header on mise en place and step mode (not on a meal's order list) and on the review; see "Hands-free mode" below.
- **`<ReviewSheet>`**: per-user 1–10 rating for each recipe, and for the meal when it has a `savedMealId` (otherwise a "Save this meal?" prompt for multi-recipe meals, R5.8) → used amounts (pre-filled with what `finishCooking` already deducted) → leftovers ▲/▼. Submits a `submitReview` command whose corrections are the differences. It can be completed later from **Pending reviews** on the Plan page. As built (M3): a full-screen phase at `/review/:eventId` (as the prototype's cook "review" phase) with three tabs; ratings default to none (a rating is only sent when picked); an optional note goes on the cook event and shows in History; once someone has confirmed the amounts, later visitors see only "Rate it".
- **`<SupplyAdjust>`**: typed amount, ±5 / ±25 buttons, Apply. M32 (R8.8): the box and unit buttons are `<AmountEntry>` (`components/supply/AmountEntry.tsx`), the same component Add to supply uses, with the same `ENTRY_UNITS` (`format.ts`); the unit Supply shows the item in comes first; a "= …" line in Supply's unit when typed in a unit that isn't metric; Apply under the quick adjustments.
- **`<UsedInPlan>`** (M33, R8.20, R7.22; `components/plan/UsedInPlan.tsx`): the planned meals that use an ingredient, as rows of recipe link, slot and servings, and amount. The rows come from `usePlanUses(scope)` (`data/planUses.ts`), which runs core `usesFor(inputs, ctx)` (`grocery/builder.ts`: one entry per recipe on a planned, uncooked item and one per side; unlike `needsFor` it keeps free-use, optional and amount-less lines) over the shared plan models and names them from the plan's recipe documents; no new listener for the current period, and the next period's model is only wanted while the list is on screen. `<SupplyDetail>` puts it first with scope `both` (next-period rows carry a **Next period** badge), amounts through `amountText`. On Grocery, `<StoreCard>` makes a line's text a button (`aria-expanded`, 44 px) when the line has an `ingredientId`, and renders it in a dashed panel under the line with the viewed period's scope, amounts through `formatCanonical`; one open line per card.
- **Supply search** (M9, R8.17): a search box above the location tabs (`?q=`, URL replaced 200 ms after typing) filters rows by label, ingredient name and aliases (case and accent insensitive), and leftovers by label, combined with the location and chip filters; "No Supply matches “x”" with Clear search.
- **`<ExpiredLotPrompt>`**: shown on Supply and Plan for each expired lot, with **Still good · +3 days** (`extendExpiry`), **Set the real date** (M31, R8.19: a calendar from the day it was bought, or frozen, with a line saying the shelf life it sets for this purchase, the others in Supply and the next ones; `learnExpiry`) and **Used / threw out** (`discard`) (R8.15).
- **Number boxes** (M31, R12.3): every box that takes a number keeps the text typed (no `type="number"` clamping), so the number can always be deleted; `numberOrZero()` (`lib/utils.ts`) reads a blank box as 0 (Supply's correction then sets 0; boxes where 0 adds nothing, such as Grocery's Quantity or Add to supply's amount, disable their button). Boxes where blank means "unknown" (an ingredient's shelf life, density, nutrients; a receipt's paid price) keep that meaning.
- **`<TrashList>`**: `/recipes/trash`, trashed recipes with days remaining and a Restore button (R4.26).
- **`<LeaveHouseholdDialog>`**: the leave confirmation, with the extra "this deletes the household and all its data" warning when the user is the last member (R2.13).
- **`<LedgerList>`**: paginated transaction history.
- **`<IngredientPicker>`**: typeahead with allowed-measurement selector. M8: matches spelling variants
  (`variantKey`), never offers merged ingredients, and takes `allowCreate={false}` and `exclude` for Merge into….
- **Ingredients page** (M15, R4.27, R4.35, R4.36): search and the list (an ingredient opens its editor; "incomplete"
  when conversions or protein are missing); **Names to decide** (`<WaitingNames>`: the names, Check with Gemini for
  the owner, Copy for Claude, Paste Claude's answer with its plan and Apply); the owner's **Gemini API key**
  (`<ApiKeyCard>`, shared with the PC Express key). Reached from Settings and the phone's More sheet. M8's review cards,
  `<MergeSheet>`, the Recipes review banner, counts and the notification's review link were removed in M15; the merged
  notice on a merged ingredient's page stays.
- **Settings → Gemini** (M16, R11.15, R4.36): what Gemini does and whether it's set up for everyone; the owner's
  `<ApiKeyCard>` for the Gemini key (moved off the Ingredients page, which now links here when Gemini is off).
- **`<AddWithGemini>`** (M16, R4.37): in the Add recipe sheet, above Manual entry and Drop a .cook file: a link field,
  **Upload photos of a recipe** (`accept="image/*" multiple`) and **Take photos of a recipe** (`capture="environment"`);
  chosen photos wait as numbered thumbnails (each with a remove ×) with **Add a photo** / **Take a photo** for more pages
  (up to 6) and the optional Recipe text box; a status line while Gemini works, the error in a dashed alert, then the new recipe opens.
- **`<ReceiveSheet>`** (M3, R7.8–R7.9; M25 R7.15–R7.17): the confirm groceries sheet (prototype "conf"): pack steppers, Got it / Didn't come, Got something else instead, the freeze prompt; since M25 a **From a receipt** step (upload, camera, pasted email text) that prefills it, with "from receipt" marks, Paid $ fields and a **Not on the list** section (§8 "From a receipt").
- **`<FromPcx>`** (R6.29): the "From PC Express" tag on store and product search results, the current store, a brand's
  linked product and live price; the budget meter says "N live from PC Express".
- **`<NotificationBanners>`**: the app-wide notification system. Banners stack at the bottom of every page, above the bottom tab bar on phones. Fed by a live listener on `users/{uid}/notifications` (undismissed) plus local, client-only messages. Success and info banners auto-dismiss after ~6 s on the device showing them only (M23, `components/notificationsSeen.ts`): this device remembers it showed them (localStorage, 30 days) and the person's other devices still show them; `dismissedAt` is written only by an explicit dismiss (×, Dismiss all, the banner's link or action), or by whichever device sees a success or info notification more than a day old. Errors stay until dismissed. Each can link to the related page. At most three show at once, with a "+N more · Dismiss all" row for the rest (a bulk drop reports one per file). The stack is always mounted as an `aria-live` region above sheets, so banners stay visible and announced while a sheet is open.
- **`<PcxProductSearch>`** / **`<PcxStorePicker>`**: PC Express search on the brand mapping and stores pages.
- **`<DataTransfer>`**: Settings → Data, with the Download and Import household data buttons (§13).

### Responsive layout

Mobile-first CSS (Tailwind) with min-width breakpoints. Layouts add panes and columns as space grows instead of stretching:

| Breakpoint | Width | Layout |
|---|---|---|
| base | < 640 px | One column, bottom tab bar, sheets for detail views |
| `md` | ≥ 768 px | Two panes on list pages (list + detail); tab bar becomes a collapsible side rail |
| `lg` | ≥ 1024 px | Persistent side navigation; Plan page in 2 columns |
| `xl` | ≥ 1440 px | 1080p desktops: Plan page in 3 columns (plan · suggestions/protein/optimiser · budget/expiry); recipe detail shows ingredients and steps side by side |
| `3xl` (custom) | ≥ 2200 px CSS width | 4K at low OS scaling: root font size steps up, grids gain columns, max content width keeps line lengths readable |

Techniques:

- **Fluid type and spacing:** the root font size uses `clamp()` (e.g. `clamp(16px, 0.45vw + 12px, 22px)`) so rem-based text, spacing, and border widths scale smoothly between breakpoints. Brutalist borders and shadows are in rem, so they stay proportional on 4K.
- **Form controls are never under 16px on touch devices.** iOS Safari zooms the page when a focused `input`, `select`, or `textarea` has smaller text and does not zoom back out when the keyboard closes. A `(pointer: coarse)` base rule sets them to `max(1rem, 16px)`, and components whose utilities would override it carry `pointer-coarse:text-[1rem]`. Desktop keeps the prototype's 15px controls, so only touch-device screenshot baselines changed (as built 2026-10-11).
- **Readable measure:** text blocks are capped at ~70ch. Extra space goes to more columns or panes, never to longer lines.
- **Auto-filling grids:** recipe and meal cards use `grid-template-columns: repeat(auto-fill, minmax(18rem, 1fr))`, so 4K gets more cards per row without hand-tuned breakpoints.
- **Container queries** (`@container`) for components like `<RecipeCard>` and `<BudgetMeter>`, so they adapt to the pane they're in rather than the whole window.
- **Sharp images:** recipe images are stored in several sizes (e.g. 480 / 960 / 1920 px WebP) and served with `srcset`/`sizes`, so 4K and high-DPI screens get crisp images and phones don't download large ones. Icons are SVG (lucide).
- **Step mode** sizes its text with viewport units (`clamp(1.5rem, 3vw, 4rem)`) so it reads well on a phone, a mounted tablet, or a TV.
- **Testing:** covered by `responsive.spec.ts` and `visual.spec.ts` (§14.1) at phone, 1080p, and 4K (1× and 2× device scale factor).

### Cooking layouts

| Context | Layout |
|---|---|
| Phone, portrait | One step at a time, its ingredients and timers below it |
| Phone, landscape | Step on the left; that step's ingredients and timers on the right |
| Tablet, portrait | Current step large, with a preview of the next step and the full ingredient list below |
| Tablet / desktop, landscape | Three panes: ingredient checklist · current step (large) · timers and next step |

Swiping, tapping the screen edges, and arrow keys all change step. Layouts are chosen by orientation and container size, so a tablet propped up in the kitchen gets the multi-pane view.


**More-text arrow (M10, R4.10):** the step text's scroll area (`StepScroll` in `StepMode.tsx`) measures `scrollHeight − clientHeight − scrollTop` on scroll and through a `ResizeObserver`; while more than 4 px remain it shows a chevron on a fade of the card colour pinned to the bottom edge (`data-testid="step-more"`, `aria-hidden`: the region itself is focusable and labelled "Step text"). Tapping the chevron scrolls 80 % of the area. Each new step starts scrolled to the top.
### Cooking timers

Timers must keep running and **alert even when the phone is locked** or the app is in the background.

- **In the foreground:** timers count down in the page, using wall-clock end times so they stay right after the tab is suspended. An alarm sound and vibration play when one ends.
- **Locked or backgrounded:** starting a timer calls `scheduleTimer({ endsAt, label })`. That callable creates a **Cloud Tasks** task scheduled for `endsAt`. When it fires, a task handler sends a **web push via Firebase Cloud Messaging** to all of the user's registered devices (`users/{uid}/devices`). The service worker shows a notification ("Salmon: roast done") with an action that opens the recipe at that step.
- Pausing or cancelling a timer deletes the task. Adjusting it reschedules the task.
- **Permissions:** notification permission is requested the first time a timer is started. On iOS, web push only works for the app **installed to the home screen** (iOS 16.4+), so the first timer on iOS Safari prompts the user to install the app.
- **Offline:** if the device is offline when a timer starts, the push can't be scheduled. The timer still runs in the page, and a banner warns that it won't alert while the phone is locked.

As built (M3): `packages/core/timers.ts` holds the timer state (wall-clock end, pause keeps what's left); the page keeps
its timers in sessionStorage per cook session. Step mode shows the current step's timer and, under it, the other steps'
running or finished timers ("Other timers", DONE with a **Dismiss** chip; dismissing only clears the timer, the step stays).
Timer buttons sit above the invisible edge strips (`z-20`, like the Note button): in the wide and phone-landscape layouts
the timers are at the right edge, under the Next step strip, which otherwise took the tap (owner bug, Nov 2026). The alarm is synthesised with Web Audio (three square-wave beeps) plus
`navigator.vibrate`, so there's no audio file to cache. `functions/src/timers.ts`: callables `scheduleTimer` and
`cancelTimer` and the task function `timers` (`onTaskDispatched`; its deploy creates the Cloud Tasks queue `timers`
in us-east1). Scheduling writes `users/{uid}/timers/{timerId}` with the task name `t-<uid>-<timerId>-<endsAt>`
(names of deleted tasks can't be reused for a while, so a reschedule gets a new one) and deletes the previous task;
the handler sends only if the record still holds its task name, then deletes the record. The push is a data-only FCM
web push (`{ kind, title, body, link, timerId }`, Urgency high, TTL 10 min); `apps/web/public/push-sw.js`, imported by
the Workbox worker, shows it with an "Open" action that focuses or opens the app at `<cook page>?recipe=<id>&step=<n>`.
Dead tokens are pruned. Since M22 both callables require an allowlisted caller (§10 "Callables"; a verified token
alone isn't enough) and `scheduleTimer` is limited to 60 calls per person per hour (`timerRate/{uid}`, the PC Express
rate-limit helper); a refused call leaves the timer running in the page, as offline does. Queue and push sit behind two small adapters; under the Functions emulator a stub queue
records tasks in `_stubTasks/{taskName}` (`scheduled` → `deleted`) and a stub pusher records payloads in
`_stubPushes` (never sent). Unit tests drive the handler directly with an in-memory queue. Device registration happens
on the first timer (permission, then `getToken` with the VAPID key on the app's service worker).

### Hands-free mode (M11, M12, M13, R4.31–R4.34)

A voice assistant for the cooking views, all on the device. Four parts with separate lifecycles, so speech can be
interrupted at once whatever inference is doing:

- **State and lifecycle** (`apps/web/src/voice/handsFree.ts`, main bundle, ~2 kB): the on/off choice (in memory for the
  page session; M11's `localStorage sf.handsFree` is no longer read and is removed on load), the state the toggle shows
  (off / loading / listening / speaking / muted / error), the open
  page's **voice script** (`useVoiceScript({ id, intro, ingredients, steps, next, previous })`) and the commands. The
  engine runs only while the setting is on **and** a page showing `<HandsFreeToggle>` is mounted (mise en place, step
  mode, the review); unmounting waits 800 ms, so moving from the cook view to the review keeps the microphone open.
  Everything else is a dynamic `import()` the first time hands-free starts.
- **Starts only from a tap** (M12): `handsFree.setEnabled(true)` runs synchronously in the toggle's click and is the only
  way the engine starts; a fresh page load shows the toggle off. Within the page session the choice carries across
  cooking pages (the engine restarts when the next cooking page mounts; the tap already unlocked speech).
- **Safari unlock** (M12): in that click, before anything is awaited, `setEnabled` speaks a single-space utterance (kept
  referenced in a module variable until it ends) and calls `speechSynthesis.resume()` if it's paused. Safari only lets a
  page speak once `speak()` has been called inside a gesture; the first real read comes after the lazy imports.
- **Crash-loop guard** (M12): `localStorage sf.handsFree.starting = "1"` while the engine starts (set in `start()`,
  removed once the microphone and model are ready, on a stop or failure, and on `pagehide`). A page that loads with it
  set treats the last start as a crash (an iPhone killed the page loading the model): it removes the flag, shows the
  toggle's error look and the banner "Hands-free couldn't start on this device, so it's off.", and starts nothing.
- **Speaker** (`voice/speaker.ts`): `SpeechSynthesisUtterance`, `lang = "en-CA"`, one utterance per sentence. The
  voice is picked by `pickVoice()` once per voice-list change (never per utterance: espeak-ng on Linux lists ~15,000
  voices, ~950 English, variants named "English (America)+f3", none marked default): English voices only, ranked en-CA
  first, then a name without "+", then not espeak-ng (pico, Samantha, Serena…), then `localService`, then list order;
  none means `lang` alone. `voiceschanged` is listened to for the engine's lifetime (Linux Chromium fires it first
  with 0 voices, then with the real list ~2 s later): the first read waits at most 1 s for a non-empty list and then
  goes with `lang` alone, later batches use the re-picked voice, and a first read queued before the list arrived that
  never started is retried once with the voice when the watchdog fires. Headless Chromium never initialises TTS
  (`getVoices()` is always empty), so the e2e tests stub `speechSynthesis` with a voice and `onstart`. texts made speakable by core
  `speakable()` ("600 g" → "600 grams", "430°F" → "430 degrees Fahrenheit", "1½" → "1 and a half"). `say()` replaces
  whatever is being read. It remembers what it said for 8 s after each sentence (the echo filter); since M13 every entry
  also expires by an estimate of its reading time (core `speechDurationMs()`: 1 s + 90 ms a character, at most 30 s,
  counted from the batch start plus the sentences before it, refreshed by `onstart`), so an `onend` that never fires
  can't keep the app's words in the filter for good, and a cancel cuts every entry to 8 s from then. Browser rules (M12):
  `speechSynthesis.cancel()` only when one of its own utterances is still queued, and after a cancel the next batch is
  spoken a macrotask later (Chrome drops a `speak()` in the same task as a `cancel()`); every utterance stays in an
  array until `onend`/`onerror` (Chrome can garbage-collect it otherwise and `onend` never fires); the first read waits
  once for `voiceschanged` (at most 1 s); a 4 s watchdog on the first sentence of each batch, cleared by `onstart`,
  `onend` or `onerror`. `e.error` `interrupted` / `canceled` is a normal end; `not-allowed`, `synthesis-unavailable`,
  `synthesis-failed`, `audio-busy`, `language-unavailable`, `voice-unavailable`, or the watchdog (with no voices, or
  after the one retry; a first sentence that ends without starting while there are no voices is left to the
  watchdog) mean **speech unavailable** (reported once until hands-free is
  switched off and on). No `speechSynthesis` at all is the same state.
- **Microphone** (`voice/mic.ts`, main thread): `getUserMedia({ audio: { echoCancellation, noiseSuppression,
  autoGainControl } })` → an AudioWorklet (inline blob module; ScriptProcessor where there is none) at the device rate
  → core `downsample()` to 16 kHz mono → core `SpeechSegmenter`: an energy voice-activity detector whose threshold is
  3.5× the quietest 30 ms frame of the last 3 s (at least 0.01 RMS), 300 ms of pre-roll, a segment ends after
  **`SILENCE_MS` = 0.7 s of silence** (M13; 1.5 s in M11) or at `MAX_SEGMENT_MS` = 10 s, less than `MIN_SPEECH_MS` =
  200 ms of voice is dropped (250 ms was planned; a real "stop" can be shorter), and the segment is trimmed to the speech plus 150 ms each side before it goes to the
  worker (`pushSegments()` also returns its length, voiced time, level and the silence actually waited, for the
  diagnostics). `stop()` ends every track and closes the AudioContext, so the browser's recording indicator goes away.
- **Microphone recovery** (M13, `mic.ts`): on iOS, playing `speechSynthesis` changes the audio session; WebKit mutes the
  capture track (`track.muted`, a `mute` event) and/or moves the AudioContext to `interrupted`/`suspended`. M12
  resumed the context once, so after the first read the segmenter heard silence (the owner's "next" did nothing until
  speech was unavailable). Now: the context is resumed on every `statechange` away from `running` and on any tap or
  key; track `mute`/`unmute`/`ended` are watched; the engine tells the input when reading starts and ends
  (`VoiceInput.speaking(on)`, also after every cancel), and after a read the mic is nudged: `resume()`, then if the
  track is still muted or the context isn't running 500 ms later, the microphone is **re-acquired** (old track stopped,
  a new `getUserMedia` connected to the same worklet; a context that still won't run is rebuilt with a new worklet)
  without touching the toggle. A track muted while the app is silent gets 1 s, then the same. An `ended` track gets one
  re-acquire; ending again within 3 s (or a failing `getUserMedia`) switches hands-free off with "The microphone
  stopped". **iOS rule** (`isIOS()`: iPhone/iPad/iPod UA, or a Mac UA with touch points): frames are ignored while the
  app speaks (the track is kept, the segmenter reset) and the mic is re-acquired right after each batch, so a command
  said over the voice may not be heard there; elsewhere the mic listens over the voice. The owner can override it from
  the diagnostics (`localStorage sf.handsFree.talkOver` "1" always listen / "0" never; read at each start).
- **Recogniser** (`voice/stt.worker.ts` + `voice/input.ts`): a module Web Worker running Transformers.js
  `pipeline("automatic-speech-recognition", "onnx-community/moonshine-base-ONNX")` (M13; `whisper-tiny.en` in
  M11–M12, see "Model choice" below), WebGPU (fp32 encoder, q4 decoder) when an adapter is available, else WASM (q8, one thread: no COOP/COEP headers, so no SharedArrayBuffer). The page decides
  whether the worker may try WebGPU (`{ type: "load", gpu }`, M12): never on WebKit (`navigator.vendor` "Apple…" or an
  iPhone/iPad UA: Safari 26 exposes `navigator.gpu`, and the GPU path took the page down on an iPhone), and never once
  this device's `requestAdapter()` returned null (the worker posts `no-gpu`, the page stores `localStorage
  sf.handsFree.gpu = "0"`, so "No available adapters" is logged once per device). A worker `error` / `messageerror`
  event fails the start, or, after the model is ready, switches hands-free off with a banner; a `pipeline()` that throws
  posts `error`. It receives
  Float32 PCM (transferred) and returns text; up to 3 segments queue, oldest dropped. **Decoding** (M13,
  `decodeOptions()`): greedy (`num_beams: 1`, `do_sample: false`), no timestamps, no chunking (one window), and
  `max_new_tokens` = 5 a second of audio, at least 16, at most 64 (a command costs a handful of decoder steps, a long
  sentence still reaches its last keyword). Right after the model loads, one **warm-up** pass on a second of silence,
  so the first real command isn't the slow one; `ready` reports `loadMs` and `warmMs`, `text` reports the inference
  `ms`. The worker survives a toggle off
  (switching back on is instant) and is terminated when no cooking page is open. Model files load from the Hugging Face
  Hub and ONNX Runtime's WASM from jsDelivr; the library caches both in the Cache API (`transformers-cache`), so later
  starts need no download (measured: first start 10.8 s in headless Chromium on this machine, 3.3 s from cache). The
  library's copy of the WASM can fail to store (`Cache.put() encountered a network error`, seen on the owner's
  Chromium), so the service worker also keeps `cdn.jsdelivr.net/npm/onnxruntime-web@<version>/dist/*` (Workbox
  `CacheFirst`, cache `hands-free-runtime`, 6 entries, 1 year; M12). The model files are left to `transformers-cache`.

**Commands** (core `parseVoiceCommand()`): lower-case words with punctuation and Whisper's bracketed tags removed;
keywords `next`, `previous|back|before`, `ingredients`, `steps|instructions`, `stop`, `mute`, "shut up", `unmute`
("un-mute", "un mute" joined); scanning from the end, the last keyword wins. "step" and "ingredient" (singular) aren't
keywords, so "next step" means next. Before parsing, `stripEcho()` drops the app's own words when a transcript of three
or more words is at least 60 % words it said in the last 8 s (so a step reading "Next, add…" through the speakers isn't
a command, while a keyword the user says over it still is); one- and two-word transcripts are taken as heard, and so
is one made only of command words ("Next. Next. Next.", M13).

**Heard look** (M13): from the moment a segment goes to the recogniser until its transcript has been handled (command
applied, or nothing understood), `handsFree` state `heard` is true and the toggle shows a pulsing sound-wave icon
(`data-heard`, screen-reader description "Heard"; the pulse is `motion-safe` only, the icon change is the cue
without motion). It never outlasts 10 s and clears on off. No command text (owner rule).

**Latency** (M13): speech end → `SILENCE_MS` (0.7 s) → segment trimmed and posted → worker inference → command applied
in the same task. Measured on the real microphone path (headless Chromium, fake microphone fed natural-voice command
recordings, WASM, one thread): 0.85–1.0 s from the end of a short command to its transcript (0.72 s silence + 0.13–0.3 s
inference), ~1.5 s for "go back to the previous one, no wait, next please"; M12 needed 1.5 s + ~3 s.

**Model choice** (M13): Whisper pads every input to 30 s, so each command cost a full 30 s encoder pass (~3 s on one
WASM thread here); Moonshine's encoder cost follows the audio length. Benchmark in headless Chromium, WASM q8, one thread,
greedy short decoding, 132 clips (14 command phrases in 3 natural voices and 12 in 2 espeak-ng voices, each clean and with
pink noise), accuracy = the parsed command matches the phrase's:

| Model (q8) | Download | Commands right | p50 / p95 inference |
|---|---|---|---|
| whisper-tiny.en (M11–M12) | ~41 MB | 98/132 (74 %) | 3.0 s / 3.9–5.7 s |
| moonshine-tiny | ~28 MB | 96/132 (73 %) | 0.13–0.23 s / 0.35–0.62 s |
| **moonshine-base** (M13) | ~63 MB | **107/132 (81 %)** | 0.28–0.55 s / 0.77–1.5 s |

Moonshine base is the one that is both clearly faster (≥ 5×) and at least as accurate; tiny is faster still but missed
two more commands than Whisper. The owner had specified Whisper tiny.en: switching back is the `MODEL` constant in
`stt.worker.ts`. All three miss some one-word commands in synthetic voices ("stop" → "Tom", "mute" → "newt"). Cross-origin isolation
(COOP/COEP headers, for multi-threaded WASM) was **rejected**: `Cross-Origin-Embedder-Policy` breaks the Firebase
Auth popup and cross-origin images (Storage photos without CORP headers), so ONNX Runtime stays on one WASM thread.

**Diagnostics** (M13, owner only): `voice/diag.ts` keeps the last 50 events (mic opened / re-acquired / closed,
context state and resumes, track mute / unmute / ended, listening paused / resumed, each segment with length, speech
time, RMS and silence waited, each transcription with text, model ms and total ms since the speech ended, command
applied with ms since the speech ended, echo-filter drops, speech start / end / unavailable, model device, load and
warm-up time) only when the page was opened with `?voicedebug=1` (remembered in `localStorage sf.voiceDebug` until
`?voicedebug=0`). Then `<HandsFreeToggle>` lazily renders `VoiceDiagnostics` (its own chunk, excluded from the
precache): a button next to the toggle opens a sheet with the events, Copy (the log as text with the user agent),
Clear, and the "listen while reading aloud" override above. Without the flag nothing is recorded and nothing renders;
`diag.ts` is only imported by lazy chunks.

**Actions:** next / previous move like the buttons (never past the last step: finishing sends `finishCooking`, so it
stays a tap; in mise en place "next" starts step mode); ingredients / steps re-read (in mise en place: all ingredients /
the prep list); stop cancels speech; mute cancels and stays silent (nothing is read, not even on a new step) while
listening goes on; unmute clears it. **Reading:** switching on reads the page's intro at once (while the model may
still load): mise en place → its prep list; a step → "For step n:", its ingredients ("600 grams chicken thigh"), then
"Step n." and its instructions with ingredient names but no amounts (they were just read). A new script id (entering a
step or mise en place) reads its intro; text changes under the same id (servings, data arriving) don't.

**Errors** (`VoiceError`, a message fit for the user): no `getUserMedia` / AudioContext, the microphone refused or
missing or ended, the model failing to load, the worker crashing, or the last start crashing the page → an error banner
(R12.1), the toggle switches off and shows its error look (a warning icon on red-soft) until the next tap. **Speech
unavailable** (above) is different (M12): a banner "This device can't read aloud right now. Hands-free is still
listening.", the toggle's error look while it stays on, the microphone and commands keep working, and
`console.warn("[hands-free] reading aloud isn't available: <reason>")`. A speech failure never takes the
microphone/model failure path. Nothing in the UI lists the commands (owner's request).

**Test seam:** emulator builds only (`import.meta.env.VITE_USE_EMULATORS`, a build-time constant, so production builds
don't contain it) and only when a test sets `window.__handsFreeFake`: `voice/fake.ts` replaces the microphone and the
recogniser with `window.__handsFree` (`hear(text)`, `mic: "on" | "off"`, `denyMic`); the test stubs `speechSynthesis`
and `SpeechSynthesisUtterance` with `addInitScript` and reads what the app asked to say (the stub fires `onstart` a task
later, counts the unlock utterance apart, and can act as a device with no voices). The speaker's browser rules have unit
tests against a fake `speechSynthesis` that drops a `speak()` in a `cancel()`'s task (`voice/speaker.test.ts`).

### Theming

Colours come from the design prototype's `FLAV` and `ACCENTS` tables (not `@catppuccin/palette`), as CSS variables named as in the prototype (`--base --mantle --pg --desk --ink --sub --acc --onc --line --s0 --scrim`, plus the look tokens `--bw --sh --r --tt --tilt`), mapped onto Tailwind colours (`bg-base`, `text-ink`, `border-line`) and the shadcn token names. Latte with the green accent is the default and, since M9 (owner review 2), Latte is the only flavour: Settings → Theme offers the accent only, `normalizeTheme()` reads any stored frappé / macchiato / mocha as Latte, and the first-paint script ignores a cached non-Latte theme. `FLAV` keeps all four flavours so one could come back. The theme (`{ flavour, accent }`, accent by name) is stored on `users/{uid}.theme`, with a localStorage cache of the computed variables applied by an inline script before first paint. Brutalist styling uses the prototype's Classic look: 3 px borders in `--line`, hard 4 px offset shadows, 6 px radius, all expressed in rem so they scale with the fluid root size. Type (owner's type update, Nov 2026): Unbounded 800 for display titles, the wordmark and grocery store headers (its `@font-face` has `size-adjust: 95%`, so titles render 5% under their class size), Hanken Grotesk for everything else at a 600 base weight, `tabular-nums` wherever digits line up. Both are downloaded from Google Fonts and self-hosted (latin subsets) so the PWA works offline. No monospace and no `text-transform: uppercase`; label strings are written in sentence case.

### Offline

Firestore `persistentLocalCache` (multi-tab) caches data and queues writes. Together with the command pattern, this means finishing a meal, adjusting supply, or ticking groceries works with no signal. Workbox caches the app shell and images for planned recipes.

As built (M3): recipe photos are cached by Workbox (`CacheFirst`, Storage `recipes/` paths) as they're shown, and the
Plan page warms the cache with its planned recipes' photos. Pending commands are projected onto supply
(`packages/core/projection.ts`: addSupply, receiveGroceries, correctSupply, discard, extendExpiry, learnExpiry, freeze, thaw) and
onto plan item status (finishCooking → cooked, markEaten → eaten); the review opens from a pending finishCooking with
the recipe defaults computed on the client. A review that reaches the server before its finishCooking makes the
function apply that one first. The cook view preloads the review route's code so Done cooking works offline even
before the service worker has installed. The Recipes page marks "can make" from a bundled list of the seed's
free-use ingredients (`data/free-use.json`, `pnpm free-use:write`, checked by a unit test) instead of reading every
ingredient; recipe pages read the ingredient docs themselves.

### Updates

The service worker is registered by the app itself (`injectRegister: false`) in `vite-plugin-pwa`'s **prompt** mode:
a new build's worker installs and waits until the page posts `SKIP_WAITING`. (In `autoUpdate` mode the plugin only
adds `skipWaiting`/`clientsClaim` when it injects the registration itself, so with a self-registered worker a new
build sat waiting until every window of the app was closed, which an installed phone app almost never is.) The page
checks for a new worker every hour and whenever the app comes to the foreground (`registration.update()`, online
only). When one is waiting, `pwa/update.ts` applies it at once and the page reloads itself, unless a cooking
session is mounted: then the update is held, a sticky "Solving Food was updated · Reload" banner is shown, and the
update applies by itself when the session ends. Hosting serves `/`, `index.html`, `manifest.webmanifest`,
`push-sw.js` and `sw.js` with `Cache-Control: no-cache`; hashed `assets/` and `fonts/` stay immutable.

---

## 13. Deployment & Operations

- **Environments:** a **single Firebase project, `solvingfood`** (Blaze, budget alert, expected to cost $0), used as production. There is no dev project: the app is used by one family, and local development and every automated test run entirely on the **Emulator Suite**. Project facts and the web config are in `SETUP.md`.
- **CI/CD:** GitHub Actions runs lint, type-check, unit, property, rules, and functions (emulator) tests, the requirement-tag coverage check, and the Playwright suite (§14.1) on every PR. The repo is public, so Actions minutes are unlimited. Merging to `master` deploys to the project. PRs get Hosting preview channels.
- **Monitoring:** Cloud Functions logs and error reporting, the $1 budget alert, and an alert if the weekly maintenance job fails twice in a row. As built (M22): `runScheduledMaintenance` records every run in the function-only `system/maintenance` (`lastRunAt`, `lastStatus`, `lastError`, `consecutiveFailures`); the second failure in a row logs `maintenance failed twice` and posts an error banner to the owner (`OWNER_UID`), and a success resets the count. A log-based metric on that message (and one on Cloud Functions errors) emails the owner: the owner sets these up once, `SETUP.md` "Backups and alerts".
- **Backups (M22):** a weekly Firestore scheduled backup kept 14 days, created once by the owner (`SETUP.md` "Backups and alerts"). It is the one paid item NFR2 accepts (cents a month at this size, §2). Household download (below) stays the per-household copy.
- **Price history (M27, weekly maintenance):** the price refresh also appends each product's price to its brand mappings' `priceHistory` (bounded at 16, so nothing to prune; §8 "Price history and deals").
- **Retention (M22, weekly maintenance):** applied and failed commands older than 30 days (by `appliedAt`; nothing reads them once their banner has shown, and the ledger lives in Supply transactions) and notifications dismissed more than 30 days ago are deleted; stuck commands (pending or running for 2 hours, §6) are failed; uploads unclaimed for 3 days are deleted: `recipe-photos/` (Add with Gemini deletes its photo after the call), `imports/` (a failed import keeps its zip, §13 below) and `recipes/{id}/…` images whose recipe doesn't exist. Cook events, ratings, stats, Supply transactions, received grocery lists and periods are History (§4.2, R10) and are never pruned; drop-import logs go after 30 days and the trash after 30 days, as before.
- **Source maps (M23):** built as `hidden` (no `sourceMappingURL` in the bundles) and left off Hosting by `firebase.json`'s `**/*.map` ignore, so a deploy doesn't upload ~12 MB nobody loads; they stay in `apps/web/dist` for decoding a stack trace by hand.
- **Secrets:** none. PC Express needs only its public web API key, an owner setting (R6.28). The emulators use the PC Express stub (§14.1), never the real site.

### Household data download & import

Besides the weekly scheduled backup of the whole database (M22, above; restoring it is an owner job in the Cloud console), **Settings → Data** has two buttons:

- **Download household data:** the client reads the household's collections (settings, stores, brand mappings, supply with lots and transactions, periods, plan items, grocery lists, cook events, ratings, favourites, notes, cadence). It packages them as `solving-food-<household>-<date>.zip` containing `household.json` (with a schema version) and the recipes and meals the household references, as `.cook` files plus JSON. This runs entirely in the browser and costs only Firestore reads.
- **Import household data:** the user picks an export zip. The client validates it with the shared zod schema and shows a summary (counts, export date). After a confirmation dialog warning that **this replaces the current household's data**, the client uploads the file to `imports/{hid}/` and writes an `importHousehold` command. The function:
  1. Matches each referenced recipe by ID, then by fingerprint. Missing recipes are created from the included `.cook` files.
  2. Writes the imported documents over the household's (same IDs). Supply amounts and transactions are written by the function, so the ledger rules still hold.
  3. Only then deletes the household's documents the import doesn't have (except members). Write-then-delete (M22): a failure part-way never leaves the household empty.
  4. On success deletes the upload; on failure keeps it (the error banner names its path) until the weekly maintenance sweeps `imports/` after 3 days. Posts a success or error notification.
- Members aren't part of an import. The importing household keeps its current members.

**As built (M4):** `packages/core/src/export.ts` holds the format (`household.json` schema `solving-food/household` v1, zod), `gatherExport` (the reads, behind an `ExportReader` the web app backs with the Firestore SDK), `buildExport` / `zipExport` / `readExportZip` (fflate), `exportSummary`, `referencedIds`, `remapExport`, `reconcileSupply`, and `matchRecipe`. Timestamps are `{ "__ts": ms }` in JSON. The zip has `household.json`, `meals.json`, and `recipes/<slug>-<id>.cook`. Household fields exported: period length, budget, currency, timezone, meal types (servings until M30), PC Express store, default store, current period, settings; the importing household keeps its **name, creator, and creation date**. Collections: stores, sourcing rules, brand mappings, favourites, notes, stats, periods, plan items, grocery lists (received ones included), cook events, ratings, cadence, and supply with transactions. Never exported: members, invites, commands, `users/*/devices`, `users/*/timers`.

- **The page** (Settings → Data) shows a read estimate from count queries, downloads with a progress line, and for an import shows the file's summary (household, export date, format version, counts) before the confirm dialog. The upload goes to `imports/{hid}/{uuid}.zip`.
- **The function** (`functions/src/importHousehold.ts`, dispatched by `commands` but outside its transaction; the `commands` function now has 512 MiB and 300 s) claims the command (`pending → running`), accepts only a path in `imports/{thisHousehold}/`, validates the zip with the same schema, resolves recipes (same ID → kept; else an active recipe with the same fingerprint → references remapped, including the IDs of favourites, notes, stats, and ratings that embed the recipe; else recreated from its `.cook` through the drop-folder parser under the original ID, active, without image or duplicate review) and saved meals (recreated under their ID when missing), writes the documents with a BulkWriter over the existing ones (M22: a write that still fails after retries stops the import before anything is deleted), keeps Σ transactions == amount per supply doc (a hand-edited file gets an `import-reconcile` correction), updates the household's fields, then deletes every household document it didn't write, at any depth (old supply transactions too), except members, invites, and the running command (other commands all go), deletes the upload (only on success; a failed import keeps it and names its path in the banner), marks the command applied with a summary, and notifies the importer (success or error banner). The plan's "mark needsReview if fingerprint-matched" was dropped: recipes have no review flag, and a fingerprint match is the same recipe by definition.
- An import's rules-free writes are confined to the importer's own household (they're a member), so the schema checks shapes and IDs but doesn't police field values beyond that.

---

## 14. Testing Strategy

- **Unit (Vitest, `packages/core`):** unit conversion and display formatting (recipe pages one unit system per amount and Fahrenheit only; metric only elsewhere), Cooklang → recipe and recipe → Cooklang round-trip, FEFO ledger math, free-use exclusion, scoring, optimiser (threshold, diversity, exhaustion), coverage counting, grocery rounding, budget math, period rollover, export schema.
- **Property tests (fast-check):** Σ transactions == `canonicalAmount`; FEFO never takes a lot below zero; export → import round-trip keeps the recipe the same.
- **Security rules:** allowlist gate (a non-allowlisted signed-in user can read and create nothing); household isolation; the 3-household limit; creator's member doc in the creation batch; invite/accept by uid and by email; collection-group reads of `members` and `invites` limited to one's own; clients can't write the function-only collections (supply, stats, cookEvents, ratings, cadence), the index, or prices; version bump enforced; recipe hard-delete allowed only for `pendingDuplicateReview`.
- **Functions (emulator):** `mergeIngredient` (dry run, Supply moved with Σ transactions == amount on both rows, recipes and versions repointed, grocery lines joined, keyed docs, aliases learned, idempotent re-run, refusals, the next import resolves to the target); every command handler including `submitReview` corrections, `extendExpiry`, and `importHousehold`; the drop-folder pipeline (good file, bad file, duplicate, image download and resize, non-drop path ignored); index maintenance including trashed recipes leaving and re-entering; weekly maintenance (price refresh against the stub, 30-day trash purge); recipe-purge cleanup across households; empty-household cleanup and counter decrement; timer scheduling and cancellation.
- **E2E (Playwright):** a full suite covering every user-facing requirement in the PRD (§14.1).

### 14.1 End-to-End Suite (Playwright)

**Coverage rule:** every user-facing PRD requirement (R2.x–R12.x, NFR5, NFR6) has at least one Playwright test. Each test is tagged with the requirement IDs it covers (e.g. `test('budget goes negative and turns red', { tag: ['@R6.5'] }, …)`), and a script (`pnpm e2e:coverage`, run locally and in CI since it only reads the spec files) fails if a user-facing requirement has no tagged test.

**Where it runs:** in **GitHub Actions** on every PR and on merge, against the Emulator Suite. The repo is public, so Actions minutes are free. It also runs locally with `pnpm e2e` for development.

#### Environment

- Runs against the **Firebase Emulator Suite** (Auth, Firestore, Storage, Functions) and a production build of the web app (`vite preview`). It never touches real Firebase projects.
- **Sign-in** reads the email-link codes from the Auth emulator's `oobCodes` endpoint, so the real passwordless flow is exercised. A `signedInAs(user)` fixture reuses stored auth state for the tests that aren't about sign-in.
- **Seed data:** global setup loads the ingredient seed and the owner's 28 household recipes (`data/recipes/cooklang`) once per run, **through the real drop folder** (Storage → `dropFolder`), as the uploader `e2e-seed`. The library is global and files run in parallel, so specs never wipe data: they read the seed recipes and create their own (unique titles) for anything they change. Households, meals, supply lots, and prices are seeded per test by fixtures.
- **Time control:** `page.clock` fixes "now" for tests involving expiry, rollover, cadence, and "made 14 times" stats.
- **Function results:** tests wait for the UI to show the result of a command or drop import (`expect.poll` / auto-retrying assertions), never fixed sleeps.
- **PC Express** is never called. The PC Express module is pointed at a local stub server returning canned sign-in, search, store, and price responses, including failure cases.
- **Cloud Tasks and push:** the timer functions use a stub queue in tests. Specs check that tasks are scheduled and cancelled, and trigger the handler directly to check the notification payload.
- **WebKit limits:** Playwright's WebKit build on Linux has no Push API, Notification API, or Screen Wake Lock. Specs that assert on those run on the Chromium projects only; on `phone-ios` and `tablet` they assert the UI around them (the install prompt, the offline banner, the timer countdown).

#### Projects (Playwright `projects` matrix)

| Project | Browser | Viewport / device | Runs |
|---|---|---|---|
| `phone-ios` | WebKit | iPhone 15 (390×844, 3× DPR) | Full suite |
| `phone-android` | Chromium | Pixel 7 (412×915, 2.6× DPR) | Full suite |
| `tablet` | WebKit | iPad (820×1180) | Layout + cooking specs |
| `desktop-1080p` | Chromium | 1920×1080 | Full suite |
| `desktop-firefox` | Firefox | 1920×1080 | Smoke subset (`@smoke`) |
| `desktop-4k` | Chromium | 3840×2160 at 1× and 1920×1080 at 2× DPR | Layout + visual specs |

#### Spec files

| Spec | Covers |
|---|---|
| `auth.spec.ts` | Allowlisted email signs in; non-allowlisted email reaches "not invited" and nothing is created; "paste sign-in link" fallback; display-name setup and directory entry; sign-out (R2.1, R2.12) |
| `households.spec.ts` | Create household with timezone and meal types (no default servings, M30); 3-household limit; invite by name and by email (allowlist + invite); accept/decline; switch active household; remove member; leave; last member sees the deletion warning and the household is gone afterwards (R2.2–R2.5, R2.13, R11.8) |
| `isolation.spec.ts` | User in household A can't see B's supply, plan, history, or ratings, through the UI or direct Firestore reads from the page (R2.8, NFR4) |
| `recipes-browse.spec.ts` | Full-text search; every filter and sort, including Suggested; "can make" marking; "Use what's left"; stats on cards; favourites; meal type first and side recipes (M9) (R4.1–R4.7, R4.28); M32: recipes in this or the next period's plan are in Already in plan at the bottom under Name and Suggested (R4.43) |
| `recipe-detail.spec.ts` | Supply badges next to ingredients; servings scaling; missing-tool warning; protein per serving (R4.8–R4.9, R4.13–R4.14, R6.15); M30: the household suggestion score, its rows adding up to the total, a weight-0 factor named, the link to the weights (R6.37) |
| `cooking.spec.ts` | Mise en place; step mode navigation (swipe, tap, keys); inline amounts; portrait/landscape and tablet layouts; wake lock requested; the back button from step mode to mise en place; a long step scrolls with the buttons uncovered at 360×640 (M9) (R4.10–R4.12, R4.24); M28: last time's note with Show earlier on mise en place and the recipe page (R4.38), a step note saved with Done cooking and shown (and carried) next time (R4.39), the mise en place swap deducted by Done cooking (R4.40); M29: Cook on a planned recipe's page cooks the plan item (strip cell `planned` → `cooked`, off the list), a meal of several from one recipe's page (R9.7, R6.2, R6.1), mise en place Back (R4.41) and prep amounts scaled (R4.42) |
| `timers.spec.ts` | Start, pause, cancel, and adjust timers; foreground alarm; push scheduled and cancelled (task stub); install prompt on iOS; offline warning banner (R4.23) |
| `hands-free.spec.ts` | (M11) The toggle on mise en place, every step and the review (not a meal's order list); on reads the prep list, a new step reads its ingredients then instructions; next / previous / before, last keyword wins, ingredients, instructions, stop, shut up, unmute; off closes the mic and silences at once; leaving the cook view closes the mic; a refused mic switches it off with a banner; axe and a 44 px toggle; (M12) no start on load even with M11's remembered setting, a reload starts off, the crash-loop guard, a device that can't read aloud keeps taking commands; (M13) the heard look appears and clears and the mic is told when reading starts and ends, the diagnostics only with `?voicedebug=1` and Copy (R4.31–R4.34) |
| `recipe-edit.spec.ts` | Manual create and edit with fixed cuisine/protein lists; version history and restore; concurrent-edit warning; offline draft saved when online; delete with all-users warning moves to Trash and hides from search and plans; restore from Trash; purge after 30 days (clock) cleans up plans, meals, and favourites (R4.15, R4.19, R4.25–R4.26) |
| `drop-folder.spec.ts` | Upload `.cook` files → recipes appear with downloaded images; invalid file shows an error banner on whatever page is open; file deleted after processing; duplicate goes to the review list; keep existing / keep new / keep both; wording with preparation words, qualifiers and spelling variants resolves to the catalogue with no new ingredient (M8) (R4.16–R4.17, R4.20) |
| `ingredients.spec.ts` | (M15) An import asks the Gemini stub first: a known ingredient reused and taught the wording, new and unsure names created and named in the notification, no review banner or counts, the unsure name under Names to decide (R4.27, R4.16); the owner's Gemini key (wrong key reported) and Check with Gemini merging a waiting name with its Supply, Σ transactions == amount, merged page notice (R4.36, R8.16); Copy for Claude and a pasted answer applied (R4.35); More sheet link on phones |
| `notifications.spec.ts` | Banners appear at the bottom of any page, stack, auto-dismiss (success) on the showing device only (still shown on another device, not back on reload) or persist (error), link to their target, and stay dismissed across devices when dismissed by hand (R12.1) |
| `sharing.spec.ts` | Copy link; signed-out visitor sees the recipe/meal page without household data; no `.cook` download on the recipe page (R4.21; R4.22 withdrawn in M7) |
| `meals.spec.ts` | Saved meals list: edit, favourite, share; "Save as meal" from Create meal and from the review flow; saved meal picked in Create meal; choose recipe order with durations shown; meal and recipe ratings (R5.1–R5.4, R5.6, R5.8) |
| `plan.spec.ts` | Create meal with one recipe, with several recipes, and from a saved meal; Add to plan shortcut from a recipe; remove items; servings as written, the first recipe's in a meal of several (M30); meal types (R5.5, R5.7); coverage strip shows only planned meal types, fills left to right, shows n/N and overflow, cells not clickable; budget meter goes down, ignores incoming and in-supply ingredients, goes back up after receiving, goes negative and turns red, never blocks; expiry badges; protein summary; landing page redirect; eating out; expiring meals first (M9) (R6.1–R6.7, R6.17, R6.23, R6.24, R11.12–R11.13); M26: plan the next period, absent from this period's strip and budget (R3.2), the projected-at-start note (R3.4) M31: Move to next period moves the uncooked meal (not the cooked one) to the next period, Undo puts it back (R3.5). |
| `rollover.spec.ts` | Uncooked items carry over at period end; two members opening at once creates one period (R6.6); restart (R3.1); M26: the rollover adopts next-period items and the next draft with no copies, a restart moves them (R3.3) |
| `leftovers.spec.ts` | Meal-prep batch fills lunch cells when planned; confirmed ▲/▼ count replaces the estimate; leftover supply item with expiry; leftover plan items roll over; mark eaten; a cooked meal's review marks it eaten (M9) (R6.8–R6.10, R9.5); M29: cooked meals, eaten leftovers and snacks leave the list, the review from Pending reviews; M30: a snack recipe fills no lunch cells, adds no leftovers, has a notes-only review step and no leftover fields in the editor (R6.36) |
| `suggestions.spec.ts` | Ranking reflects expiry, supply, ratings, variety, and protein goal; weight sliders and presets change the order; expiry alerts; use it up before ordering (M9, R6.25); on sale: reason, Deal chip, the On sale weight (M27, R6.34) (R6.11–R6.14, R6.16); M28: a swap's reason and CAN MAKE · SWAPS (R6.35); M32: a planned recipe leaves the Suggested list for Already in plan (R6.11, R4.43) |
| `optimiser.spec.ts` | "n dinners under $x" respects the budget; Next gives a different good set; Back restores the previous one; "No more good combinations" when exhausted; Accept adds all; protein-goal toggle (R6.18–R6.20); M26: from the next-period view it plans the next period (R3.4) |
| `prices.spec.ts` | Store picker (defaults to Loblaws Greenbank Road); in-app product search links a brand mapping; live price used when fresh; falls back to estimates when stale or failed; "price unknown" marker; a stubbed price drop against the history is a deal on the brand row, the grocery line and the planned meal, and saving the same product keeps the history (M27, R6.32, R6.33) (R6.21–R6.22, R7.10) |
| `grocery.spec.ts` | List built from plan − supply − incoming with pack rounding (mapping, default pack, or raw); expired lots treated as missing; free-use ingredients excluded (R8.14); brand names applied; grouped by store with mapping winning over category rule; copy button copies only the PC Express section and marks the list ordered (with undo); regenerating doesn't re-add ordered items; manual additions; free-use olive oil as a staple line, not a plan line (R8.14, M10) (R7.1–R7.6); M26: the next period's list from its meals and the Supply left after this period, its order under the next view only (R7.18); M28: the Have onion hint and the Suggest substitutions switch turning it off (R7.20, R11.20) M31: Move to next period leaves this list empty and the next list has the meal's lines and the hand-added line (R7.21); the Quantity box can be emptied, blank disables Add (R12.3). M33: a line opens to the viewed period's planned recipes that use it, with amounts; one open at a time; staples name their meals; hand-typed lines don't open (R7.22). |
| `cadence.spec.ts` | (M10) Staples on the list by themselves: due by the cadence, a free-use staple a planned meal uses, not when bought recently or already listed; the Staples group; removing one keeps it off; no "Are you out of" prompt; (M27) an on-sale staple due within two periods pulled forward, and not without budget room (R7.7, R7.12, R7.19, R8.14) |
| `receive.spec.ts` | Confirm unchanged = everything bought; edit quantities and substitutions; freeze prompt for bulk freezable items; supply updated (R7.8–R7.9) |
| `receipt.spec.ts` | (M25) From a receipt with the Gemini stub's canned receipt: the order email's text and a photo are read; a matched line (packs, paid price), a substitution, a didn't-come line and a not-on-the-list line prefilled and marked "from receipt", editable, nothing written before Confirm; Confirm stores paid prices and extras; History's spend says actual; Back; not set up (R7.15–R7.17) |
| `supply.spec.ts` | Search by name and alias (R8.17, M9); starts empty; add via ingredient picker in each allowed measurement; current (projected, only when the plan uses some) display in the unit it was added in (R8.13); Filter sheet with no repeated options (R8.12); Staples group for free-use items (R8.14); per-lot expiry flags; expired lot excluded from amounts and "can make" until Still good / Threw it out (R8.15); freeze/thaw; ±5/±25 + Apply corrections; discard; filters; transaction history with infinite scroll (R8.1–R8.12) M31: Set the real date on an expired lot sets the (test-only) ingredient's shelf life and re-estimates its other purchase (R8.19); Used / threw out labels; the correction box shows 12500.25 in full on a phone and blank Apply sets 0 (R8.8, R12.3); M32: the correction offers Add to supply's units, says "= …" for another unit, Apply in kg (R8.8). M33: an opened item lists the planned recipes that use it, the next period's marked, with amounts and links; an unused one says so (R8.20). |
| `review.spec.ts` | Done cooking deducts recipe defaults and adds estimated leftovers immediately; review opens when all recipes are checked off and on early "Done cooking"; per-user ratings; adjusting used ingredients posts corrections for the difference; pending reviews completed later by another member (R9.1–R9.4); M28: last time's note above the note field and Keep this note (R9.6) |
| `history.spec.ts` | Cooked list, filters, stats; Prices: this week's biggest moves (M27) (R10.1–R10.4) |
| `sides.spec.ts` | (M6) Sides from the Create meal search dropdown, plan row title and budget impact, plan item sheet edits; grocery line = portion × servings rounded to packs, covered by supply; Done cooking deducts the portions and the review corrects them; saved meals keep sides; Settings → Sides portion override for later meals, flagging an ingredient, free-use refused; History lists sides (R5.9, R5.10, R7.11, R11.14) |
| `settings.spec.ts` | Tools, preferences, weights, protein goals, (M9: fibre goals and the nutrition switch are in `preferences.spec.ts`, R6.26, R6.27), plan period, budget, timezone, planned meal types (no default servings, M30), brand mappings (M32: the form before the list), stores and sourcing rules; theme accent persists per user only (Latte only, M9) (R11.1–R11.9, R11.11–R11.13) |
| `settings-nav.spec.ts` | (M20) Settings groups under headings, the search ("costco" → Stores only, nonsense → No settings match, Enter opens the first), Nutrition goals and Preferences split, the Account page with Sign out, the invites banner only with an open invite, Instructions for ChatGPT in Stores in sync with Grocery (R11.16–R11.19) |
| `data-transfer.spec.ts` | Download produces a valid zip; import into another household after the replace warning reproduces supply, plan, history, and favourites; members unchanged; invalid file rejected with an error banner (R11.10) |
| `live-sync.spec.ts` | Two browser contexts as two members: plan, supply, and grocery ticks appear on the other device without reload; simultaneous grocery ticks both survive (NFR5) |
| `offline.spec.ts` | `context.setOffline(true)`: finish a meal, adjust supply, tick groceries; go back online and the changes apply and sync (§12 Offline) |
| `pwa.spec.ts` | Manifest valid; service worker registers; app shell loads offline after first visit |
| `responsive.spec.ts` | Expected layout per breakpoint (bottom bar vs. side nav, pane counts, Plan page columns); no horizontal scroll; text line length capped; correct image size chosen from `srcset` (NFR6) |
| `visual.spec.ts` | `toHaveScreenshot()` baselines in Latte at phone, 1080p, and 4K (the Mocha baselines were removed in M9) |
| `a11y.spec.ts` | `@axe-core/playwright` scan of every page with no serious or critical violations; keyboard-only navigation of the core loop; M24: no button, link or toggle under 44 × 44 px on the phone project (main pages, recipe page and editor, cooking views; `data-hit-exempt` opts out the step-mode edge strips) and one live region in step mode |
| `core-loop.spec.ts` | Full journey: plan → optimiser accept → grocery list → confirm with freeze prompt → cook → review later → supply, stats, and history updated (`@smoke`) |

#### Structure & practices

- **Page objects** in `e2e/pages/` (e.g. `PlanPage`, `SupplyPage`) and **fixtures** in `e2e/fixtures/` (`signedInAs`, `household`, `seed`, `secondMember`), so specs read as user stories.
- **Locators** use roles and accessible names (`getByRole`, `getByLabel`). `data-testid` is used only where no accessible name exists.
- Tests are independent and can run in parallel. Each file gets its own emulator data, and each test creates the households it needs.
- **Artifacts:** trace, video, and screenshots are kept on first retry. The HTML report is uploaded from CI.
- **Flake policy:** CI allows 1 retry, and any test that passes only on retry is reported. A test that is flaky twice in a week is fixed or quarantined (`test.fixme`) with an issue.

#### CI

- **Every PR:** lint, type-check, unit and property tests, rules tests, functions tests on the emulator, `pnpm e2e:coverage`, then `@smoke` on all Playwright projects plus the full suite on `phone-ios` and `desktop-1080p`, sharded across 4 runners.
- **Merge to `master`:** the full matrix, including 4K and visual baselines, must pass before deploying.
- Visual baseline updates (`--update-snapshots`) happen only in a dedicated PR, so changes are reviewed as images. Baselines are generated on Linux (the CI runner OS) so they're stable across developer machines; the local dev shell is also Linux.

---

## 15. Milestones

| # | Milestone | Scope |
|---|---|---|
| M0 | Skeleton | Monorepo, the `solvingfood` Firebase project (Blaze + alerts, `us-east1`, see `SETUP.md`), emulators, PWA shell, theme, email-link auth with allowlist, a single household created automatically for the first user (all data is nested under a household from day one), CI (lint, unit, rules, functions), Playwright harness (fixtures, seed data, project matrix, requirement-tag check) |
| M1 | Recipes | Ingredient seed data (incl. free-use flags, default packs, default cadence), taxonomies, structured editor, versioning, Trash + purge + cleanup, search index, notification banners, drop folder + Claude skill, dedupe, share links |
| M2 | Plan + Grocery | Periods & rollover, household settings (timezone, servings, meal types), meals, Plan page with coverage strip, budget meter (estimates), brand mappings, stores, grocery builder with incoming, copy button marks ordered |
| M3 | Supply & Cooking | Commands, ledger, manual add, confirmation with freeze prompt, cooking views and layouts, timers with push, Done cooking → review corrections, leftovers, projected supply, expiry and the expired-lot prompt, History page and stats, supply-based recipe filters |
| M4 | Households | Directory, invites by name and email, multiple households (≤ 3), member management, last-member deletion, data download & import |
| M5 | Smarts | Suggestions & weights, expiry badges and alerts, optimiser, staples cadence, PC Express module (auth, store and product search, weekly maintenance job) |
| M6 | Sides | Sides on meals (ingredients eaten as-is, per-person portion snapshotted on the meal), seed sides, Settings → Sides, sides in the grocery builder, budget, Supply deduction at Done cooking, plan rows and History |
| M7 | Review fixes | Owner review after M6: units display v3 (one unit system on recipe pages), version history hardening, recipe page actions (no .cook download), Recipes skeletons, Restart period (R3.1), kitchen tool names lower-case and matched by `toolKey`, Plan page layout |
| M8 | Ingredient matching | A much better deterministic matcher (spelling variants, preparation and state words, qualifiers, suggestions), the `mergeIngredient` callable with alias learning that moves Supply in every household, a strict Claude skill, ingredient review reachable from Settings, More, the Recipes banner, the Drop page and the import notification; the live cleanup of the 62 needs-review ingredients |
| M9 | Owner review 2 | Latte only (accent stays), side recipes and meal type as the first filter, Supply search, cooking back button and scrolling steps, a review marks the meal eaten, eating out (plan item kind `out`), expiring meals first, use it up before ordering, fibre like protein, one switch for protein and fibre tracking |
| M10 | Owner review 3 | The skill splits crowded steps, a more-text arrow in step mode, a recipe thumbnail next to every recipe name, staples on the grocery list by themselves (the cadence prompt retired), a Nutrition Facts panel on every recipe from the Canadian Nutrient File |
| M11 | Hands-free mode | A voice assistant in the cooking views: reads ingredients and steps aloud (`speechSynthesis`, en-CA), spoken commands by keyword (last wins), Whisper tiny.en via Transformers.js in a Web Worker, mic capture and VAD on the main thread, nothing recorded while off, model cached in the browser |
| M12 | Hands-free fixes | Owner bug report (no reading heard; iPhone crash loop): speaker browser rules and a speech-unavailable state that keeps listening, tap-only start with a Safari unlock utterance, crash-loop guard, WASM on WebKit, remembered no-GPU, worker crash handling, service-worker cache for ONNX Runtime's WASM |
| M13 | Hands-free on iOS and latency | Owner report (commands dead after the first read on iPhone; the wait too long): microphone recovery (context resume, track watch, re-acquire after reading, iOS pauses listening while speaking), bounded echo filter, 0.7 s silence wait with trimmed segments, short greedy decoding with a warm-up pass, model benchmark, heard look, hidden `?voicedebug=1` diagnostics |
| M14 | PC Express key | No PC Express account (sign-in and secrets removed); the public API key as an owner setting in Settings → Stores, tried on save |
| M15 | LLM ingredients | Gemini (free tier) decides whether an imported name is an existing ingredient before anything is created; Check with Gemini merges waiting names; Copy for Claude fallback; the review/merge UI removed; "From PC Express" labels |
| M16 | Add with Gemini | Settings → Gemini (status, the owner's key); Add recipe from a web link, an uploaded photo or the camera: Gemini follows the Claude skill (generated into the functions bundle) and the drop-folder importer imports its file |
| M17 | Grocery remove | An × on every grocery line; removed plan lines stay off (flag on the draft line) and out of the budget until Regenerate puts them all back |
| M18 | Store orders, expiry dates | Each grocery store is its own order (Copy / Done shopping); Set date on any Supply lot; the confirm sheet scrolls; canned names guessed as pantry |
| M20 | Settings groups | Settings sections under five group headings with a search box (name, description, keywords); Account (sign out, invites) and Nutrition goals as their own pages; the invites banner on Settings only with an open invite; Instructions for ChatGPT also in Settings → Stores |
| M21 | Core fixes | Freeze clears Still good; package words (can, jar, bunch) have no weight; Cooklang timer units and thousands separators; negative °C; protein/fibre summary × servings multiplier; one minimum expiring spare for alerts, scoring and Use it up; `localMidnight` where DST skips midnight; `mergeDraft` keeps `removed: false`; marginal cost from a per-ingredient pricing table; `grocery/` split; shared `math.ts` and ingredient slice types; retired cadence prompt helpers removed; core `"sideEffects": false` |
| M22 | Backend hardening | Every callable allowlisted (`requireAllowed`), `mergeIngredient` owner-only, `scheduleTimer` rate limited, stub owner only under the Functions emulator; stuck commands failed (dispatcher fast path + weekly), receives applied in ≤ 100-line transactions, path-safe payload IDs; write-then-delete import keeping a failed upload; `safeFetch` (DNS-checked, pinned, redirect-checked) for recipe pages and images; rules for plan `addedBy`, list `createdAt`, version snapshots and images of existing recipes; retention (commands, notifications) and orphaned-upload sweeps; `system/maintenance` and the owner alert; weekly Firestore backup (the accepted paid item), alerts and keyless deploy steps for the owner; deploy order rules → functions → hosting |
| M23 | Web data layer and bundle | Listener layer: diffed per-ID listeners, metadata snapshots opt-in, listener errors reported (banner), listener accounting; only the current width's navigation mounted; one shared plan model; cheap pending-review and badge reads; connectivity from Firestore's cache state; writes never wait for the server; `useNow`; grocery order/Undo transactions; recipe editor watches less and auto-saves in place; bounded History reads with Show more; instant landing redirect; per-device success banners; leave deletes the membership first; one plan worker on core subpath exports; hidden source maps; dead code and duplicates removed |
| M24 | UX polish | Plan alerts fold to one line once seen (phones); Suggested meal-type tabs opening on the emptiest strip row; stub recipes (no weighable line) never suggested and marked "needs ingredients"; Supply's filter sheet a draft like Recipes (`<FilterSheet>`); 44 px touch targets with an a11y check; step mode's arrow a button and one live region; History stats load before saying "Nothing yet"; use-it-up copy as a sentence; phone OFFLINE badge |
| M25 | Receipt import | From a receipt on the confirm sheet: a receipt photo (downscaled, inline, never stored) or the order email's text read by Gemini with a JSON schema (`readReceipt`, 10 per person per hour); lines matched to the order (product name, ingredient matcher, Gemini's line); packs, substitutions, didn't-come and paid prices prefilled and marked "from receipt"; lines not on the list added or ignored; paid prices on the received list, its lines and the brand mapping; History spend actual / estimated |
| M26 | Next period | This period · Next period on the Plan and Grocery pages: the next period's ID computed from the current one, its own strip, list, budget, Create meal, Suggested and optimiser on the Supply projected at its start, a projected-at-start note; its own draft (`draft-next`) and orders; the rollover adopts its items and draft with no copies, a restart moves them |
| M27 | Deal awareness | Price history per brand mapping (weekly PC Express price and receipts, ≤ 16), usual price (median) and on sale (≥ 15 % below, ≥ 4 prices); Deal chips on brands, grocery lines, suggestion and plan cards; the On sale suggestion factor and weight; on-sale staples due within two periods pulled forward while the budget has room; History → Prices |
| M28 | Cook notes and substitutions | The last cook's note with when and who on mise en place, the recipe page and the review (Keep this note), per-step notes saved with Done cooking and carried forward (one bounded `notedRecipeIds` query, the first composite index); a 57-entry substitution table in core with stored ratios checked against the seed; swaps counted (at a 0.25 penalty) in suggestions with the reason, in Can make, offered on mise en place and deducted by `finishCooking`, hinted on grocery lines; Settings → Preferences → Suggest substitutions |
| M29 | Cooked meals leave the plan | Cook on a planned recipe's page (or a planned saved meal's) cooks the plan item (`plannedMealFor`, `usePlannedMeal`), so Done cooking turns its strip cell accent; cooked, eaten and skipped items leave the Plan list (reviews from Pending reviews); mise en place Back to the recipe or the meal's list; prep tasks with ingredient amounts inline, scaled (`renderPrepTask`); Add to plan outside the Plan page chooses This period · Next period |
| M30 | Servings, snacks, score | Add to plan at the recipe's servings as written (`ScoreContext.servings` optional, no `household.defaultServings`, `SERVINGS_MAX` 100); snack recipes track no leftovers (`tracksLeftovers`, `leftoverPortionsOf`); the household suggestion score on the recipe page (`scoreBreakdown`, `<SuggestionScore>`) |
| M31 | Move, used, real expiry | Move to next period on the Plan page (uncooked meals and eating out) and the Grocery page (with the draft's lines, `moveDraft`), one transaction with Undo; **Used / threw out** replaces Threw it out (the same `discard`); **Set the real date** on an expired lot (`learnExpiry`: the ingredient learns its shelf life, the household's lots re-estimate); number boxes can be emptied, blank is 0 (`numberOrZero`); Supply's correction box on its own row with Apply on a phone. Plan: `Planning/M31-move-used-expiry.md` |
| M32 | Already in plan, brand form, one amount box | Recipes in this or the next period's plan in their own **Already in plan** section at the bottom of Recipes (`splitInPlan`, `recipeIdsInPlan`); Settings → Brands form above the list; Supply's correction uses Add to supply's `<AmountEntry>`. Plan: `Planning/M32-in-plan-brands-amount.md` |
| M33 | Used in the plan | An opened Supply item and an opened grocery line list the planned recipes that use the ingredient, with the amount each needs (`usesFor`, `usePlanUses`, `<UsedInPlan>`); Supply shows this period and the next, a grocery list its own period. |
| M34 | No ingredient left off | Required lines whose amount doesn't convert counted at an assumed pack (`isUncounted`, `assumedPacks`, `uncountedFor`, `amountUnknown` lines, deducted at Done cooking); cup and piece weights for 23 weight-only catalogue ingredients; the recipe page and editor flag such lines (R7.23) |

Each milestone is done only when the Playwright specs for its requirements (§14.1) pass in CI across the project matrix. The detailed, task-level plan for each milestone lives in `Planning/`.

