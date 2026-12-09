# Brand Agent — Release Notes (archive)

Historical demo-build notes, newest first. Split out of `OPERATING-RULES.md` on 2026-09-02 so the
instruction file stays small; the durable rules distilled from these notes live in
`OPERATING-RULES.md` under **Domain Rules**. The 2026-09-02 split moved the notes below
verbatim — nothing in them was edited. Notes dated after the split are appended here as
anchor cases are moved out of the rules file.

---

## Readiness gaps G1 · G2 · G4 · G5 closed; superseded scripts archived (2026-12-07)

> *"do everything"* (ops) — the open items of the SemantIQ doc §4.4 / §4.5.

- **G1 — upstream first.** The guardrail held nothing back when Milvus Product Index Creation
  and ingestion were both MISSING; the Milvus retrigger then asked for ingestion. New hold
  `upstream_missing` (`STEP_PREREQS`). Missing Steps and the Merchant Fixer (audit and the
  pre-POST recheck) pass the same `missingKeys`.
- **G2 — Client Config while Waitlisted.** New hold `not_in_state` (`STEP_STATE_BLOCKS`).
- **G4 — Enrichment escalation at 10.** `ENRICHMENT_ESCALATE_AT`; ESCALATE line + adIDs on both
  summaries; the Overview card turns red (threshold served by `GET /mcp/journal`).
- **G5 — `JS Unknown` sheet.** Blank / `Unknown` IsJSEnabled, one row each, with the timeline
  signal, latest ingestion error, owner and a recommended move (10 merchants on 12-07).
- **§4.4 A — archived** (`archive/README.md`): Electron packaging, 7 one-off scripts, the old
  Processing report, `scan` / `check:accessibility`, `ba:ship` (+ 56 MB cache), `clarity:domain`.
- **Decided: keep** the 7 hidden datasets (the non-MCP Shipped / Flighting slices are the only
  audit of that population — not "nothing lost"), the Index sheet, and the repeated onboarding
  block (deleting hidden columns conflicts with the FOCUS hide-never-delete rule). Electron
  devDependencies uninstalled. **Still open:** the case log — retire once nobody reads `case-report`.

---

## Blank trigger cells say why (2026-12-07)

> Export review: `Resolved Since Last Run` · `Triggers (ledger + Discussion)` blank on 1,674 of
> 1,674 rows; `Missing Steps (Action)` · `Trigger Source` / `Manual Trigger (Discussion)` blank on
> 49 of 49, with 41 rows reading "(no record) · 0" beside "3 triggers DISCARDED".

- **Not a matcher bug.** Snapshot times are UTC: the previous run was Fri 17:56 local
  (`2026-12-05T01:56Z`), the discarded triggers ~16:45 local — before it. `Retriggered = no` was right.
- **The 41 rows:** the missing step is `AdvertiserEnrichmentConfig` (no step key); the discarded
  triggers were *Enrichment* triggers. Both readings were true; neither said so. Guardrail unchanged.
- **Fix:** `msTriggerCells()` prints every trigger cell with its reason — `none — …` (read, clean) ·
  `UNKNOWN — Discussion not read` · `n/a — not a retriggerable step key` · `this step never fired —
  see Trigger DISCARDED`. Row fields stay "" (code tests them as truthy). Resolved Since Last Run
  names the window it searched, and `n/a` for Test. Pinned by `tests/enrichment-skipped.spec.ts`.

---

## Enrichment Issues — one row per merchant (2026-12-07)

> *"seems enrichment has some duplicate"* (ops) — 2kz47j-xk, k2demo-yy, y8rh6k-0j, 76anzk-qk,
> 2250uu-10 each appeared twice: once as `EnrichmentStage2 Issues`, once as `Enrichment Skipped
> (Discussion)`.

- **Cause:** the 2026-12-02 merge kept one row per PART. A Missing-enrichment merchant whose
  triggers were also discarded is on both parts.
- **Fix:** `ONE_ROW_PER_MERCHANT` folds them in `mergeWorkbookSheets` — `Kind` reads
  `EnrichmentStage2 Issues + Enrichment Skipped (Discussion)`, filter *contains* to get either part.
  Shared columns must agree or both rows are kept. Each part still reads back whole.
- **Export review, same day** (`12072026_MCP.xlsx`): the same overlap on `Onboarding Failures`
  — 1,489 merchants on both `Onboarding Partial / In Progress` and `Onboarding Failures`, shared
  columns agreeing on all of them — so it folds too (3,229 → ~1,740 rows; Enrichment Issues
  3,089 → ~1,579). `Test Failed - JS Disabled`: `Why (verbatim)` repeated `JS Disabled — Source`
  on all 82 rows; it now says so once. Visual Summary's per-state `verdict UNKNOWN` line names its state.
- **…and two readability fixes.** `Merchant-Side Ingestion`: with no storefront probe the
  `Store Unavailable (Confirmed)` part has 0 rows and its 15 columns were blank on every row,
  one with a 200-char header — a zero-row part's columns are now hidden, the header reads
  `Move? — NOT PROBED (UNKNOWN)`, and the full sentence moved to the guide (`noteKind()`).
  Summary's per-state readiness lines and the Visual Summary's per-state JS-disabled line now
  lead with / name their state, so a line read out of its block still says which state it counts.

---

## TODAY baseline steps over weekends and holidays (2026-12-07)

> *"overview showing unknown on some cards"* (ops, Monday)

- **Cause:** `dailyTriage()` read only `prevDay(today)`. MCP snapshots were `12-03 · 12-04 · 12-07`
  — no run Sat/Sun — so Monday had no baseline and New today / Resolved read UNKNOWN. Every
  Monday and every post-holiday day would.
- **Fix:** `findIssueBaseline()` uses the last earlier run-day (≤ `TRIAGE_BASELINE_MAX_GAP_DAYS`,
  10). Still the last run of a PREVIOUS day, so the morning's intake does not shrink by lunchtime.
  `baselineGapDays` + the baseline date are shown on the Overview, Today and the Visual Summary.
- **Carried age** is now in run-days: a day with no run is skipped instead of resetting every
  Monday's ages to 0d; a day that ran without the signature still breaks the chain.
- `rosterMerge.yesterdayStates` reads the same baseline day.

---

## Webhook errors that say the store is gone (2026-12-03)

> *"Example of webhook: Unexpected error: Shopify Admin API error (402 PaymentRequired):
> {"errors":"Unavailable Shop"} · Unexpected error: No such host is known."* (ops)

- **Before:** both errors read as a bare webhook UNKNOWN. "No such host is known" had a rule only
  for ingestion errors, and the 402 wording matched no rule at all.
- **`webhookStoreSignal()`:** now reads webhook errors with the same merchant-side rules as
  ingestion, limited to the store-existence kinds.
- **New rule:** **Shopify shop unavailable (402)** — the shop is frozen, unpaid or closed. It also
  applies to ingestion errors, and the browser store-down check may confirm it.
- **12 or more missing topics:** flagged as a hint to check the storefront first. A few missing
  topics are normally retriggerable.
- **Where it shows:**
  - `Webhook Issues` — `Store signal` column, those rows first
  - the Summary count
  - the Merchant Fixer webhook list
- **Unchanged:** an UNKNOWN is still never registered. Pinned by
  `tests/webhook-store-signal.spec.ts`. Unit 917 / 917.

---

## Merchant Issue Detection — hub, export and docs (2026-12-02)

> *"We can call the automated solution Merchant Issue Detection … think of my information as an
> improvement to SemantIQ if they approve."* · *"Make the MCP dashboard less text … highlight the key
> numbers in boxes, one screen or max two."* · *"Archive change as Testing Tools."* (ops, 2 Dec)

**Hub.** It is now named **Merchant Issue Detection** (was "Brand Agent Tool Hub") and has six
SemantIQ tabs:

- MCP
- Ready for Merchant
- Merchant Fixer
- Status & JS
- Step Matrix
- Email Tools

Storefront QA moved behind one muted far-right **🧰 Testing Tools** entry: 📸 Screenshot (with CSV mode,
skip list and report viewer), 🧪 Test Runner and 🔍 Accessibility. They are local tools, outside the
SemantIQ proposal. Team Map (`clarity:team`) and the pre-hub servers on 3333–3335 are in `archive/`
(see `archive/README.md`). The MCP tab opens on a one-screen **🎯 Overview**:

- ten key-number boxes
- top-5 blockers, errors and holds
- new today
- today's runs

It reads only the existing endpoints and derives no verdict of its own.

**MCP export — 28 → 25 sheets, about 15,000 duplicated rows removed on the 2 Dec run**

| Change | Why | Where the information is now |
|---|---|---|
| **Step Gaps** removed (8,805 rows) | Every row was already a cell on Step Matrix | Step Matrix |
| **Merchant Testing – Onb Errors** removed | It was Step Matrix filtered by State | Step Matrix, filter State |
| **Verification** trimmed | It now lists FALSE / DISPUTED / NOT VERIFIED only (1,621 of 3,100 rows were not disagreements) | Every verdict is still counted on the Summary |
| **Test Runner Queue** sheet and `GET /mcp/bugfix-queue` removed | — | — |
| **State Readiness** folded into Readiness | Same merchants | Readiness |
| **Enrichment Not Started** folded into Enrichment Issues | Every merchant was already there | `Not Started — Whose Side?`. A merchant that does not land there is named on the Summary |
| **Waitlisted Safety Check** folded into Readiness | Same merchants | `Safety Retrigger?` |

**Out of scope, with reasons.** WordPress is out because no retrigger tool exists for it, so a finding
could not be fixed. Wix is excluded under the same platform rule. The full list is in the proposal
document's Scope section.

**Docs.** `docs/SEMANTIQ-GAPS-AND-HUB.md` is now "Merchant Issue Detection — Proposed SemantIQ
Improvements": executive summary with the time saved, P1–P4, 32 features SemantIQ could adopt, a
tool-by-tool "manual SemantIQ vs automated" table, scope, and the §4.4 retirement review. It has a
matching 18-slide deck.

**Not written up here.** The November rule changes are recorded with their dates in
`OPERATING-RULES.md`:

- MCP Bug Fixing run (§7g)
- Test Runner revisit (§7h)
- All Pending Analysis run (§7i)
- Enrichment tab stage checks
- One portal host and the POST `Referer` header
- One-adID-per-request webhook check (§6)

Type check clean; unit 911 / 911. Pinned by the specs listed in each rule.

---

## Real Unsafe + own-baseline daily populations (2026-10-23)

> *"SemantIQ export shows Unsafe but SemantIQ is actually Safety Check: Cleared (ATS
> override). I need the real unsafe list — not ATS-overridden yet, outside Blocked on
> Safety. MCP, Processing+Merchant Testing and Waitlisted, tab and export. And update the
> GUI for Processing+MT and Waitlisted too — compare with last day, as MCP does."*

**Where the override lives** — not on `/api/brands/readiness` (keys: safetyCheckStatus ·
safetyCheckAt · isClientConfigEnabled · clientConfigUpdatedAt · isBrandVoiceEnabled ·
brandVoiceUpdatedAt · isFaqEnabled · faqUpdatedAt · enrichmentStage2Status). The portal
bundle (`assets/index-CxIVFfYg.js`) renders the chip from `parse(CosmosMetadata).safetyOverride`:

```js
function bD(e){const t=e==null?void 0:e.safetyOverride;return!t||typeof t!="object"||Array.isArray(t)?null:t}
function SD(e,t,n){return t?{icon:"true",label:"Safety Check: Cleared (ATS override)",…}:e?…}
```

Live sample, 2026-10-23 (first 1,500 per state): Processing 10 overrides · Merchant Testing
126 · Shipped 98 · Waitlisted 0 · Blocked on Safety 0. Two writers seen: a 2026-09-02 bulk
re-run (`"Latest StoreAnalyzer pre-onboarding safety evaluation returned Safe under safety
version 4.1."`) and `safety_judgment_processor` (`[Human safety judgment recorded in SemantIQ
(verdict SafeUnblock) by …]`), both `reasonCode: FALSE_POSITIVE_CONFIRMED`.

Rules: OPERATING-RULES §7e (override + Real Unsafe) and §7f (own baselines).
Pinned by `tests/real-unsafe.spec.ts`.

---

## Merchant Fixer — a Merchant Testing segment (2026-09-30)

> *"add Merchant fixer for Merchant Testing."*

The fixer could not reach a Merchant Testing merchant **at all**. Its segments were MCP-wide,
Processing (split by experience), or one of the P4/P5 bands — so P2, which is **inside the
default priority scope** and whose onboarding steps still gate the merchant (§2b), had no
segment. A missing step there is real work and there was no route to it.

**Measured on the live portal, 2026-09-30** — and the combined `status=X&experience=MCP`
filter IS honoured (page 1 came back 100/100 MCP, all Merchant Testing):

| Filter | Count |
|---|---|
| `status=Merchant Testing` | 12,490 |
| `status=Merchant Testing&experience=MCP` | **1,273** |
| `status=Processing` | 2,748 |
| `status=Processing&experience=MCP` | 73 |

**The split mirrors Processing's exactly** — `merchant_testing_mcp` (`requireExperience`) and
`merchant_testing_ba` (`excludeMcp`), no batch filter, so both cover every batch. Pinned as a
mirror in `tests/mf-merchant-testing.spec.ts`: the MT filters with `Merchant%20Testing`
swapped for `Processing` must equal the Processing ones, so a second shape here cannot become
a second rule.

**Merchant Testing is deliberately ABSENT from `MF_SEG_BAND`.** That map exists to tick the
band a segment is entirely made of, because a segment silently filtered to zero rows reads as
"nothing to do". P2 is already default, so listing it would widen the write scope for nothing.
Confirmed on the live audit: `Priority scope: P1, P2, P3 → P2 1272`, **0 removed**. The map is
now served from `GET /mf/segments` rather than kept in a second copy in `hub.html`.

**Scale, because the audit phase is not capped.** The cap limits WRITES; Phase A audits every
merchant in the segment. So the ~11.2k BA half is the same grind the MCP tab had, and the
fixer had the same two unpooled loops:

- **list paging** — serial, 100/page ⇒ 125 round trips on 11k.
- **webhook batches** — serial, 50/chunk. Measured on this run: **67 s for 1,231 Shopify
  merchants** (25 chunks × ~2.7 s), and it reported nothing until it was entirely done. At
  11k that is ~10 minutes of apparent silence *before the audit even starts*.

Both now run through the shared `pool()` from `product-index.ts` (exported for this), and the
webhook phase broadcasts `{ phase: "webhooks" }` progress. `bulk` is **per segment**, set only
on `merchant_testing_ba` — every pre-existing segment keeps its original request profile, and
a test asserts that none was re-rated. A failed list page is now counted and reported as an
INCOMPLETE segment, because this audit is the basis for writes and a short list must never
read as a small segment.

**`GET /mf/segment-count`** pre-flights the size (upper bound, before the client-side
`excludeMcp` drop; `null` never 0) and the dropdown shows it with a rough ETA — the audit's
cost is now visible before it is paid.

Covered by `tests/mf-merchant-testing.spec.ts` (10 tests). Full suite 729 green.

---

## Non-MCP coverage — state slices, throughput, and a baseline that was not ours (2026-09-29)

> *"In MCP i would like to cover the Non MCP that missing steps as well. I have tried with
> Non MCP option. but it seems stall due to numbers high. because it is 10k merchant to
> create the lists. Is there way to fix or solution? maybe Each State?"*

**The population, measured against the live portal on 2026-09-29** (`GET /api/brands?<filter>&pageSize=1`
→ `totalCount`; one request answers any filter's size):

| Filter | Count |
|---|---|
| whole fleet, no filter | 69,214 |
| `experience=MCP` | **3,415** |
| `status=Shipped` | 21,744 |
| `status=Merchant Testing` | 12,446 |
| `status=Processing` | 2,699 |
| `status=Flighting` | 781 |
| `processing_nonmcp` (P2+P3 · Self Serve · non-MCP) | **11,378** |

So the non-MCP run was walking ~3.3× the MCP population — and **"each state" alone does
not fix it**: Merchant Testing is 10.1k by itself and Shipped is 20.1k. Only Flighting
(781) and Processing (2.7k) become small by slicing. The request's own diagnosis was half
the answer; the other half was that nothing had been measured.

**It did not stall on a bug — two phases had no concurrency pool at all.** Measured
per-request latency the same day: list page 683 ms @ pageSize 100 · readiness 93 ms ·
onboarding-summary 290 ms · discussion 137 ms · webhook batch 2.29 s @ 50 ids / 3.09 s @
100. Against 10,113 Merchant Testing merchants at the old settings that is:

| Phase | Old | Why |
|---|---|---|
| list paging | ~70 s | 102 pages, **serial** |
| readiness | ~188 s | 10,113 @ 5 concurrent |
| summary + discussion | ~864 s | 427 ms/merchant @ 5 concurrent |
| **webhooks** | **~431 s** | 188 batches of 50, **no pool — a plain `for`** |
| | **≈ 26 min** | and the webhook tail moves no progress bar |

The webhook phase is the one that reads as a hang: it runs AFTER the per-merchant loop has
already driven the bar to 100%, logged one line per batch (400 lines at 20k), and had a 60 s
per-batch timeout, so a slow portal turned 7 minutes into hours.

**Page size has a knee at 500.** 100 → 6.8 ms/brand · 250 → 3.6 · **500 → 3.6** · 1000 →
5.3. So 500, not "as large as possible".

**What shipped.** `FetchTuning` on `fetchMcpBrands` / `enrichProductIndex`, with **every
default reproducing the pre-existing behaviour** — the MCP dataset passes no tuning and
issues byte-for-byte the requests it always did, which was the explicit constraint
(*"Do not Touch MCP part"*). `pool()` in `product-index.ts` is now the one bounded-pool
helper the three phases share; `fetchWebhookStatuses` had hand-rolled nothing at all.
`BULK_TUNING` (500/page · 10 concurrent · webhooks 100 × 5) rides on every non-MCP dataset.
Measured end-to-end on the Flighting slice: **781 brands, 770 after the non-MCP re-filter,
718 in scope, 116 s total** — of which the webhook phase was 7.2 s (was ~30 s).

**`countBrandFilters()` + `GET /mcp/live-count`** answer the size before anything commits to
walking it, in one request per status filter. It is an **upper bound** — the portal's count
for the filter, taken before the client-side `excludeMcp` / `requireStatus` re-filters — and
is labelled as one, because the honest number and the row count of the coming run are not
the same thing. An unreadable filter answers `null`, never 0.

**The bug this surfaced, and it is the important part of the note.** The first real slice run
reported **20 merchants as NEW today**. They were not new. `RosterSnap.issues` — the blocker
snapshot the TODAY triage diffs against — is written by the MCP daily pull and by nothing
else, so it is a baseline for the **MCP fleet**. Diffed against it, a Flighting non-MCP
merchant that had simply never been in the MCP population read as today's intake, and every
MCP merchant absent from the narrower pull would have read as `RESOLVED — "Gone from the pull,
confirm it upgraded rather than dropped out"`. A workbook inventing both halves of a delta is
worse than one showing none.

That is exactly the shape §7c already forbids ("no baseline is UNKNOWN, and UNKNOWN is never
zero") — the gap was that "no baseline" had only ever meant *no file*, never *a file about
somebody else*. `TriageInput.baselineAvailable` closes it: a population that does not write
the snapshot does not read it, NEW and RESOLVED print the word, every blocked merchant lands
in CARRIED with `since = UNKNOWN`, and the note names the dataset. Pinned both ways in
`tests/nonmcp-datasets.spec.ts` — the scoped call reports UNKNOWN, and the unscoped call is
asserted to still invent the resolved row, so the regression cannot come back quietly.

**Population declaration.** A single-state pull is deliberately narrower than the export's
main scope, which is the exact situation Domain Rule 2d was written about. `ParsedResult.population`
now rides into **both** the `Summary` and the `Visual Summary` above every count, and an
uploaded workbook reads `unstated (uploaded workbook)` with an explicit warning not to read
0 as "nobody matched" — never a guess that it was the MCP fleet.

Covered by `tests/nonmcp-datasets.spec.ts` (16 tests). Full suite 719 green.

---

## Anchor cases moved out of OPERATING-RULES.md (2026-09-28)

A prompt audit found the rules file carrying verbatim requester quotes inline, against its
own index, which routes "why a rule exists, an anchor case, a verbatim error" here. The
rules kept their dates and every number that is a rule's evidence; these three quotes moved.

**2026-09-21 — a blocker outranks the state** (§2)
> *"even shipped, if any of blocked reason, it is out of scope."*

**2026-09-24 — browser-confirm a dead storefront before Store Unavailable** (§7d)
> *"when we run MCP, can we run the site accessibility as well, so I can find them lists
> and manually move to Store Unavailable."*

**2026-09-24 — the daily triage** (§7c)
> *"what is new today, what is the existing issue, what steps need retriggering; I do not
> want to review all of the sheets every time."*

---

## Demo Build — Release Notes (2026-09-21)

### `no_products` — "the store answered, and the catalogue was empty"

**Ask, verbatim:** *"onboarding step now highlight the Product ingestion error as attached.
Can we update the current detection rule to prioritize this — this is the real one to why
not upgrade to BA or Processing?"*

The Onboarding tab started printing a new Product Ingestion error (Shopify):

> `Product Ingestion: No products were uploaded for advertiser yfqnzd-89.myshopify.com
> (processed 0). Verify the store has ACTIVE products published to the sales channel used by
> the app, and that the Storefront and Admin API credentials grant access to them.`

with the rest of the tab reading `Product Ingestion Failed · Collection Ingestion Skipped ·
Enrichment Pipeline Skipped · Entry Point Creation Skipped · Metadata Update Skipped` — i.e.
the ingestion failure **is** the reason the merchant never leaves Processing and never
upgrades to BA. Before this change the wording matched **no rule**: the merchant fell to
`REVIEW` (correctly — REVIEW is an answer), so the real blocker was shown as an
unclassified error beside a wall of Skipped steps, and the merchant stayed on the work
sheets for a failure no engineer here can clear.

**Why it is its own class.** Every other merchant-side rule means *we never read the store*
(suspended host · WAF · DNS · TLS · 4xx · 5xx). This one means *we read it and it returned
zero products*. Same owner, completely different action.

* New `MERCHANT_INGEST_RULES` kind **`no_products`**, placed **below** every transport rule
  (a suspended host is the deeper cause when both are on the row) and **above** `non_json`.
* **`determined: false`.** The portal names **two** causes and chooses neither: no ACTIVE
  product published to the app's sales channel, or credentials that do not reach them. The
  sheet's `Cause Determined?` cell now distinguishes the two flavours of NO — *no cause
  named at all* (non-JSON page) from *two causes named, neither chosen*.
* **The credential branch rides along as an ours-hint.** That branch is also what an
  **app-scope regression of ours** would look like, and this merchant is about to leave
  every work sheet — so `oursAlso` carries `app scope? Storefront/Admin API may not reach
  the products — confirm before mailing the merchant`, surfacing on the sheet's
  `⚠ Also OURS` column and in the run log.
* **A veto, so the rule cannot swallow our own failures.** New optional `unless` on a rule,
  applied by the one shared `matchMerchantIngestRule()`: an OOM / Milvus / deserializer
  failure that happens to end "processed 0" is **not** a merchant with an empty catalogue —
  `OURS_INGEST_RE` wins and the merchant stays on every sheet.
* **The advertiser is read as the storefront host.** This producer names it *unquoted*
  (`for advertiser yfqnzd-89.myshopify.com`), which the quoted/URL patterns never saw. Only
  a **dotted** value is taken: a bare adID slug is an identifier, not a host, and the
  Storefront Host column must not invent one.
* **`Shipped - Why Not BA` names the blocker.** The `Blocking Gate` cell read
  `Merchant-side blocked (re-OAuth / storefront)` for everything; it now reads
  `Merchant-side blocked — <label>`, so "empty catalogue (processed 0)" is the answer on its
  face rather than a family name.
* `classifyBlocker` gained a matching rule, placed **above** the generic 401/403 one: the
  sentence mentions credentials, and "store auth expired — reconnect the app" would send a
  merchant to re-authorize a credential that may be working perfectly.

**Consequence, by decision:** these merchants are **merchant-side blocked** — off every work
sheet, listed on `Merchant-Side Ingestion` (every state), counted in the Summary and in
`merchantIngestUndetermined`. A retrigger cannot create a product.

Covered by `tests/no-products-ingest.spec.ts` (rule · veto · precedence · non-ingestion-step
gate · workbook).

### A blocker outranks the state — "even shipped … it is out of scope"

**Ask, verbatim:** *"even shipped, if any of blocked reason, it is out of scope."*

Raised against the two live merchants `yfqnzd-89.myshopify.com` and `90h8bc-fh.myshopify.com`
(both **Shipped**, P1) found on the Step Matrix with the empty-catalogue error. The
arithmetic was already right — `actionableInScope` has subtracted every merchant-side block
since 2026-08-31 — but three places still **called a blocked merchant in scope**:

* `Merchant-Side Ingestion` → `Scope` printed **"In scope"** for rows found in the main
  scan. Every row on that sheet is blocked by construction, so the cell now says which
  population the row was FOUND in and never that it is workable:
  `Out of scope — blocked (found in the main scan)` ·
  `Out of scope — state/eligibility carve-out (opt-in probe) — merchant side still theirs to fix`.
* `Summary` printed `In scope (Index roster)` and `In scope — actionable (excl. Client
  Blocked re-OAuth)` — the second parenthetical was simply untrue (it excludes **every**
  merchant-side block, not the credential subset). Now three lines, with the subtraction on
  the face of the sheet: *In scope by state + eligibility (BEFORE the blocked carve-out)* ·
  *↳ Merchant-side BLOCKED (out of scope in ANY state, Shipped included)* ·
  *In scope — WORKABLE (state + eligibility − blocked)*. **No count moved.**
* The run log's `In scope (Index): N` now says the carve-out is applied after the index run.

`clientBlockedN` renamed to `merchantBlockedN` — it has held every merchant-side block since
2026-08-31, and the old name is what let the wrong Summary label survive.

⚠ **Also fixed: the 2026-09-21 spec was never running.** `tests/no-products-ingest.spec.ts`
was not in the `unit` project's `testMatch` in `playwright.config.ts`, so a green
`npm run test:unit` said nothing about it. Registered — the unit suite is 575 (was 560).

---

## Demo Build — Release Notes (2026-09-22)

### "No Clarity Project" — the merchants with no Clarity project on the SemantIQ Overview

**Ask, verbatim:** *"Can we add function that Clarity Projet is missing on sementIQ Overview.
I think there is some merchant missing the Clarity Project."*

The Overview tab links a merchant's Clarity project, and some merchants have none. The field
is `CosmosMetadata.clarityProjectId` — the same one `team-map.ts` resolves per adID and
reports as `No Clarity Project` — and the roster payload the export already holds carries it
for **every** merchant, so the whole fleet is checked with **no extra request and no Clarity
scraping**.

`clarityProject()` + `clarityProjectGaps()` in `mcp-validation.ts` are the one definition,
read by four surfaces: the **`No Clarity Project`** sheet, the **Summary**, the parse **run
log**, and **`GET /mcp/clarity-gaps`** (for the tab).

**Three states, never two.**

| State | Meaning |
|---|---|
| **Linked** | a non-empty `clarityProjectId` (`"undefined"` / `"null"` / `"n/a"` are placeholders, not ids) |
| **MISSING** | the blob was READ and carries no id — the finding |
| **UNKNOWN** | no CosmosMetadata column, an empty cell, or a blob that will not parse — **never counted as missing** |

The UNKNOWN split is the whole point: reporting an unreadable row as missing sends somebody
to create a project that may already exist.

**Scope.** Every merchant in the pull is SCANNED, but only in-scope merchants are LISTED —
an out-of-scope, not-eligible, unsafe or merchant-side blocked adID may not appear on a sheet
that is not its own (the rule six sheets broke on 2026-08-31, guarded by
`tests/export-scope.spec.ts`). Their gaps are **counted and named in the sheet header and the
Summary**, never silently dropped. In-scope membership is taken from `categorize`'s own
`result.inScope` rather than re-derived — re-deriving it from `exportScopeOf` alone missed the
safety carve-out and leaked an unsafe merchant onto the sheet.

One consequence worth knowing: an UNKNOWN row is *always* a carved-out count, never a listed
row — an unreadable CosmosMetadata also makes `isEligible` unknown, which puts the merchant
out of scope by the 2026-09-11 rule. The sheet is therefore the in-scope MISSING list.

Nothing here excludes anybody or moves any other count. Covered by
`tests/clarity-project-gap.spec.ts` (field reader · the three states · fleet counts ·
carve-outs counted-not-listed · the sheet and the Summary).

The MCP tab carries the same numbers as a tile strip (No Clarity project in scope · …on
carved-out merchants · UNKNOWN · Linked) with the first 200 rows and the reason on hover,
fed by `GET /mcp/clarity-gaps` — the same function, so the tab and the export cannot drift.

### The status-sliced pulls were Processing-ONLY — Merchant Testing was never in them

**Ask, verbatim:** *"Merchant-Side Ingestion seems not tracking merchant testing Process. Can
we add the Merchant Testing and Processing state for all existed export options? they will be
in scope."*

Not a sheet bug: `Merchant-Side Ingestion` never filtered by state, and the index run covers
every in-scope adID. The **population** was short. Both status-sliced datasets asked the
brand list for `status=Processing` only, so a Merchant Testing merchant was never pulled —
and every sheet built from that run, this one included, read as though none of them had a
blocker. Both states are main scope (P2 Merchant Testing · P3 Processing).

* New `WORK_STATUSES` in `retrigger-policy.ts`, **derived from `STATE_BANDS`** (the P2 + P3
  bands) rather than typed out again, so a renamed or added state cannot leave the pull
  behind while the sheets keep calling the population complete.
* `processing_nonmcp` → **Processing + Merchant Testing · Self Serve · non-MCP**;
  `processing_all` → **Processing + Merchant Testing · BA + MCP (all batches)**. Export
  slugs follow (`Processing+MT-…`). The `mcp` dataset is unchanged — it already pulls every
  state.
* The list API has **no OR**, and a filter it does not understand answers 200 with the whole
  fleet (Domain Rule 6) — so it is **one filtered request per status**, each re-asserted
  client-side, merged by adID, with the per-status counts logged
  (`Merged N brand(s) across 2 status pull(s) — Processing: a · Merchant Testing: b`).
* `fetchMcpBrands` now takes `requireStatus: string | string[]` and a `softFail` flag: one
  status contributing nothing is logged loudly and skipped, instead of failing the other —
  but a single-status dataset keeps its hard stop, and a connection/auth failure is still
  fatal either way.

Covered by `tests/merchant-ingest-all-states.spec.ts` — a blocked P2 and P3 merchant on the
sheet with their band, from the main scan, and `WORK_STATUSES` covering both without
dragging Shipped in.

### FOCUS — the sheets show the columns that answer their question

**Ask, verbatim:** *"can we cleanup to see, easy to find the important data only. currently
each sheet has too many column with it. sometime bit hard to find the real issue."*

`Test Failed` was 38 columns wide, `Shipped - Why Not BA` 27, `Merchant-Side Ingestion` 25 —
and the diagnostic tail (`Step to Fix · Onboarding Overall Time · Onboarding Start Time ·
Onboarding Complete? · Failed / Skipped Steps · Verification · False Errors · Attempt
Integrity`) rides on ten of them.

`focusWorkbook()` runs once, over the finished workbook, and **hides** every column a sheet
does not need. **Nothing is deleted** — the data is still in the file, every filter still
reads it, and one "select all → right-click → Unhide" brings it back. Deleting would delete
the evidence a verdict rests on, which is the opposite of what this workbook is for.

| Sheet | Before | Shown |
|---|---|---|
| Test Failed | 38 | 10 |
| Shipped - Why Not BA | 27 | 9 |
| Merchant-Side Ingestion | 25 | 10 |
| Missing Steps (Action) | 20 | 10 |
| EnrichmentStage2 Issues | 20 | 7 |
| Step Gaps | 18 | 7 |
| State Readiness | 19 | 8 |

Rules that keep it honest:

* **adID and Platform are never hidden** — that is the row's identity.
* **A sheet absent from the `FOCUS` map keeps ALL its columns.** The default is
  show-everything, so a NEW sheet is never quietly trimmed by a list nobody updated.
  `Step Matrix` (the 15-step grid IS the answer), `Readiness`, `Webhook Issues` and
  `JSON - Review` are deliberately untouched.
* **The trimming is announced, not discovered.** The Visual Summary gained a
  **WHERE TO LOOK** guide: every sheet, the question it answers, its row count, and
  `9 of 27 (18 hidden)` — plus how to unhide. A reader learns a sheet is trimmed from the
  first sheet, never by noticing a column is gone.
* Headers that carry a live count (`Scope — out-of-scope sweep ran: …`) match by **prefix**,
  so a count in a header never breaks the map.

**Two duplicate columns fixed while mapping them** (both pure noise — and you cannot tell
which of the two you are filtering): `Merchant Testing - Onb Errors` printed its own
`Step to Fix` / `Onboarding Complete?` / `Verification` **and** the ONB block's copies;
`buildSheet` inserted a `Platform` column into `Index` on top of the export's own. A guard
now fails if any sheet prints the same header twice.

Freeze panes were considered and are **not** possible here: SheetJS 0.18.5 does not write a
`<pane>` element, and post-processing the zip is what once made Excel flag the file as
needing repair. Covered by `tests/focus-columns.spec.ts`.

### JS disabled leaves the `Test Failed` sheet

**Ask, verbatim:** *"For the test failed, if JS disabled then not displayed in Test failed
sheet."*

A storefront with JavaScript disabled cannot run the harness at all, so the portal's "fail"
is **a test that never happened**, not a regression. Those rows were carried on the sheet
with `Testable = No — JS disabled` — and a column nobody filters is not a carve-out; they
sat at the top of a sheet people work from.

* `isNotTestable()` rows are now filtered out of `testFailedInScope` / `testFailedBlocked`,
  so they are off `Test Failed` **and** off its V1/V2 partition (both are cut from the same
  tagged rows, so they cannot drift).
* **UNKNOWN is not cut.** `isNotTestable` requires the failure timeline to SAY so
  (`NOT_TESTABLE_RE`). A merchant whose Discussion was never read has no timeline, stays on
  the sheet, and is never rendered as "not testable".
* **Removed, never dropped.** New Summary line — `↳ EXCLUDED — JS disabled: the harness
  cannot run … (still listed on 'State Readiness')` — the portal-reconciliation line adds
  both carve-outs back (`sheet + merchant-side blocked + JS disabled`), and every one of
  them is still on `State Readiness` with its failed test.
* The run log now prints the funnel instead of a number that disagreed with the sheet:
  `Test Failed — raw N → −a merchant-side blocked → −b JS disabled → M on the sheet`. (It
  had been reporting the raw count as the sheet's since the 2026-08-31 merchant-blocked
  carve-out.)
* `Not Testable Reason` left the FOCUS list — on this sheet it is now always blank. The
  column stays in the file, hidden.

Covered by `tests/test-failed-js-disabled.spec.ts`.

### "Any missing step except Enrichment?" — and the fleet-wide steps that hid the answer

**Ask, verbatim:** *"I am seeing 1256 merchant testing. need to figuare if there is any
missing steps except Enrichment and if issue is from Merchant side, then i need to moving to
Blocked on Merchant."*

Two things drowned that question out on the Merchant Testing worklist:

1. **Enrichment** — Missing before Live is by design, so it is on nearly every MT row.
2. **A step MISSING for the WHOLE FLEET.** On the 2026-09-22 run, `Entry Point Creation`
   and `Metadata Update` were MISSING for **1,267 of 1,267** merchants — *including all 175
   Shipped ones*. That is not 1,267 per-merchant gaps: the pipeline no longer reports those
   steps and **`EXPECTED_STEPS` is out of date**. They were manufacturing two fake gaps on
   every merchant in the fleet.

`fleetWideMissingSteps()` derives that **per run** (≥ `FLEET_WIDE_MISSING_PCT`, default 98%,
counting only merchants whose step table could be READ) — never hardcoded, so the day the
pipeline reports the step again it stops being fleet-wide on its own. It is never silently
dropped: the Summary names each one with its share (`Metadata Update — 1267 / 1267 (100%)`).

* `missingStepsExcludingEnrichment()` = MISSING − enrichment-family − fleet-wide.
  `undefined` in ⇒ `undefined` out: no step table read is not "no missing steps".
* `Merchant Testing - Onb Errors` gained **`Missing excl. Enrichment`** + the named steps,
  and merchants with a non-zero count **sort to the top**.
* The Summary gained a block: the fleet-wide steps with their share, how many MT merchants
  have a real missing step, broken down by step, and how many are enrichment-only.

On the live run that is **1 merchant** (Client Configuration) out of 1,005 — everything else
was enrichment or the two fleet-wide steps.

**…and when it IS the merchant's:** `Merchant-Side Ingestion` gained
**`Recommended State Change`** — `MOVE to Blocked on Merchant` only when the cause is
**determined** merchant-side AND the merchant is still in a worked band (P1–P3);
`Confirm first — the portal names no single cause` for an undetermined one (non-JSON page ·
empty catalogue), `Already Blocked on Merchant`, or the state's own reason. Moving a merchant
off a guess parks them, so an undetermined cause never says move.

**Reconciliation:** the `SafetyCheckStatus not Safe (removed)` Summary line was a single
number, so a portal count of 1,256 Merchant Testing against 1,005 on the sheets could not be
explained per state. It now breaks down by state.

Covered by `tests/missing-except-enrichment.spec.ts`.

**Follow-up (2026-09-23), ask:** *"Do we track the Processing Missing Steps as well?"* —
partly. Processing was already on `Missing Steps (Action)` (46 rows on the live run: 30
Enrichment · 5 AdvertiserEnrichmentConfig · 2 Enrichment Stage 2 status · 9 content-agent
steps the portal's own rollup names), on `Step Gaps` and on `Step Matrix`. What was Merchant
Testing-only was the *per-merchant* "anything missing EXCEPT enrichment?" answer.

That answer now lives on **`Step Matrix`**, which spans every in-scope state:
`Missing excl. Enrichment` + the named steps, merchants with a non-zero count sorted to the
top, and the frozen pane widened to keep them beside the adID. The Summary block is now
**per state** rather than MT-only. On the live run: Merchant Testing 6 of 1,008 (all
`Client Configuration`), **Processing 0 of 87**, Shipped 3 of 175.

⚠ Worth an ops eye: for Processing the portal's own `missingRequired` rollup names steps that
`EXPECTED_STEPS` does not know — `ContentIngestion`, `ContentIndexCreation`,
`ContentIndexingVerified`, `ContentAgentEnablement`, `AdvertiserSearchConfig`,
`Onboarded lifecycle status`. That is the **content agent** pipeline, and the two sources
disagreeing is exactly what the `Portal Missing Steps` column exists to show.

---

## Demo Build — Release Notes (2026-09-03)

### The retrigger guardrail — MISSING + never triggered, and nothing else

**Ask, verbatim:** *"I need create the Step retrigger guard rail that only see the never
trigger and missing and possible to not mistake the retrigger again."*

New module `tools/modules/retrigger-policy.ts` is now **the** answer to "may I fire this
step?", read by the Merchant Fixer's write path and by the `Missing Steps (Action)` sheet —
one rule, two surfaces, so the sheet can never promise a write the fixer refuses.

`stepRetriggerDecision()` clears a step only when **all** of these hold:

| Gate | Refusal code | Why |
|---|---|---|
| the merchant's state is in the selected priority bands | `out_of_priority` | a merchant nobody is working is not a candidate whatever its steps say |
| the step name is a valid retrigger key | `not_retriggerable` | POSTing a made-up `stepKey` is a fix run that quietly does nothing |
| the step is **MISSING**, not Failed / Skipped / no-status / N-A timing | `not_missing` | a FAILED step already ran — it has an error to read and an owner to bill, and the Step Failure Reasons map is sticky, so a "failure" is routinely a step that has since succeeded |
| it has **never** been triggered — ledger *and* Discussion, at **any** age | `already_triggered` | the 6h cooldown was a rate limit; this is an absolute one-shot. "Tried once and still missing" is a human's call, not a loop's — the row stays on the human work list (`retryable`), it is just never auto-fired |
| the history could actually be read | `history_unknown` | an unread history is UNKNOWN, and UNKNOWN is never an invitation to write |

**Two sources, not one.** `verifyHistory` (default ON) reads each candidate merchant's
Discussion before deciding "never triggered", because the hub ledger recorded **nothing**
for onboarding steps before 2026-08-21 — a clean ledger alone is not proof. With it off, or
when the Discussion cannot be read, the verdict comes back `never_triggered_unverified` and
is labelled `(unverified)` on the row, in the log, in the KPI strip and in the workbook.

**Asserted twice.** Once during detection (so the dry run tells the truth) and again
immediately before each POST, because the ledger grows *during* a run — an earlier merchant
in the same run, or a concurrent run, can make a minutes-old plan stale. Re-deciding at the
write, rather than re-checking a cooldown, is what makes "fired twice by mistake"
structurally impossible.

**Every refusal is named.** Per step, on the merchant row (hover), in the log, in
`heldByCode`, and on a new `Held by Guardrail` sheet — written even when empty. A held step
that showed only as a smaller number is exactly how one got re-fired the next run.

### `Safety Cleared Not Progressed` — we cleared them, then nobody went back

**Ask:** *"Create the new sheet about Safety block clearance requested
(FALSE_POSITIVE_CONFIRMED) but not in Merchant Testing or Shipped."*

The tail of the same operation as the guardrail work above. The safety-prompt standard
changed, blocks were disputed, and the safety side answered **`FALSE_POSITIVE_CONFIRMED`** —
the block was *wrong*. Most of those merchants then resumed onboarding and reached Merchant
Testing / Shipped. **The ones that did not are the finding**, and they were invisible on
every existing surface:

* `blockedonsafety` is in `OUT_OF_SCOPE_STATUSES`, so they are not in `inScope` — no
  readiness numbers, no buckets, no roster line, no case-log entry;
* their readiness signals look identical to any other blocked merchant's;
* the only trace that a human already ruled in their favour is a Discussion entry.

So the sheet **scans `allRows`, not `inScope`**. Scanning the in-scope set would have
returned an empty sheet and read as *nobody is stuck* — the exact opposite of the truth.

**Two independent sources, and the row names which one spoke.**

1. **The Discussion** — new `parseSafetyClearance()` in `product-index.ts`, following the
   `parseManualTriggers` pattern, read from the payload the index run already fetches (no
   extra call). Stored as `PiRow.safetyClearance`. `undefined` = the Discussion was not read
   (UNKNOWN); `[]` = read and clean. Those must never collapse — a merchant wrongly reported
   as never-cleared is one nobody goes back for.
2. **Every cell of the export row**, matched by value rather than against a known column
   list. If the portal starts writing the verdict into `SafetyCheckStatus`, a Cosmos field or
   a column nobody has added a key for, it is still found and the **column is named**. This
   is also why `pi === null` (no index run) excludes nobody — source 2 still applies.

Both regexes are env-overridable in the house style: `MCP_SAFETY_CLEARANCE_RE` (which entries
are clearance-related) and `MCP_FALSE_POSITIVE_RE` (which verdict confirms a false positive).
Prose spellings — `false positive confirmed`, `False-Positive-Confirmed` — normalise to the
one token so the column holds one vocabulary. The run logs one sample of the live wording so
the pattern can be tightened against reality rather than guessed at.

**Distinctions the sheet refuses to collapse:**

* **Confirmed vs merely requested.** A clearance entry with no verdict is a *request awaiting
  an answer* — waiting on the safety side, not on us. It is counted separately
  (`safetyClearanceRequestedNoVerdict`) and never folded into the stuck count, so "0 confirmed
  false positives" can never be read as "nothing is waiting".
* **Age unknown vs recent.** A clearance entry with no timestamp reports `ageDays: null` and
  prints *"UNKNOWN — the entry carries no timestamp"*. A blank or a `0` would both read as
  "just now", and "cleared three weeks ago and forgotten" is the whole point.
* **Ours vs theirs.** Merchant-side blocked rows are **kept** — like `Error Catalog`, this
  sheet is about a *signal*, not about who is in scope, and a merchant-side blocked merchant
  is one of the most likely to be stuck. But a `Whose side is it on?` column says so, because
  *"cleared and nothing is failing, it just never moved"* is ours to chase and *"cleared but
  their store is unreachable"* is not. Registered in the leak test's `ALLOWED` map with that
  reason.

**Written even when empty**, with a scan note *on the sheet* recording the population
scanned, which states were excluded as progressed, how many Discussions were actually read,
the exact patterns used, and the override env vars. An empty sheet has three possible
meanings — *nobody is stuck*, *the scan did not run*, *we never read the Discussion* — and
only one of them is good news, so the sheet says which.

Rows sort oldest-clearance-first (unknown age last). The dashboard gets a three-tile block —
Cleared/stuck · >7 days · Awaiting verdict — shown even at zero, because a zero here is the
good outcome and has to be visibly asserted rather than merely absent.

**Scope call, stated:** the request named Merchant Testing and Shipped, so those two states
are what counts as progressed. **Flighting is therefore listed** — it is live and arguably
progressed, but excluding a state the request did not name would drop rows on the reader's
behalf. It appears with its state and `P1` band on the row, so it reads correctly either way.

30 unit tests in `tests/safety-cleared.spec.ts`.

### Enrichment: a backlog is the system working, not stalling

**Ask, verbatim:** *"Please don't retrigger enrichment for merchant whose enrichment is
already triggered/queued. Retriggering it will not make it happen faster. Enrichment can
have a backlog, that's fine. Unless they have stalled or is not processing."*

Enrichment gets its own branch, and it **outranks** the never-triggered rule — a queued
enrichment is left alone even when nobody has ever fired it:

| Enrichment state | Verdict |
|---|---|
| Queued / In Progress, moving inside the stall window | `enrichment_running` — **left alone**, "retriggering will NOT make it happen faster" |
| Queued / In Progress, no movement past `ENRICHMENT_STALL_HOURS` (24) | `enrichment_stalled` — **fired**, it has stopped moving |
| Failed | `enrichment_not_processing` — **fired**, it is not in the queue at all |
| In Progress with **no timestamp** | `enrichment_age_unknown` — **not fired**; backlog cannot be told from stall |
| Missing below P1 | `enrichment_by_design` — enrichment does not run until the merchant is Live |
| Completed | `enrichment_completed` |

The live state is read from the onboarding summary's **own step table**, not from the
rollup — the rollup may still name Enrichment as failed from an earlier attempt while the
step itself is Queued right now. The step is authoritative for "is it processing?".

### Priority per state — the default scope is P1/P2/P3 only

| Band | States | Default | Note |
|---|---|---|---|
| **P1 · Live** | Shipped · Flighting | ✔ | enrichment is expected here and an SLA is running |
| **P2** | Merchant Testing | ✔ | steps still gate them; enrichment not triggered yet by design |
| **P3** | Processing | ✔ | a missing step is worth firing once |
| **P4 · Blocked** | Blocked on Merchant · Blocked on Safety | ✘ | the block sits upstream of every step, so a retrigger cannot clear it |
| **P5 · Out of scope** | Bug Fixing · Pending · Pending Analysis · Merchant Uninstalled · Store Unavailable · Waitlisted | ✘ | not an onboarding population — **shown with its data**, never worked |
| **Unknown** | anything else | ✘ | never folded into P1 and never quietly filed out of scope — its own band, its own count |

Non-default is **not** forbidden: ticking P4/P5 works them deliberately, which is a
different thing from falling into them by accident. A segment made entirely of one
non-default band (Blocked on Safety, Waitlisted, Pending Analysis) auto-ticks that band and
says so, because a segment silently filtered to zero rows reads as "nothing to do".

Every removed merchant is **counted and named** on the way out — per band, in the log, in
the summary, on a `Priority Bands` sheet. `Missing Steps (Action)` now sorts by band first
and carries `Pri` · `Priority (state band)` · `Auto-Retrigger (guardrail)` · `Guardrail
Reason` beside the existing human `Trigger Now?`. The two columns are cut from the **same**
decision object: `Trigger Now?` is the human work list, the guardrail column is what an
automated run will actually do, and the second is deliberately stricter.

### Dashboard: orange and grey are EXPECTED right now

**Ops, verbatim:** *"all 4 points are symptoms of the same cause: onboarding merchants that
were previously thought to be Unsafe. Since some of them are now safe by the new safety
prompt standards, we now have an influx of newly onboarded merchants. […] Orange is
currently translating as 'these merchants were in Blocked on Safety before and now just got
onboarded, their SLAs are overdue' -> completely expected. Gray is also expected because now
enrichment has a backlog."*

The Enrichment-by-state block on the MCP tab now carries a colour legend saying exactly
that, so the dashboard reads as one deliberate operation rather than two incidents:

* **Orange** — Missing enrichment on Shipped/Flighting (SLA overdue). Expected: these
  merchants sat in Blocked on Safety and were only just onboarded under the new
  safety-prompt standard, so their SLA clock started behind. The number is real; the alarm
  is not.
* **Grey** — enrichment queued / not yet applied. Expected: the same influx put a backlog on
  enrichment. Retriggering does not make it faster.
* **Red** — Failed. Never expected, in any state. This is the column to work.

The note names its date and says to remove it once the cohort has drained — an "expected"
banner that outlives its cause is how a real regression gets waved through.

35 unit tests in `tests/retrigger-policy.spec.ts` pin all of the above.

---

## Demo Build — Release Notes (2026-09-02)

### `JSON - Review` — parse failures are UNATTRIBUTED, and that is the finding

Reported off the Step Matrix: a wall of

```
collectionIngestion: The JSON value could not be converted to System.String.
                     Path: $[21].image.src | LineNumber: 0 | BytePositionInLine: 241750.
```

These were filed as **Ours** ("our deserializer"). That was a guess, and so was the
alternative. **The same trace is produced by two opposite causes and the message does not
say which:**

* the store served something other than the JSON we asked for — **theirs**; or
* the payload is perfectly valid and **our model is wrong** — `image.src` is typed as
  `System.String` and that store sends an **object** — **ours, a real defect**.

So they get their own bucket, nobody is billed, and **no merchant is excluded** — they stay
on every work sheet until a human decides.

| | |
|---|---|
| New verdict | **`JSON`**, kind `json_parse`, `determined: false`, **`excludes: false`** |
| Checked | **FIRST**, before any ownership rule — a parser trace never reaches the merchant-side rules |
| `merchantIngestBlocker` | explicitly refuses a JSON trace, so it can never carve a merchant out |
| Catalogue order | REVIEW → **JSON** → Merchant → Ours — both un-owned buckets at the top |

**Both surfaces are scanned**, as asked: the per-step error map on the **Onboarding Summary**
and the **Onboarding Status Detail** rollup. The same trace on both is **one** row.

#### The sheet — `JSON - Review`

One row per merchant × occurrence (deliberately **not** grouped — the Path and byte offset
differ per merchant and each is its own thing to look at): `adID` · **`Field (model
property)`** · `JSON Path` · `Step` · **`Found On`** · `Position` · `Error (verbatim)`.

> **`Field` is the column that answers the question.** It strips the array indices, so every
> `$[0]` / `$[9]` / `$[21] .image.src` collapses to **`image.src`** — which tells you whether
> this is ONE bug of ours or many merchants with odd data. On the live fleet
> (**1,071 merchants**): **13 merchants, 10 of them on `image.src`** — one property,
> ten stores. The other 3 are `'<' is an invalid start of a value` and `The input does not
> contain any JSON tokens` on Product Ingestion, which look storefront-side but are still
> not asserted as such.

> **The portal's OWN storefront verdict stays merchant-side.** *"returned a non-JSON payload
> (HTTP 200, content-type: none)"* is a diagnosis with HTTP evidence attached, not a stack
> trace — it keeps its `non_json` kind. Only the .NET **parser exceptions** moved.

Surfaced on the MCP export, the 🧩 Step Matrix export, `npm run woo:errors`, the Summary
(with the per-field breakdown) and a run-log warning.

**Tests** — `npm run test:unit` now runs **374**. `tests/error-catalog.spec.ts` (+8) locks
every JSON wording into the bucket, that none of them excludes a merchant, that a JSON
merchant is still present on Index / Readiness / Step Gaps / Step Matrix, the field/path/
position extraction from both surfaces, one-row-per-trace de-duplication, the portal's
storefront verdict staying merchant-side, and the sheet being written even when empty.

---

## Demo Build — Release Notes (2026-09-01)

### ⚠ Correction — a WooCommerce 5xx / 429 is the MERCHANT'S server, not ours

Reported: `branddffe-com-au` · `brande8d9-com` · `registeredsample-agency` ·
`brandc6dc-com` still on every work sheet, on

```
ProductIngestion (Failed to fetch products from WooCommerce API: Request failed with
                  status code InternalServerError)
ProductIngestion (Failed to fetch products from WooCommerce API: Request failed with
                  status code TooManyRequests)
```

Those were classified **Ours** — wrongly. The rule came from `classifyBlocker`, where
*"timeout / 500 / 502 / 503"* means **our** platform being transient. It was carried onto a
message where the status code was **returned by the merchant's own server**.

> **⚠ The discriminator is WHOSE SERVER ANSWERED.** WooCommerce is **self-hosted** — that
> origin belongs to the merchant, and only they can bring a 500 back or lift a 429 their host
> or security plugin is applying. **Shopify is a platform they do not run and cannot fix**, so
> a Shopify 502 or 429 stays **ours**, a retrigger on our side. Same status code, opposite
> owner, decided by `MERCHANT_ORIGIN_RE` (`woocommerce api` · `storefront for/request`).

| Kind | Signature (gated on the storefront marker) | What the merchant must do |
|------|---|---|
| **`origin_error`** | `status code InternalServerError` · `50[0-4]` · bad gateway · service unavailable · gateway timeout | check their host and error logs, bring the WooCommerce API back |
| **`rate_limited`** | `TooManyRequests` · `429` · rate limit | raise the limit, or allowlist our egress |

`OURS_INGEST_RE` now holds only what fails **inside our process**, where no server of theirs
ever answered: `OutOfMemoryException` · our deserializer · index capacity / Milvus. The
5xx and 429 signatures moved into `oursSignatures()` behind the same gate, so a WooCommerce
origin 500 is never labelled ours on the very row that correctly files it as the merchant's.

> **Also fixed while here:** the ours-5xx pattern only matched the unspaced
> `badgateway`/`internalservererror`, so **`Shopify API error: 502 Bad Gateway` fell to
> REVIEW** — reported as unclassified when it is squarely ours. Both spellings match now.

#### Matched by CLASS, after chasing three enum names one at a time

The .NET client writes the **HttpStatusCode enum NAME**, not the number — `status code
ServiceUnavailable`, `status code LoopDetected`. Adding them individually cost three separate
live misses: `ServiceUnavailable` (503), `Gone` (410), then `brandb47d-com` on
**`LoopDetected`** — HTTP **508**, the merchant's server reporting an infinite loop.

The whole **5xx class** is matched now, by number (`5\d\d`) or by any of the eleven .NET 5xx
enum names, so the next unseen spelling is already covered.

> **⚠ 5xx ONLY — and that asymmetry is deliberate.** A **5xx** is the merchant's server
> *failing*: unambiguously theirs. A **4xx** is their server passing judgement on the
> **request**, which may well be ours — the live example is `BadRequest` (400) on 5 merchants,
> which could equally be a malformed call from us. So 4xx codes are matched one rule at a
> time by the rules that know what they mean (401 `auth` · 403 `forbidden` · 404
> `rest_route` · 410 `store_gone` · 429 `rate_limited`) and anything else 4xx falls to
> **REVIEW** for a human instead of being assumed.

> **A more specific rule still wins.** `525` stays `tls` (Cloudflare's code for an origin SSL
> handshake failure) rather than collapsing into the generic 5xx bucket, because rule order
> puts it first.

**Tests** — `npm run test:unit` now runs **366**. Every 5xx enum name plus a bare `508`/`599`
is asserted to be `origin_error`, `525` to stay `tls`, each 4xx to keep its own kind,
`BadRequest` to stay unmatched (REVIEW), and a **Shopify** 5xx to stay ours.

**Tests** — `npm run test:unit` now runs **349**. The two wordings moved from the OURS list
to the MERCHANT list in `merchant-ingest.spec.ts` and flipped to `true` in the tab-vs-export
drift table, and Shopify 502 / 429 were added to the ours list so the platform-vs-origin line
is asserted in both directions rather than merely described.

---

### `Error Catalog` — every UNIQUE error, and the REVIEW bucket that drives the next rule

Rules only exist for wordings somebody has already seen. Everything else fell through
silently, which is how the .NET WooCommerce-client family sat unclassified for days. The
question this sheet answers is **"what distinct things are actually going wrong, and which
of them has nobody classified yet?"**

Anchor case — `opulentbysample-ro`:

```
collectionIngestion: The JSON value could not be converted to System.String.
                     Path: $[9].image.src | LineNumber: 0 | BytePositionInLine: 4013.
```

#### Grouping is by SIGNATURE, because raw text is unique per merchant

`errorSignature()` (`product-index.ts`) strips what varies merchant to merchant and keeps
what identifies the failure. Without it every occurrence is "unique" and the list is
worthless; over-normalise and real distinctions vanish.

| Blanked | Kept |
|---|---|
| `'shop.example'` → `'<host>'` (a quoted value with **no dot** becomes `'<val>'` — the portal quotes step names and states too) | **HTTP status codes** — `403`, `404` and `525` are different failures and must never merge |
| `cf-ray: a3157…-SEA` → `<ray>` · GUIDs → `<guid>` · the merchant's own adID → `<id>` | the wording itself |
| `$[9]` · `LineNumber: 0` · `4013` · `(host:443)` → `N` | |
| `Payload starts: <!DOCTYPE …>` → `payload starts: <page>` (per-merchant HTML) | |

So the anchor above and a `$[142] … BytePositionInLine: 91` on another merchant are **one
row carrying two merchants**, while a 403 and a 404 stay two rows.

#### Three verdicts — and REVIEW is an answer, not a fallback

`classifyIngestError(stepName, text)`:

| Verdict | Meaning | Excludes the merchant? |
|---|---|---|
| **Merchant** | a `MERCHANT_INGEST_RULES` signature, **on an ingestion step** | **Yes** — off every work sheet |
| **Ours** | an `OURS_INGEST_RE` signature (429 · 5xx · OOM · our deserializer · index capacity) | No |
| **REVIEW — unclassified** | **no rule matches this wording** | **No** |

> **REVIEW means nobody has decided whose problem it is**, so the merchant stays visible on
> every sheet until somebody does. Guessing would either hide a bug of ours or send a
> merchant an email about our own outage. `classifyBlocker`'s owner is offered as a **hint**
> and labelled *unconfirmed* — it is a heuristic on undocumented text, not a verdict.

> **A merchant wording on a NON-ingestion step is not filed as merchant-side.** The rules
> were written and validated against ingestion steps; firing them on `milvusProductIndex…`
> would exclude a merchant off a step the rule was never checked on.

> The anchor error is **Ours** — `The JSON value could not be converted to System.String`
> means the merchant's payload is valid JSON and **our model is wrong** (it types
> `image.src` as a string; that store sends an object). A real bug, and one that would have
> been buried by filing it as the merchant's.

#### The sheet

One row per signature, **REVIEW first, then by blast radius**: `Verdict` · `Blocker Kind` ·
`Cause` · `Merchants` · `Occurrences` · **`Excluded From Sheets?`** · `What To Do` ·
`Steps Affected` · **`Error (normalised signature)`** · **`Error (verbatim sample)`** ·
`Sample adIDs`. Both forms of the error are carried, because the signature is lossy by
design and the verbatim one is what you paste into a ticket.

**Scans EVERY failed step**, not just ingestion, plus the `not_reached` `errorDetails` — so
an index-capacity or enrichment failure is catalogued beside a storefront one.

| Surface | Where |
|---|---|
| **MCP export** | new `Error Catalog` sheet + a Summary block naming the REVIEW count and its top wordings |
| **🧩 Step Matrix tab** (`/sm/export`) | the same sheet for an ad-hoc adID paste — the onboarding-check path |
| **Run log** | `N unique error(s) — X REVIEW · Y merchant-side · Z ours`, then each REVIEW wording with its merchant count |

> The catalogue lists **excluded merchants too** — it is about the ERRORS, not about who is
> in scope, and the sample adIDs are how a wording gets reproduced. It is the one sheet
> besides their own two where a merchant-side adID legitimately appears.

**Tests** — `npm run test:unit` now runs **347**. New `tests/error-catalog.spec.ts` (25) locks
grouping in **both** directions — what must collapse (index/offset, host, cf-ray, adID, GUID,
payload preview) and what must not (403 vs 404 vs 525, DNS vs TLS, a quoted non-host) — the
anchor error classifying as Ours and never excluding, an unknown wording landing in REVIEW
with an unconfirmed owner hint, one row per signature across merchants and steps, and the
sheet's columns, ordering and Summary line.

---

## Demo Build — Release Notes (2026-08-31)

### The WooCommerce client's OWN wordings — a second producer the rules never matched

Reported live: merchants still sitting on the Step Matrix with errors that are plainly
merchant-side. The cause is that `MERCHANT_INGEST_RULES` was written against the
**storefront probe's** phrasing (*"Storefront for 'x' returned a non-JSON payload …"*),
while these come from the **.NET WooCommerce client** and share almost no vocabulary with
it — so nothing matched and nobody was excluded.

Both producers are matched now. The split, with the portal's text verbatim:

| Verbatim error | Verdict |
|---|---|
| `Request failed with status code NotFound` | **`rest_route`** — the WC REST endpoint 404s: plugin inactive, permalinks unset, or the storefront URL on record is wrong |
| `Request failed with status code Forbidden` | **`forbidden`** (new) — the store or its WAF refuses us |
| `No connection could be made because the target machine actively refused it. (host:443)` | **`refused`** (new) — nothing accepted the TCP connection |
| `No such host is known. (nutrisample.dk:443)` | **`dns`** — NXDOMAIN |
| `The requested name is valid, but no data of the requested type was found.` | **`dns`** — the name exists with no A/AAAA record |
| `The SSL connection could not be established, see inner exception.` | **`tls`** |
| `Request failed with status code 525` | **`tls`** — Cloudflare's own code for *origin* SSL handshake failure |
| `The input does not contain any JSON tokens. Expected the input to start with a valid JSON token…` | **`non_json`** — a page where the API should be, **CAUSE UNDETERMINED** |

> **⚠ HALF OF THAT LIST IS OURS, and none of it is excluded.** These read exactly like an
> ingest failure and match **no** rule, deliberately — filing one as the merchant's would
> both exclude the merchant *and* hide a bug we can fix:
>
> | Verbatim error | Why it is ours |
> |---|---|
> | `Request failed with status code TooManyRequests` | our throttle budget — back off / retrigger |
> | `Request failed with status code InternalServerError` | transient 5xx — retrigger |
> | `Exception of type 'System.OutOfMemoryException' was thrown.` | our service ran out of memory |
> | `The JSON value could not be converted to System.String. Path: $[0].image.src` | **our deserializer** — the merchant's payload is valid JSON, our model is wrong. A real bug |
> | `Index creation failed …: no available index resources in any region. Exhausted regions: westus2, eastus2, northeurope.` | index capacity — platform |

#### ⚠ The mixed case — `brand24a7-com`

One step carried **both**: a WooCommerce `NotFound` *and* `no available index resources`.
The 404 genuinely blocks the ingest, so the merchant-side verdict decides and the merchant
is excluded — but our index-capacity failure would then leave the work sheets with them.

New **`oursAlso`** on the verdict, surfaced as the **`⚠ Also OURS (not the merchant's)`**
column on `Merchant-Side Ingestion`, a Summary count, and a run-log warning naming the
adIDs. `OURS_INGEST_RE` never vetoes a merchant-side verdict — it only labels one.

> A bare `403` is `forbidden`, but **`bot_protection` still outranks it**, so a Cloudflare
> challenge keeps its specific cause and its *"allowlist our egress"* action.

#### The carve-out was applied SHEET BY SHEET, and missed six of them

Asked to confirm the exclusion actually held everywhere, an audit of the built workbook —
every sheet, every cell — found the excluded merchants still listed on **six**:
`Index` · `Readiness` · `Product_Index_Failures_List` · `Onboarding Failures` ·
`Failure Rollup` · `Verification`. Enumerating the sheets a reviewer happens to remember is
how that happened: the first cut filtered the seven work sheets it was thinking about.

The gate is now defined **once**, next to the workbook, and every sheet reads it:

```ts
const mbByAd = new Map((pi ?? []).map(r => [r.adID, isMerchantBlocked(r)]));
const mbAd   = (adID: string) => mbByAd.get(adID) === true;   // by adID
const mbRow  = (r: PiRow)     => mbAd(r.adID);                // by PiRow
const notMb  = (row: RawRow)  => !mbAd(cellVal(row, adIdKey));// by raw row
const piWork = pi.filter(r => !mbRow(r));                     // for the step sheets
```

Verified across all **20** sheets. A merchant-side-blocked adID now appears on exactly three,
each for a stated reason:

| Sheet | Why it keeps them |
|-------|-------------------|
| `Merchant-Side Ingestion` | their own worklist — the whole point |
| `Client Blocked (Re-OAuth)` | the credential subset keeps its named ops bucket |
| `Summary` | the carve-out is **reported, never silent** — the count and the adIDs |

> **`pi` is null before an index run, so nothing is excluded then.** The carve-out needs the
> onboarding payload to know who is blocked; guessing would be worse than showing.

> **A new sheet is covered the day it is added.** The test enumerates
> `wb.SheetNames` — not a hand-written list — and scans **every cell**, because a
> `Sample adIDs` cell on `Failure Rollup` or a line of Summary prose is a leak too. A new
> sheet must either filter or be named in the allowed list deliberately, and an allowed
> entry naming a sheet that no longer exists fails as a stale exemption.

#### The Step Matrix TAB had its own copy of the rule, and it drifted

Reported the same day: `brandfbd9-uk` (a TLS failure) was excluded from every export sheet
but still sat on the **Step Matrix tab**. The tab read `clientBlockedReason` directly, so it
removed only the *credential* case, while the export had moved to `isMerchantBlocked`.

`step-matrix.ts` now calls `merchantBlockedReason()` — the same function behind the export's
gate — so the two populations are identical by construction. The tab's filter option, KPI
tile, tooltip, row hover, log lines and its `Client Blocked (Re-OAuth)` export sheet
(renamed **`Merchant-Side Blocked`**) all say merchant-side now, and the log prints each
removed adID with its reason.

> A test pins the two together over ten wordings — six merchant-side, four ours — asserting
> `merchantBlockedReason() !== ""` (what the tab uses) and `isMerchantBlocked()` (what the
> export uses) agree merchant by merchant. Drift between two copies of one rule is what
> caused this, so it is now a test failure rather than a report.

**Tests** — `npm run test:unit` now runs **322**. `tests/merchant-ingest.spec.ts` (+22) locks
every string above in **both** directions — each merchant wording to its kind, and each of
the five ours-wordings to `undefined` / `isMerchantBlocked === false` — plus the mixed case,
the Cloudflare-vs-bare-403 precedence, and the new column and Summary line.

---

### Merchant-side blocked merchants are OUT OF SCOPE for the whole export

The `Merchant-Side Ingestion` sheet shipped on 2026-08-27 as a **view** that deliberately
moved no count: *"excluding it from the actionable set is a separate call"*. **That call has
now been made.** A merchant whose catalog cannot ingest until the merchant themself acts is
not work anybody here can pick up, and a fleet of them sitting at the top of every sheet is
what buries the blockers we can fix.

New `isMerchantBlocked()` (`product-index.ts`) is the union of the two merchant-side
verdicts, and it is now **the export's out-of-scope gate**:

```
isMerchantBlocked  =  isClientBlocked            (WooCommerce credentials not found → re-OAuth)
                   ∪  merchantIngestBlocker()    (suspended host · CDN/WAF · REST route ·
                                                  maintenance · DNS · TLS · store gone ·
                                                  API auth · non-JSON page)
```

| Surface | Before | Now |
|---------|--------|-----|
| Enrichment problem set (`enrichmentIssueRows`) | credential rows only | **the whole merchant-side population**, into `merchantBlocked[]` |
| `EnrichmentStage2 Issues` · `Enrichment Failed` rows | listed | removed |
| **State Readiness** — total, every bucket, the donut, the sheet | credential rows removed | **all of them removed** |
| `Step Gaps` · `Step Matrix` · `Merchant Testing - Onb Errors` | credential rows removed | **all of them removed** |
| **`Shipped - Why Not BA`** | listed with a `Client Blocked` gate | removed — the answer is the merchant, and it is already spelled out on their own sheet |
| **`Test Failed`** | listed, credential rows called out by name | **removed** |
| BA-upgrade gates, `actionableInScope`, every rate denominator | minus client-blocked | minus **merchant-side blocked** |

> **REMOVED, never dropped.** They keep **`Merchant-Side Ingestion`** (every row, with the
> cause, the merchant action, the host and the portal's own evidence) and
> **`Client Blocked (Re-OAuth)`** (the credential subset). The ⛔ KPI tile now reads
> **`Merchant-side blocked (excluded)`**, the Summary and Visual Summary carry the count,
> and the run log names it broken down by cause.

> **⚠ `Test Failed` no longer reconciles to the portal's raw count** — that was its whole
> job. The Summary keeps the arithmetic on the row underneath, so the portal figure is still
> derivable: `portal ≈ sheet + merchant-side blocked excluded`.

> **⚠ SCOPE IS UNCHANGED — only the consequence changed.** The same signatures match as on
> 2026-08-27: a **Shopify 502**, a timeout, a 429 or a Milvus failure on the very same
> ingestion step is **OURS**, returns `false`, and stays on every sheet. `false` is not
> "healthy" — it only means no merchant-side rule matched.

> **⚠ The `auth` rule matches a bare `401`/`unauthorized`, and it now REMOVES a merchant.**
> It was written for WooCommerce (`woocommerce_rest_authentication`, invalid consumer
> key/secret), but `\b401\b` also matches a **Shopify 401 UNAUTHORIZED** on ProductIngestion
> — which under the old view semantics was a cosmetic mislabel on one sheet and is now a
> disappearance from all of them. The classification is deliberately left as it was so the
> excluded population is exactly the sheet's population. Tightening `auth` to the
> WooCommerce-only signatures is a one-line change in `MERCHANT_INGEST_RULES` if a Shopify
> 401 should stay on the work sheets.

> **UNDETERMINED rows are excluded too, and never silently.** `non_json` — where the portal
> explicitly declines to name a cause — leaves scope with the rest, but the run log warns
> with its own count: *"⚠ N of them carry NO cause the portal would name — read
> Merchant-Side Ingestion before mailing those merchants."*

**Also** — `merchantBlockedReason()` returns the cause verbatim (`""` when not blocked, so it
doubles as the test) and is the one source for the BA gate detail; the Blocker Note now names
the specific merchant-side cause and its action instead of only the credential case; and
`PiStats` gains `merchantBlocked` · `merchantIngest` · `merchantIngestUndetermined`.

**Tests** — `npm run test:unit` now runs **299** (347 after the sections above). `tests/merchant-ingest.spec.ts` flips the
old *"NO existing count moved"* invariant into its opposite and locks: the union predicate in
both directions, the excluded adIDs absent from **seven** work sheets, their continued
presence on `Merchant-Side Ingestion`, the Summary carve-out line, State Readiness dropping
them from its total — and that the Shopify 502 merchant is still counted everywhere. Two
older fixtures that used a `Shopify 401` string now use a `502`, because a 401 fixture would
be excluded before the rule under test could be observed.

---

## Demo Build — Release Notes (2026-08-27)

### MCP Export — `Merchant-Side Ingestion`: the WooCommerce blockers no engineer can fix

`Client Blocked (Re-OAuth)` only ever matched ONE string — `woocommerce credentials not
found`. But the ingest fails on the merchant's own storefront in several other ways, and
every one of them needs the **merchant** to act:

```
productIngestion:    Storefront for 'samplestorefa.ir' returned a non-JSON payload
                     (HTTP 200, content-type: none) … Payload starts: <!DOCTYPE html> …
                     <title>Account Suspended</title>
collectionIngestion: … same store, same page …

productIngestion:    Storefront request for 'checklist.fakeshop.online' was blocked by
                     Cloudflare bot protection (HTTP 403, reason: cf-mitigated=challenge,
                     cf-ray: a3157de1da29b9aa-SEA). The request did not reach WooCommerce,
                     so merchant API credentials are not implicated; the merchant must
                     allowlist our egress.
collectionIngestion: … same store, different cf-ray …
```

New `merchantIngestBlocker()` (`product-index.ts`) scans the **ingestion steps** — failed
`*ingest*` steps, plus the `not_reached` `errorDetails` that carries the upstream reason,
the same two places `isClientBlocked` reads — and files each merchant under one cause:

| Kind | Signature | What the merchant must do |
|------|-----------|---------------------------|
| `account_suspended` | *Account Suspended* in the payload preview | restore the site with their host |
| `bot_protection` | Cloudflare · cf-mitigated · cf-ray · Akamai · Imperva · captcha | **allowlist our egress** in their CDN/WAF |
| `credentials` | *credentials not found* | re-OAuth — also on `Client Blocked (Re-OAuth)` |
| `rest_route` · `maintenance` · `dns` · `tls` · `store_gone` · `auth` | the usual storefront signatures | named per row |
| **`non_json`** | a page where the API should be, **and nothing else** | **CAUSE UNDETERMINED** |

> **⚠ SCOPED TO THESE SIGNATURES — a `Shopify 502`, a timeout, a 429 or a Milvus failure on
> the very same step is OURS** and never reaches this sheet. Hiding those would bury the
> single most common blocker we can actually fix.

> **⚠ The portal ENUMERATES the causes it could not distinguish**, and the first cut of this
> read that list as a finding:
>
> *"The cause is undetermined: it may be a maintenance page, redirect, **missing REST
> route** or origin error."*
>
> `missing REST route` has a rule, so a merchant the portal explicitly declined to explain
> was being filed as `rest_route`. `scannable()` now cuts that sentence out before any rule
> runs — **the payload preview after it is kept**, because a `<title>Account Suspended</title>`
> in there IS evidence. `classifyBlocker` got the same guard.

> **UNDETERMINED is never rendered as a cause.** `Cause Determined?` reads
> `NO — the portal names no cause; investigate before mailing the merchant`, those rows sort
> last, and the count is called out in the Summary and the run log.

#### The sheet

One row per **merchant** (not per step — the same cause on `productIngestion` and
`collectionIngestion` is one problem): `Blocker Kind` · `Cause` · **`What The Merchant Must
Do`** · `Cause Determined?` · `Storefront Host` · `Evidence (portal)` (HTTP · content-type ·
reason · cf-ray, quoted from the message, never inferred) · `Ingestion Steps Affected` ·
`Also on Client Blocked?` · `Blocker (verbatim)` · **`All Ingestion Errors (verbatim)`** ·
the shared onboarding block. Determined causes first, then grouped by kind.

> **NO EXISTING COUNT MOVED** — ~~and this population is a VIEW, not a carve-out~~.
> **SUPERSEDED 2026-08-31**: the separate call named here was made, and this population is
> now **fully out of scope** — off every sheet and every denominator. See the
> [2026-08-31 notes](#demo-build--release-notes-2026-08-31). The sheet itself is unchanged,
> and the credential rows still appear on **both** sheets, so this one remains the complete
> merchant-side list.

> **Written even when EMPTY**, so "no rows" reads as *nothing matched*, not *the classifier
> did not run*.

**Also fixed — a Cloudflare 403 was owned as an auth problem.** `classifyBlocker`'s
`/\b401\b|…\b403\b|…/` rule caught the CDN challenge and answered *"Store auth
expired/revoked — merchant reconnects the app"*, sending the merchant to fix a credential
the error text itself calls *not implicated*. Bot-protection, suspended-account and
non-JSON rules now sit **above** it.

**Tests** — `npm run test:unit` now runs **295**. `tests/merchant-ingest.spec.ts` (28 new)
rebuilds both anchor errors verbatim and locks: both ingestion steps folding into one row,
host/evidence/cf-ray extraction, suspended outranking non-JSON, the enumeration guard in
both directions, the credential row on both sheets, a Shopify 502 / timeout / 429 / Milvus
never landing here, a non-ingestion step never scanned, the empty sheet still being written,
the Summary breakdown — and that `In scope` did not move.

---

### ⚠ Fix — "Already Sent" always left ONE merchant behind, usually the FIRST

Reported: after pasting the sent list and clicking **Remove Already Sent**, one adID
survived every time — and it was almost always the first one, so that merchant got the
same email twice.

Both surfaces (**Email Tools** tab in `hub.html`, and standalone `clarity.html`) parsed a
paste the same way:

```js
raw.split(/[\n,]+/).map(s => s.trim().toLowerCase()).filter(Boolean)
```

Newline/comma + `trim()` is blind to everything a real paste carries, and **whatever it
carries lands on the LEADING token** — which is why the survivor was the first row.
Reproduced against the shipped code with the most common paste of all, the URL this tool
itself produces and the user copies straight back:

```
IN   https://clarity.microsoft.com/admin/ba/baEmailFinal?adIds=a.myshopify.com,b…,c…
OUT  [ "https://clarity.microsoft.com/admin/ba/baemailfinal?adids=a.myshopify.com",
       "b.myshopify.com", "c.myshopify.com" ]        ← b and c match, "a" never does
```

| Paste artifact | Where it lands | Old result |
|---|---|---|
| `?adIds=` URL prefix (the tool's own URL, re-pasted) | first token | no match |
| **U+200B** zero-width, copied out of an HTML table | first token | no match — `trim()` does **NOT** strip `​` |
| BOM · `"quotes"` · `- ` bullet · `1. ` numbering · trailing `;` | first token | no match |
| a `AdID` header cell from an Excel column copy | first token | parsed as an adID |
| a tab-separated second column (Brand) | every token | **no** match |

`emCanonId()` / `emParseIds()` (`hub.html`) and `canonId()` / `parseTextarea()`
(`clarity.html`) now canonicalise **both sides** — the queue box and the sent box — through
one rule: unwrap a pasted URL's `?adIds=` list, strip zero-width/BOM/quotes/bullets/
trailing punctuation, split on whitespace · `,` · `;` · `|`, drop header cells, take the
host off a bare store URL.

> **`https-` is not a scheme.** Only a real `scheme://` is stripped — adIDs legitimately
> START with `https-` (`shop-a7523f.myshopify.com`), and a leading-digit
> adID (`123store.myshopify.com`) is never mistaken for `1. ` list numbering.

> **An unmatched sent id is NAMED, never swallowed.** The result line now reads
> `✔ Removed 12 domains · ⚠ 1 not in queue: zzz-typo.myshopify.com`. A sent id that matches
> nothing means that merchant is **still in the queue and about to be emailed again** —
> the old "Removed N" gave a green tick either way, which is what let this run for so long.

**Tests** — `npm run test:unit` now runs **267**. `tests/email-adids.spec.ts` (23 new) lifts
the shipped parser out of **both** HTML files and runs the same suite against each: the URL
paste, the zero-width char, BOM/quote/bullet/header, the Excel tab paste, the `https-` and
leading-digit adIDs, dedup/lowercase, and end-to-end that a URL-pasted sent list clears the
whole queue with nothing reported unmatched.

---

## Demo Build — Release Notes (2026-08-26)

### Client-Blocked merchants removed from the step-table surfaces (MCP + Step Matrix)

`WooCommerce credentials not found` means the catalog can never ingest until the
**merchant** re-authorizes (re-OAuth) their store. Readiness has treated that as **fully
out of scope since 2026-07-27** — but the step-table sheets added 2026-08-24/25 read `pi`
directly and still listed them, so a fleet of merchants sat at the top of every work sheet
with `Product Ingestion — Failed` plus a cascade of downstream failures, all for **one
reason that is not ours**.

| Surface | Change |
|---------|--------|
| **`Step Gaps`** · **`Step Matrix`** (export) | client-blocked merchants removed from `gapMerchants` |
| **`Merchant Testing - Onb Errors`** | removed — a re-OAuth is not work on this list |
| **`onboardingErrorsByGroup`** | out of `total` **and** every bucket, into a new `clientBlocked` count. **Never folded into `clean`** — that would report a blocked merchant as healthy |
| **🧩 Step Matrix tab** (`ns="sm"`) | off the grid, off `withFail`/`withMiss`/`clean`, off the exported `Step Matrix` + `Step Gaps` sheets |

> **REMOVED, never dropped.** They keep the **`Client Blocked (Re-OAuth)`** sheet on both
> surfaces (the Step Matrix tab gains its own, written even when EMPTY so "no rows" reads as
> *none were blocked*, not *the carve-out did not run*), a ⛔ KPI tile, a
> `⛔ Client blocked (excluded)` filter option, a Summary block naming the count and the
> adIDs, and a run-log line. The dashboard tooltip says why the total moved.

> **⚠ Scoped to the CREDENTIAL error, not to ingestion failures at large.** A
> `Shopify 502` on Product Ingestion is ours and still lands on every sheet — removing
> those would hide the single most common blocker we can actually fix.

New `clientBlockedReason()` (`product-index.ts`) returns that ingestion error verbatim
(`""` when not blocked, so it doubles as the test) and is now the one source for the text
on the Client Blocked sheets, the BA gate detail and the Step Matrix tab. The tab has only
the onboarding-summary to go on — no Product Index verdict — so it fires on the
failed-ingestion-step branch, which is the primary signal anyway.

**Tests** — `npm run test:unit` now runs **244**. `tests/step-gaps.spec.ts` (7 new) locks
the reason text in both directions, absence from all three sheets, presence on Client
Blocked with the reason, the group counts, the Summary line, that an ingestion failure
that is **ours** still appears everywhere, and that the tab's rule fires off a raw payload.

---

## Demo Build — Release Notes (2026-08-25)

### Merchant Testing had no number anywhere — `onboardingErrorsByGroup`

Merchant Testing has **always** been in scope, and its onboarding errors have always been
on the detail sheets. But **every headline count was scoped to `shipped_flighting`**, so an
MT merchant whose onboarding run was broken existed only as a row somebody had to go
looking for. The population is now counted per state group, and MT gets its own worklist.

New `onboardingErrorsByGroup()` (`mcp-validation.ts`) buckets every **actionable** in-scope
merchant by `stateGroup`, one `OnbErrorGroup` each:

| Field | Meaning |
|-------|---------|
| `merchants` | ≥1 actionable onboarding error in this group |
| `failed` · `missing` · `noStatus` | merchants with ≥1 step in that state |
| `clean` | no actionable error |
| **`notIndexed`** | no `PiRow` — **UNKNOWN, never counted clean** |
| `total` | every actionable in-scope merchant in the group |
| `clientBlocked` | carved OUT of `total` and every bucket, counted on its own line |

> **⚠ ONBOARDING errors only — `enrichmentIssues` does not move.** The enrichment
> carve-outs are untouched: a **Missing** enrichment before Live stays *by design* (ops
> rule — enrichment does not trigger until the merchant ships and sets a non-zero rollout
> %), and a **Failed** enrichment stays tracked in every state.

> **Skipped and "Success but N/A timing" are NOT errors.** `actionableGaps()` keeps only
> `failed` · `missing` · `no_status`. Entry Point Creation is routinely Skipped and Brand
> Voice Configuration routinely reports no duration — counting those would put **every**
> merchant on the list. They are still visible on Step Matrix.

**`Merchant Testing - Onb Errors` sheet** — one row per MT merchant with ≥1 actionable gap,
worst first (a Failed step outranks a MISSING one, then most errors, then adID):
`Failed` · `Missing` · `No Status` · `Skipped` · `N/A` · `Worst Error` · `Step to Fix` ·
`Onboarding Complete?` · `Onboarding Status (portal)` · `Verification` + the shared
onboarding block.

> **Enrichment is deliberately NOT a column here.** A missing enrichment before Live is by
> design and would read as a defect on every single row.

**Summary + run log** — an `ONBOARDING ERRORS BY STATE` block naming each group's
`merchants / total · clean · notIndexed` with the failed/missing/no-status split, a warn
line pointing at the MT worklist sheet, and a separate warn for MT merchants that were
**not indexed** (UNKNOWN, never clean).

### 🧩 Step Matrix tab (`tools/modules/step-matrix.ts`, ns = `sm`)

The ad-hoc form of the export's `Step Matrix` sheet: paste **adIDs**, get the portal's
onboarding step table for each one as a grid — **one row per merchant, one column per
step** — without running the whole MCP pipeline to look at a list of merchants you already
have in hand.

| Aspect | Detail |
|--------|--------|
| **One rule, two surfaces** | `smCell()` mirrors the export's `matrixCell()`, and both read `EXPECTED_STEPS` / `stepGaps()` from `product-index.ts`. If they drift, the tab and the workbook start telling different stories about the same merchant — so a test locks them together. |
| **Closed cell vocabulary** | `SM_CELLS` — `Success · Success (N/A) · Failed · Skipped · MISSING · (no status) · n/a (Shopify only)`. One dropdown entry each, so the workflow is: filter a step column → select the adID column → paste. |
| **Why not `enrichProductIndex`** | That is the fleet pipeline — it also pulls readiness, the Discussion, webhooks and the case log for every adID. Here the question is only *what does the step table say*, so it fetches **one** endpoint per merchant (`onboarding-summary`) plus one batched brand search for Status/Platform. A 50-id lookup costs **~52 calls instead of ~200**. |
| **Routes** | `POST /sm/lookup {ids}` · `POST /sm/cancel` · `GET /sm/export` (Step Matrix · Step Gaps · Client Blocked). Reuses the shared `/ds/launch-chrome` + `/ds/check-cdp` CDP session. |
| **GUI** | Nav tab, textarea, a filter (`Has a Failed step` · `Has a MISSING step` · `Has any gap` · `Fully clean` · `Could not be read` · `⛔ Client blocked`), KPI strip, the grid, and **⧉ Copy adIDs** — copies exactly what the filter is showing, one per line. |
| **Caps** | `SM_MAX_INPUTS` (1000) · `SM_CONCURRENCY` (5) · `SM_ATTACH_TIMEOUT` / `SM_EVAL_TIMEOUT` (20 s). |

> **A row that could not be read is BLANK, and blank means UNKNOWN.** `found:false` carries
> the reason in `note` and gets its own KPI tile (`Could not read`) — it is never rendered
> as "no gaps", which would report an unreadable merchant as clean.

> `portalMissing` (the rollup's own `missingSteps`) rides beside the per-step `MISSING`
> cells derived from the step table, so the **two independent sources sit on one row** and a
> disagreement between them is visible.

**Tests** — `npm run test:unit` now runs **237**. `tests/step-gaps.spec.ts` (11 new) locks
the MT group counts (incl. `notIndexed` never folding into `clean`, and Skipped / N-A timing
never making the list) and that `smCell` and the export's `matrixCell` return the same value
for the same merchant across the closed vocabulary.

---

## Demo Build — Release Notes (2026-08-24)

### The step table becomes the yardstick — `Step Gaps` · `Step Matrix` · `Shipped - Why Not BA`

Every step sheet up to now scanned the steps that **were** in the payload. A step the
payload never carried has **no row on the Onboarding tab at all**, so no such scan could
ever have found it — and "this merchant has no failures" quietly meant "none of the steps
present are failing".

`EXPECTED_STEPS` (`product-index.ts`) is the portal's **full 15-step table**, in its own
order and wording, confirmed against a live all-Success merchant on 2026-08-24:

```
Webhook Registration *          Product Ingestion            Collection Ingestion
Milvus Product Index Creation   Milvus Collection Index Creation
Search Configuration            Brand Voice Configuration    Shop Policies Configuration
Client Configuration            Set Configs on CosmosDB      Enrichment Pipeline
Entry Point Creation            Metadata Update              Enrichment Completion
Enrichment Trigger Index                                     * Shopify only
```

| Rule | Why |
|------|-----|
| Matching is by **normalized label OR key alias** | `stepName` is the reliable field; the camelCase keys are only partly confirmed live |
| A payload step matching **nothing** is reported as `extra` | never dropped — an unknown step is a finding, not noise |
| **`shopifyOnly`** — webhooks do not exist on WooCommerce (`POST /api/brands/webhooks` answers *"The advertiser is on a non-Shopify platform"*) | the step is absent **by design** there; reporting it missing would manufacture a gap on every Woo merchant |
| An **empty platform** skips the Shopify-only steps rather than assuming them present | the same UNKNOWN rule used everywhere else |
| Override with `MCP_EXPECTED_STEPS` (`"Label\|key1;key2, Label2*\|key3"`) | `*` suffix on a label = Shopify only |

`stepGaps(piRow, platform)` returns every expected step that is not a clean Success, in
triage order — and **`undefined` (not `[]`) when there is no `PiRow`**, because "no gaps"
would be a claim the data does not support:

| # | `StepGapKind` | Reads as |
|---|---------------|----------|
| 1 | `failed` | Failed |
| 2 | **`missing`** | **MISSING (no row in the Onboarding tab)** — the population that was invisible |
| 3 | `no_status` | N/A — present but no status reported |
| 4 | `skipped` | Skipped (did not run) |
| 5 | `na_timing` | Success, but Time Elapsed is N/A |

#### The three sheets

| Sheet | Shape | For |
|-------|-------|-----|
| **`Step Gaps`** | one row per **merchant × gap**, worst first **across** merchants — `Step Name` · `Gap` · `Step Status` · `Time Elapsed` · `Severity` · **`Why`** · `In Expected List?` + the onboarding block | reading *what broke*, with the error text |
| **`Step Matrix`** | one row per **merchant**, one column per step — `Failed` · `Missing` · `Skipped` · `N/A` · `Total Gaps` · **`Portal Missing Steps`**, then the 15 step columns | **building a list**: filter `Product Ingestion = Failed`, select the adID column, paste |
| **`Shipped - Why Not BA`** | one row per **Shipped merchant**, cross-tabbing `All Readiness Green` against `Step Gaps` | the question the dataset exists to answer |

> **`Step Matrix` deliberately carries NO error text.** A wall of prose is exactly what makes
> a sheet hard to filter and paste from; the text is one sheet away on `Step Gaps`.

> **WORKING STATES ONLY** — Shipped · Merchant Testing · Processing. A merchant that has not
> entered onboarding has no steps *by design*, and listing them would drown the sheet.

**`Shipped - Why Not BA`** exists because **every Shipped merchant in an `experience=MCP`
pull is by definition not yet upgraded** (upgrading drops it out of the pull), so the
question is never *how many* but *what is different about the ones that already look ready*.
Its verdict column has four values, and the interesting one is the third:

| Verdict | Meaning |
|---------|---------|
| `Blocked — <gate>` | a readiness gate is not green. `Blocking Gate` uses the **same cascade order** as `computeBaUpgradeReport`, so the two surfaces can never disagree about which gate owns a merchant |
| `NO BLOCKER FOUND` | every gate green **and** every expected step a clean Success — nothing here explains why it has not upgraded |
| **`Readiness GREEN but <N failed · M missing>`** | **readiness says ship it, the step table says something never ran.** This combination is invisible on every other sheet |
| `UNKNOWN — not covered by the index run` | no readiness or step data was read for this merchant — never counted ready |

### Waitlisted is out of scope again

`waitlisted` is **back** in `OUT_OF_SCOPE_STATUSES` (it was removed 2026-06-18; that is now
reversed, per request). A Waitlisted merchant has not entered onboarding, so every readiness
signal on it is absent **by design** and reads as a problem it is not. It is out of the
product-index run, the enrichment buckets, State Readiness, the roster / case log and the
BA-upgrade roster — exactly like the other statuses in that set.

### Workbook consolidation — eight sheets removed, none of the data with them

Each removed sheet was a **narrower re-cut** of one that carries strictly more. Every row is
still one AutoFilter away, and **every underlying stat is still computed** — the KPI tiles,
Summary blocks, dashboard tiles and run-log lines read from stats, never from these sheets,
so **no number moved**.

| Removed | Reproduce it by |
|---------|-----------------|
| `BA Upgrade Ready` | `Shipped - Why Not BA` → `Verdict = NO BLOCKER FOUND`. Its unique columns (`Last Test At` · `Session`) moved there; `baReady` still feeds the KPI tile, the Summary and `baTestFailed` |
| `Missing Steps` | the portal rollup now rides on `Step Matrix` as **`Portal Missing Steps`**, beside the per-step MISSING cells derived from the step table — so the two sources sit on one row and a disagreement is visible. The work list with the retrigger history is still its own sheet, `Missing Steps (Action)` |
| `Enrichment Failed` | `EnrichmentStage2 Issues` → `EnrichmentStage2 = Failed`. Its only extra columns (Onboarding cross-check · step timing · total time) are now on that sheet for **every** verdict, not just Failed |
| `Not Live (Enr Skipped)` | `EnrichmentStage2 Issues` → `Blocker Source = Expected (not live)`, with the skip reason spelled out in the Enrichment Blocker cell |
| `BrandVoice Missing` · `ClientConfig Missing` | `Readiness` → `BrandVoice = Missing` / `ClientConfig = Missing`, which carries strictly more (Platform · Merchant Created · SafetyCheck · EnrichmentStage2 · Webhooks · Next Step) |
| `Test Failed V1 Green+Onbrd` · `Test Failed V2 Incomplete` | `Test Failed` → the `Variation` column. The two sheets **partition** that sheet exactly (locked by a test), so they were the same ~30 columns written three times |
| **`RDY <state>` — one sheet per state** | **one `State Readiness` sheet.** The per-state sheets had identical columns and already carried a `State` column, so splitting them bought nothing but ~7 tabs to hunt through. Rows stay in the same state order, so the reading order is unchanged |

**Tests** — `npm run test:unit` now runs **226**. `tests/step-gaps.spec.ts` (40 new) rebuilds
the live 15-step reference merchant and locks: `EXPECTED_STEPS` against that table, each gap
kind in both directions, `undefined` vs `[]` when there is no `PiRow`, the Shopify-only step
never reported missing on WooCommerce (and never assumed present on an empty platform),
Waitlisted leaving every scope, the three new sheets' contents and row order, and the
consolidation — that each removed sheet's population is still reachable by the documented
filter, and that no count moved.

---

## Demo Build — Release Notes (2026-08-22)

### ⚠ Fix — `Enrichment Blocker` went BLANK for every non-ingestion cause

Reported: ~200 merchants on **EnrichmentStage2 Issues** with no error in the blocker
column. The cause is one line — `enrichmentBlockerFor` only ever scanned steps whose
name matched **`/ingest/`**:

```ts
const ing = (piRow.failedSteps ?? []).find(s => /ingest/i.test(s.stepName));
```

`productIngestion` and `collectionIngestion` match. **`productIndexCreation`,
`milvusProductIndexCreation`, `milvusCollectionIndexCreation`, `enrichmentTriggerIndex`,
`shopPoliciesConfig`, `searchConfig` and `Advertiser eligibility check` do NOT** — so a
merchant blocked on any of them fell through every branch and got `""`. The failure was
sitting in `failedSteps` the whole time; nothing read it.

> **A blank cell meant FIVE different things**, and no reader could tell them apart:
> the failing step was not an ingestion step · a required step is **MISSING** rather than
> failed (so it has no row to scan at all) · the merchant was never covered by the index
> run · the Discussion could not be read, so an "enrichment skipped" reason could not have
> shown · or genuinely nothing is wrong. Two of those are real blockers being hidden, two
> are **UNKNOWN**, and exactly one is "no cause" — the actionable retrigger case.

**The column is never blank now.** Every failed step is scanned (ingestion still wins —
it is the upstream gate — and the rest are reported with `(+N more failed steps)`),
missing steps are named, and each UNKNOWN says which it is in words.

New **`Blocker Source`** column splits the populations with one AutoFilter:

| `Blocker Source` | Meaning |
|---|---|
| `Failed step (ingestion)` | the upstream catalog gate — unchanged behaviour |
| **`Failed step (other)`** | **the population that was blank** — productIndexCreation, milvus\*, eligibility, config steps |
| **`Missing step`** | never ran rather than failed: *"AdvertiserEnrichmentConfig — enrichment cannot run until it is registered"* |
| `Enrichment skipped (discussion)` | the portal's own skip reason, verbatim — unchanged |
| `Expected (not live)` | Missing before Live, by design — unchanged |
| **`No blocker — RETRIGGER`** | clean payload, Discussion read, no skip event. **Nothing is blocking it; enrichment simply never ran** |
| **`UNKNOWN — not indexed`** · **`UNKNOWN — discussion not read`** · **`UNKNOWN — payload unreadable`** | never rendered as "no cause" |

> **`discussionRead` is new on `PiRow` and is load-bearing.** An absent
> `enrichSkipReason` used to mean either *"read it, there was no skip event"* or *"the
> fetch 401'd"* — opposite conclusions rendered identically. A 401/429/5xx now lands in
> `UNKNOWN — discussion not read` instead of being reported as a clean merchant.

> **A verified-FALSE error is never the blocker** (see the double-verification build
> below). A sticky reason on a step that has since succeeded is not why enrichment did
> not run; the cell says `No blocker found (the N error(s) the portal shows on this
> merchant were verified FALSE — see the Verification sheet)`.

**Run log** — a `Enrichment blockers — Failed step (other): 137 · Missing step: 41 · …`
breakdown on every run, plus warnings naming the UNKNOWN merchants and counting the
RETRIGGER candidates, so the answer is readable without opening the workbook.

**Tests** — `npm run test:unit` now runs **186**. `tests/enrichment-blocker.spec.ts`
(20 new) covers all five non-ingestion steps, ingestion still outranking them, a MISSING
step, each of the three UNKNOWNs, the retrigger case, a false error never being reported,
that the by-design and skip-reason rules did not move — and the invariant: **no row on
the sheet has a blank blocker or a blank source.**

---

## Demo Build — Release Notes (2026-08-21b)

### MCP — DOUBLE VERIFICATION on every failure claim (`tools/modules/verify.ts`)

The Onboarding tab publishes a failure **three different ways**, and they routinely
disagree — because one payload accumulates state across retry attempts:

| # | Surface | Behaviour |
|---|---------|-----------|
| 1 | **Step Failure Reasons** — the per-step `errorMessage` map | **STICKY.** A step that failed in June and succeeded in August still carries June's error text. |
| 2 | **Failed Steps (N)** — `onboardingOverallStatus.failedSteps` | the portal's own rollup list |
| 3 | **the step table's Status** | Success · Failed · Skipped, per step |

Live anchor case — `brand25bf-com`. Step Failure Reasons carries **two** entries
while Failed Steps reads **(1)**:

```
collectionIngestion    ⚠ Value cannot be null. (Parameter 'source')
productIndexCreation   ⚠ Index creation failed … no available index resources …
Failed Steps (1):      Enrichment Stage 2 status: Failed

Collection Ingestion            Failed    3.479     ← real: its own row says Failed
Milvus Product Index Creation   Success   0.595     ← the index DID get created
```

`collectionIngestion` is real. **`productIndexCreation` is a FALSE ERROR** — the portal's
Product Index pill is green (`productIndexCreation.success || milvus….success`, the rule
`classify()` has mirrored since 2026-07-06), so that reason belongs to a superseded
attempt. Reading the reason map alone reports **two** blockers where there is **one**.

#### 🚦 The rule

> **A failure needs TWO agreeing sources. One source alone is a CLAIM, not a fact — and
> it is labelled as such, never silently promoted and never silently dropped.**

| Verdict | Meaning |
|---------|---------|
| **confirmed** | ≥2 sources agree (status Failed **+** a reason, or **+** the rollup) |
| **stale** — *FALSE ERROR* | a reason contradicted by the step's own CURRENT status, **or** superseded because a sibling step satisfied the same milestone |
| **disputed** | the portal's OWN rollup says Failed while its OWN step table says Success |
| **unverified** | only one source could speak — step absent from the tab, Skipped, or a status with no error text. **UNKNOWN — never "fine", never "failed".** |

> **`stale` NEVER removes a row from `failedSteps`.** The 2026-08-17 fix made the rollup
> authoritative precisely because reading step objects alone MISSED real failures;
> flipping that here would re-open the bug. What changes is *what is reported as the
> current blocker* — `stepToFix`, the tab dump, the Failure Rollup — and every verdict is
> handed to the export, so the numbers stay auditable.

> **⚠ A rollup-vs-status contradiction is DISPUTED, not FALSE.** Both are
> portal-published and neither is checkable from the payload, so **no count moves** and a
> human breaks the tie. Only a *reason* (the sticky map) contradicted by a Success is
> called false — which is exactly the `brand25bf-com` case.

**Supersede pairs** — `productIndexCreation ↔ milvusProductIndexCreation` and
`collectionIndexCreation ↔ milvusCollectionIndexCreation` (override
`MCP_SUPERSEDE_PAIRS="a:b,c:d"`). Either succeeding makes the other's error history.
**Both failing stays a real, confirmed failure.**

**Enrichment Stage 2** has no step row in the tab, so its rollup entry is cross-checked
against its independent home — the **Readiness tab**: `Failed` there ⇒ confirmed;
`Completed` ⇒ disputed (the Readiness tab is the authority for buckets, the rollup is
not); nothing returned ⇒ **unverified, explicitly not "fine"**.

#### ⏱ Attempt integrity — the second axis, and *why* reasons go stale

`attemptEvidence()` clusters every step timestamp (gap > **6h**, `MCP_ATTEMPT_GAP_HOURS`,
starts a new attempt). On the anchor merchant that finds **four** windows — Jun 24 (the
header Start Time), Jul 16 (Enrichment Pipeline), Aug 20 (the main run), Aug 21 (a lone
Collection Ingestion retry) — and reports all three consequences instead of presenting
any one number as the truth:

| Signal | On this merchant |
|--------|------------------|
| steps whose status is left over from an older attempt | `Enrichment Pipeline (35d older)` |
| the header **Onboarding Start Time** dating attempt 1, not this run | Jun 24 vs an Aug 20 earliest step |
| **"Overall Time Elapsed - Without Enrichment"** summing every attempt | header reads **8.56 mins**; the step table sums **4.90**; the newest attempt alone is **3.479 s** |

> **No timestamps at all ⇒ `attempts: 0` and "attempt history UNKNOWN"** — never
> "single attempt", which would assert a clean history the payload never claimed.

#### Where it shows

| Surface | Added |
|---------|-------|
| **Every per-merchant sheet** | The shared onboarding block gains **`Verification`** (filter: `1 FALSE` · `1 disputed` · `Not verified`), **`False Errors (verified stale)`** and **`Attempt Integrity`** — a false error misleads wherever it is read, not only where steps are listed. |
| **New `Verification` sheet** | One row per merchant × claim, worst first (FALSE → disputed → unverified → confirmed): Step · Verdict · **Claimed By** · Step Status (own) · Claim Text · **Evidence** · Step Ran At · Age vs newest step · Attempts in payload. A merchant with **no** claims still gets a row, so "absent from this sheet" is never ambiguous between *verified clean* and *never verified*. |
| **`Failure Rollup`** | Blast radius now counts **verified** failures — a phantom step can no longer sit at the top of the fix queue. `False Errors (excluded)` and `Reported by portal` sit on the same row, so the divergence from the portal's raw count is visible, not hidden. |
| **`Onboarding Failures`** | `Failed` → **`Failed (verified)` · `False Errors` · `Reported by portal` · `Verification` · `Attempt Integrity``**. Split, never substituted. |
| **`Step to Fix`** | Skips false errors — *"Collection Ingestion — Value cannot be null (1 false error excluded)"*. If **every** failure is false it still names one, rather than reading empty on a merchant the portal shows red. |
| **`Step Health`** | `2 failed · 1 false · 1 skipped`; a false-only merchant reads **`1 false (no real failure)`** — never folded into `Clean`. |
| **Onboarding tab dump** | A sticky reason next to a Success now prints `⚠ FALSE ERROR (superseded): …` / `⚠ DISPUTED: …` instead of reading like a live failure. |
| **Summary + run log** | Claims made · confirmed · FALSE (+ merchants) · disputed (+ merchants) · unverified · multi-attempt payloads · **merchants not verified at all** (payload unreadable — UNKNOWN, not clean). Printed on **every** completion path: "0 failures" only means something next to how many claims were checked to get there. |
| **Dashboard** | A **Double verification** tile row — Confirmed · False errors · Disputed · Unverified — with a sub-line naming the multi-attempt payloads. Index-run only, so it stays hidden before a run rather than showing a misleading 0. |

**Tests** — `npm run test:unit` now runs **166**. `tests/verify.spec.ts` (40 new) rebuilds
the anchor payload verbatim and locks: the two reasons splitting into one real + one
false, the elapsed and Start-Time disagreements, the user rule (*Product Ingestion
Success ⇒ its leftover reason is false*) and its inverse, rollup-vs-status staying
**disputed** (never silently dropped — the 2026-08-17 regression guard), supersede pairs
in both directions and when both fail, the Readiness cross-check in all three states,
UNKNOWN never resolving into a verdict, attempt clustering, and the workbook: the sheet
exists, the rollup keeps both counts, the block reaches every sheet, and no column drifted.

---

## Demo Build — Release Notes (2026-08-21)

### Processing + Merchant Testing — missing steps, retrigger history, enrichment failures

Opening **Processing** and **Merchant Testing** as working states raised three questions the
export could not answer: *which missing steps do I actually need to take care of · did I
already trigger this one, and when · and what does "enrichment missing" even mean before the
merchant is Live.*

#### ⚠ The gap: onboarding-step retriggers were NEVER recorded

`retrigger-ledger.json` only carried the **guarded** kinds (`brandvoice`, `safety`).
`retrigger-onboarding-step` and webhook registrations wrote nothing at all — so "have I fired
this step before?" was **unanswerable**, and the same missing step got re-triggered run after
run, burning the very Shopify budget the guard exists to protect.

| Change | Detail |
|--------|--------|
| **Record everything** | Onboarding writes land as `onboarding:<StepKey>`, webhooks as `webhooks`, both with `guarded:false`. |
| **Quota arithmetic unchanged** | `hourlyUsed()` counts only guarded entries, so the hourly cap keeps the meaning it has had since 2026-07-16. The unguarded volume is reported separately (`hourlyUnguarded()`) rather than silently tightening the budget. |
| **Legacy entries** | Ledger rows written before the flag existed have none; they are all brandvoice/safety, so an absent flag reads as **guarded** — historical usage is never dropped out of the cap. |
| **Step cooldown** | New `RETRIGGER_STEP_COOLDOWN_HOURS` (**6h**, longer than the 2h advertiser cooldown — a step needs time to actually run). Merchant Fixer now **skips** a step fired inside it: `skipped ProductIngestion (already retriggered 2h 10m ago · 6h step cooldown)`. A fired step reports its history: `retriggered ProductIngestion (attempt 3; previous 4d 2h ago)`. |
| **One definition** | `STEP_KEYS` / `toStepKey()` moved to `retrigger-guard.ts` — the valid-key list and the history keys now agree by construction instead of by two copies. |

#### 🔎 The better source — "triggered manually" in the Discussion

The ledger only knows what **this hub** wrote. The portal posts a Discussion entry whenever a
step is retriggered **by hand**, so that is the authoritative history: it covers a teammate
clicking the portal or an ops escalation, and it reaches back past the ledger.

`parseManualTriggers()` (`product-index.ts`) scans each brand's Discussion for
`MANUAL_TRIGGER_RE` (*triggered manually · manually triggered · manual (re)trigger ·
retriggered manually*; override `MCP_MANUAL_TRIGGER_RE`) and records `{ at, user, step, text }`
on `PiRow.manualTriggers`. The step is resolved against the retrigger API's own `STEP_KEYS`,
matching prose spellings too (*"Product Ingestion was manually triggered"* → `ProductIngestion`).

| Rule | Why |
|------|-----|
| **The more recent source wins**, and the sheet names it — `hub ledger` · `discussion (manual)` · `hub ledger + discussion (manual)` | two histories, neither complete on its own |
| **An entry naming NO step never suppresses a step** | it proves *something* was fired; suppressing the wrong step leaves a merchant waiting for a trigger nobody sent. It is reported in its own column instead |
| **The Discussion is pulled for any merchant with a missing/failed step** | previously Shipped-only (for the test verdict). Test fields are still written **only** for the adIDs the run was asked about, so the Test Failed floor does not move. The extra calls are counted and logged |
| **First match is dumped once per run** | the exact portal wording is unconfirmed, so the log prints a sample (`step read as: …`) rather than letting the column read empty forever |

> **A blank "Last Triggered" means NO RECORD — not "never fired".** Nothing was recorded for
> onboarding steps before today, and a Discussion that could not be read hides manual
> triggers entirely. Both cases say so on the row (*"…and this merchant's Discussion was not
> read, so a manual trigger would not show"*) and in the run log, instead of implying a clean
> slate.

#### 📋 `Missing Steps (Action)` — the work list

One row per **merchant × missing step**, ordered never-triggered → tried-and-still-missing →
cooling → by-design:

| Column | Contents |
|--------|----------|
| `State` · `State Group` | **Processing is now its own group**, not folded into "Other" |
| `Missing Step` · `Step Key (retrigger API)` | the portal's name, and the key the retrigger API accepts — `(not retriggerable)` when there is none |
| `Expected (by design)` | `Yes — enrichment waits for Live` |
| **`Trigger Now?`** | `Yes — never triggered` · `Yes — last triggered 4d 2h ago, still missing` · `No — triggered 40m ago (6h step cooldown)` · `No — by design until Live` · `No — not retriggerable` |
| `Last Triggered` · `Last Triggered (ago)` · `Triggered (times)` · `Trigger Source` | the ledger **and** the Discussion's manual triggers, newest wins |
| `Manual Trigger (Discussion)` · `Manual Triggers — merchant (no step named)` | the verbatim entry, who posted it, and when |

> **A step with no valid key is never POSTed blind.** `retrigger-onboarding-step` rejects
> anything outside its list, so `Advertiser eligibility check` is surfaced as *investigate
> manually* rather than sent as a made-up `stepKey` that silently does nothing.

The old per-merchant `Missing Steps` sheet stays, now carrying `State`, `To Trigger` and
`Expected (by design)` counts.

#### Enrichment before Live: Missing is by design, **Failed is not**

Enrichment does not run until the merchant is Live (the merchant sets their own rollout %;
at 0% they have not shipped) — the same rule `isLiveState` has applied to the case log since
2026-07-15. So on Processing / Merchant Testing a **Missing** enrichment is expected and is
carved out of the work list, the Summary bars and the run-log warnings.

> **A FAILED enrichment is never "expected".** Something ran and broke, and that is worth
> reading in any state — it is the one enrichment signal to watch *before* a merchant goes
> Live. New **`Enrichment Failed`** sheet (all states, one row per merchant: state group ·
> Readiness vs Onboarding status · blocker · step timing), a Summary breakdown by state
> group, and a run-log line naming the not-live failures.

**Dashboard** — the *Enrichment by state* table gains a **Processing** row (Missing rendered
muted on the non-live rows, with a tooltip saying why), plus a **Missing steps & enrichment**
tile row: **Steps to trigger · In cooldown · Enrichment failed**, with a sub-line for the
by-design carve-out and the not-live failures. Index-run only — both need the
onboarding-summary payload, so they stay hidden rather than showing a misleading 0.

**Tests** — `npm run test:unit` now runs **126**. `tests/missing-steps.spec.ts` (29 new)
covers the Processing group, the enrichment-by-design carve-out (and that it applies to
enrichment *only*), the cooldown boundary, never-triggered vs tried-and-still-missing, the
non-retriggerable case, work ordering, a failed enrichment being reported on Processing and
Merchant Testing while a missing one is not, and the Discussion source: step resolution from
prose, newest-source-wins, an unattributed trigger never suppressing a step, and an unread
Discussion never reading as a clean slate.

---

## Demo Build — Release Notes (2026-08-20)

### MCP Test Failed — "Fully Onboarded" ends the argument · split into two variations

A merchant whose **Onboarding Status Details** reads **Fully Onboarded** / **All onboarding
steps completed successfully** has finished onboarding. The failed steps still sitting in its
payload belong to a **superseded** attempt — they are stale, and counting them keeps a
finished merchant on the blocked list. The portal's own rollup now outranks them.

#### The portal's verdict, read properly

`readOnboardingRollupStatus()` (`product-index.ts`) reads `onboardingOverallStatus` two ways,
because neither is guaranteed present: the `isCompletedSuccessfully` boolean the portal ships
(already relied on by the Merchant Fixer), **and** any string-valued key on the rollup matched
against `FULLY_ONBOARDED_RE` (override `MCP_FULLY_ONBOARDED_RE`). Both land on
`PiRow.onboardingFully` + `onboardingStatusDetail` (the rollup's own text, verbatim — the
receipt).

| Signal | Verdict |
|--------|---------|
| `isCompletedSuccessfully: true`, or text matching *fully onboarded* / *all onboarding steps completed successfully* | **Fully Onboarded** |
| `isCompletedSuccessfully: false`, or text matching *partial · incomplete · awaiting · pending · in progress · failed* | **Not fully onboarded** |
| rollup absent, or says neither | **UNKNOWN — never "not onboarded"** |

> **`onboardingFully` is the PORTAL's claim; `onboardingComplete` is OURS** (every step reads
> Success). They can disagree, and where they do the portal wins — that disagreement is the
> whole point. Both stay on the row.

#### 🚦 Test Failed, in the two variations

| | Meaning | Sheet |
|---|---------|-------|
| **V1** | All readiness green **AND** the portal reports Fully Onboarded — nothing outstanding but the test, so the failure is the whole story | `Test Failed V1 Green+Onbrd` |
| **V2** | Incomplete readiness, onboarding not complete, **or no onboarding verdict at all** — a retest just re-fails | `Test Failed V2 Incomplete` |

One rule, `computeTestFailedVariations()`, feeds the sheets, the Summary, the Visual Summary,
the run log and the dashboard tiles, so they cannot be cut from different definitions. V1 + V2
**partition** the combined `Test Failed` sheet — nothing is lost or double-counted.

> **UNKNOWN is not onboarded.** A merchant whose payload carried no rollup verdict falls to
> **V2**. Asserting a completion the portal never claimed is exactly how a blocked merchant
> ends up on a retest list. The run log names how many those are.

> **"Ignore the errors" is scoped, and it is never silent.** The Fully-Onboarded verdict
> excuses only the **onboarding-derived** signals — failed steps, missing steps, the Product
> Index verdict, and the client-blocked ingest error. **Enrichment (Readiness tab), BrandVoice
> and ClientConfig are published on a different surface and still gate.** Every ignored error
> is named on the row in **`Onboarding Errors Ignored`**, and the Blocker Note leads with
> `Onboarding errors IGNORED — portal reports Fully Onboarded (3 stale: …)`.

#### Columns added to `Test Failed` (and inherited by both variation sheets)

| Column | Contents |
|--------|----------|
| **`Variation`** | `1 — Green + Fully Onboarded`, or `2 — <reason>` (`readiness not green` · `onboarding not complete (portal rollup)` · `onboarding status unknown…`) |
| **`Green (errors ignored when Fully Onboarded)`** | the relaxed reading, **beside** the untouched strict `All Readiness Green` — both are shown, neither is substituted |
| **`Onboarding Status (portal)`** | Fully Onboarded · Not fully onboarded · Unknown — portal published no rollup verdict |
| **`Onboarding Status Details (portal)`** | the rollup's own text |
| **`Onboarding Errors Ignored`** | `N stale onboarding error(s) ignored: ProductIngestion — Shopify 401 …` |

> **The relaxation is OFF everywhere else.** `computeGreenReady` takes a
> `trustFullyOnboarded` flag defaulting to **false**; only the Test Failed surface passes
> `true`. **BA Upgrade Ready, State Readiness, the enrichment buckets and every dashboard
> tile keep the strict gate**, so no existing number moves.

Dashboard: a **Test Failed — two variations** row (V1 · V2) appears after an index run, with a
sub-line reporting how many V1 merchants qualify *only* because stale errors were ignored, and
how many were counted V2 as UNKNOWN. It stays hidden before a run rather than showing a
misleading 0 — the rollup only exists once `onboarding-summary` has been read.

**Tests** — `npm run test:unit` now runs **97**. `tests/test-failed-variations.spec.ts`
(25 new) covers the rollup reader (all
three verdicts incl. UNKNOWN), the scope of the ignore rule (enrichment / BrandVoice /
ClientConfig still gate), Blocked-on-Merchant never reaching V1, the V1+V2 partition, and the
built workbook: the three sheets exist, reconcile, and no column drifted.

---

### Test Runner — rebuilt to answer *why* a Shipped merchant's test failed

The tab could run tests; it could not explain one. `TC2 timed out waiting for a suggestion
button` reads identically whether the store is password-walled, the agent bundle was never
injected, the AI answered with no products, or our own locator drifted — and those have
four different owners. Every red row now carries a **stated cause, an owner, a screenshot,
and an account of what was on screen**, and the whole run exports.

#### The list is empty, and adIDs are the way in

`test-data/sites.json` is now `[]`. The 172 stores are kept verbatim at
**`test-data/sites.default.json`** — `SITES_FILE=test-data/sites.default.json npm test`
restores the old population without un-emptying anything.

Paste adIDs (or domains, or full URLs) into the left pane → **＋ Add adIDs** →
`POST /tr/resolve`:

| # | Step | `resolveVia` |
|---|------|--------------|
| 1 | SemantIQ batch search `GET /api/brands?search=<25 comma-joined>` — carries **Status · Experience · Platform · IsJSEnabled · TestsPassed** onto the row | `portal URL` |
| 2 | The adID is already a hostname (`x.myshopify.com`) | `adID (myshopify)` |
| 3 | DNS-verified de-slug of the adID (`brand2949-com-co` → `brand2949.com.co`), reusing `candidateHosts` from the accessibility work | `de-slugged (<host>)` |
| — | nothing resolves | `unresolved` — the merchant is listed, greyed, and **excluded from the run with its reason**, never silently dropped |

> **The portal lookup is optional and degrades honestly.** With no debug Chrome the sites
> still resolve by DNS and run; the Status / JS columns simply stay **blank — meaning "not
> looked up", never `false`**. `searchBrands()` also matches rows back to the adIDs it asked
> for: `/api/brands?search=` answers **HTTP 200 with the entire 51k list** when it does not
> understand the query, so "whatever came back" would attach the wrong merchant to an input.

#### ⚠ Fix — the site selection was IGNORED, every run executed the whole list

`POST /tr/run` never sent the ticked sites, and the specs resolved
`import sites from "../test-data/sites.json"` **statically** — before any env var could
matter. Ticking three merchants and pressing Run started all 172.

| Change | Detail |
|--------|--------|
| `loadSites()` (`tests/helpers.ts`) | Reads `SITES_FILE ?? test-data/sites.json` **at require-time**. Every spec now uses it — `shopping-agent` · `sanity` · `chat-presence` · `site-accessibility` · `screenshot-task`. |
| Scoped run | The selection is written to `test-data/.run-sites.json` and the run points `SITES_FILE` at it, so the **saved list is never rewritten** to scope a run. |

#### ⚠ Fix — `gui-reporter.js` was never running

The hub spawned Playwright with `--reporter=./tools/gui-reporter.js --reporter=html
--reporter=json`. **Repeating `--reporter` does not stack reporters — the CLI keeps the
LAST one**, so every hub run used the json reporter alone: `gui-reporter.js` never executed,
**no `PW_EVENT` was ever emitted**, and the Test Cards panel was driven purely by the ✔/✖
line-regex fallback. Now one comma-joined flag:
`--reporter=./tools/gui-reporter.js,html,json`.

Two more things that were silently eating events:

| Bug | Fix |
|-----|-----|
| Each stdout chunk was split on newlines **independently**, so a `PW_EVENT` spanning a pipe-chunk boundary reached `JSON.parse` truncated — and a diagnosis-carrying event is several KB. | The reader keeps the incomplete tail between chunks and flushes it on close. |
| The parse **and** the recording sat in one `try {} catch {}`. A throw while recording swallowed the broadcast too, blanking the live view with no trace. | Parse and record are separate; a record failure logs `⚠ could not record <site> <tc>` and the event still reaches the GUI. |

#### 🚦 Why it failed — one classified cause per failure

`classifyTestFailure()` (`tools/modules/tr-diagnose.ts`) evaluates gates in **cascade
order** — an unreachable store makes every later question unanswerable, so the earliest
failing gate is the verdict:

| # | Gate | Owner (heuristic) | Ours? |
|---|------|-------------------|-------|
| 1 | **Store unreachable** — DNS / TLS / connection | Merchant (store) | ⛔ no |
| 2 | **Availability gate skipped a LIVE store** — see below | Test framework (SDET) | 🔧 yes |
| 3 | **Store barrier** — password wall · closed · pre-launch, from `site-verdict.ts` | Merchant (store) | ⛔ no |
| 4 | **Bot/CDN challenge** — a shopper passes it, headless often does not | Platform (CDN) — test environment | 🔁 re-run |
| 5 | **Brand Agent not on the page** — no `#ads-agent-host`, no agent script | Injection *(or the merchant, when `IsJSEnabled=false`)* | 🔧 yes |
| 6 | **Widget present but never opened** — host in the DOM, nothing rendered | Brand Agent (widget) | 🔧 yes |
| 7 | **Agent returned an error** | Brand Agent (service) | 🔧 yes |
| 8 | **Chat opened, no suggestions** | Brand Agent (content) — cross-check Product Index / EnrichmentStage2 | 🔧 yes |
| 9 | **No product cards returned** | Brand Agent (catalogue/enrichment) | 🔧 yes |
| 10 | **Add to cart did not move the cart** | Widget ↔ store cart integration | 🔧 yes |
| 11 | **Test/locator issue** — store live, widget rendered, step still failed | Test framework (SDET) | 🔧 yes |
| 12 | *anything else* | **SDET triage** (never guessed) | ❓ |

#### ⚠ Found on the first live run — our own gate skips live stores

`ChatAgent.checkSiteStatus()` still carries the phrase list the **2026-08-12 accessibility
audit banned** — `coming soon`, `be the first to know`, `notify me when` — and it gates the
entire shopping suite. The very first merchant run through the rebuilt tab
(`brandb5da.com`) was skipped as *"Store shows a coming soon / launching soon page"* while
the page carried **6 product links, 183 collection links, a cart and 15 Shopify sections**.

The gate is left alone — it is a page object used far beyond this tab — but its reason is now
**cross-checked against the structural verdict**, and a disagreement is reported as ours:

```
Availability gate skipped a LIVE store · owner: Test framework (SDET) — gate wording heuristic
The availability gate skipped every TC because it read "Store shows a coming soon / launching
soon page", but the page is structurally a live storefront (products=6 collections=183 cart=6
sections=15) … so this merchant was NEVER ACTUALLY TESTED and its failure says nothing about
the widget.
```

> Only gate reasons that assert a **store state** are cross-checked (`GATE_STORE_STATE_RE`).
> *"Chat entry point not found"* is not one — that one still resolves to the widget gates.
> **Fixing `checkSiteStatus` to delegate to `site-verdict.ts` remains open.**

> **⚠ The owner column is a heuristic** over failure text + page state, in the same spirit as
> `classifyBlocker()`. It exists to turn a wall of timeouts into "N merchants fail because
> the widget never loads, and that is ours". **Confirm before escalating.** The panel says so
> on its face.

> **UNKNOWN is never downgraded into a finding.** A page that could not be probed (context
> closed, main thread wedged) yields `widget: null` and lands in **triage — never
> `widget_absent`**, which would invent a merchant-side regression out of a capture gap. Same
> rule three more times: a **blank** `IsJSEnabled` is not `false`; a Screenshot API that
> **did not answer** is "pre-flight inconclusive", not "no widget"; and the store verdict is
> `site-verdict.ts`'s — this module never re-implements "is the store live".

#### Receipts — screenshot + what was on screen

Every non-passing TC writes `tools/data/tr-shots/<date>/<site>__<TC>.png` and an account of
the page, exactly like the accessibility scan's:

```
✖ acme-store.myshopify.com TC1 — Brand Agent not on the page
    owner: Brand Agent (injection)
    why: The storefront rendered, but it carries no agent host element (#ads-agent-host) and
         no agent script tag… (scripts on page: 34, agent scripts: 0, Shopify global: yes)
    seen: HTTP 200 · title="Acme" · structure(products=52 collections=141 cart=22 …)
    shot: tools\data\tr-shots\2026-08-20\acme-store.myshopify.com__TC1.png
```

Delivery: `reportFailure()` attaches it as `tr-diagnosis` JSON → `gui-reporter.js` forwards
it on the `PW_EVENT` → the hub records it and renders the **Why It Failed** tab (plus inline
on each merchant card). `GET /tr/shot?f=` serves the PNG, basename-only with a resolved-path
guard.

> **The skip WAS the answer.** For most Shipped-but-failing merchants the availability gate
> fires and every TC is skipped — previously a blank "skipped" with no cause. The gate now
> diagnoses **while the page is still open** and replays that verdict onto each skipped TC,
> so a store that never opened says so, with the screenshot.

#### Export — `GET /tr/export`

| Sheet | Contents |
|-------|----------|
| **Test Results** | Every merchant × TC — adID · Status · Experience · IsJSEnabled · TestsPassed · TC · Result · **Why It Failed · Owner · Ours/Merchant · Explanation** · Failed Step · Error · Store Verdict · **What Was On Screen** · Screenshot · Widget Probe (raw) |
| **Failures** | The worklist — failed rows only |
| **Merchant Verdict** | **One row per adID**: overall · TCs passed/failed/skipped · **Blocking TC** · cause · owner · explanation · screenshot. The blocking TC is the **earliest** failure, not the loudest — TC1 failing makes TC2..TC6 fail as cascades, so the first red TC is what actually unblocks the merchant (same rule as `primaryFailedStep()`) |
| **Summary** | Counts, then **why the failures happened, blast-radius first**, then by owner; Shipped-in-run and `IsJSEnabled=false` sub-counts |

The run log prints the same rollup (`· Brand Agent not on the page — 7`) so the answer is
readable without opening the workbook.

**Tests** — `tests/tr-diagnose.spec.ts` (23 new) locks the cascade (a dead domain outranks a missing
widget; a barrier outranks the widget verdict; a challenge is never a regression; a gate
claim the structure contradicts is ours) and the UNKNOWN rule in every direction.

**New files** — `tools/modules/tr-diagnose.ts` (classifier + evidence) ·
`tools/modules/portal.ts` (CDP attach + brand search + `storefrontUrl`) ·
`tests/tr-diagnose.spec.ts` · `test-data/sites.default.json`.
`test-data/.run-sites.json` and `tools/data/tr-shots/` are gitignored run scratch.

---

## Demo Build — Release Notes (2026-08-19)

### MCP dashboard — rebuilt around the Shipped → BA upgrade backlog · donuts removed

The 2026-08-17 panels reported the whole in-scope roster and answered neither question ops
actually asks. They now answer three, **MCP only**:

> **Remaining on MCP *is* not-upgraded.** A merchant that upgrades to Brand Agent drops out
> of the `experience=MCP` pull entirely, so **every Shipped merchant in this dataset is by
> definition NOT yet upgraded to BA**. The number that matters is not "how many upgraded"
> but *which readiness gate is holding the rest*.

| Question | Where it is answered |
|----------|---------------------|
| How many merchants are Shipped on MCP? | `shippedTotal` — headline tile, reconciles against the portal (live: **545**) |
| How many are still not upgraded to BA? | all of them — split into **Ready to upgrade** (every gate green) vs **Blocked** |
| What is preventing the upgrade? | the **blocking gate** table — one row per gate, sorted by blast radius |

#### ⚠ The bug: "Shipped" was counting NON-MCP merchants

`/mcp/failures` filtered on `Status = Shipped` **alone**. But `lastParsed` is *not*
guaranteed to be MCP — the MCP tab's dataset selector can load `processing_nonmcp`
(`mcp-validation.ts:1920`), and an uploaded export can be any population. Worse, the live
pull's `LiveBrandRow` **dropped the `Experience` field entirely**, so nothing downstream
*could* have checked.

| Fix | Detail |
|-----|--------|
| **Carry it** | `LiveBrandRow.experience` → `RawRow.Experience` → `ParsedResult.expKey` (`findKey`, so portal exports with an Experience column work too). |
| **Verify it** | `fetchMcpBrands` now **re-filters on the field client-side** and warns loudly when the server's rows disagree with `experience=MCP`; a pull where **no** row matches is refused outright rather than run against the wrong population. Same footgun the Merchant Fixer's `loadSegment()` already guards for `status=`: `/api/brands` returns **HTTP 200 with the entire unfiltered list** when it does not understand a filter. |
| **Say when you can't** | `expKey === ""` ⇒ `mcpVerified: false`. The panel shows an orange banner — *"the loaded dataset has no Experience column — MCP membership could NOT be verified"* — instead of letting an unverified population read as MCP. A row whose Experience is **blank is EXCLUDED**, never assumed MCP. |

#### 📦 Shipped on MCP → BA upgrade — `GET /mcp/ba-upgrade`

`computeBaUpgradeReport()` reads the already-loaded dataset — **no portal calls**.

| Tile | Meaning |
|------|---------|
| **Shipped on MCP** | `Status=Shipped` + `Experience=MCP`, deduped by adID, from `allRows` so it ties out with the portal |
| **Ready to upgrade** | green on every gate |
| **Blocked** | failing ≥1 gate |
| sub-line | `N carved out of scope` — Shipped but not actionable (not Safe / out-of-scope status). **The three tiles deliberately do not sum**: `shippedTotal = inScope + carvedOut`, and `inScope = ready + blocked + notIndexed`. |

> **`notIndexed` is UNKNOWN, never "ready".** A Shipped MCP merchant the index run did not
> cover has no readiness verdict at all; counting it green would invent one. It gets its
> own KPI tile.

#### 🚧 What's preventing the BA upgrade

The gates are exactly `computeGreenReady`'s, evaluated in **cascade order** — an unusable
catalog makes everything downstream unusable, so the earliest failing gate is what actually
unblocks the merchant:

| # | Gate | Ours? |
|---|------|-------|
| 1 | **Client Blocked (re-OAuth)** — WooCommerce credentials not found | ⛔ no |
| 2 | **Product Index not green** — verdict ≠ pass, or failed / missing required steps | 🔧 yes |
| 3 | **Enrichment not Completed** (Readiness tab — the authoritative signal) | 🔧 yes |
| 4 | **BrandVoice not enabled** | 🔧 yes |
| 5 | **ClientConfig not enabled** | 🔧 yes |

> **Client-blocked is NOT also billed as a Product Index failure.** It already explains the
> dead catalog; counting both would double-report one root cause.

Two columns, because both readings are wanted and they are not the same number:
**`Merchants`** counts each merchant **once** under its primary gate (so the column **sums
to Blocked**), **`Also failing`** counts everyone failing that gate including overlaps
(*fix this gate and N merchants improve*). `Most common reason` carries the specific text —
`Product Index not reached — Blocked on ProductIngestion (×31)` — never just the gate name.

The step/owner/error tables from 2026-08-17 are kept **below**, relabelled as the
drill-down behind the Product Index gate, and are now Shipped+MCP scoped like everything
else; the panel prints its own carve-out (`excluded: 903 not Shipped · 14 state unknown of
1462 queried`).

#### Panel A movement + the headline delta

`computeStateCompare()` is Shipped-scoped and works from the Shipped **adID sets** on each
side, so movement is countable rather than a difference of two totals:

```
shippedYesterday = (still Shipped) + leftShipped + baUpgrade
shippedToday     = (still Shipped) + newShipped
```

`baUpgrade` = **was Shipped**, gone from the latest pull. `leftShipped` = still on MCP but
no longer Shipped — a state move, **not** an upgrade; the two are never merged. Verified
against the real snapshots: the identity holds on 08-17, 08-18 and 08-19.

> **The headline is LIVE, the movement is from the snapshot.** The tile shows the loaded
> dataset's count (545 — what the portal shows now) with the delta computed against the
> snapshot's *yesterday*, so `545 · ▲ +16 vs 529` is internally consistent. The snapshot's
> own current figure keeps a separate labelled row (`Shipped now (per snapshot)`) rather
> than being quietly swapped. The two loaders are **sequenced, not parallel** — the delta
> needs the live count first.

> **`baUpgrade` was un-scopeable for mid-day departures — now it isn't.** A merchant that
> appeared *and* left between two runs exists only in `<date>-seen.json`, which stored no
> states. `SeenFile` now carries `states` (`readSeenStates`, seeded from SOD), written by
> `snapshotIndexRoster` at no extra cost. **Seen files written before this carry no
> states**: those departures are counted as `baUpgradeUnknownState` and rendered
> `+N unknown` in orange — **UNKNOWN, never "not Shipped"**, which would silently
> under-count upgrades. Self-heals from the next pull on.

#### Donuts removed

`Scope` · `Product Index` · `State Readiness` donut cards deleted, with `mcpDonut()` and
the `.mcp-donut*` / `.mcp-lg` / `.mcp-li` CSS. The KPI tiles and the two panels carry the
same numbers without a chart that had to be read by legend. **The Screenshot tab's
`Outcome Mix` donut is a different tool and is untouched** — the shared `.dash-donut` CSS
stays for it.

**Tests** — `npm run test:unit` now runs **37** (23 `unit` + 14 new). `tests/ba-upgrade.spec.ts`
locks the fix in both directions: a non-MCP dataset yields **zero** Shipped MCP merchants,
a missing Experience column reports `mcpVerified:false`, `notIndexed` is never counted
ready, not-Safe rows are carved out rather than counted blocked, client-blocked outranks
Product Index without double-counting, and the primary counts always sum to `blocked`.

---

## Demo Build — Release Notes (2026-08-17)

### Status & JS Check — Cosmos fields for the Unsafe workflow · cap 500 → 1000

**Cosmos.** `CosmosMetadata` was already parsed for `status` / script-injection flags;
**`isEligible` was never read**. Both now ride along on every row (they come free on the
brand-list payload — no extra calls), and drive an Unsafe view:

| Surface | Added |
|---------|-------|
| Live table | **`Cosmos`** (`CosmosMetadata.status`) + **`isEligible`**. An **Unsafe** row whose `isEligible` is `true` renders **`true ⚠`** in orange — flagged unsafe yet still eligible to serve. |
| KPIs | **⚠ Unsafe** · **Unsafe · still eligible** |
| Export | `Cosmos Status` · `Cosmos isEligible` · `Cosmos (raw)` (whole JSON, 900 chars) on the main sheet, plus a **`Unsafe (Cosmos)`** sheet: one row per Unsafe merchant with a spelled-out **`Still eligible?`** verdict. Summary gains the Unsafe breakdown. |
| Run log | `Unsafe — N merchant(s): Cosmos isEligible true X · false Y · absent Z`, warning when any are Unsafe-but-eligible. If `readiness` is off it says so — safety status only exists when readiness is fetched. |

> **Blank `isEligible` is NOT `false`.** It means the field was absent from the payload —
> rendered `—` with a tooltip, counted separately as "absent (unknown, NOT false)". An
> Unsafe merchant with unknown eligibility still needs checking.

**Cap.** `SC_MAX_INPUTS` **500 → 1000**. It also used to truncate **in silence**
(`.slice(0, MAX_INPUTS)`) — paste 1200, get 1000 checked, no notice. Now the input counter
warns *before* the run (`1200 unique ids — only the first 1000 will run (200 skipped)`) and
the run log repeats it with the env var that lifts the cap.

### MCP dashboard — redesigned around two questions

The tiles reported readiness percentages but never answered *where merchants stand* or
*what is blocking them*. Two new panels sit above the existing cards.

#### 📍 Where merchants stand — `GET /mcp/state-compare`

`computeStateCompare()` (`index-snapshot.ts`) reads the **existing SOD/EOD roster
snapshots** — no extra portal calls — and counts the in-scope roster by merchant state,
today vs the most recent prior-day EOD.

> **Every adID in this roster is still on MCP.** A merchant that upgrades to Brand Agent
> drops out of the pull entirely (that is exactly what `baUpgrade` counts), so
> **`Shipped` here means shipped and NOT yet upgraded to BA** — the headline number.

| Element | Content |
|---------|---------|
| Headline | `Shipped — NOT upgraded to BA` + Δ vs yesterday (live: **543**, ▲ +14 from 529) |
| Beside it | `Upgraded to BA (since yest.)` — left MCP scope (live: **19**) |
| Table | Every remaining state · Today · Yesterday · Δ, plus a `Total still on MCP` row (live: 1462 vs 1433) |

> Deltas are **direction-only (cyan ▲/▼), never red/green**: a state count rising is not
> self-evidently bad — more Shipped can mean progress *or* a growing un-upgraded backlog —
> and colouring it would assert a judgement the number does not carry.
> Snapshots written before 2026-07-15 have no `states` map; those report
> `statesMissing: true` rather than bucketing everything as "(unknown)".

#### 🚧 What's blocked & who should help — `GET /mcp/failures`

Aggregates the last index run's failed steps three ways — **by owner**, **by step**
(blast radius), and **by exact error text** (counts) — with sample adIDs on hover.
KPI row: merchants blocked · total step failures · steps skipped · **ours to fix / client's**.

`classifyBlocker()` (`product-index.ts`) routes each failure to an owner:

| Pattern | Owner | Actionable by us |
|---------|-------|------------------|
| `woocommerce credentials not found` | Merchant (client) — re-OAuth | ⛔ no |
| `401 / 403 / unauthorized / token` | Merchant (client) — reconnect the app | ⛔ no |
| `404 / store not found / unavailable` | Merchant (client) — store gone | ⛔ no |
| `milvus / vector / storage resources` | Index / Platform infra | 🔧 yes |
| `429 / rate limit / throttle` | Platform (throttling) — back off | 🔧 yes |
| `timeout / 500 / 502 / 503` | Platform (transient) — retrigger | 🔧 yes |
| `eligib…` | Advertiser Ops | 🔧 yes |
| `enrich…` | Enrichment pipeline | 🔧 yes |
| `webhook` | SemantIQ Ops — re-register | 🔧 yes |
| *anything else* | **SemantIQ Ops — triage** (never guessed) | 🔧 yes |

> **⚠ The owner mapping is a heuristic on undocumented error text**, and the panel says so
> on its face. It exists to turn a wall of errors into "N merchants are blocked on X, and X
> is owned by Y". Unmatched errors are routed to triage rather than assigned a plausible-
> looking owner. **Confirm the routing with the owning teams before escalating on it.**

Both panels refresh on dashboard render and after every index run. Verified end-to-end
against the live hub (Playwright: no page errors, real snapshot numbers rendered).

### Merchant Fixer — segments split by experience, batch filter dropped

The Processing segments were scoped to `batch=Self Serve`. That scope is gone: they now
cover **every batch**, split by experience instead.

| Segment | Filter |
|---------|--------|
| `Processing · MCP` | `status=Processing&experience=MCP` + client-side enforce |
| `Processing · BA (non-MCP)` | `status=Processing` + client-side drop of MCP |
| `Waitlisted` | `status=Waitlisted` (was `&batch=Self Serve`) |

Removed: `processing` (Self Serve Batched) and `processing_nonmcp`.

> **⚠ Both segments are now LARGER** — every batch, not just Self Serve. Mind the cap
> before a write run, and remember the retrigger guard's hourly cap still applies.

> **The experience split is enforced client-side too.** `status=` is silently ignored when
> unknown (returns the full 51k list, HTTP 200), and `experience=` combined with `status=`
> is not documented to be honoured at all. If the portal dropped it, `Processing · MCP`
> would quietly become *every* Processing merchant and a write run would hit BA merchants.
> `loadSegment` re-filters on `Experience` and **warns loudly** when the server's rows
> disagree with the query, aborting if nothing matches.

**Unchanged:** the MCP tab's own `processing_nonmcp` dataset selector still carries
`batch=Self Serve` (`mcp-validation.ts:1924`) — a different feature, left alone.

### ⚠ Fix — failed steps were being MISSED entirely (`Onboarding Steps` showed no failures)

`analyzeSteps` detected failures **only** from the per-step objects (`success === false` /
status `/fail|error/`) and used `onboardingOverallStatus` **only** for `missingSteps`. But
the portal also publishes its own `onboardingOverallStatus.failedSteps` rollup — the list
`merchant-fixer.ts:362` has always read. When the portal reports a failure there while the
step object carries no failure flag (or the `onboardingStepsStatus` ingest overwrote the
status), we recorded **zero failed steps** and the sheet looked clean.

| Order | Rule |
|-------|------|
| 1 | **Rollup wins.** A step in `onboardingOverallStatus.failedSteps` is Failed even when its own object reads `Success`/`Skipped`. Entries key on the name before `(` or `:` (`ProductIngestion (Shopify API error…)` · `Advertiser eligibility check: NotEligible/InProgress`); the full entry is kept as the error detail. |
| 2 | **Skipped**, as before — still never a failure. |
| 3 | Per-step `success === false` / `/fail\|error/`, as before. |
| 4 | A rollup entry matching **no** step object still gets a row — `Failed (portal rollup — step absent)` — instead of vanishing. |

> **Provenance is in the status cell**, never silently rewritten: `Failed (portal rollup —
> step reads Success)` tells you the two sources disagreed and which one was believed.

### Finding the failure — `Step to Fix`, a failures-only sheet, and a fleet rollup

A 13-line tab cell per merchant is a reference view, not a worklist. Three additions make
the failure the first thing you read.

| Surface | What it gives you |
|---------|-------------------|
| **`Step to Fix`** column (leftmost of the shared onboarding block, so it is on **every** sheet) | `Product Ingestion — Shopify 401 UNAUTHORIZED (+2 more failed)`. `primaryFailedStep()` picks the **earliest** failure (start timestamp, else the tab's own step order) because later failures are usually cascades — no ingestion ⇒ no index ⇒ no enrichment — so the earliest is what actually unblocks the merchant. Falls back to the status when a step carries no error text, so the cell is never blank on a failing row. |
| **`Onboarding Failures`** sheet (was `Onboarding Steps`) | **FAILURES ONLY** — merchants with ≥1 failed step, most failures first. Columns lead with `adID · Step to Fix · Why It Failed · Failed`, then context. Clean and skipped-only merchants are gone from it: burying the few that need fixing under every clean row is what made failures hard to find. They remain visible via `Step Health` on the Test Failed sheet. |
| **`Failure Rollup`** sheet (new) | One row per **step name**: `Merchants Failing · Distinct Errors · Most Common Error · Sample adIDs`. Sorted by blast radius — fix the top row and N merchants move. This is the "what needs to be resolved" view. |

### `Onboarding Failures` — one row per adID

Was one row per merchant × step, so a merchant with several problems was spread across
several rows. Now **one row per adID**, every issue merged into it: `Step Health` ·
`Failed` / `Skipped` counts · `Failed Steps` · `Skipped Steps` · deduped `Error_Details` ·
the three header values · `Onboarding Tab (all steps)` — each a multi-line cell (Wrap
Text). Ordered failures → skipped-only → clean; filter `Step Health ≠ Clean`.

### Steps reported as the **Onboarding tab**, not as our own summary

Failed steps were paraphrased from *Onboarding Status Details*. They now mirror the
portal's **Onboarding tab** — same columns, same wording, same `N/A`s — so a row reads
like the tab without opening it.

```
Overall Time Elapsed - Without Enrichment: 0.33 mins
Onboarding Start Time: Aug 17, 2026, 12:52:25 PM
Onboarding incomplete - awaiting completion of all steps
Webhook Registration | Success | 5.725s | Start: Aug 17, 2026, 12:52:35 PM | End: …
Enrichment Pipeline  | Skipped | N/A    | Start: N/A | End: N/A
```

> **The header value is derived, and it checks out.** "Overall Time Elapsed - **Without
> Enrichment**" = the step elapsed sum with `/enrich/i` steps excluded. Verified against a
> live tab: ten non-enrichment steps totalling **19.506 s** render as the portal's own
> **0.33 mins**. `Onboarding Start Time` prefers an explicit payload field and falls back
> to the earliest step Start; complete = every step `Success` (a **Skipped** step leaves it
> *incomplete* — that is what the portal is still awaiting — while still never counting as
> a failure).

| Area | Change |
|------|--------|
| **Capture** | `StepIssue.startAt` / `.endAt` (matched by wording — `start\|begin` vs `end\|complet\|finish`), plus `PiRow.allSteps` — **every** step incl. Success, which `failedSteps`/`skippedSteps` structurally never carried. New `onboardingSecsNoEnrichment` · `onboardingStartAt` · `onboardingComplete`. |
| **Sheet** | **`Steps (Failed-Skipped)` → `Onboarding Steps`** — now the whole tab: adID · Platform · Step Name · Step Status · Time Elapsed (secs) · **Start** · **End** · Merchant Status · the three header values · Error_Details. Order Failed → Skipped → Success, so filtering `Step Status` still gives the problem list, but the surrounding context is there when you want it. |
| **Applied everywhere** | One shared block — `ONB_HEADERS` / `onbCells()` / `stepTabLine()` — appended to every per-merchant sheet, so no sheet paraphrases the tab in its own dialect: **Test Failed · RDY `<state>` · BA Upgrade Ready · EnrichmentStage2 Issues · Product_Index_Failures_List · Product Index Unknown · Missing Steps · Client Blocked (Re-OAuth) · Not Live (Enr Skipped)**. Four columns: `Onboarding Overall Time (no enrichment)` · `Onboarding Start Time` · `Onboarding Complete?` · `Failed / Skipped Steps (Onboarding tab)`. |
| **The full dump is not repeated** | `Onboarding Tab (all steps)` — the 13-line cell — appears **only on `Test Failed`** (`ONB_HEADERS_FULL` / `onbCellsFull()`), the sheet you actually work a merchant from. Everywhere else it was the same content re-rendered per sheet for the same adID; the whole tab is one sheet away as **`Onboarding Steps`**. |

### Export cleanup — one sheet removed

| Sheet | Verdict |
|-------|---------|
| **`Product Ingestion Issues`** | **REMOVED.** Every row is reproducible on **`Onboarding Steps`** by filtering `Step Name = Product Ingestion` + `Step Status = Failed`, and that sheet carries strictly more (elapsed · Start · End · the tab header block). No hub-GUI reference. |
| `Client Blocked (Re-OAuth)` | Kept — a named ops bucket with its own ⛔ KPI tile, not a re-cut of the step table. |
| `Missing Steps` | Kept — a step ABSENT from the payload has no row on the Onboarding tab, so it is unrepresentable there. |
| `Product Index Unknown` | Kept — wired to a hub KPI card (`hub.html:947`, `:3316`). |
| **Rendering** | `fmtPortalTs()` prints the portal's own format (`Aug 17, 2026, 12:52:25 PM`). `N/A` means the payload reported nothing — never `0s`, never "the step didn't run". |

### `Test Failed (Green RDY)` → **`Test Failed`** — all states, reconciles to the portal

The sheet was gated to **Shipped/Flighting + all readiness green**, so it could never match
the portal's Test Failed count (267 on 2026-08-17). The gate is gone: it now lists **every
merchant whose last test FAILED, in any state** — and greenness became a **column**, so the
old curated retest list is one AutoFilter away (`All Readiness Green = Yes` + `Testable = Yes`).

> **⚠ `Blocked on Merchant` is out of scope everywhere else — and stays that way.**
> `blockedonmerchant` is in `OUT_OF_SCOPE_STATUSES`, so those rows are diverted at parse
> time and their adIDs never enter `inScopeAdIds`; they had **no test status at all**.
> `ParsedResult.blockedOnMerchant[]` now remembers them, `launchIndexRun` appends their
> adIDs to the query (3 extra API calls each — the run gets slower), and the results are
> **split back out** into `piBlockedResults` before anything reads them. `summarize`,
> enrichment buckets, State Readiness, the roster and the case log all see exactly the
> in-scope set they saw before. Only this sheet reads the blocked rows.

| Column | Notes |
|--------|-------|
| **`State`** | The merchant's lifecycle state — Shipped · Flighting · **Bug Fixing** · Merchant Testing · Blocked on Merchant. (Replaces the raw `Status` header.) |
| **`Scope`** | `In scope` / `Out of scope (Blocked on Merchant)` — so a row that is deliberately absent from every other count says so. |
| **`Blocker Note`** | Why it is not simply retestable, most-blocking first. **WooCommerce credentials not found** is called out by name with its error text: only the merchant can fix it (re-OAuth), so it is never a retest candidate regardless of the other columns. Then Product Index failed/not-reached/unknown · Enrichment `<verdict>` · BrandVoice / ClientConfig not enabled · a non-authoritative test verdict. |
| **`All Readiness Green`** | `Yes` / `No`, or **`n/a (out of scope)`** for Blocked-on-Merchant — `computeGreenReady` only scans in-scope rows, so a `No` there would report a check that never ran. |
| **`BrandVoice` / `ClientConfig`** | Now computed per row (`Enabled` / `Missing`). They were hardcoded `"Enabled"` because the green gate guaranteed it. |
| **Row order** | Retest list (green + testable) → green-but-carved-out → every other failure → Blocked on Merchant last. |
| **Summary / run log** | New `TEST FAILED — 'Test Failed' sheet (ALL states…)` block with in-scope / Blocked-on-Merchant / WooCommerce-credentials / all-green sub-counts; the run log prints a per-state breakdown (`Shipped 181 · Bug Fixing 44 · …`) to reconcile against the portal. The green retest count is unchanged and still drives every tile. |

**Also:** `Enrichment Completed At (Readiness)` was **removed** and replaced by
**`Enrichment Total Time (secs)`** (the summed step duration). The underlying timestamp is
still read — `Enrichment vs Test` needs it — just no longer given its own column.

### Test Failed — enrichment cross-checked on the Onboarding tab too

"All readiness green" read enrichment from **one** surface: the Readiness tab
(`/api/brands/readiness → enrichmentStage2Status`). The **Onboarding** tab publishes the
same milestone independently as the `enrichmentCompletion` step, and the two can
disagree. A merchant whose Readiness says `Completed` while the onboarding step still
reads `Started` is not actually done enriching — retesting it now just re-fails.

Both signals were already fetched per adID (`analyzeSteps` → `PiRow.enrichmentStage2Status`),
so this costs **no extra API calls**.

> **Timestamp field names are undocumented — probed, not guessed.** Neither payload's
> enrichment date field is confirmed live, so `pickTimestamp()` takes *any* date-valued key
> off the object and ranks by wording (`completed`/`finished`/`end` > `updated` > `created`/
> `start`), and `readinessEnrichmentAt()` scans every key **mentioning enrichment**. It
> accepts ISO, epoch-ms, and `/Date(…)/`. If a **Completed** brand still yields no date, the
> run log dumps that Readiness payload's key list **once per run** (`enrKeysDumped`) so the
> real field can be wired — instead of the column silently reading blank forever.

| Source | Field | Role |
|--------|-------|------|
| Readiness tab | `readinessEnrichmentStatus` → `enrichmentVerdictFor()` | **gates** (unchanged — still the single source of truth for buckets/counts everywhere else) |
| Onboarding tab | `enrichmentStage2Status` → `onboardingEnrichmentVerdict()` | **cross-checks** the Readiness `Completed` on this sheet only |

**Strict reading** — only a literal `Completed`/`Succeeded`/`Success` agrees;
`Started`/`Queued` → InProgress, `Failed`/`Error` → Failed, **blank / step absent →
Missing**. All three disagree.

| Area | Change |
|------|--------|
| **Split** | `computeGreenTestFailedSplit` returns a third bucket `enrMismatch`. A row that is *both* JS-disabled and mismatched lands in `notTestable` (the harder blocker); the agreement column still reports the mismatch. |
| **Sheet** | `EnrichmentStage2` → **`EnrichmentStage2 (Readiness)`**, plus new **`Enrichment (Onboarding)`** (raw step status, `(no step)` when absent) and **`Enrichment Source Agreement`** (`agree` / `disagree (Readiness=Completed · Onboarding=Started)`). |
| **Completion times** | New **`Enrichment Completed At (Readiness)`** + **`Enrichment Step At (Onboarding)`**, and **`Enrichment vs Test`** — which orders the last test against enrichment: `test ran 2d 6h BEFORE enrichment completed — STALE failure, retest` vs `… AFTER enrichment — real regression`. Blank when either time is unknown; a missing date renders **`(no timestamp)`** (unknown ≠ never ran). |
| **How long it took** | **`Enrichment Duration (secs)`** — numeric (sortable/filterable) SUM of every enrichment step's portal *Time Elapsed (secs)* — plus **`Enrichment Step Timing`**, the per-step breakdown: `Enrichment Pipeline 0.076s (Success) · Enrichment Trigger Index 0.165s (Failed) · Enrichment Completion 12.5s (Completed)`. A total alone hides *which* part was slow or broke. `N/A` = the payload reports no duration, **not** 0s. `enrichmentSteps` collects every enrichment-named step (`/enrich/i` on key or label), so `PiRow` carries the timings even for **Success** steps — which `failedSteps`/`skippedSteps` never see. |
| **Testable column** | Now the single "on the retest list?" filter, carrying **both** carve-out reasons: `Yes` · `No — JS disabled` · `No — onboarding enrichment not Completed`. Row order: retest → mismatch → not-testable. |
| **Carve-out, not a drop** | Mismatched rows stay **on** the sheet with their reason; only the headline retest count shrinks. |
| **Summary / Visual Summary** | New `↳ excluded: onboarding enrichment not Completed` sub-line under the Test-Failed-green block. |
| **Run log / stats** | `out.enrMismatch`; the retest log line appends the excluded count, followed by a `↳ enrichment source disagreement` warn listing up to 8 adIDs with their onboarding status — a shrunken count explains itself. |

### Onboarding steps — Skipped is now captured, and a Failed/Skipped filter

The portal's onboarding step table has three statuses; we only ever read two.
**`Skipped` was invisible**: it is not in `IN_PROGRESS_STATUSES` and does not match
`/fail|error/`, so `Entry Point Creation — Skipped` fell through `analyzeSteps` entirely.

```
Step Name                          Status     Time Elapsed (secs)
Enrichment Pipeline                Success    0.076
Entry Point Creation               Skipped    N/A        ← was invisible
Metadata Update                    Success    0.526
Enrichment Trigger Index           Failed     0.165      ← "Step Failures" sheet only
```

> **⚠ Behaviour change — Skipped is checked FIRST and no longer counts as a failure.**
> A skipped step can carry `success:false`, and the old order (`success === false ||
> /fail|error/`) mis-filed those as **real failures**. A skip means "did not run", not
> "broke". Consequence: a merchant whose only non-Success step was a *Skipped* one now
> passes the `failedSteps.length === 0` gate, so it can **newly appear** in BA Upgrade
> Ready / Test Failed (Green RDY) — with `Onboarding Steps` reading `1 skipped`, which is
> exactly what the new filter is for. `isClientBlocked` is unaffected (it matches an
> ingest step's error text).

| Area | Change |
|------|--------|
| **Capture** | `PiRow.skippedSteps` (`isSkippedStatus`: skipped · skip · notapplicable · na · notrequired) + `StepIssue.elapsedSec` via `pickElapsed()` (any `elaps\|duration\|seconds\|secs\|timetaken\|runtime` key; `*Ms` keys ÷1000). Absent ⇒ `undefined` ⇒ renders **N/A** — a step with no timing ≠ a step that took 0s. |
| **Sheet** | **`Step Failures` → `Steps (Failed-Skipped)`** — now failed **and** skipped, one row per merchant × step, across every queried merchant. Columns: adID · Platform · **Step Name** · **Step Status** · **Time Elapsed (secs)** · Merchant Status · Error_Details. AutoFilter cuts both ways: `Step Status` → Failed vs Skipped, or `Step Name` → every merchant whose *Enrichment Trigger Index* failed. Failed rows first. |
| **Green RDY columns** | **`Onboarding Steps`** (`Clean` / `1 failed · 1 skipped` — the filter) + **`Failed / Skipped Steps`** (`Enrichment Trigger Index (Failed, 0.165s) · Entry Point Creation (Skipped)`). |
| **Stats / log** | `PiStats.stepSkips` + `adIdsWithSkips`; Summary gains `Steps skipped (reported, NOT counted as failures)` + a merchant sub-count; the run-log Steps line appends the skip totals. |

> **Skips are reported, never gated on.** Some are routine, so nothing is carved out of a
> list for a skip — filter `Onboarding Steps ≠ Clean` when you want them.

> **Scope:** the enrichment cross-check applies **only** to `Test Failed (Green RDY)`.
> `computeGreenReady` / **BA Upgrade Ready** / State Readiness are untouched — the
> onboarding step reads `Started` for hundreds of brands whose Readiness is `null`
> (`mcp-validation.ts:395-401`), so it must never *replace* the Readiness verdict.

---

## Demo Build — Release Notes (2026-08-13)

### Accessibility scan — receipts, late paint, and interstitials

Follow-up to the 2026-08-12 fix. Three additions, all in `tools/modules/site-verdict.ts`
so every scanner inherits them.

#### 1. Every negative verdict carries a receipt

A verdict on a store the reviewer cannot see is unfalsifiable. Anything not
**ACCESSIBLE** now produces a **screenshot** plus a plain-language account of what was
on screen — `captureShot()` + `readVisible()` + `describePage()`:

```
? shop-1c1c31.myshopify.com   REVIEW   Bot/CDN challenge — could not verify
    seen: HTTP 429 · title="Just a moment..." · headings=["Your connection needs to be
          verified before you can proceed"] · structure(products=0 … visible=0) · text="…"
    shot: reports\access-shots\2026-08-13\shop-1c1c31.myshopify.com.png
```

| Surface | Where it shows |
|---------|----------------|
| **Export** | `What Was On Screen` + `Screenshot` columns on Results **and** the Inaccessible sheet |
| **Hub GUI** | Two new table columns + a `📷 view` link; the live log prints `seen:` / `shot:` inline as each row lands |
| **Route** | `GET /ac/shot?f=<file>&d=<date>` — basename-only + resolved-path guard against traversal |
| **CLI** | `check:accessibility` / `scan` / bulk print `seen:` and `shot:` under each failure |
| **Files** | Hub → `tools/data/access-shots/<date>/`; CLIs → `reports/access-shots/<date>/` |

#### 2. A page that has not painted is waited for, not judged blank

`domcontentloaded` fires long before a JS storefront paints, and an empty body is
exactly what makes a live store look dead. `waitForContent()` polls (network-idle first,
then `waitForFunction`, no fixed sleeps) for up to **120 s** (`SITE_CONTENT_WAIT_MS`)
until the page has ≥40 rendered characters or any commerce markup. If it still never
paints, the evidence says so — `NOTHING PAINTED after 120s` — and the verdict is
**REVIEW**, never INACCESSIBLE.

`waitOutChallenge()` does the same for CDN interstitials: Cloudflare's *"Just a
moment…"* and Shopify's *"Verifying your connection…"* clear themselves once their JS
check passes. The old fixed 8 s sleep + one reload sent **2 of 15** sampled merchants to
REVIEW on a good run; waiting the challenge out returns **15/15 ACCESSIBLE**.

#### 3. Consent / region / age popups are accepted and the scan continues

A GDPR banner or a *"you appear to be outside the United States"* modal covers the
storefront and blanks the readable text. `dismissInterstitials()` accepts them before
any evidence is collected — two passes, because accepting a cookie banner often reveals
a region modal underneath.

| Tier | Matches | Scope |
|------|---------|-------|
| **consent** | Accept all / Accept cookies / I agree / Allow all / Got it / OK | page-wide (banners are rarely dialogs) |
| **region** | Continue / Shop in `<country>` / Go to `<site>` / Stay on `<site>` / Confirm / Enter site | inside a modal, or page-wide with unambiguous wording |
| **age** | I am over 18 / 18+ / Yes, I am over … / Enter | modal only |
| **dismiss** | No thanks / Close / Dismiss / Maybe later / × | page-wide |

> **Accept-and-continue only.** `NEVER_CLICK_RE` blocks *decline · reject · opt out ·
> leave · exit · log out · unsubscribe · delete*. Clicking one of those would itself
> manufacture a barrier. Button text longer than 40 chars is ignored, and only the first
> 40 candidates per pass are considered — a storefront has hundreds of buttons.

#### 4. A wedged page can no longer hang the whole scan

Found live: the hub sat with `running:true`, a `chrome-headless-shell` child at **0 CPU
delta**, 4 renderers open, and no SSE events — a scan stalled forever. The Accessibility
tab was dead until the hub was restarted.

> **`page.evaluate()` and `page.title()` accept NO timeout in Playwright.** On a page
> whose main thread is blocked (busy JS, an infinite loop) they never resolve. One such
> store hung its `runConcurrent` worker, so `Promise.all` never settled, the scan never
> finished, and the run latch stayed on. `page.locator(...).innerText({timeout})` *is*
> bounded — the unbounded calls are the ones with no options argument.

| Guard | Effect |
|-------|--------|
| `withDeadline(p, ms, fallback)` | Races any promise against a timer; a rejection also yields the fallback. The abandoned in-page call is left to be torn down with the context. |
| `EVAL_TIMEOUT_MS` (15 s, `SITE_EVAL_TIMEOUT_MS`) | Wraps **every** `evaluate` / `title` / `innerText` in `collectEvidence`, `readVisible`, `waitForContent`, `waitOutChallenge`. |
| `SITE_BUDGET_MS` (300 s, `SITE_BUDGET_MS`) | Hard per-site ceiling around `phase2`. On expiry the row becomes **REVIEW** — `Site check exceeded 300s budget — abandoned` — and the scan moves on. |

Separately, the `running` latch is now released in a `finally` wrapping the **whole**
scan (`runScan` latch + `doScan` work), not just the browser phase, so a throw during
hostname resolution or the HTTP pre-filter cannot strand it either.

#### Known limitation (surfaced, not hidden)

`probe()` counts commerce markup in the **DOM**, regardless of visibility — so a store
sitting behind a full-screen gate still reads as live. That bias is deliberate (a false
"inaccessible" wrongly blocks a working merchant), and every caller dismisses
interstitials *before* classifying, so the gap should be rare. A new `visibleCommerce`
counter reports rendered commerce elements and the evidence flags the mismatch loudly:

```
products=24 collections=52 cart=6 sections=21 woo=0 visible=0 ⚠ none of it visible (still behind an overlay?)
```

**Tests** — `npm run test:unit` now runs **31** (21 `unit` + 10 `unit-browser`). The new
browser project is hermetic (`page.setContent`, no network) and covers: a cookie banner
covering the store, a non-US region gate that *replaces* the store, an age gate, the
never-click list, ordinary storefront buttons being left alone, late-painting content, a
page that never paints, a self-clearing challenge, a stuck challenge, and that
`captureShot` writes a real PNG whose description matches the page.

---

## Demo Build — Release Notes (2026-08-12)

### Accessibility scan — false-positive fix (`tools/modules/site-verdict.ts`)

The Blocked-on-Safety accessibility sheet reported live merchants as inaccessible.
**All 15 sampled rows were false positives** — verified live with 6–101 product links,
a working cart, and 10–28 Shopify sections. Three independent bugs, one per symptom:

| Reported | Rows | Real cause |
|----------|------|-----------|
| **Coming soon — not yet launched** | 10 | The Phase-2 body regex matched **`be the first to know`** — the DEFAULT SHOPIFY DAWN newsletter footer ("Be the first to know about new collections and exclusive offers"). Every Dawn-based live store hit it. |
| **DNS resolution failed** | 3 | Input was an adID **slug** (`brand2949-com-co`), never de-slugged. `brand2949.com.co` resolves and returns HTTP 200 — all three are live WooCommerce stores. |
| **HTTP 500** · **Password protected** | 2 | Terminal **Phase-1** verdicts from a bare Node request. Shopify bot-throttles that client — every sampled host answers it `429 "Verifying your connection…"` — while a browser gets HTTP 200 and a full storefront. |

Two rules now hold, enforced in one shared module all five scanners delegate to:

> **A. Text never outvotes structure.** A page carrying products / a cart / Shopify
> sections is a live storefront no matter what marketing copy it contains. Barriers are
> detected **structurally** — `form[action="/password"]`, a `/password` final URL, a
> `template-password` body class — never by phrase-matching.
>
> **B. Only a browser can condemn a site.** Phase 1 is a pre-filter that may emit a
> *hint*; its one terminal verdict is a hard network failure on **every** candidate
> hostname.

| Area | Change |
|------|--------|
| **New module** | `tools/modules/site-verdict.ts` — `candidateHosts` / `resolveHost` (slug → domain, DNS-verified), `preFilter` (advisory Phase 1), `collectEvidence` (DOM probe), `classifyRendered` (the classifier), `isLiveStorefront`. |
| **Classifier order** | bot challenge → password (structural) → browser HTTP ≥400 → **live-storefront override** → wording → empty render. |
| **Platform coverage** | The DOM probe counts Shopify **and** WooCommerce markers (`/product/`, `add-to-cart`, `/product-category/`, `.woocommerce*`, `wc-block`) — the three de-slugged merchants are Woo and score zero on Shopify-only selectors. |
| **REVIEW, not INACCESSIBLE** | A bot/CDN challenge that survives the retry, a browser **5xx**, an empty render, and any non-DNS/non-cert navigation failure now land in **REVIEW**. A flaky load can no longer mint an INACCESSIBLE. |
| **Timeouts / retries** | Browser nav **120 s** (`SITE_NAV_TIMEOUT_MS`), one retry at 60 s (`SITE_NAV_RETRY_MS`); bare HTTP 30 s (`SITE_HTTP_TIMEOUT_MS`). A bot challenge waits `SITE_CHALLENGE_WAIT_MS` (8 s) and reloads once. |
| **Evidence column** | Every row carries **why** — `live storefront (products=52 collections=141 cart=22 sections=16 woo=0)`, plus any de-slug and bare-HTTP hint. Added to the Results + Inaccessible sheets and the hub `ac` table, so a verdict is auditable without re-running the scan. |
| **Callers rewired** | `tools/modules/accessibility.ts` (hub `ac`) · `tools/accessibility-server.ts` · `tools/check-accessibility.ts` · `tools/bulk-accessibility-excel.ts` · `tools/scan-sites.ts` — five copies had drifted apart with four different regex sets. |

**Verification** — `npm run verify:access` replays the 15 reported adIDs end-to-end:
**15/15 now ACCESSIBLE**, each with structural evidence (the 3 slugs de-slug and resolve).
`npm run test:unit` (new `unit` Playwright project, no browser) locks the fix in both
directions — 21 tests covering the Dawn footer, a live store that literally says "coming
soon", a Woo store with no Shopify markers, a zero-body-text theme, **and** real barriers
(password form / URL / body class, genuine pre-launch page, closed store, 404) plus the
REVIEW cases and slug de-slugging.

> **⚠ Restated for anyone re-adding a heuristic:** `be the first to know`,
> `coming soon` in raw HTML, and `store.*is.*private` are **banned** as barrier signals.
> The first is stock Dawn copy; the second matches locale JSON and product names in the
> HTML source; the third matches any minified page containing both words.

---

## Demo Build — Release Notes (2026-08-06)

### Hub — 🔦 Status & JS Check tab (`tools/modules/status-check.ts`, ns = `sc`)

GUI form of `tools/semantiq-status.ts`: paste an **adID**, a **domain**, or a **Clarity
Project ID** (one per line / comma-separated) and read the merchant's current SemantIQ
state — lifecycle **Status**, the **JavaScript** signals, and the **Clarity Project ID**.
When an adID is not available, the Clarity project-ID resolution from
`tools/clarity-domain-lookup.ts` is wired in as the fallback.

**Resolution ladder** — each row records *which rung* resolved it (`Match` column):

| # | Step | Match |
|---|------|-------|
| 1 | Batch search `GET /api/brands?search=<25 comma-joined>` → exact AdID | `exact adID` |
| 2 | Per-id retry for the misses; one-and-only-one hit wins (domain inputs) | `single search hit` *(heuristic — surfaced, not hidden)* |
| 3 | Clarity `projects/view/<id>/settings` in a **separate tab** → harvest site fields → re-search SemantIQ | `via Clarity project` |
| 4 | `GET /api/brands/readiness` for safety + enrichment (not on the list payload) | — |

> **Clarity's stored site fields are dirty — take all of them, not the "best" one.** A real
> project returns `hostname: "https://https-brand3555.org"` (double-prefixed → de-protocols
> to a slug that matches nothing) while `siteUrl` is `"shop-a7523f.myshopify.com"`
> — literally the SemantIQ adID. So `clarityCandidates()` returns **every** candidate
> (`myShopifyDomain · siteUrl · hostname` + a de-slugged variant), ranks `*.myshopify.com`
> first, and tries each against SemantIQ until one lands. A `https-`/`http-` prefix is only
> stripped when the value is **not** `*.myshopify.com` — real adIDs legitimately start with
> `https-`. Verified round-trip: `wdrpach1c6` → `shop-a7523f.myshopify.com`,
> whose own `clarityProjectId` reads back `wdrpach1c6`.

| Aspect | Detail |
|--------|--------|
| **Clarity tab isolation** | The project lookup runs in `ctx.newPage()` so the SemantIQ page — and its SPA-authorized in-page `fetch` — is never navigated away from. |
| **Routes** | `POST /sc/lookup {ids, useClarity, readiness}` · `POST /sc/cancel` · `GET /sc/export` (Status Check + Summary sheets). Reuses `/ds/launch-chrome` + `/ds/check-cdp`. |
| **GUI** | Nav tab **🔦 Status & JS**, textarea + 2 option checkboxes, KPI strip (Inputs · Resolved · Not found · **JS disabled** · Via Clarity), live per-row table (JS `False` in red), log. |
| **Columns** | Input · AdID · Match · Brand · Status · Experience · Batch · Platform · **IsJSEnabled** · ScriptInjectionEnabled · ForceScriptInjection · IsAgentInstalled/Enabled · TestsPassed · SafetyCheckStatus (blank ⇒ **Not Run**) · EnrichmentStage2 · BrandVoice · ClientConfig · **Clarity Project ID** · URL · Detail. |
| **Robustness** | `connectOverCDP` is time-boxed to 15 s and a log line is emitted *before* attaching — a busy debug Chrome previously hung the run with no event ever reaching the GUI. An ambiguous multi-hit search resolves to nothing and says so (`N brands matched — ambiguous`) rather than guessing. |

### Merchant Fixer — `Pending Analysis` segment + status-filter guard

New `mf` segment **`pending_analysis`** (`GET /api/brands?status=Pending Analysis`) — 221–230
merchants, **100% BA · 100% Shopify** (Batch: blank or `WaitlistOnboarded`).

> The `/api/brands` list payload **has no readiness fields at all** — its keys stop at
> `Experience` (`AdID · Brand · Status · Batch · Category · Platform · Subcategory · URL ·
> Thumbnail · ProductCount · IsAgentInstalled · IsJSEnabled · IsAgentEnabled ·
> CosmosMetadata · CosmosSyncedAt · TestsPassed · IsPrePublished · Experience`). Reading
> `it.SafetyCheckStatus` off a list row yields blank for **every** merchant, not just
> pending ones — those live only on `/api/brands/readiness` (and on the Excel *export*,
> which is a different shape). Any audit of safety/enrichment must call readiness.

Live dry run over the full segment — **18 of 221 actionable**:

| Sub-case | Count | Actionable |
|----------|-------|-----------|
| `missingSteps:["Enrichment"]`, every other step ok | 17 | ✅ onboarding retrigger |
| `safetyCheckStatus: Unsafe` | 1 | ✅ safety retrigger |
| `failedSteps:["Advertiser eligibility check: NotEligible/InProgress"]` | — | ❌ not a `STEP_KEY` — `extractStepKeys()` drops it, so no bogus `stepKey` is ever POSTed |
| `onboarding-summary` **404** (never onboarded) | — | ❌ nothing to retrigger |

GUI: dropdown option + `mfSegmentChange()` preselects **Onboarding + Safety** and clears
Webhooks/Brand Voice (green across the whole cohort — no reason to burn the retrigger
guard's hourly cap).

### Merchant Fixer — Safety scoped to "Safety Check: Not Run"

The Safety fix fired on **any** non-Safe verdict. A verdict that already came back
(`Unsafe` / `Inconclusive` / `SkipNoProducts` / `Closed*` / `SitescrapeFailed`) *was*
evaluated — re-running it is not the gap. The real gap is a check that **never ran**.

> **"Not Run" is not an API value.** It is `safetyCheckStatus: null` (+ `safetyCheckAt: null`)
> — the portal *renders* that as "Not Run". The old test `st && st.toLowerCase() !== "safe"`
> treats the empty string as falsy, so it **skipped every never-run merchant** and fired only
> on merchants that already had a verdict — the exact inverse of what's wanted.

New `RunOpts.safetyOnlyNotRun` (**default true**; `POST /mf/run {safetyOnlyNotRun}`) +
GUI checkbox **"↳ only if Not Run"** under Safety. `detect()` requires a **non-null readiness
payload** before calling something Not-Run — a failed readiness fetch returns `null` and
would otherwise be indistinguishable from a never-run check.

| Segment | safetyCheckStatus mix | Scope default |
|---|---|---|
| **Pending Analysis** (215) | **202 null (Not Run)** · 10 Safe · 3 Unsafe | ON — auto-set by `mfSegmentChange()` |
| **Blocked on Safety** (60) | 0 null · 37 Unsafe · 6 SkipNoProducts · 6 ClosedPassword · 4 Inconclusive · 3 Safe · 3 SitescrapeFailed · 1 ClosedUnavailable | **OFF** — auto-cleared; a Not-Run-only scope would match **nothing** there |

Verified by paired live dry runs on Pending Analysis: **ON → 191/207** (`Safety check: Not Run
→ retrigger`) · **OFF → 6/206** (`Safety: Unsafe` / `Safety: ClosedUnavailable`). The run log
prints the active scope and the export Summary gains a **Safety scope** row.

> **⚠ Portal footgun fixed.** `GET /api/brands?status=<unknown>` **silently ignores** the
> filter and returns HTTP 200 with the **entire unfiltered list** (51,662 merchants) instead
> of an error — `status=Pending` and `status=Pending Review` both do this. A typo'd segment
> filter would therefore audit, and outside dry-run **write to**, the wrong population.
> `loadSegment()` now verifies page 1 actually carries the requested status and aborts the
> run with a fatal SSE error if not.

### BA Ship Analysis — MCP→BA Upgrade vs Non-MCP cohorts (`tools/ba-ship-analysis.ts`)

Standalone CLI (`npm run ba:ship`) that splits the BA/Shipped population into
**MCP → BA Upgrade** vs **Non-MCP**, tracks daily shipped velocity for both, and dumps the
pre-ship log history for the Non-MCP cohort so the root cause is readable. Input is a
merchant list (default `BA Shipped.csv`, 13,420 rows; AdID column auto-detected, filtered to
`Status=Shipped` + `Experience=BA` unless `--all`); logs come from
`/api/brands/discussion?advertiserId=` issued **inside** the CDP debug Chrome (localhost:9222,
profile `chrome-debug-rfm`) because the portal cookies are SameSite-scoped.

| Signal | Rule |
|--------|------|
| **Shipped_Datetime** | `status_change` whose parsed `to` state is `Shipped`. `--ship=first` (default) or `last` — sync bounces re-enter Shipped repeatedly, so `Ship_Event_Count` is exported too. |
| **Is_MCP_Upgrade** | `user = mcp_to_ba_upgrade_processor` **AND** text `Experience set to BA via mcp_to_ba_upgrade` (`--mcp-match=strict\|processor\|message`). |
| **Pre_Ship_Log_History** | Non-MCP only. Every log strictly before the ship event whose actor matches `BA_LOG_ACTOR_RE` (`_processor$\|internal_trigger\|_sync$\|_callback`) plus all status changes. `--full-history` also keeps human actors' comments. |

> **⚠ Timing caveat (found in the live logs).** The `mcp_to_ba_upgrade` line lands **after**
> the `Status → Shipped` change for effectively every merchant (19/19 in the first sample) —
> status and experience are independent axes and **no second Shipped transition follows the
> flip**. A literal "upgrade before shipping" rule therefore reports real MCP upgrades as
> Non-MCP (0/20 vs 19/20). Default window is **order-agnostic** (`--mcp-window=any`);
> `--mcp-window=before-ship` is the literal rule. Column **MCP_Vs_Ship** reports the ordering
> either way, and **BA_Effective_Datetime** = `max(shipped, mcp upgrade)` — the day the
> merchant was both Shipped *and* on BA.

| Area | Detail |
|------|--------|
| **Output** | `<date>_BA-Ship-Analysis.xlsx` (+ detail & daily `.csv`): **Merchant Detail** · **Daily Aggregation** (Shipped_Date · Total_Shipped · MCP_Upgrade_Count · Non_MCP_Count · Non_MCP_Percentage + TOTAL) · **Daily Agg (BA Effective)** · **Non-MCP Root Cause** (rollup by ship trigger / ship actor / first initiating actor / MCP signal / trigger path) · **Summary**. All sheets AutoFiltered. |
| **Cache** | Every discussion is appended verbatim to `tools/data/ba-ship-cache.jsonl`, so a 13k pull happens once and `--offline` re-analyses instantly. Re-running retries only the merchants that failed. |
| **Under-count guards** | Non-200 → `Data_Note` (`discussion HTTP 401`), never a silent FALSE. `MCP_Match` records **processor-only** / **message-only** partial signatures so a template change surfaces instead of minting Non-MCP rows. Merchants with no Shipped status-change are excluded from the daily aggregation and counted in Summary. Headline rates use the shipped population so they tie out with the Daily TOTAL row. |
| **Throttle** | `--concurrency` (8) · `--delay` (250 ms) · auto 30 s back-off on a 429. |

---

## Demo Build — Release Notes (2026-08-04)

### Test Failed reconciliation — why the hub count sits below the portal's

The hub reports **four different** Test Failed numbers and every one of them is narrower
than the portal's. Nothing announced which filter removed what, so a hub number that
disagreed with the portal just read as "wrong".

| # | Surface | Source | Scope |
|---|---------|--------|-------|
| 1 | State Readiness tile (default) | `stateReadiness.shippedFlighting.testFailed` | in-scope · **Shipped+Flighting only** · deduped by adID · client-blocked dropped |
| 2 | Same tile, scope `All merchants` | `stateReadiness.all.testFailed` | in-scope · all states · client-blocked dropped |
| 3 | Run log `Last test FAILED for N` | `results.filter(testStatus==="fail")` | **every queried adID** — no state filter, no client-blocked carve-out |
| 4 | `Test Failed (Green RDY)` sheet | `computeGreenTestFailedSplit` | #1 **and** all-green readiness **and** minus JS-disabled |

So `#3 ≥ #2 ≥ #1 ≫ #4` is by design. Beyond scope, three paths silently turned a real
failure into "Not Run", pushing every count below the portal's:

| Silent under-count | Fix |
|--------------------|-----|
| Discussion **non-200** (401 session expiry / 429 / 5xx) → `items = null` → `not_run`, unlogged | `PiRow.testUnavailable = "discussion HTTP <code>"` |
| Discussion **throw/timeout** (15 s) → `catch { testStatus = "not_run" }`, unlogged | `testUnavailable = "discussion fetch failed: …"` |
| A `tests_finished` comment the regex can't read (`error` / `timeout` / template change) → **falls through to an older run and reports that stale verdict as current** | `TestResult.unparsed` carries the unreadable text out **even when an older entry supplied the verdict** → `testUnavailable = "unreadable verdict: …"` |

> `/tests finished:\s*(pass|fail)/i` already handles `passed` / `failed` (prefix match) —
> only non-pass/fail wordings fall through.

| Area | Change |
|------|--------|
| **Stats** (`product-index.ts`) | `PiStats` gains raw, unfiltered `testPass · testFail · testNotRun · testUnavailable · testNotFetched` — the baseline to reconcile against the portal. |
| **Run log** (`mcp-validation.ts`) | A **Test Failed funnel** line: `raw N → −X client-blocked → −Y not Shipped/Flighting → Z on the live tile`, plus a warn listing merchants with no authoritative status ("Test Failed is a FLOOR, not an exact count") and any adID that got no discussion fetch (outside `inScope`). Flags a residual mismatch between the funnel and the tile. |
| **Export** | **RDY `<state>`** sheets gain a **Test Status Note** column (blank = authoritative). Filter it to list exactly the rows bucketed "Not Run" only because the discussion was unreadable. |
| **Per-row log** | `⚠ test status UNAVAILABLE (<reason>)` appended to the index-run row line. |

---

## Demo Build — Release Notes (2026-07-30)

### Clarity Team Map — Project ID → team member emails (`tools/clarity-team-map.ts`)

Standalone CLI (`npm run clarity:team`) that maps Microsoft Clarity **Project/Advertiser
IDs → their Team Member emails**. For each ID it drives the **same CDP debug Chrome**
(localhost:9222, profile `chrome-debug-rfm`) the Hub tools use — so it inherits your
Microsoft sign-in — navigating to
`https://clarity.microsoft.com/projects/view/<ID>/settings#team`, waiting for the team
list to render, extracting every member email (+ role/status), and writing `.xlsx` + `.csv`.

| Aspect | Detail |
|--------|--------|
| **Inputs** | `--ids=a,b,c` and/or `--file=path.(csv\|xlsx\|txt)` (auto-detects a `*id*` column; txt = one per line). Dedups, preserves order. |
| **Auth** | `--launch` opens the debug Chrome at clarity.microsoft.com in the shared profile so you sign in ONCE; the persistent profile keeps the session for later runs. |
| **Extraction** | **Network-first**: a `page.on("response")` sink deep-scans Clarity JSON responses (url matches `team\|member\|user\|permission\|access\|share\|invit\|settings`) for `{email, role}` — authoritative. **DOM fallback**: `page.evaluate` regex-scans a team/members/settings container, reading a role keyword off each member row. Merged + deduped; polls up to `--timeout` (20s) until members/error/login appears. |
| **Edge cases** | Per-ID try/catch (one failure never crashes the run). Classifies **Login Required** (redirect to login.microsoftonline.com), **Access Denied**, **Not Found** (page-text heuristics), **No Members Found**, **Error**. `--debug` dumps `tools/data/clarity-debug/<id>.{html,png}` on zero results to refine selectors. |
| **Output** | Summary sheet (per-project: status · member count · emails) + Team Members sheet (Project ID · Email · Role/Status · Access Status · Source · Detail), both AutoFiltered; sibling `.csv`. Default `Clarity-Team-Map_<date>.xlsx` in cwd (`--out` to override). |
| **Caveat** | The Clarity `#team` DOM is internal/unknown here, so the DOM selectors are defensive heuristics; the network-JSON path is the reliable source. If a page renders emails but the tool finds none, run `--debug` and refine the container selector / add `CLARITY_ROLE_WORDS`. |

## Demo Build — Release Notes (2026-07-28)

### MCP Export — "Test Failed (Green RDY)" sheet (green everywhere but the test regressed)

New export sheet listing **Shipped/Flighting** merchants that are **green on every readiness
signal** (Product Index pass · EnrichmentStage2 Completed · BrandVoice + ClientConfig
enabled) **yet whose last Discussion test FAILED**. Only the failing test blocks them, so
this is a clean retest list. Superset of the existing Shipped-only `baTestFailed` — it adds
Flighting. A **`Testable`** column separates the actionable retest rows (`Yes`) from stores
that are **not testable because JavaScript is disabled** (`No — JS disabled`) — the harness
can never run there, so the "fail" is not a real regression. One sheet; **filter the
Testable column's AutoFilter dropdown** to isolate either set.

| Area | Change |
|------|--------|
| **Readiness helper** | Extracted the all-green predicate into `computeGreenReady(result, pi, stateOk)` (`mcp-validation.ts`). `computeBaUpgradeReady` delegates with `state === "shipped"`; `computeGreenTestFailedSplit` delegates with `stateGroup(state) === "shipped_flighting"`, keeps `testStatus === "fail"`, then splits into `{ retest, notTestable }`. |
| **Not-testable detection** | `isNotTestable(piRow)` + `notTestableReason(piRow)` (`product-index.ts`) — a failed test whose captured failure **timeline** text matches `NOT_TESTABLE_RE` (`/javascript.{0,12}(disabled\|not enabled)\|js disabled\|requires javascript/i`; override env `MCP_NOT_TESTABLE_RE`). |
| **Export sheet** | **`Test Failed (Green RDY)`** — adID · Platform · Status · Product Index · EnrichmentStage2 · BrandVoice · ClientConfig · Test Result · Last Test At · Duration · Session · **Testable** (`Yes` / `No — JS disabled`, AutoFilter dropdown) · **Not Testable Reason** · **Test Timeline** (multi-line cell — Wrap Text to read). Retest rows first, then JS-disabled. |
| **Summary / Visual Summary** | Summary gains `Test Failed — all readiness green (Shipped/Flighting)` + a `↳ excluded: Not Testable (JS disabled)` sub-line; Visual Summary adds both as sub-lines under `Test Failed (Shipped/Flighting)` (the retest headline count excludes JS-disabled). |
| **Index run** | `out.greenTestFailed` + `out.notTestable` counts + a run-log line `… N → retest list · M not testable (JS disabled) excluded`. |

## Demo Build — Release Notes (2026-07-27)

### MCP — Client-Blocked exception (WooCommerce credentials not found → merchant re-OAuth)

A merchant whose **ProductIngestion failed with `WooCommerce credentials not found for
advertiser <adID>`** can never ingest a catalog (so enrichment/Product Index can never
run) until the **merchant re-authorizes (re-OAuth) their store** — it is **not fixable
from our side**. These were inflating the actionable Missing/Failed enrichment backlog
(~366 merchants). They are now **treated as fully OUT OF SCOPE** — carved out into a
dedicated **Client Blocked (Re-OAuth)** bucket and **excluded from every count, denominator,
and rate** (see the *Full out-of-scope* update below).

Detection: `isClientBlocked(piRow)` (`product-index.ts`) — a failed `*ingest*` step whose
`errorMessage` (or the not-reached `errorDetails`) matches `CLIENT_BLOCKED_RE`
(`/woocommerce credentials not found/i`; override env `MCP_CLIENT_BLOCKED_RE`). Keys off
`failedSteps`, so it fires regardless of the Product Index verdict. **Reversible** — once
the client re-oauths and ingestion succeeds, the row stops matching and reopens as a
fresh problem.

| Area | Change |
|------|--------|
| **Enrichment issue counts** | `enrichmentIssueRows()` routes client-blocked rows into a new `clientBlocked[]` array **before** the Failed/InProgress/Missing buckets — so the headline `enrichmentIssues` (Shipped/Flighting failed+missing) and the per-state `e2ByGroup` drop them. |
| **State Readiness** | `computeStateReadiness` **skips** client-blocked rows (see *Full out-of-scope* below) — they are not in the total, any bucket, the donut, or the RDY `<state>` sheets. |
| **Roster / diffs** | New synthetic roster status **`ClientBlocked`** (`index-snapshot.ts`), stamped in the `launchIndexRun` overlay **with priority over `IngestionBlocked`**. It is deliberately **NOT** in the `PROBLEM` set → never counts in Missing/Failed Now, New Since Yesterday, or the daily/overnight diff; non-empty so the store stays tracked (not a BA-graduation). |
| **Case log** | New **terminal** status **`Client Blocked`** (`case-log.ts`). A client-blocked merchant closes any active case as `Client Blocked` and never opens a new one (priority over the not-live `Deferred` gate); reopens as a fresh case if it re-oauths and later hits a real problem. `SnapshotSummary.clientBlocked`; hub log line prints `· N client-blocked (re-OAuth)`. |
| **Export** | New **Client Blocked (Re-OAuth)** sheet (adID · Platform · Status · Product Index · Blocker text). Summary + Visual Summary gain a `Client Blocked (WooCommerce re-OAuth — excluded)` line. |
| **Stats / GUI** | `PiStats.clientBlocked` (all queried) + `out.e2ClientBlocked` (in-scope). Hub MCP dashboard gains a **⛔ Client Blocked (re-OAuth)** KPI tile (red) fed from the index-run stats. |

#### Follow-up — Client-Blocked made *fully* out-of-scope (not just a visible bucket)

The original build kept client-blocked merchants **inside** the in-scope total as a visible
bucket/slice (they still padded the State Readiness total, the scope/state donuts, and the
export rate denominators). They are now **removed from scope entirely**, like an
out-of-scope or Not-Safe merchant — tracked *only* on the dedicated **⛔ KPI tile** and the
**Client Blocked (Re-OAuth)** export sheet. (Note: **Test Failed was already clean** —
`isClientBlocked` was checked before the test buckets — so this change only affected the
surrounding denominators, not the failed-test count itself.)

| Area | Change |
|------|--------|
| **State Readiness** (`mcp-validation.ts`) | `computeStateReadiness` now `continue`s past a client-blocked row instead of bucketing it. Dropped the `Client Blocked (Re-OAuth)` `ShippedBucket` member, the `SHIPPED_BUCKETS` entry, and `bucketStats().clientBlocked`. → State Readiness **Total**, every bucket, the donut, and the **RDY `<state>`** export sheets exclude them. |
| **Export denominators** | `actionableInScope = inScope − enr.clientBlocked` drives the Visual Summary rate bars (`inN`), the *of in-scope* KPIs (BA Upgrade Ready, Enrichment Completed, In-Scope Rate) and a new Summary line **In scope — actionable (excl. Client Blocked re-OAuth)**. Visual Summary SCOPE block adds a **Client Blocked (re-OAuth — excluded)** row so counts still sum to total. |
| **Hub GUI** (`hub.html`) | `mcpRenderDash` subtracts `ix.e2ClientBlocked` from the **In Scope** KPI + the **Enrichment Clean** denominator (0 before an index run, since client-blocked is only known post-run). Scope donut gains a purple **Client Blocked (re-OAuth)** slice carved out of green In-scope; State Readiness donut drops its Client-Blocked slice. In-Scope tile tooltip explains the post-run carve-out. |

## Demo Build — Release Notes (2026-07-16)

### Retrigger Guard — Shopify 429 throttle protection + Hub run tracking (`tools/modules/retrigger-guard.ts`)

Shopify began 429-throttling our retrigger traffic suddenly (suspected Shopify-side
change; fix TBD is handling the 429 gracefully). Until then, every **per-advertiser
retrigger WRITE** (brand voice, safety) in Merchant Fixer funnels through one shared
guard so newly-onboarded merchants keep their SLAs. Ops guidance encoded: ≤1
write-run/day, ≥2h between brand-voice regen for one advertiser, ≤10–20 advertiser
ids/hour, pause on throttle.

| Guardrail (env override) | Default | Effect |
|--------------------------|---------|--------|
| `RETRIGGER_MAX_RUNS_PER_DAY` | 1 | Refuse a 2nd real write-run the same calendar day, **per tool** (only runs that actually submitted ≥1 write count). Dry-run/audit always allowed. |
| `RETRIGGER_COOLDOWN_HOURS`   | 2 | Skip an advertiser+action submitted `< Nh` ago (`skipped (cooldown …)`). |
| `RETRIGGER_HOURLY_CAP`       | 15 | Stop after N advertiser submissions in the rolling hour (`deferred (hourly cap)`). |
| `RETRIGGER_MIN_DELAY_MS`     | 1500 | Min spacing between guarded write calls. |
| `RETRIGGER_GUARDED_KINDS`    | `brandvoice,safety` | Issue kinds subject to the guard. |

**429 handling:** any guarded/webhook/onboarding POST returning **429** sets `throttled`,
stops the write phase immediately (retries paused), and the run is recorded `throttled:true`.

**Persistence (`tools/data/`):** `retrigger-ledger.json` (every submission `{adID,action,ts,runId,tool}` → powers cooldown, hourly cap, and the **New** flag = adID never submitted before) · `hub-runs.json` (**every** Hub run — dry, recheck-only, or write — so each Hub GUI run is tracked). Endpoints `GET /guard/status` + `GET /guard/runs[?tool=&limit=]`.

**"New only" export:** Merchant Fixer gains a full `GET /mf/export` (Merchants with
Issues · **New Only** · Summary · Run Log) — a **New** (Yes/No) column + a **New Only**
sheet (first-ever-submitted advertisers) so you retrigger only fresh stores. Hub GUI:
MF **↓ Export Excel** button + a `🛡 Shopify guard` status line (write-runs today vs
cap · hourly used · limits).

> **Removed 2026-07-17:** the **Unsafe Re-Check** (`ns="ur"`) and **Processing Intake**
> (`ns="pin"`) tabs/modules were deleted (no longer used). Their release notes below are
> retained as historical record only — the tabs, routes, and modules no longer exist.

### MCP — Test Failed count scoped to Shipped/Flighting (live)

A test only runs once a merchant ships, so a failed test is only actionable for **LIVE
(Shipped/Flighting)** merchants — same live-scoping rationale as Missing Enrichment.
`stateReadinessStats()` (`mcp-validation.ts`) now returns a `shippedFlighting` aggregate
alongside `all`/`byState` (via `stateGroup(state) === "shipped_flighting"`). Hub GUI: the
**State Readiness** card + donut now **default to Shipped/Flighting** (selector adds a
`Shipped + Flighting` option first; `__all__` + per-state still available), the scope
label is dynamic, and the run log prints a `↳ Shipped/Flighting (live) — Test Failed N`
line. Export **Visual Summary** gains a `Test Failed (Shipped/Flighting)` highlight above
the all-merchants breakdown.

### MCP — "Enrichment skipped" reason noted on EnrichmentStage2 Issues

The Discussion posts `enrichment_skipped_notification_processor` → "Enrichment was
skipped (reason: X)" (e.g. `already_triggered` = the pipeline already ran it, so a
re-trigger was a no-op). `parseEnrichmentSkipped()` already captured this on
`PiRow.enrichSkipReason`/`enrichSkipAt` (from the per-brand discussion pulled for every
in-scope adID). `enrichmentBlockerFor()` now surfaces it in the **Enrichment Blocker**
column of the **EnrichmentStage2 Issues** sheet as `Enrichment skipped (reason: X) @ <ts>`
— so a non-Completed enrichment with no ingestion failure now explains itself inline
instead of reading blank. `not_live` still routes to the expected "Not shipped — rollout
0%" text; the standalone **Not Live (Enr Skipped)** sheet is unchanged.

### Unsafe Re-Check — real-time status re-check of a stale Unsafe list (`ns="ur"`)

A month-old Blocked-on-Safety / Unsafe export goes stale fast (merchants uninstall,
get re-checked Safe, or move on). New Hub tab **🛡 Unsafe Re-Check** (`tools/modules/unsafe-recheck.ts`)
re-reads each merchant's **current** state live from the portal so you chase only the ones
actually still Unsafe — not a merchant that "isn't Unsafe anymore due to uninstalled".

| Signal | Source |
|--------|--------|
| **Lifecycle Status** (Processing/Shipped/**Merchant Uninstalled**/…) | brand-list item `it.Status` — one **unfiltered** `/api/brands` full pull → `Map<adID.toLowerCase(), Status>` (a formerly-Unsafe merchant can now be in any status, so no status filter) |
| **SafetyCheckStatus** (live safety verdict) | per-merchant `GET /api/brands/readiness?advertiserId=` (`safetyCheckStatus` + reason) |

**Outcome** = `classify(inPortal, status, sc)`: absent from list → **Removed (not in portal)**; Status contains `uninstall` → **Uninstalled**; `safetyCheckStatus==="safe"` → **Now Safe**; non-empty & ≠ safe → **Still Unsafe**; empty readiness → **Unknown**.

| Area | Change |
|------|--------|
| **Flow** | Upload stale CSV/XLSX (auto-detect adID col, dedup) → `POST /ur/upload`; `POST /ur/run {brands,retrigger,dryRun,cap}` streams `{type:"row"}` per merchant (5-way concurrent readiness). Reuses the shared `/ds/launch-chrome` + `/ds/check-cdp` CDP session. |
| **Retrigger** (opt-in) | Dry-run-gated (default ON) + capped `POST /api/brands/retrigger-safety-check {advertiserId}` on the **Still Unsafe** set only — same endpoint/guardrails as Merchant Fixer. `{type:"fix"}` events patch each row's Retrigger cell (client `urRowByAd` map). |
| **Export** | `GET /ur/export` — 3-sheet xlsx: Re-Check Results · Still Unsafe · Summary (counts by outcome). |
| **Hub GUI** | Nav tab + KPI strip (Still Unsafe · Now Safe · Uninstalled · Removed · Retriggered · Re-checked); results table adds Retrigger column; `handleUrEvent()`. |

### Discussion Scraper — Merchant Testing entry + dwell time

`parseStatusChanges()` now strips a **bare** trailing `(trigger)` (e.g. `(rai_callback_received)`),
not just `(via …)` — previously those events were dropped by the from→to regex.
New `merchantTestingStay(changes, now?)` anchors on the **first _genuine_ transition
into** "Merchant Testing" — `via …_sync` re-entries (`brand_data_sql_sync` /
`flighting_sync` Shipped↔Merchant-Testing reconciliation bounces) are **ignored**, so
the "Since" is the real rai_callback/manual entry, not a sync flip. Dwell runs to now
while the newest change still lands on Merchant Testing (sync bounce back = still in
testing), else to the final MT→non-MT departure. `formatDuration()` / `formatMtDwell()`
render `2d 4h (current)` / `5h 12m → Flighting`.
`DsRow.mtEnteredAt` + `mtDwell`; two new columns (**Merchant Testing Since**, **Time in
Merchant Testing**) on the `ds` table + export (All Results + Stuck sheets).

## Demo Build — Release Notes (2026-07-15)

### Missing Enrichment is scoped to LIVE (Shipped/Flighting) merchants

Ops confirmed enrichment (EnrichmentStage2) only triggers **after a merchant ships**.
The onboarding flow lets merchants set their own **rollout %**; at **0%** they simply
have not shipped, and we must **not** set it for them (the RAI callback should not
override it either). So a missing/failed enrichment status is only an **actionable
problem for Shipped/Flighting** merchants — for anyone else it is *expected*, not a
problem. `EnrichmentStage2Status ≠ Completed` on a non-live merchant is normal.

| Area | Change |
|------|--------|
| **Problem gate** | `index-snapshot.ts` — new `isLiveState()` (`shipped`/`flighting`; env `CASE_LOG_LIVE_STATES`) + `problemIn(status, state, scoped)`. The roster snapshot now stores `states` (adID → merchant Status) alongside `rows`; `problemDelta()` and `accumulateNewSince()` count a status as a problem only when the merchant is live. **Missing/Failed Now · New Since Yesterday** (daily/overnight diff) drop to the actionable set. |
| **Backward compat** | Snapshots written **before** states existed pass `scoped:false` → unscoped status-only rule, so historical diffs are unchanged. |
| **Case log** | `snapshotCaseLog(results, now, stateOf?)` — a case is **opened** only for a live merchant; a non-live active case is **closed** as new terminal status **`Deferred`** (drains cases opened before the gate existed). A Deferred merchant that later ships + hits a problem reopens as a fresh case. Merchant always marked `seen` first so Pass-2 BA-graduation is not misfired. `SnapshotSummary.deferred`; hub log line prints `· N deferred (not live)`. Only drains merchants **in the index-run scope** — stragglers outside the pull stay until they reappear (in practice the remaining backlog was already all Shipped/Flighting). |
| **Headline `EnrichmentStage2` tile** | `enrichmentIssues` (stat `mcp-s-e2`) was failed+missing across **all** states (~416). Now `= e2ByGroup.shipped_flighting.failed + .missing` at both compute sites (`parsedStats` + post-enrichment `out`). Hub desc sub-line now reads `Shipped/Flighting · N failed · N in progress · N missing`; whole-population split still shown in the "Enrichment by state" table. |
| **Wiring** | `launchIndexRun` builds one `stateByAd` (adID → Status from `lastParsed.allRows`) and feeds **both** the case-log gate and the roster snapshot. |
| **Export column** | `EnrichmentStage2 Issues` sheet gained an **Enrichment Blocker** column (`enrichmentBlockerFor()`): a real ingestion failure (e.g. `WooCommerce credentials not found for advertiser <adID>`) when Shipped/Flighting; `Not shipped — rollout 0% (merchant self-service; enrichment not triggered)` for Missing on a non-live merchant; blank = Shipped/Flighting with no known cause → investigate. Filterable to separate real blockers from expected rows. |
| **Note** | The gate applies to **all** problem statuses (NotStarted, Failed, **IngestionBlocked**) uniformly — an ingestion-blocked non-live store is not counted until it ships. Flip `CASE_LOG_LIVE_STATES` if the state taxonomy changes. |

### Discussion Scraper — State Timeline column

The Discussion API tags transitions as `type:"status_change"` with text like `Status
changed from "Processing" to "Merchant Testing" (via rai_callback)` (posted by
`rai_callback_received_processor`). `parseStatusChanges(items)` → `{from,to,via,user,ts}[]`
(oldest-first); `formatStateTimeline()` renders `From→To (M/D h:mmAM)` joined by ` | `.

| Area | Change |
|------|--------|
| **`discussion-scraper.ts`** | New exported `parseStatusChanges()` + `formatStateTimeline()`; `DsRow.stateTimeline`; populated per brand in the scan loop. |
| **Export** | New **State Timeline** column (All Results + Stuck sheets), after Category. E.g. `Waitlisted→Processing (7/14 10:05AM)  \|  Processing→Merchant Testing (7/15 3:40PM)`. |
| **Hub GUI** | New **State Timeline** column in the `ds` table (after Category), full text on hover. |

### Merchant Fixer — Blocked on Safety segment + Safety fix

New `mf` segment **`blocked_safety`** (`GET /api/brands?status=Blocked on Safety`) + a **Safety** fix action. `detect()` reads `readiness.safetyCheckStatus`; when ≠ `Safe` it records a `safety` issue (status + any reason field: `safetyCheckReason`/`safetyReason`/…). **Fix**: `POST /api/brands/retrigger-safety-check {advertiserId}` (`RETRIGGER_SC`) — **confirmed in the live portal bundle** alongside the other `retrigger-*` endpoints; same `{advertiserId}` payload family. Gated by the usual dry-run (default ON) + cap + confirm dialog. GUI: segment option auto-selects Safety + clears the other write checkboxes (`mfSegmentChange()`); the safety tag shows the full `SafetyCheckStatus + reason` inline. `RunOpts.actions.safety` is opt-in (default false).

## Demo Build — Release Notes (2026-07-07)

### Case Log Collector — daily merchant case-resolution tracking

Each in-scope MCP merchant is modelled as a support "case". On every live enrichment
run the hub snapshots SemantIQ verdicts into an append-only log
(`tools/data/case-log.csv`, schema `Merchant_ID,Case_Created_Timestamp,Case_Status_Timestamp,Current_Status`).
`snapshotCaseLog()` in `tools/modules/case-log.ts` diffs the current per-merchant
verdict against the last logged state and appends only *changes*.

| Verdict | Current_Status |
|---------|----------------|
| `pass` | **Resolved** (manual pass — terminal) |
| `failed` | **Open** |
| `not_reached` | **Not Started** (index not attempted — portal "Skipped") |
| `fetch_error` / `unknown` | **In Progress** (indeterminate) |
| *absent from pull* | **Upgraded to BA** (graduated out of scope — terminal) |

### MCP daily calculation — same-day Index vs Index_EOD roster diff

The authoritative BA-upgrade number is a **same-day** diff, not an incremental
prev-run diff. `tools/modules/index-snapshot.ts` snapshots the **full extract
roster** (AdID → `EnrichmentStage2Status`, from `result.allRows`) on every
`/mcp/live` pull: the day's **first** snapshot = `Index` (SOD), the **latest** =
`Index_EOD` (EOD). Stored at `tools/data/index-snapshots/<date>-{SOD,EOD}.json`.

| Metric | Definition |
|--------|------------|
| **Upgraded to BA** | **EVERY** in-scope AdID seen today (union of all runs) but **missing** from the latest run — it "no longer appears" because it graduated to BA. **All** statuses count (a departing NotStarted left *because* it upgraded). |
| **Cleared** | Problems resolved by **any** means since the baseline: fixed-in-place **+** departed-while-a-problem. The departed ones also count under Upgraded to BA (intentional overlap) — in this pipeline problems almost always resolve by leaving, so in-place-only would sit at ~0. |
| **Status Changed** | AdID in both, `EnrichmentStage2Status` differs (with from→to breakdown) |
| **Today Manually Resolved** | Status Changed + Upgraded to BA |
| **Unchanged** | AdID in both, identical status |
| **Only in Index_EOD** | AdID in `Index_EOD` but not `Index` |

| Area | Change |
|------|--------|
| **Snapshot** | `snapshotIndexRoster()` writes SOD once/day (fixed baseline, auto per date) + overwrites EOD every pull; wired **post-index-run** in `launchIndexRun(true)` so the roster carries the **ingestion-blocked overlay** — empty-e2 in-scope stores stuck on a failed ProductIngestion are stamped `IngestionBlocked` (from `piResults`) instead of being dropped by `inIndex()`. `inIndex()` still drops genuinely-empty (out-of-scope) statuses. |
| **Same-day** | `GET /mcp/daily-diff[?date=]` → SOD→latest run. Carries the MCP metrics **and** missing/failed since-SOD: `problemsSod/problemsNow/newProblems/clearedProblems`. A 5 PM run shows cumulative change since morning. |
| **Since yesterday (primary)** | `GET /mcp/overnight-diff[?date=]` → most-recent prior-day EOD vs today's **latest** run (follows every pull, so 5 PM = yesterday-6PM→today-5PM). `findPrevEodDay()` tolerates weekend/gaps. `newProblems`, `problemsToday` = live workload, `clearedProblems`, `baUpgrade`. "Missing/failed" = `NotStarted,Failed,IngestionBlocked` (env `CASE_LOG_PROBLEM_STATUSES`). |
| **Hub GUI** | MCP dashboard tiles: **Missing/Failed Now · New Since Yesterday · Cleared Since Yesterday · Upgraded to BA** (subline: yesterday-run→now times, in-scope counts, new-AdID + new-problem breakdown). Fed by `mcpLoadCaseStats()` → `/mcp/overnight-diff`. |
| **Seen-today union** | `<date>-seen.json` (`{rows:{adID:lastStatus}}`) accumulates every in-scope AdID seen in ANY run today, seeded from SOD. `baUpgrade` = `(seen-today [∪ yesterdayEOD for overnight]) − latest run`, so merchants that appeared mid-day and left by a later run are counted (SOD→latest alone would miss them). All statuses count. |
| **Note** | `baUpgrade` counts ALL in-scope departures (via `inIndex()`, so empty-e2 out-of-scope churn is still excluded — WITHOUT it was inflated 246 vs ~60). `clearedProblems` = fixed-in-place + departed-while-a-problem (overlaps baUpgrade by design). Ingestion-blocked tracking takes effect on the **next** live pull. The incremental case-log graduation (below) is a *different* count (previously-open cases only). |

### Case Log — BA-graduation detection (the "not appearing anymore" fix)

A merchant that **drops out of the SemantIQ pull entirely** has graduated to Brand
Agent grade. Previously `snapshotCaseLog()` only looped merchants *present* in the
pull, so these were never closed — the MCP method's **Upgraded to BA / Not in
Index_EOD** metric was structurally **0**.

| Area | Change |
|------|--------|
| **Pass 2** | After the main loop, any merchant whose latest logged status is active (`Open`/`In Progress`/`Not Started`) but is **absent from the current pull** → append an `Upgraded to BA` closing row (`created` carried forward). |
| **Terminal statuses** | `Resolved` + `Upgraded to BA` both leave the backlog (`isTerminal()`). A merchant reappearing after a terminal status reopens as a fresh case. |
| **Partial-pull guard** | The index run covers the **in-scope adIDs only** (tens of merchants, not the ~990 full pull), so graduation runs when the pull still retains ≥ `CASE_LOG_MIN_COVERAGE` (default **0.5**) of the known active backlog — a truncated/failed pull can't mass-close every case. False positives self-heal (a merchant that reappears reopens as a fresh case). |
| **Report** (`tools/case-report.ts`) | Headline **Today Manually Resolved = Resolved + Upgraded to BA**; new **Upgraded to BA** table; CSV gains an `Upgraded to BA` category. `npm run case-report [-- --date=YYYY-MM-DD]`. |
| **Hub GUI** (`hub.html`) | New case-resolution KPI strip in the MCP dashboard: **Today Manually Resolved** (emphasis), **Resolved (pass)**, **Upgraded to BA**, **Open Backlog**. Fed by `mcpLoadCaseStats()` → `GET /mcp/case-stats` (JSON via `dailyStats()`); refreshed on dashboard render and after every index run. |
| **Endpoint** | `GET /mcp/case-stats[?date=]` returns `{ manuallyResolved, resolvedToday, graduatedToday, backlog, open, inProgress, notStarted, openedToday }`. |
| **Stats** | `SnapshotSummary.graduated`; `DailyReport.graduatedToday`; `DailyStats`; index-run log line prints `· N upgraded to BA`. |

---

## Demo Build — Release Notes (2026-06-29)

### MCP Validation — Webhooks readiness

Added a **Webhooks** readiness signal, derived from the same `onboardingOverallStatus`
rollup as Product Index (no dedicated webhook API exists; the readiness API has no
webhook field). `classifyWebhook()` in `tools/modules/product-index.ts`:

| Rollup state | Verdict |
|--------------|---------|
| `WebhookRegistration` in `failedSteps` | **Failed** (e.g. Shopify 401/502 auth) |
| `WebhookRegistration` in `missingSteps` | **Missing** (not yet registered) |
| rollup present, neither | **Registered** (All Registered) |
| no rollup | Unknown |

| Area | Change |
|------|--------|
| **Hub card** (`hub.html`) | New **Webhooks** card under Product Index. `All Registered` (green) at 0 issues, or `N · X failed · Y missing` (orange, **clickable → export**) otherwise. `mcpWebhookClick()`. |
| **Export** | New **Webhook Issues** sheet (adID · Status · Detail); **Webhooks** column on the Readiness sheet; Webhooks blocks in Summary + Visual Summary. |
| **Stats** | `PiRow.webhookVerdict/webhookDetail`; `PiStats.webhookFailed/webhookMissing/webhookOk`; `nextStep()` webhook remediation. |

### MCP Validation — Last test status + failure timeline

`parseTestResult()` + `extractTimeline()` in `product-index.ts` read the brand
Discussion (`tests_started` → `tests_finished` pairs) for the **last** test run:
status · finished/started timestamps · session UUID · duration. The event timeline
is captured **only when the last test failed**.

| Area | Change |
|------|--------|
| **RDY `<state>` sheets** | Gained **Test Result · Last Test At · Duration · Session · Test Timeline** columns. The failure trace is a multi-line cell on the brand's own row (toggle Excel **Wrap Text** to read it). |
| **No extra sheets** | Standalone `Test Failures` / `Test Timeline` sheets were **removed** — everything test-related lives inline on RDY (filter Test Result = Fail) to avoid sheet-hopping. |
| **Stats** | `PiRow.testFinishedAt/testStartedAt/testSession/testDurationSec/testTimeline`; `StateReadinessRow` gained the same; index-run log lists failed sessions. |

---

## Demo Build — Release Notes (2026-04-23)

### Hub UI (`tools/public/hub.html`)

| Area | Change |
|------|--------|
| **Results gallery** | Skipped sites no longer appear in Results or Table — only counted in the stats bar. Keeps the view focused on actionable outcomes (passed / failed / pending). |
| **Card grid sizing** | Min card width `160 px → 200 px`, thumbnail height `100 px → 130 px`. Cards are no longer tiny when 100+ results load. |
| **Failed card actions** | Each failed card now shows **↺ Retry** (re-queue manual capture) and **↗ Site** (open live store) inline buttons. |
| **Per-site retry** | `ssRetrySite(shopId)` — resets a single failed site to `pending` and POSTs `/ss/manual` for that site only. |
| **Badge counts** | Results / Table tab badges now count only non-skipped sites (was counting all including 172 skipped). |
| **Platform filter** | After CSV upload, a **Platform** breakdown section shows site counts by platform (Shopify / WooCommerce). Filter buttons let you run only one platform's eligible sites. WordPress is normalized to WooCommerce. |

### Report Viewer (`tools/public/report-viewer.html`)

| Area | Change |
|------|--------|
| **Queue button** | "Queue N →" button in the filter toolbar. Filters to failed sites (or any filter/search combination), then click to POST all visible sites to `/ss/run` for immediate re-processing. |
| **UI redesign** | Card-based grid layout replaces the 3-panel list view. Larger run panel (200 px), detail drawer with Screenshot / HTML / Playwright / Logs tabs. |
| **Site links** | Shop domain names are clickable links to the live store on failed sites. |

### Bug Fixes

| File | Bug | Fix |
|------|-----|-----|
| `tools/open-report.js` | Browser never opened after `npm run report` or after a manual test run | Scans **both stdout and stderr** for the URL (playwright emits to stderr). Strips trailing `.` from URL match. Removed hardcoded `--port 9400` (dynamic port avoids EADDRINUSE on repeated calls). |
| `tools/open-report.js` | `EINVAL` crash on Windows with `shell: false` + `npx.cmd` | Reverted to `shell: true` with quoted path — the only correct approach for `.cmd` files on Windows. |
| `tools/hub-server.ts` | Hub startup opened File Explorer instead of default browser on Windows | `explorer.exe <url>` → `cmd /c start "" <url>` |
| `tools/open-report.js` | Same `explorer.exe` issue in report open | Same fix |
| `src/pages/BasePage.ts` | `waitForElement()` threw cryptic Playwright error on closed page | Added `page.isClosed()` guard before `element.waitFor()` |
| `src/pages/ChatAgent.ts` | `closePopups()` could re-click the same popup element or hang on closed page | Added `page.isClosed()` guards; `break` after each successful close; reduced per-check timeouts to 300 ms / 500 ms |

### Windows Process Spawning

All child processes that should run silently in the background now include `windowsHide: true`:

| File | Effect |
|------|--------|
| `tools/modules/screenshot.ts` | Playwright manual fallback runs without a flash console window |
| `tools/modules/test-runner.ts` | Hub test runner spawns without a flash console window |
| `tools/watchdog.js` | Watchdog-spawned hub process runs without a flash console window |

---
