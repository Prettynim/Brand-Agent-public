# Operating Rules — Brand Agent
# the maintainer — SDET @ Microsoft
# Brand Agent Testing | Playwright + TypeScript | 8000+ Shopify sites

---

## Project Overview

Testing Microsoft's Brand Agent across Shopify and other e-commerce platforms.
Single Playwright automation framework that covers all 8000+ Shopify sites, plus the Merchant Issue Detection hub
(localhost:3336) that audits the SemantIQ/MCP fleet and builds the ops workbook.

| Looking for | Read |
|---|---|
| the rules the code enforces | **Domain Rules** below |
| why a rule exists, an anchor case, a verbatim error | [`docs/RELEASE-NOTES.md`](docs/RELEASE-NOTES.md) — dated build notes, newest first |
| where a module lives | **Architecture** below |

---

## Domain Rules

Distilled from ~5 months of demo-build notes; these **still bind the code**. The full history —
every anchor case, verbatim error text and test count — is archived in
[`docs/RELEASE-NOTES.md`](docs/RELEASE-NOTES.md). Read that when you need the *why* behind a
rule or the exact wording of a live error; do not re-derive a rule from the code alone.

### 0. The one rule everything else is a special case of

> **UNKNOWN is never rendered as a verdict.** Not as "clean", not as `false`, not as "no gaps",
> not as "not onboarded". A signal that could not be read says so, in words, in its own
> column / bucket / count — and stays visible until a human decides.

Concrete forms: `stepGaps` returns `undefined` (not `[]`) when there is no `PiRow` ·
`notIndexed` is never folded into `clean` · a blank `IsJSEnabled` is not `false` · an unread
Discussion is never a clean slate · a blank "Last Triggered" means *no record*, not *never
fired* · a merchant with no rollup verdict falls to V2, never V1 · a page that could not be
probed lands in triage, never `widget_absent` · `pi === null` (before an index run) excludes
nobody.

> **No cell is blank without saying why.** A blank `Enrichment Blocker` meant five different
> things; every such column now carries an explicit source/reason value.

### 1. Ownership — who is billed for a failure

| Verdict | Meaning | Excludes merchant from work sheets? |
|---|---|---|
| **`JSON`** (`json_parse`) | a .NET parser trace — the same text has two opposite causes | **No** — checked **FIRST**, before any ownership rule |
| **Merchant** | a `MERCHANT_INGEST_RULES` signature, **on an ingestion step** | **Yes** |
| **Ours** | `OURS_INGEST_RE` — fails inside our process (OOM · our deserializer · index capacity / Milvus) | No |
| **REVIEW** | **no rule matches this wording** | No |

> **The discriminator is WHOSE SERVER ANSWERED.** WooCommerce is self-hosted → a 5xx/429 from
> that origin is the **merchant's**. Shopify is a platform they do not run → the same status
> code is **ours**. Gated on `MERCHANT_ORIGIN_RE` (`woocommerce api` · `storefront for/request`).

> **5xx as a class, 4xx one rule at a time.** A 5xx is their server *failing* — match the whole
> class (`5\d\d` or any .NET 5xx enum name). A 4xx is their server judging *our request*, which
> may well be ours — so 401 `auth` · 403 `forbidden` · 404 `rest_route` · 410 `store_gone` ·
> 429 `rate_limited` are matched individually and **anything else 4xx falls to REVIEW**. A more
> specific rule still wins: `525` stays `tls`, `bot_protection` outranks a bare `403`.

> **REVIEW is an answer, not a fallback.** Guessing would either hide a bug of ours or mail a
> merchant about our own outage. `classifyBlocker`'s owner is offered as an *unconfirmed hint*.

> **A merchant wording on a NON-ingestion step is not filed merchant-side** — the rules were
> only ever validated against ingestion steps.

> **"We never read the store" and "we read it and it was empty" are different classes**
> (2026-09-21). `no_products` — *"No products were uploaded for advertiser x (processed 0).
> Verify the store has ACTIVE products published to the sales channel used by the app, and
> that the Storefront and Admin API credentials grant access to them"* — is merchant-side
> and **UNDETERMINED**: the portal names two causes and chooses neither. It ranks **below**
> every transport rule (a suspended host is the deeper cause) and **above** `non_json`. It
> is routinely THE answer to "why has this merchant not upgraded / left Processing" — every
> downstream step reads Skipped for want of a catalogue — so the blocking-gate cell names
> the label, never just "merchant-side blocked". Two guards: the credential branch is also
> how an **app-scope bug of ours** would read, so it rides on the row as an ours-hint; and
> the rule carries an `unless` veto (`OURS_INGEST_RE`) so an OOM / Milvus failure that
> ingested nothing is never filed as an empty catalogue.

### 2. Scope — who is out, and where they still appear

`isMerchantBlocked()` = `isClientBlocked` (WooCommerce credentials → re-OAuth) ∪
`merchantIngestBlocker()` (suspended host · CDN/WAF · REST route · maintenance · DNS · TLS ·
store gone · API auth · **empty catalogue** · non-JSON page). It is **the export's
out-of-scope gate**.

> **A test that never RAN is not a failure** (2026-09-22, ops). A JS-disabled storefront
> cannot run the harness, so those merchants are **off the `Test Failed` sheet** (and off its
> V1/V2 partition), not merely labelled `Testable = No`. Only a KNOWN-disabled store is cut —
> `jsDisabledReason()` needs the failure timeline to say so **or** the portal's own
> `IsJSEnabled` to be explicitly `false` (2026-10-07: the timeline alone read 0 for every
> JS-off store that failed with a generic message); a blank flag with a silent timeline is
> UNKNOWN and **stays**. Counted in the Summary, added back on the portal-reconciliation line,
> listed on their own sheet **`Test Failed - JS Disabled`** right after `Test Failed` (source ·
> verbatim why · timeline — a filterable `JS Disabled` column alone was
> not findable, 2026-10-07), still on `Readiness` with its failed test (the old `State Readiness`
> sheet was folded into `Readiness` on 2026-12-02) — and SHOWN on the MCP tab by
> default: `incl. N JS disabled` inside the Test Failed tile, plus the JS-disabled tile and
> list beside V1/V2 (`testFailedJsDisabled()`, the same rows the run log subtracts).
> **`JS Unknown`** (2026-12-07, G5) — the in-scope merchants whose portal `IsJSEnabled` is
> blank / `Unknown`, one row each: the flag verbatim · the timeline's JS signal · the latest
> Product Ingestion error and its owner (`classifyIngestError`) · a recommended move
> (timeline says disabled ⇒ Script Email; no error ⇒ check by hand; OURS ⇒ fix first;
> unclassified / undetermined ⇒ confirm; not indexed ⇒ UNKNOWN). Merchant-side blocked ones
> are counted on the sheet, never listed (their adID stays on Merchant-Side Ingestion).
> Right after `Test Failed - JS Disabled`; written even when empty.
> **Merchant Testing and Processing have their own Test Failed** (2026-10-30, ops) — Summary
> (the sheet's P2/P3 share) and Visual Summary (`TEST — <state>` blocks). `testOutcome()` is
> the one reading: failed = the test RAN and failed · JS-disabled "fail" = never ran ·
> Not Run = no verdict in a READ Discussion · UNKNOWN = Discussion unread. **Not Run is never
> Test Failed.** Pinned by `tests/test-failed-states.spec.ts`.

> **A BLOCKER OUTRANKS THE STATE** (2026-09-21). A P1 Shipped merchant with a merchant-side block is **out**,
> and nothing may print `In scope` for it: the `Merchant-Side Ingestion` Scope column says
> which population the row was FOUND in (`main scan` vs the opt-in `carve-out` probe), never
> that the merchant is workable. The Summary prints the subtraction instead of applying it
> silently — *in scope by state + eligibility* − *merchant-side BLOCKED* = **workable**.

- Defined **once**, next to the workbook (`mbByAd` / `mbAd` / `mbRow` / `notMb` / `piWork`), and
  every sheet reads it. Enumerating sheets by hand is how six of them leaked.
- A blocked adID appears on exactly **two** sheets: `Merchant-Side Ingestion` (their
  worklist — `Kind = Client Blocked (Re-OAuth)` is the credential subset, `Kind = Store
  Unavailable (Confirmed)` the browser hand-off) and `Summary` (reported, never silent). `Error Catalog` also lists them — it is about the *errors*, not who is in scope.
- **Export main scope = Shipped · Flighting · Merchant Testing · Processing** (2026-09-11, ops) —
  P1–P3, `inMainScope()` in `retrigger-policy.ts`, a **whitelist** (the old `OUT_OF_SCOPE_STATUSES`
  blacklist let Bug Fixing / Pending / unnamed states in). Every other state — Bug Fixing ·
  Blocked on Merchant / Safety · Pending · Pending Analysis · Waitlisted · Uninstalled · Store
  Unavailable · blank · unknown — has **no row on any sheet** (Test Failed and Safety Cleared Not
  Progressed included; nothing is re-attached) and is counted by state in the Summary. A known
  non-main Cosmos status excludes; an unknown Cosmos value does not. The case log closes a merchant
  still in the pull but out of scope as `Deferred`, never `Upgraded to BA`.
- **…and only `CosmosMetadata.isEligible === "Eligible"`** (2026-09-11, ops). It is a **string** —
  `Eligible` · `InProgress` · `NotEligible` — not the boolean `status-check.ts` assumes. Every other
  main-scope row (Not Eligible · In Progress · Unknown = key absent/unreadable · Other = verbatim)
  is off every work sheet, listed on `Not Eligible (Out of Scope)` and counted per bucket in the
  Summary. `exportScopeOf()` is the one predicate (state first, then eligibility), shared by
  `categorize` and Safety Cleared Not Progressed. The case log never marks a merchant that is still
  in the pull as `Upgraded to BA` — whatever kept it out of the scan, it closes as `Deferred`.
- **Removed, never dropped** — every carve-out is counted, named in the Summary, and logged.
- **WordPress is OUT of the three daily pulls** (2026-10-26, ops: "I do not need WordPress
  merchants" — there is no retrigger tool for WordPress, so a finding could not be fixed) — `LiveDataset.excludeWordPress` on `mcp` · `processing_all` ·
  `waitlisted_retrigger`. `isWordPressMerchant()` (`product-index.ts`) reads the portal's
  `Platform` / `AgentKind = content` only; blank is UNKNOWN and KEPT. The fetch skips their
  readiness reads, `categorize` moves them to `ParsedResult.platformExcluded` (out of
  `allRows`, so no sheet or index run sees them), the Summary counts them, and the roster
  keeps them as `PlatformExcluded` so they never read "Upgraded to BA". An upload is
  untouched. **Wix is out under the same rule** (2026-11-03, ops — no retrigger tool exists for Wix either) — `isWixMerchant()` reads
  the portal's `Platform` only (blank KEPT); `excludedPlatformOf()` is THE predicate
  (`LiveDataset.excludePlatforms`), `PlatformExcluded` carries `WordPress` / `Wix`, and the
  Summary counts each. Pinned by `tests/exclude-wordpress.spec.ts`.
- **`Merchant-Side Ingestion` covers EVERY state** (2026-09-16, ops) — it is the one sheet the
  scope gate does not cut. A suspended host · CDN/WAF · dead REST route · gone store is the
  *merchant's* to fix whatever state we filed them under, and a carve-out was never a statement
  that their storefront is fine — only that they are off **our** worklist. The carved-out rows
  come from an **opt-in, MCP-only** sweep (`probeOutOfScope=1`, `ParsedResult.outOfScopeAdIds`
  = the state · eligibility · safety carve-outs), land in `piOutOfScope`, are read by that one
  sheet and **nothing else**, and are marked `Out of scope` with their band on their own row.
  Off by default because it roughly doubles the index run. Not running it is **UNKNOWN and says
  so in the Scope column header** — never an empty result reading as "no carved-out merchant has
  a blocker". `isMcpExperienceRow()` is the shared membership test; no Experience column ⇒
  membership UNVERIFIED, and the header says that too.

### 2b. Priority per state — what the default scope is cut from

| Band | States | Default | Why |
|---|---|---|---|
| **P1 · Live** | Shipped · Flighting | ✔ | enrichment is expected here and an SLA is running |
| **P2** | Merchant Testing | ✔ | steps still gate them; enrichment not triggered yet by design |
| **P3** | Processing | ✔ | a missing step is worth firing once |
| **P4 · Blocked** | Blocked on Merchant · Blocked on Safety | ✘ | the block sits upstream of every step — a retrigger cannot clear it |
| **P5 · Out of scope** | Bug Fixing · Pending · Pending Analysis · Merchant Uninstalled · Store Unavailable · Waitlisted | ✘ | not an onboarding population — **shown with its data**, never worked |
| **Unknown** | anything else | ✘ | its own band and its own count — never folded into P1, never quietly filed out of scope |

> **Default is P1/P2/P3 only.** Non-default is not forbidden — ticking P4/P5 works them
> deliberately, which is different from falling into them by accident. A segment made
> entirely of one non-default band auto-ticks it and says so; a segment silently filtered to
> zero rows reads as "nothing to do". Every removed merchant is counted and named per band.

`statePriority()` · `parsePriorities()` · `priorityBreakdown()` in **`retrigger-policy.ts`**
are the only definition. Work lists sort by band FIRST, then by actionability.

> **Every worked band needs a REACHABLE segment** (2026-09-30, ops). The Merchant Fixer's
> segments were MCP-wide · Processing (split by experience) · P4/P5 — so **P2 (Merchant
> Testing) had none**, despite being in the default scope with its onboarding steps still
> gating. `merchant_testing_mcp` / `merchant_testing_ba` in `merchant-fixer.ts` mirror the
> Processing pair exactly (`requireExperience` vs `excludeMcp`, no batch filter), and a test
> pins them AS a mirror so a second shape cannot become a second rule. Merchant Testing is
> **absent from `MF_SEG_BAND` on purpose** — that map ticks the band a segment is wholly made
> of, and P2 is already default, so listing it would widen the write scope for nothing.
> `GET /mf/segments` serves the map and renders the dropdown, so the client keeps no copy.

> **The CAP limits WRITES, not READS.** The fixer's Phase A audits **every** merchant in the
> segment, so the segment size is the run's real cost — Merchant Testing is 12,490 (1,273
> MCP · ~11.2k BA). `GET /mf/segment-count` pre-flights it (upper bound, before the
> client-side `excludeMcp` drop; `null`, never 0) and the dropdown shows it with an ETA.
> `bulk` is per segment and only the ~11.2k BA half carries it; every pre-existing segment
> keeps its original request profile, asserted by test. A **failed list page** is counted and
> reported as an INCOMPLETE segment — this audit is what writes are decided from, so a short
> list must never read as a small segment.


### 2c. The retrigger guardrail — MISSING + never triggered, and nothing else

> **A step is fired only when it is MISSING and has NEVER been triggered.** Everything else
> is a deny with a named reason. `stepRetriggerDecision()` in `retrigger-policy.ts` is the
> single gate; the Merchant Fixer's write path and the `Missing Steps (Action)` sheet both
> read it, so the sheet can never promise a write the fixer refuses.

| Gate | Refusal | Why |
|---|---|---|
| in the selected priority bands | `out_of_priority` | a merchant nobody is working is not a candidate whatever its steps say |
| a valid retrigger `stepKey` | `not_retriggerable` | POSTing a made-up key is a fix run that quietly does nothing |
| **MISSING**, not failed/skipped/no-status/na-timing | `not_missing` | a FAILED step already ran — read its error, bill its owner; and the failure map is *sticky*, so a "failure" is routinely a step that has since succeeded |
| **never** triggered — ledger **and** Discussion, at **any** age | `already_triggered` | the 6h cooldown was a rate limit; this is an absolute one-shot. "Tried once and still missing" is a human's call — the row stays on the human list, it is just never auto-fired |
| the state allows the step (2026-12-07, G2) | `not_in_state` | `STEP_STATE_BLOCKS` — Client Config cannot be retriggered while Waitlisted |
| no upstream step still MISSING (2026-12-07, G1) | `upstream_missing` | `STEP_PREREQS` — Milvus Product Index Creation reads what ingestion writes, so it waits for Product / Collection Ingestion. Callers pass `missingKeys` (Missing Steps and the fixer, the same list); absent ⇒ no hold |
| the history could be read | `history_unknown` | an unread history is UNKNOWN, and UNKNOWN is never an invitation to write |

> **Two sources.** `verifyHistory` (default ON) reads the merchant's Discussion, because the
> ledger recorded NOTHING for onboarding steps before 2026-08-21 — a clean ledger alone is
> not proof. Single-source verdicts come back `never_triggered_unverified` and are labelled
> `(unverified)` everywhere they are shown.

> **Asserted twice** — once at detection (so the dry run tells the truth) and again
> immediately before each POST, because the ledger grows *during* a run. Re-deciding at the
> write, not re-checking a cooldown, is what makes a double-fire structurally impossible.

> **Every refusal is named** per step: on the row, in the log, in `heldByCode`, and on the
> `Held by Guardrail` sheet (written even when empty). A held step that showed only as a
> smaller number is exactly how one got re-fired the next run.

> **…and a step the gate never SAW is not a refusal** (2026-09-23). `stepCandidates()` in
> `retrigger-guard.ts` is the one canonicaliser from the portal's rollup step names to
> retrigger candidates, read by both the `Missing Steps (Action)` sheet and the Merchant
> Fixer's write path — the same pairing `stepRetriggerDecision` already has, one level
> earlier. **A name outside `STEP_KEYS` is KEPT with `stepKey: ""`, never dropped**, and is
> refused *by name* at the gate. The fixer used to map-and-filter locally
> (`extractStepKeys`), so a merchant whose missing steps were ALL unmappable produced no
> row, no held entry and no log line and read exactly like a clean merchant — UNKNOWN as a
> verdict, one level above every guard built to prevent it. The drop was **platform-skewed**,
> which is how it surfaced: `STEP_KEYS` is a Shopify-shaped vocabulary, and on the 2026-09-08
> Processing pull the portal named `ProductIndexCreation` (no such key) on **35 non-Shopify
> merchants against 1 Shopify one** — so WooCommerce / WordPress merchants were the ones
> that vanished from Step Retrigger. `AdvertiserEnrichmentConfig` (355 Shopify),
> `CosmosDBOnboarding`, `AdvertiserSearchConfig` and `Enrichment Stage 2 status` map to
> nothing either. Both sides also read the step list through the SAME `analyzeSteps()` the
> Step Matrix uses, not off the raw rollup. `(detail)` stripping is idempotent so either
> caller's shape gives one answer; MISSING outranks FAILED for one key; two names
> canonicalising to one key fire once. Pinned by `tests/step-candidates.spec.ts`.
>
> **Naming a step is not the same as being able to fire it.** Those five names are now
> *visible* as `not_retriggerable`; whether they alias onto a key the portal accepts is
> UNCONFIRMED and stays that way until the portal says so — inventing a `stepKey` is a fix
> run that quietly does nothing, which is the failure this rule exists to prevent.

> **The guardrail is platform-BLIND, and the workbook says which platform anyway**
> (2026-09-23). No retrigger surface filters on platform and none may start: `Platform`
> rides beside the adID on the Merchant Fixer's `Merchants with Issues` / `New Only` /
> `Held by Guardrail` sheets and under the adID on its tab, exactly as `withPlatformCol`
> does on every MCP sheet — **reported, never a gate**. It matters most on `Held by
> Guardrail`, which is where the portal's non-Shopify step names land. A tool that audits
> every platform but cannot show you one is indistinguishable from a tool that skipped
> them, which is how this was mistaken for a Shopify-only filter in the first place.

> **"No configurations found for the advertiser" ⇒ webhooks are never registered**
> (2026-10-20, ops). `noConfigGate()` in `webhook-list.ts` scans the merchant's
> onboarding-summary payload; `found` holds the webhooks fix **and** the `WebhookRegistration`
> step as `no_configurations` (verbatim sentence on `Held by Guardrail`, counted in the
> Summary + run log); an unreadable summary holds as `onboarding_unread` — UNKNOWN never
> writes. The pasted-list `/mf/webhooks/register` reads the same gate before each POST.
> Pinned by `tests/webhook-no-config.spec.ts`.

> **A webhook error can say the STORE is gone** (2026-12-03, ops). The check answers e.g.
> `Unexpected error: Shopify Admin API error (402 PaymentRequired): {"errors":"Unavailable Shop"}`
> or `Unexpected error: No such host is known.` — both used to read as a bare webhook UNKNOWN.
> `webhookStoreSignal()` (`product-index.ts`) reads the error with the SAME merchant-side rules
> as ingestion (storefront-existence kinds only: suspended · **Shopify shop unavailable (402)**,
> a new rule · DNS · TLS · store gone · refused) and also flags **12+ topics missing** ("chances
> are the site is not accessible; ~3 missing is normally retriggerable"). It is a HINT: the
> verdict is unchanged, an UNKNOWN is still never registered, and §1's "merchant wording is filed
> merchant-side only on ingestion steps" still holds. It rides on `Webhook Issues` (column
> `Store signal`, those rows first), the Summary count and the Merchant Fixer webhook list.
> **…and a revoked app token is the MERCHANT's, not a dead store** (2026-12-04, ops):
> `Refresh token expired or revoked for shop x. Merchant must re-authenticate.` →
> `WEBHOOK_REAUTH_SIGNAL` (Blocked on Merchant, never Store Unavailable, never probed — the shop
> is usually up). Store-existence rules are checked first. **Webhook-only**: the same wording on
> an ingestion step is not filed merchant-side (§1 — not validated there).
> Pinned by `tests/webhook-store-signal.spec.ts`.

**Enrichment is its own branch, and it outranks the never-triggered rule** — a queued
enrichment is left alone even when nobody ever fired it:

| State | Verdict |
|---|---|
| Queued / In Progress, inside the stall window | `enrichment_running` — **left alone**; retriggering does NOT make it faster, and a backlog is fine |
| Queued / In Progress, no movement past `ENRICHMENT_STALL_HOURS` (24) | `enrichment_stalled` — **fired**, it has stopped moving |
| Failed | `enrichment_not_processing` — **fired**, it is not in the queue at all |
| In Progress with **no timestamp** | `enrichment_age_unknown` — **not fired**; backlog cannot be told from stall |
| Missing below P1 | `enrichment_by_design` — enrichment does not run until the merchant is Live |

> **A trigger the pipeline DISCARDED is not a trigger that ran** (2026-09-15, ops). The
> Discussion pairs `… triggered manually` with `Enrichment was skipped (reason: X)` seconds
> later — `already_triggered` · `enrichment_already_in_summary` · `not_live`. `enrichSkips`
> keeps EVERY event (the newest alone read 15 skips as one) and `discardedTriggers()` pairs
> them within `TRIGGER_DISCARD_WINDOW_SEC` (180). It is reported on its own sheet, **keyed by
> merchant** — `Enrichment Skipped (Discussion)` — because the reason used to print only in the
> Enrichment Blocker cell, where a `Completed` readiness (174 merchants) or a failed/MISSING
> step hid it. `Missing Steps (Action)` must never read "never triggered" for a step whose
> triggers were discarded: 3,348 discarded triggers across 656 merchants, 27 of 31 on the worst.
> **…and the enrichment row says it too** (2026-11-04, ops): once the sheets merged, the skips
> sat on their own `Kind` row while the merchant's EnrichmentStage2 row read "Enrichment Stage 2
> status failed". `Enrichment Skipped` (beside `Enrichment Blocker`, FOCUS-visible) =
> `enrichmentSkipLabel()` — UNKNOWN unread · `none` · `SKIPPED ×N (reasons)` + what it means;
> `not_live` on Shipped/Flighting is flagged `⚠ NOT LIVE while Shipped`.

Read the live state from the summary's **own step table**, never the rollup: the rollup may
still name Enrichment as failed from an earlier attempt while the step is Queued right now.

> **A safety block ruled `FALSE_POSITIVE_CONFIRMED` is a promise, and the sheet checks it
> was kept.** `Safety Cleared Not Progressed` lists merchants whose block was cleared but
> which are still not in Merchant Testing or Shipped. It scans the **main-scope rows of
> `allRows`** (a not-yet-Safe Processing merchant is not in `inScope`); a cleared merchant in
> Blocked on Safety or any other out-of-scope state is **counted on its scan note, not listed**. Two sources, each named on the row: the **Discussion**
> (`parseSafetyClearance` → `PiRow.safetyClearance`; `undefined` = not read, `[]` = read and
> clean — never collapse those) and **any cell of the export row** matched by value, so the
> verdict is found even in a column nobody has a key for (which is why `pi === null` excludes
> nobody). Confirmed ≠ merely requested; no timestamp ⇒ age UNKNOWN, never 0; merchant-side
> rows are KEPT and labelled `Whose side is it on?` rather than dropped. Patterns:
> `MCP_SAFETY_CLEARANCE_RE` · `MCP_FALSE_POSITIVE_RE`.

> **Orange and grey on the dashboard are EXPECTED (2026-09-03, ops).** Merchants previously
> judged Unsafe are safe under the new safety-prompt standard, so a cohort onboarded at once.
> Orange = Missing enrichment on Shipped/Flighting, i.e. SLAs that started behind. Grey =
> the enrichment backlog that influx created. **Red (Failed) is the only column to work.**
> The MCP tab carries this legend with its date — remove it once the cohort has drained.

### 3. Double verification — a failure needs TWO agreeing sources

The Onboarding tab publishes a failure three ways and they routinely disagree, because the
per-step **Step Failure Reasons** map is **sticky** across retry attempts.

| Verdict | Meaning |
|---|---|
| **confirmed** | ≥2 sources agree |
| **stale** (*FALSE ERROR*) | a *reason* contradicted by the step's own current status, or superseded by a sibling (`productIndexCreation ↔ milvusProductIndexCreation`) |
| **disputed** | the portal's rollup says Failed, its own step table says Success — **no count moves**, a human breaks the tie |
| **unverified** | only one source could speak — UNKNOWN |

> **`stale` NEVER removes a row from `failedSteps`.** The rollup stayed authoritative after the
> 2026-08-17 fix (reading step objects alone MISSED real failures). Only what is *reported as
> the current blocker* changes.

Attempt integrity is the second axis: timestamps cluster into attempts (gap > 6h), so header
"Overall Time Elapsed" and "Onboarding Start Time" sum/date **all** attempts, not this run.

### 4. The portal's own verdicts outrank our derivations — within scope

- **Fully Onboarded** makes leftover step errors stale. It excuses only **onboarding-derived**
  signals; Enrichment / BrandVoice / ClientConfig are a different surface and still gate. Every
  ignored error is named on the row. `computeGreenReady(trustFullyOnboarded)` defaults
  **false** — only the Test Failed surface passes `true`, so no other green gate moves.
- **Onboarding failures are tracked only when the portal says NOT completed** (2026-09-11, ops).
  `onboardingOverallStatus` is `{ isCompletedSuccessfully, failedSteps, missingSteps }` — the tab's
  "All onboarding steps completed successfully" / "Completed Successfully: Yes" is that boolean.
  `true` ⇒ off `Onboarding Failures` · `Failure Rollup` (own column) ·
  `onboardingErrorsByGroup` (`completeIgnored`), each one named on `Onboarding Ignored
  (Complete)`. `false` **and UNKNOWN** stay tracked. Step Matrix / Verification / Error Catalog are
  unchanged — they describe the payload, not the worklist.
- **Readiness tab gates enrichment; the Onboarding step only cross-checks it.** Never swap them.
- **Enrichment before Live**: *Missing* is by design (the merchant sets their own rollout %);
  **Failed is never expected** and is tracked in every state.
- **The portal contradicting itself is its own sheet** (2026-10-12) — `SemantIQ UI Mismatch`,
  one row per (merchant, check), `uiMismatches()` in `product-index.ts` the only definition.
  Anchor: nei9t7-pf — Onboarding "Enrichment Pipeline: Success" vs Readiness/rollup "Enrichment
  Stage 2 status: NotStarted". Also: Stage 2 null · Readiness ↔ Complete Callback · a step's
  summary `success` ↔ its status container · rollup Failed ↔ row Success · stale reason ·
  "Completed Successfully: Yes" with failed/missing listed. A report about the PORTAL — no
  count moves. `analyzeSteps` keeps `success` / `tableStatus` apart on `allSteps`, because the
  merge let the status container overwrite what the tab renders.
- **Rollout % is read, never inferred** (2026-10-09). No list/readiness field carries it — only
  the Discussion: `Pre-publish applied (default percentage: N)` is the LIVE rollout
  (100 = ready for enrichment, 0 = not live); `pre-authorized … (pending …)` with no later
  APPLIED has not gone live; `revoked` cancels a pending one. `parseRollout` /
  `rolloutPercent` / `rolloutLabel` in `product-index.ts`; `Rollout %` is blank (never 0)
  when nothing was applied or the Discussion was unread, and `Rollout` says which.
- `EXPECTED_STEPS` is the portal's full 15-step table — a step absent from the payload has no
  row anywhere, which is why `MISSING` had to be derived. `shopifyOnly` steps are absent by
  design on WooCommerce, and an **empty platform** skips them rather than assuming them.
- **Skipped is not a failure** (checked first — a skipped step can carry `success:false`), and
  "Success but N/A timing" is not an error.

- **Enrichment only, or more?** (2026-11-02, ops) — `Enrichment Issues` carries
  `Enrichment Only?` + `Other Issues Remaining`, from `enrichmentOnlyCheck()` in
  `product-index.ts`: non-enrichment verified failed steps · real MISSING steps · BrandVoice ·
  ClientConfig · a test that RAN and failed. Fully Onboarded, verified-FALSE errors and
  fleet-wide missing steps are not issues. Unread is UNKNOWN, never "Enrichment only"; the
  Summary counts all three. Pinned by `tests/enrichment-only.spec.ts`.

- **Enrichment Not Started — index or enrichment?** (2026-11-10, ops: "the two sides blame
  each other") — columns `Not Started — Whose Side?` · `Why Blocked` · `AdvertiserEnrichmentConfig` ·
  `'Already in Summary' Skips` · `Product Index (steps)` · `Evidence (verbatim)` on the `EnrichmentStage2
  Issues` part of `Enrichment Issues` (its own sheet until 2026-12-02 — every row was already there;
  a not-started merchant NOT on that part is named on the Summary, never dropped): Readiness not green AND (Not Started ·
  `AdvertiserEnrichmentConfig` in the missing rollup · `enrichment_already_in_summary` skip).
  `enrichmentStallOf()` (`product-index.ts`) names the side, index first (it is upstream):
  INDEX (index failed / not reached / index step MISSING) · ENRICHMENT (index built + AEC
  missing · already-in-summary vs a non-green Readiness · enrichment step failed · triggers
  discarded · never started) · EXPECTED (index built, not live, no rollout > 0) · UNKNOWN
  (not indexed / payload or Discussion unread — never a side). Both sides' evidence on the
  row; merchant-side rows counted, not listed; Summary counts per side. Pinned by
  `tests/enrichment-not-started.spec.ts`.

- **Enrichment Skipped — index block or a Stage failure?** (2026-11-23, ops). The index run now
  reads the SemantIQ **Enrichment tab** per merchant (`GET /api/brands/enrichment-config` — the
  fleet-wide `/api/enrichment-configs/list` answers 504; 404 "No enrichment config found" = NO
  CONFIG, a read answer; anything else unread = UNKNOWN). `enrichSkipCheck()` (`product-index.ts`),
  first match: UNKNOWN (payload unread) → INDEX BLOCKED (`indexBlockOf()` — THE index-side rule,
  shared with `enrichmentStallOf`) → UNKNOWN (tab unread) → NO CONFIG → STAGE FAILED → RUNNING →
  COMPLETED → NOT STARTED. Stages are judged one by one: the portal's `overallEnrichmentStatus`
  can read Completed with Stage 2 Failed (a0hw7s-ri), and Stage 2/3 carry no reason — only
  `failedCount` / `lastFailedAt` (a per-stage `failureReason` is read when present). A stage that
  failed BEFORE an index step last completed (`enrichFailurePredatesIndex`, by `endAt`; undated ⇒
  never guessed) is **STALE — reset the config, a retrigger is discarded**: anchor 2kz47j-xk,
  Stage 1 "No catalog source (Azure Search or Milvus) found" on 11-13 09:40, index rebuilt after,
  7 triggers skipped `already_triggered` since. `enrichStageFailureWhy()` is the one sentence, read
  by `enrichSkipCheck` and `enrichmentStallOf` (Enrichment Not Started). The Summary's
  `ENRICHMENT TAB — Stage failures` block counts over EVERY indexed non-merchant-blocked merchant
  (a stale stage needs no skip): read · UNKNOWN unread · NO CONFIG · failed now (per stage) ·
  STALE (`enrichStaleFailures`) and how many of those were retriggered in vain · STALE by reason.
  On `Enrichment Skipped (Discussion)` (worst first) + Summary;
  `Enrichment Tab (Stages)` also rides on EnrichmentStage2 Issues.
  Pinned by `tests/enrichment-skip-check.spec.ts`.

- **A retrigger is judged by the NEXT RUN** (2026-11-11, ops: "after I retrigger I want to see
  it gone on the next run"). `issue-tracker.ts`: every complete live run (a split run only once
  every part is in) writes `data/issue-snapshots/<dataset>/<ts>.json` — per in-scope READ
  merchant: Missing Step (minus fleet-wide / enrichment-by-design) · Failed Step (verified, not
  Fully Onboarded) · Product Index failed / not reached · Merchant-Side Ingestion · Webhook
  missing · Enrichment Failed — and is diffed with the previous run of the SAME dataset:
  RESOLVED · STILL THERE · LEFT SCOPE · LEFT THE PULL · UNKNOWN (not read) · NEW, each with
  `Retriggered Between Runs` (hub ledger + Discussion manual triggers, matched by step).
  **LEFT and UNKNOWN are never counted as resolved.** Sheet `Resolved Since Last Run` (both
  workbooks, written even with no baseline and says why) + Summary block. The Report's 🔁
  card reads the same snapshots first (`judgeByRuns`), the webhook re-check only when no run
  has read the merchant since. Pinned by `tests/issue-tracker.spec.ts`.

### 5. One rule, two surfaces

Whenever a tab and the export answer the same question they call the **same function** —
`smCell` ↔ `matrixCell`, the Step Matrix tab ↔ `merchantBlockedReason()`, both HTML email
parsers ↔ one canonicaliser, the Merchant Fixer's write path ↔ `Missing Steps (Action)` at
**both** levels — `stepRetriggerDecision()` for the verdict and `stepCandidates()` for what
reaches it (§2c) — all three platform surfaces ↔ `platformLabel()` (§6), and the MCP tab's
TODAY panel ↔ the Visual Summary's TODAY block ↔ `dailyTriage()` via `buildTriage()` (§7c).
Two copies of one rule drifted and shipped a bug; a test now pins
each pair together. **Never re-implement a verdict locally — and never re-implement what a
verdict is asked ABOUT, either: the local copy drops the rows it cannot parse.**

### 6. Portal & platform footguns (each cost a live bug)

| Footgun | Guard |
|---|---|
| `GET /api/brands?<unknown filter>` returns **HTTP 200 with the entire 51k list** | re-filter client-side, warn loudly, abort if nothing matches (`loadSegment` · `fetchMcpBrands`) |
| `?search=` likewise answers with everything it did not understand | match rows back to the adIDs actually asked for |
| Repeated `--reporter` flags **do not stack** in Playwright — the last one wins | one comma-joined flag |
| `page.evaluate()` / `page.title()` accept **no timeout** | `withDeadline()` + a per-site budget |
| Shopify 429-throttles retrigger writes | `retrigger-guard.ts` — 1 write-run/day · 2h advertiser cooldown · 6h step cooldown · 15/hr cap · ledger |
| A pasted adID list carries URLs, BOM, U+200B, bullets — all landing on the **first** token | canonicalise both sides; `https-` is a legal adID prefix, not a scheme |
| **Only Shopify is provable from an adID.** WooCommerce and WordPress share the same dot-slugged shape, so a non-`myshopify.com` id names no platform | `platformLabel()` in `product-index.ts` — the ONE rule, read by the export, the Step Matrix tab and the Merchant Fixer. The portal's own `Platform` wins; with none it answers `Non-Shopify (unknown)`, never a guess. An earlier copy said "WooCommerce" for every non-Shopify adID and silently relabelled every WordPress advertiser |
| The portal **moved hosts** (2026-11-20, → `*.azurefd.net`): the old host answered 401 HTML to a signed-in session, read as "sign in" | ONE host in `portal-host.ts` (`SEMANTIQ_BASE_URL` overrides); the list-fetch error names the HTTP status |
| The new host answers **HTTP 403 (empty body) to any POST without `Referer`** (2026-11-23) — GETs pass, so every webhook batch read `Unknown — no webhook result` and every Merchant Fixer write would be refused | every SemantIQ POST sends `PORTAL_POST_HEADERS`; a failed webhook batch writes its HTTP status onto each row, never a bare "no result" |
| `POST /api/brands/webhooks` **checks a batch serially and stalls at random** (2026-11-30, measured): 20 ids = 58.5s, 50 always overran the gateway's 60s → 504 → the whole batch UNKNOWN; ~1 in 10 single requests also stalls, and the same adID answers in ~1s when asked again | **One adID per request** — what the portal's own Readiness tab sends. `fetchWebhookStatuses` (exported; the Merchant Fixer's two webhook checks call it too): 32 in flight (8 → 1.5/s · 16 → 1.9/s · 32 → 3.3/s), 25s timeout, retries after 1s/5s, one slow second pass (4 at a time) over what stalled through every retry, 25 in a row failing ⇒ the rest UNKNOWN at once; a 4xx is not retried. There is no batch size to tune. Pinned by `tests/webhook-check.spec.ts`. Opt-out: **Skip webhook check** (`skipWebhooks=1`) — Shopify rows read `NOT CHECKED` (UNKNOWN, own count, `PiRow.webhookSkipped`). `IssueSnap.unreadCats` makes an unread webhook UNKNOWN, never RESOLVED/NEW. Pinned by `tests/skip-webhooks.spec.ts` |
| The list payload has **no readiness fields** — safety/enrichment live only on `/api/brands/readiness` | never read `SafetyCheckStatus` off a list row |
| `safetyCheckStatus: null` is the portal's "Not Run" | a null readiness payload ≠ a never-run check |
| SheetJS **throws** on a cell > 32,767 chars — a verbatim portal error (a storefront's HTML page) is copied into ~20 columns; on an all-merchants run it killed the hub (exit 1, every tab's results lost) | every hub export writes via `writeXlsx()` (`shared.ts`), which clips with a visible `TRUNCATED` marker; a throwing route answers 500, never exits |
| The portal **echoes the storefront's whole reply** into an error — `Content fetch failed for store https://x (page 1). Status: Forbidden. Response: <!DOCTYPE html>…` (~75k chars) | `boundErrorText()` where error text enters a PiRow keeps the portal's sentence verbatim and cuts the body with a stated note + page `<title>`; rules read head + `<title>` only (markup never classifies); `errorSignature` drops the body and the URL host; the `not_reached` copy is never catalogued beside the step it came from |

### 7. Store classification — `site-verdict.ts` is the single classifier

> **A. Text never outvotes structure.** A page carrying products / a cart / Shopify sections is
> a live storefront whatever the marketing copy says. Barriers are detected **structurally**.
> **B. Only a browser can condemn a site.** Bare HTTP is a pre-filter that emits a *hint*.

**Banned as barrier signals** — `be the first to know` (stock Shopify Dawn footer), `coming
soon` in raw HTML, `store.*is.*private`. A bot challenge, a browser 5xx or an empty render →
**REVIEW**, never INACCESSIBLE. Interstitials are accept-and-continue only (`NEVER_CLICK_RE`
blocks decline / reject / opt out / leave / log out).

> Known bias, deliberate: the DOM probe counts commerce markup regardless of visibility, so a
> store behind a full-screen gate reads live. `visibleCommerce` reports the mismatch loudly.

### 7d. Store Unavailable — the portal HINTS, the browser CONFIRMS

> **The index run can browser-confirm a dead storefront** (2026-09-24).
> `probeStorefronts()` in `accessibility.ts` runs the SAME
> phase1 → phase2 → `site-verdict` path the 🔍 Accessibility tool (🧰 Testing Tools) runs; the classifier is not re-implemented,
> which is the only way that tool and this workbook keep agreeing about a storefront. Opt-in: `POST /mcp/index-run?probeStorefront=1`, or the tick box on the tab.

> **§7B is the whole point.** A merchant-side blocker means the merchant must fix something;
> it does **not** mean their shop is gone. The portal's wording only earns a merchant a LOOK —
> the browser is what may condemn the site, so a move to Store Unavailable never rests on
> error text alone.

> **Only blockers that CLAIM the shop does not exist are probed.**
> `storefrontSuspectKind()` in `product-index.ts` is the list, and it returns the KIND rather
> than a boolean so the row can say what earned the probe: `account_suspended` · `dns` ·
> `tls` · `store_gone` · `maintenance` · `refused`. Excluded, each for its own reason —
> `credentials`/`auth` (an API-token problem; the shop is usually up and selling) ·
> `rest_route` (the REST API is off, the storefront in front of it is fine) ·
> `bot_protection`/`forbidden` (a CDN judging OUR request — §7A makes that REVIEW, never
> INACCESSIBLE) · `no_products` (the store answered and was empty, so it is up) ·
> `non_json` (UNDETERMINED — probing on a guess invites a MOVE built on one).

| Browser verdict | `Recommended State Change` |
|---|---|
| **INACCESSIBLE** | `MOVE to Store Unavailable — browser CONFIRMED down <date>` — outranks the determined/undetermined rule, because the wording was the hint and this is the finding |
| **ACCESSIBLE** | `Do NOT move — the browser found the storefront UP`. Just as decisive: these are the merchants you would have parked on the portal's wording |
| **REVIEW** | `Confirm by hand` — never rounded into either (§7) |
| **not probed** | unchanged — the pre-existing determined/undetermined text. UNKNOWN changes no verdict |

> **`storefrontProbes === null` means the probe DID NOT RUN.** An empty Map means it ran and
> nobody was suspect. `Store Unavailable (Confirmed)` is written either way and states which
> of the three an empty sheet is — *not probed* · *probed, nobody suspect* · *probed, nobody
> down* — as a short tag in its `Move?` header (`NOT PROBED (UNKNOWN)`) and the full sentence
> on its `↳ Kind =` line of the WHERE TO LOOK guide (2026-12-07: the sentence was a 200-char
> column header). An unticked box must never read as "every storefront is fine".
> A suspect with no result is listed as `UNKNOWN — this merchant was not probed`, counted as
> neither up nor down. Rows sort **down → review → up → unprobed**: the worklist is the top.

### 2d. The POPULATION is part of the scope — a status slice must cover P2 **and** P3

> **A status-sliced pull covers Merchant Testing AND Processing** (2026-09-22, ops). Both are
> main scope; pulling `status=Processing` alone meant a Merchant Testing merchant was never in
> the dataset, and every sheet built from it — `Merchant-Side Ingestion` included — read as
> though none of them had a blocker. `WORK_STATUSES` (`retrigger-policy.ts`) is the list, and
> it is **derived from `STATE_BANDS`** (P2 + P3) so a renamed state cannot leave the pull
> behind. The list API has no OR and answers 200 with the whole fleet for a filter it does not
> understand, so it is **one request per status**, each re-asserted client-side
> (`requireStatus` takes an array), merged by adID, per-status counts logged. `softFail` lets
> one empty status be reported without killing the other; a single-status dataset keeps its
> hard stop. **A sheet reading empty is a claim about the POPULATION as much as the classifier
> — check what was pulled before believing "none".**

> **…and a SLICE is legal as long as it says so** (2026-09-29, ops). Covering the non-MCP
> fleet's missing steps could not be done in one pull: MCP is ~3.4k merchants, the non-MCP
> P2+P3 dataset is ~11.4k, Merchant Testing alone ~10.1k, Shipped ~20.1k, the whole fleet
> ~69.2k. So non-MCP is pulled **one state at a time** — `LIVE_DATASETS` in
> `mcp-validation.ts` generates a slice per P1–P3 state **from `STATE_BANDS`**, never a typed
> list, so a renamed state cannot leave the dropdown behind. This does not weaken 2d, it pays
> its price explicitly: `LiveDataset.population` states the pull in words and
> `ParsedResult.population` prints it at the TOP of **both** `Summary` and `Visual Summary`,
> above every count — *"ONE state: this run says NOTHING about any other state, and an empty
> sheet here means no <State> non-MCP merchant matched, never nobody matched."* An **uploaded**
> workbook declares no population and says `unstated`, never that it was the MCP fleet.
> `GET /mcp/datasets` renders the dropdown, so a dataset cannot exist on one side only.

> **Lighter split runs** (2026-10-14, ops) — `mcp_mt_live` (MCP · Merchant Testing +
> Shipped + Flighting — Flighting is the same condition as Shipped) · `processing_mcp_nonmcp`
> (Processing, both experiences) · the existing `nonmcp_merchanttesting`. States are picked by
> name out of `STATE_BANDS`. A status-sliced MCP pull re-asserts `Experience` client-side too
> (the guard used to skip any raw `filter`).
>
> **…and 1 + 2 MERGE into the daily roster** (`rosterMerge`). Their MCP merchants in the states
> they read feed Daily Change, the case log and TODAY; every other MCP merchant is CARRIED
> from the last snapshot (`mergeRoster` / `snapshotMergedRoster` in `index-snapshot.ts`).
> Membership comes from a **list-only MCP pull** (`fetchMcpBrands({ listOnly })` — list pages,
> no readiness) — absence from it is the only thing that reads `Upgraded to BA`, so a short or
> failed list writes **nothing** and the run stays validation-only. `RosterSnap.readStates`
> names the states READ that day (absent = the full pull read all); a carried row is not a
> reading, so it never extends a blocker's age, and every Daily Change / Shipped panel says
> `read today: … — other states carried from …`. The case log closes only this run's
> population (`snapshotCaseLog(…, inRun)`); TODAY carries the non-MCP half with an UNKNOWN age
> and resolves only this run's baseline entries (`triageScope`). The full `mcp` pull is still
> the only one that may START the roster, and is never required daily. Never split.
> **The dropdown is `LiveDataset.daily` and nothing else** (2026-10-20, ops) — **MCP Only**
> (`mcp`) · **All Processing / Merchant Testing** (`processing_all`, both experiences, every
> batch) · **All Waitlisted** (`waitlisted_retrigger`). No **More…**: every other dataset
> (the split runs above included) is off the UI but still defined and reachable by key on
> `POST /mcp/live`. Pinned by `tests/nonmcp-datasets.spec.ts`.
> Pinned by `tests/split-roster-merge.spec.ts`.

> **A retrigger-only run** (2026-10-15, ops) — `waitlisted_retrigger` (Waitlisted · MCP +
> non-MCP, under **More…**). `LiveDataset.retriggerOnly`: its pulled states ARE the scope (the
> P1–P3 whitelist, eligibility and safety gates are skipped — the fixer's step write path has
> none), `msPrioritiesOf()` asks the guardrail about their band (P5), and the export is
> `buildRetriggerOnlyExcel` — Summary · `Retrigger Now` · `Held by Guardrail` · `Step Matrix`
> (the full export's grid via the shared `stepMatrixAoa`, merchant-side rows kept) · `Not Indexed`,
> nothing else. Same `missingStepRows` / `stepRetriggerDecision` as the fixer; Safety,
> Eligibility, Experience and merchant-side blocker ride as columns, never gates. No baseline.
> Pinned by `tests/waitlisted-retrigger.spec.ts`.
>
> **…plus two tracking sheets** (2026-10-22, ops): `Onboarding Partial-In Progress` (the
> full export's `onboardingProgressAoa`, same builder) · `Readiness` (every readiness signal,
> the ones not green named, failed onboarding steps earliest first) carrying the Safety Check
> columns (its own sheet until 2026-12-02) — `Safety Retrigger?` = `YES`
> only for a real **Not Run**: `safetyRunState()` in `product-index.ts`, THE rule the Merchant
> Fixer's safety write path also reads. A live pull now records `ReadinessRead`; an unread
> payload is UNKNOWN (`readiness_unread` in the fixer), never Not Run, never fired. Writes go
> through Merchant Fixer → Waitlisted · Safety only · Not Run only. Pinned by
> `tests/waitlisted-readiness.spec.ts`.
>
> **…plus the merchant-side answer** (2026-11-05, ops: "see the ProductIngestion error, to
> see if it is blocked by merchant"). `Merchant-Side Ingestion` is the full export's own
> builder (`merchantSideIngestionSheet()`, one function, both workbooks) — Scope reads
> *found in this pull*, and `Recommended State Change` keeps the P1–P3 MOVE rule, so a
> Waitlisted (P5) row reads `No — already out of the working scope`. `ProductIngestion
> Errors` = `ingestionErrorRows()` (`product-index.ts`): EVERY ingestion-step error, one row
> per merchant × step, owner from `classifyIngestError` (REVIEW → JSON → Merchant → Ours),
> the merchant-level `merchantIngestBlocker` beside it, stale failures kept and labelled.
> No index run ⇒ both headers say UNKNOWN. Pinned by `tests/waitlisted-ingestion.spec.ts`.
>
> **Step Matrix is Eligible-only, the full export's rule** (2026-11-05, ops: "the not-eligible
> rule applies on MCP and Merchant Testing / Processing as well"). Only `isEligible = Eligible`
> is on the grid — Not Eligible · In Progress · Unknown · Other are off, counted per bucket on the Summary;
> `Retrigger Now` / `Held` are untouched — eligibility is still not a write-path gate.
> Pinned by `tests/waitlisted-retrigger.spec.ts`.

> **The day's work is a JOURNAL, not the last dataset** (2026-10-14, ops). The hub holds one
> dataset in memory, so the MCP tab's 📸 Report could only show whichever run finished last.
> Every finished, non-cancelled LIVE index run (MCP, split, non-MCP) now writes its headline
> numbers to `tools/data/run-journal/<day>.json` (`run-journal.ts`, copied from `summarize` /
> the run stats / `buildTriage` — nothing re-derived); one entry per dataset, a re-run
> replaces it. `GET /mcp/journal` serves it and the Report lists one row per run. Populations
> OVERLAP, so **per-run numbers are never summed** — the one day total is the de-duplicated
> union of in-scope adIDs by experience. A population with no baseline prints `no baseline`
> for New / Resolved, never 0. Pinned by `tests/run-journal.spec.ts`.

> **Ask the size before walking it.** `countBrandFilters()` / `GET /mcp/live-count` answer a
> population's size in ONE request per status filter (`pageSize=1` → `totalCount`), and the
> hub shows it on the dropdown. It is an **UPPER BOUND** — the portal's count before the
> client-side `excludeMcp` / `requireStatus` re-filters — and is labelled as one. An
> unreadable filter is `null`, never 0. A filter the portal did not understand answers with
> the whole fleet (§6), which shows up here as an absurd number instead of a silent 69k pull.

> **A big pull is SPLIT, never waited out** (2026-10-12, ops). Measured against the live
> portal: 114 ms/merchant at 10-way, 68 at 20, 70 at 30 — the server tops out near 15-20
> merchants/s, so a 15k non-MCP pull is 20-30 min whatever the client does, and read as
> "stuck". `BULK_TUNING.concurrency` is 20 (the knee). `POST /mcp/live?parts=N&part=k`
> pulls ONE fixed hash slice — `partOf()` in `product-index.ts` (FNV-1a of the adID), so a
> merchant is always in the same part whatever joins or leaves the population — and
> MERGES it with the parts already loaded: categorise over every loaded part's rows, index
> only the new slice, carry the others' PiRows (`launchIndexRun`'s `carry`). The workbook is
> exportable after every part, and `partPopulation()` puts what is loaded, INCOMPLETE and
> **NOT loaded** at the top of Summary + Visual Summary — a missing part is UNKNOWN, never
> "nobody there". The MCP daily pull (`persist`) is never split: a slice would read as a mass
> drop-off in tomorrow's diff. Held in memory only — a hub restart drops loaded parts.
> `GET /mcp/parts` serves the state; the hub's Split control can chain "run all remaining".
>
> **…and it is ONE rule for every tool** (2026-10-12, ops) — `split-run.ts`: over
> `SPLIT_SIZE` (3,000; env override) ⇒ parts of ≤ 3,000, the export ready after EVERY part,
> and a mid-run export opens on a **`Run Status`** sheet — `PARTIAL — part k of N … the
> other X are NOT checked yet — UNKNOWN, not clean` plus every unchecked input by name.
> An input LIST is `chunk()`ed and worked back-to-back inside ONE run: Merchant Fixer (audit
> per part; **Phase B writes still run once, after the last part**, so the cap, the
> once-a-day write guard and the guardrail are unchanged), Step Matrix and Status & JS
> (which used to STOP at 3,000 and drop the rest — `MAX_INPUTS` is now a 60k memory
> ceiling), Accessibility (both phases per part; one `done`). A portal POPULATION across
> runs uses `partOf()` — the MCP tab pre-selects `suggestedParts` from `/mcp/live-count`
> (never for the persisting MCP daily pull, never on an UNKNOWN size). Not split, on
> purpose: the Discussion scraper's live pull (14 merchants), Email Tools (list pages
> only, no per-merchant call).

> **Throughput is not a verdict, and it is per-population** (2026-09-29). `FetchTuning` on
> `fetchMcpBrands` / `enrichProductIndex` tunes page size and the three concurrency pools;
> **every default reproduces the behaviour that existed before it**, so the MCP daily pull —
> which carries no tuning — issues byte-for-byte the requests it always did. Only non-MCP
> opts into `BULK_TUNING`. `pool()` is the ONE bounded-pool helper; `fetchWebhookStatuses` had
> no pool at all (a plain serial `for`), which was ~7 of the ~26 minutes a 10k run took and
> the phase that reads as a hang, because it runs after the per-merchant bar already says
> 100%. It now reports `webhook_progress`. Measured: list pages have a cost knee at
> **pageSize 500** (3.6 ms/brand vs 6.8 at 100 and 5.3 at 1000) — bigger is not better.

### 4b. A step missing for the WHOLE FLEET is a stale expectation, not a gap

> **Fleet-wide MISSING is derived per run** (2026-09-22, ops). `Entry Point Creation` and
> `Metadata Update` were MISSING for 1,267 of 1,267 merchants — every Shipped one included —
> i.e. the pipeline no longer reports them and `EXPECTED_STEPS` is out of date; counting that
> as 1,267 gaps buried the one merchant with a real one. `fleetWideMissingSteps()` flags a
> step MISSING for ≥ `FLEET_WIDE_MISSING_PCT` (98%) of the merchants whose table could be
> READ, **never hardcoded** — it un-flags itself when the step comes back — and the Summary
> names each with its share. `missingStepsExcludingEnrichment()` = MISSING − enrichment
> (by design before Live) − fleet-wide; `undefined` in ⇒ `undefined` out. It is answered for
> **every in-scope state** on `Step Matrix` (`Missing excl. Enrichment`, non-zero rows first),
> counted **per state** in the Summary. The Merchant Testing worklist is `Step Matrix`
> filtered to State = Merchant Testing (the separate `Merchant Testing - Onb Errors` sheet
> duplicated it and was retired 2026-12-02).

> **"Move to Blocked on Merchant" is only ever offered on a DETERMINED cause.** The
> `Recommended State Change` column on `Merchant-Side Ingestion` says MOVE only for a
> determined merchant-side blocker on a merchant still in a worked band (P1–P3); an
> undetermined cause (non-JSON page · empty catalogue) reads *Confirm first* — parking a
> merchant off a guess is worse than leaving them.

### 7e. Safety — the ATS override, and the REAL unsafe list

> **The portal's override outranks the export's column** (2026-10-23, ops). The SemantIQ
> brands export prints `SafetyCheckStatus = Unsafe` for merchants the portal shows as
> **"Safety Check: Cleared (ATS override)"**. Read off the portal's own bundle: the chip is
> `CosmosMetadata.safetyOverride` — a plain **object** (`by · at · reasonCode · reason ·
> overrideId`) — and it wins over `safetyCheckStatus`, which stays at the automated verdict.
> `safetyOverrideOf()` / `portalSafetyLabel()` / `realUnsafeKind()` in `product-index.ts`
> are the only definition. found · none · **UNKNOWN** (no / unparseable blob — never "not
> cleared", never real unsafe).

- **The override clears ANY non-Safe verdict, and every sheet says so** (2026-11-05, ops:
  "export shows Inconclusive but it is Cleared (ATS override)" — SemantIQ does not always
  render the chip). 70 cleared MCP merchants read Inconclusive · SitescrapeFailed ·
  ClosedPassword · SkipNoProducts · ClosedOther. `safetyShown()` (`product-index.ts`) is THE
  printed safety cell — `Cleared (ATS override) — automated: <verdict>`, else verbatim — read
  by Readiness · Not Eligible · Safety Cleared Not Progressed · Block Reverted · the
  retrigger-only sheets; Index keeps `SafetyCheckStatus` verbatim and adds `Safety (Portal)`
  beside it. Pinned by `tests/safety-shown.spec.ts`.
- The export's safety gate **keeps** an override-cleared merchant in scope
  (`ParsedResult.safetyOverrideKept`, counted on the Summary). An UNKNOWN override stays
  excluded, exactly as before.
- **`Real Unsafe`** — Unsafe + no override + **not in Blocked on Safety**, scanned over
  **every state of the pull** (it exists to name who escaped the safety state, so it is a
  deliberate carve-out lister like `Not Eligible (Out of Scope)`). Real first, then
  override-UNKNOWN, then ATS-cleared (evidence of the export/portal disagreement). Unsafe
  merchants already in Blocked on Safety are counted, not listed. Written even when empty.
  `realUnsafeRows()` in `mcp-validation.ts` is its one caller over a dataset — the sheet
  (full + retrigger-only workbooks), the MCP tab's Today panel, `GET /mcp/real-unsafe` and
  the snapshot all read it.
- **Two more ways out of Real Unsafe** (2026-10-26, ops). **Cosmos `status = "Onboarded"`**
  ⇒ `cosmos_onboarded`, SAFE whatever readiness says. This applies **inside Blocked on Safety
  too**: those rows are LISTED, because their SemantIQ state is stale. A blank Cosmos status
  changes nothing. **A Discussion status repair** ⇒ `repair_cleared`: an entry by
  `SAFETY_REPAIR_USERS` (default `repair-user`; env `MCP_SAFETY_REPAIR_USERS`) reading
  `Status changed from "Blocked on Safety" …` (`safetyRepairOf`). The live pull reads the
  Discussion **only for real-unsafe candidates**. An unread Discussion stays REAL and is
  labelled `UNREAD`, never cleared. Pinned by `tests/real-unsafe-repair.spec.ts`.
- **`Block Reverted`** (2026-10-27, ops). A merchant moved into Blocked on Safety / Merchant
  whose **last** block (`blockedStay`, the scraper's one definition) was ENDED **by
  automation**, e.g. `tests_finished_notification_processor` → Merchant Testing. Ops
  re-reviews these and gets the rollout changed. `blockRevertOf()` / `rolloutOwner()` live in
  `product-index.ts`. **Rollout owner = `ROLLOUT_OWNER_SHOPIFY` (Rollout Owner) for Shopify
  ONLY**; every other platform reads `NOT … — owner UNKNOWN`. A person's unblock is a
  decision: counted, not listed. No user stated ⇒ UNKNOWN, listed. **Only Merchant-Side
  Ingestion merchants** (2026-10-28, ops) — `isMerchantBlocked()` on the index run ∪ the
  out-of-scope probe, the same population that sheet lists; the blocker rides as a column.
  Indexed without a merchant-side blocker is counted as skipped; no PiRow is ingestion
  UNKNOWN — counted, never listed, never read as "not merchant-side". **Last 24h only**
  (2026-10-29, ops) — `BLOCK_REVERT_WINDOW_HOURS`, measured back from the export time: an
  older revert is counted, not listed; no revert timestamp is age UNKNOWN — counted on its
  own line, never read as "outside the window". The sheet scans every
  state of the pull, in both workbooks. The Discussion comes from the index-run PiRow, or from
  the live pull's read of every Unsafe merchant outside Blocked on Safety (the safety gate
  keeps those out of the index run). Anyone else is counted as NOT read — UNKNOWN, never "not
  reverted". Pinned by `tests/block-revert.spec.ts`.
- **`Not Eligible - Safe Onboarded`** (2026-11-04, ops) — `isEligible` ≠ Eligible **and** Safe
  (SafetyCheckStatus Safe, or Unsafe + ATS override found) **and** Cosmos `status` Onboarded /
  Onboarding: the eligibility flag looks stale. Scans **every state** (Waitlisted has no
  eligibility gate), both workbooks; Not Eligible first, then In Progress; isEligible
  unreadable is counted, never listed. `notEligibleSafeOnboardedRows()` in `mcp-validation.ts`.
  Pinned by `tests/not-eligible-safe.spec.ts`.
- NEW / GONE are against the last earlier snapshot of **the same population**
  (`RosterSnap.unsafe`, `unsafeDelta()`); no baseline, a merge split run, or a split run with
  parts missing ⇒ UNKNOWN, never 0.

### 7g. MCP Bug Fixing — one action per merchant

> **`bugfixing_mcp`** (2026-11-12, ops: "these usually test failed and other issues might
> have — I may need to retrigger or validate the test run"). Bug Fixing · MCP only, shaped like
> Waitlisted (`retriggerOnly`, own baseline, daily dropdown) plus `workbook: "bugfix"`, which
> adds **`Bug Fixing Worklist`** to the retrigger-only workbook (its `Test Runner Queue`
> sheet and `GET /mcp/bugfix-queue` were removed 2026-12-02; the Test Runner itself is behind 🧰 Testing Tools).
> `bugFixAction()` (`bug-fixing.ts`) only CHOOSES between existing classifiers, first match
> wins: UNKNOWN (payload / Discussion unread) → merchant-side (determined ⇒ MOVE to Blocked on
> Merchant, else confirm) → JS disabled (Script email — never "fix test") → verified failed
> step (FIX STEP) → real missing step (guardrail: RETRIGGER / held) → enrichment Failed /
> running → test: Not Run or a fix AFTER the failing test ⇒ RE-RUN · failed after the last fix
> + not green ⇒ FIX CONFIG · + green ⇒ FIX TEST · passed after entering Bug Fixing + green ⇒
> MOVE to Merchant Testing (confirm). A missing test time is UNKNOWN, never fresh. Automation
> usually moves merchants IN, so freshness is judged against FIXES (ledger + Discussion manual
> triggers), not the entry. The portal test is re-run by hand. Entry / mover
> / dwell = `stateStay()` (discussion-scraper.ts, `blockedStay`'s rule) → `PiRow.bugFixStay`.
> Fixer segment `bug_fixing_mcp` (P5). issue-tracker gained a `Test` category; an older
> snapshot that did not track it is no baseline (never NEW). Pinned by `tests/bugfixing-mcp.spec.ts`.

### 7i. All Pending Analysis — errors, retriggers and Cosmos on one row

> **`pending_all`** (2026-11-18, ops: "run for Pending — what onboarding error, what step
> to retrigger, check the Cosmos status … all pending, not just MCP"). **"Pending" is not a
> portal status** — `status=Pending` answers 200 with the whole fleet (4,375 MCP rows, every
> state); the state is **Pending Analysis** (349 on 2026-11-18: 29 MCP + ~320 non-MCP).
> **Both experiences**, every batch — Experience is a column, never a gate. Shaped like
> Waitlisted (`retriggerOnly`, own baseline, daily dropdown) plus `workbook: "pending"` →
> **`Pending Worklist`**: experience · portal state · Cosmos
> `status` · `stateVsCosmos()` (blank = UNKNOWN, never a match; Cosmos `Onboarded` = stale
> SemantIQ state) · onboarding verdict · earliest verified failure · missing steps with the
> guardrail's verdict — the SAME `msRows` as `Retrigger Now` / `Held`. Action, first match:
> UNKNOWN → MERCHANT-SIDE → FIX STEP → RETRIGGER → HUMAN (held) → CHECK STATE → NO ISSUE.
> Write path: Merchant Fixer → `Pending Analysis` (P5). Pinned by `tests/pending-all.spec.ts`.

### 7h. Test Runner — the second, independent test verdict (🧰 Testing Tools)

> **Behind 🧰 Testing Tools since 2026-12-02** — reachable from the Testing Tools entry, not a main tab, and
> outside the SemantIQ proposal. The Bug Fixing workbook no longer feeds it (its `Test Runner
> Queue` sheet and `GET /mcp/bugfix-queue` were removed) — paste adIDs from the Bug Fixing
> Worklist instead.
>
> **Revisited 2026-11-12** (ops: "it was built long ago — find every issue"), because §7g now
> sends Bug Fixing merchants to it as a check on the portal's own test.
> - **The spec follows the TCs** — `specsFor()`: S* → `sanity.spec.ts`, TC* → `shopping-agent.spec.ts`,
>   both when mixed; the Suite toggle decides only when nothing is ticked (S1 + Shopping used to
>   grep the wrong file: "No tests found", nothing run).
> - **`gui-reporter.js` parses `[Sanity] <site>`** — every sanity result used to land on ONE row
>   (site "Sanity", tc "TC?"). A failed attempt Playwright will retry is not a result; a
>   fail-then-pass is **FLAKY**, kept visible, never plain PASS. A serial group re-runs WHOLE, so
>   a TC skipped behind a failing sibling (no `skip` annotation) is retry-pending too, and a pass
>   after a mere skip is not flaky; progress counts DISTINCT tests (a live 2-store run read 22/12).
>   `reportFailure` reads a plain `TestInfoError` (it read `[object Object]` and starved the
>   classifier); Playwright's ANSI colour codes are stripped from error text.
> - **Portal vs Ours** — `portalAgreement()`: blank `TestsPassed` is UNKNOWN, our NOT RUN agrees
>   with nothing. **Change vs Last Run** — `runChange()` against the previous persisted run
>   (`tools/data/tr-runs/`, last 30; a hub restart keeps the export).
> - **Classifier rungs** (`classifyTestFailure`, `tr-diagnose.ts`): TC6 is judged on the
>   Screenshot API's answer · agent-network errors outrank DOM text, a CSP refusal is the
>   merchant's · a Screenshot API `live` vs a local `widget absent` is **`disputed`** — neither
>   wins · relevance / card quality are answer quality, not an empty catalogue · JS disabled is
>   NOT TESTABLE (merchant-side), never a test failure · gate TEXT claims (coming soon, bot
>   challenge, closed) are re-checked structurally (`GATE_TEXT_CLAIM_RE`, §7A).
> - Parallel merchants 1–8 (default 4; each merchant's TCs stay serial). Stop kills the whole
>   tree (`taskkill /T` on Windows — SIGTERM to the shell orphaned Chromium) and keeps partial results.
> Pinned by `tests/test-runner-review.spec.ts`.

### 7f. Own-baseline populations — every daily dataset compares with ITS OWN last day

> **`LiveDataset.baseline: "own"`** (2026-10-23, ops) — `processing_all` (All Processing /
> Merchant Testing) and `waitlisted_retrigger` (All Waitlisted). They write and read
> `index-snapshots/<datasetKey>/` (`withSnapshotNs` in `index-snapshot.ts`; the MCP daily
> pull keeps the root folder, byte-for-byte). This **keeps** §7c's rule — a baseline about a
> different population is no baseline — by giving each population its own. Daily Change,
> TODAY, the trend, state-compare and Real Unsafe all answer for the LOADED dataset's folder
> and say so (`comparedPopulation`); "Upgraded to BA" reads **Left this population** there.
> **Never the case log** — that stays MCP's. A split run writes its snapshot only once every
> part is loaded and done; a partial roster would read tomorrow as a mass drop-off.

### 7b. Clarity project link — `No Clarity Project`

> **MISSING ≠ UNKNOWN, here too** (2026-09-22, ops). `clarityProject()` /
> `clarityProjectGaps()` read `CosmosMetadata.clarityProjectId` — the same field the (archived)
> `team-map.ts` resolved per adID — off the roster the export already holds, so the fleet is covered with no
> extra request. **Linked** = a non-empty id (`"undefined"` / `"null"` / `"n/a"` are
> placeholders, not ids) · **MISSING** = the blob was READ and has no id · **UNKNOWN** = no
> CosmosMetadata column, an empty cell, or a blob that will not parse — never counted as
> missing, because that sends somebody to create a project that may already exist.
> Every merchant is **scanned**; only in-scope ones are **listed** (in-scope taken from
> `result.inScope`, which already applies state ∩ eligibility ∩ safety — re-deriving it leaked
> an unsafe merchant). Carve-outs are **counted in the sheet header and the Summary**, never
> listed and never dropped. No other count moves. One function, four surfaces: the sheet, the
> Summary, the run log, `GET /mcp/clarity-gaps`.

### 7c. TODAY — the daily triage, and the baseline it rests on

> **Three questions, answered once** (2026-09-24) — what is new today, what is carried
> over, what needs retriggering, without opening every sheet.
> `dailyTriage()` in **`daily-triage.ts`** answers them and **two surfaces
> render it**: the export's `Visual Summary` (already sheet #1 — the file opens on it) and
> the hub's MCP tab via `GET /mcp/today`. Both go through `buildTriage()` in
> `mcp-validation.ts`, so neither assembles the inputs itself — a tab and a workbook that
> disagreed about what arrived today would be worse than no triage page at all.

| Bucket | Meaning |
|---|---|
| **NEW** | the merchant's worst blocker was not there at the baseline — **including a DIFFERENT blocker than yesterday's**: "still broken" and "broken by something else now" are not the same row |
| **CARRIED** | the same signature as the baseline, with its age in days |
| **RESOLVED** | blocked at the baseline, not now. Gone from the pull reads *Confirm it upgraded rather than dropped out*, never a silent success |
| **DO NOW** | `fireNow` = the rows `stepRetriggerDecision` cleared · `held` = every refusal grouped by its own reason. The guardrail's verdict, never a second opinion |

> **The baseline is YESTERDAY'S LAST RUN, not the previous run.** A delta against the
> previous run shrinks as you work — the morning's intake would read 0 by lunchtime.
> **…and after a weekend / holiday with no run, the last run-day's last run** (2026-12-07,
> ops: Monday's Overview read UNKNOWN for New / Resolved because nobody ran Sat/Sun).
> `findIssueBaseline()` (`index-snapshot.ts`) steps back over days with no blocker snapshot,
> at most `TRIAGE_BASELINE_MAX_GAP_DAYS` (10; env override) — beyond that it is UNKNOWN, never
> a stale baseline passed off as fresh. `DailyTriage.baselineGapDays` says how many days were
> stepped over and every surface names the baseline day. A split run's `rosterMerge` scope
> reads the SAME day. Pinned by `tests/daily-triage.spec.ts`.

> **No baseline is UNKNOWN, and UNKNOWN is never zero.** With no prior-day blocker
> snapshot — first run, skipped day, a snapshot written before `RosterSnap.issues` existed —
> `baselineKnown` is false, **NEW and RESOLVED print the word, not a number**, and every
> blocked merchant lands in CARRIED with `since = UNKNOWN`. The fleet is **not** relabelled
> as today's intake. `readIssueSnapshot()` answers `undefined` for an absent `issues` key
> and `{}` only for a day we read and found nobody blocked — collapsing those two is how
> "nothing new today" would get printed over "we could not tell".

> **One row per merchant, worst blocker named** — the shortest list that still says what to
> chase. `worstBlocker()` **chooses between** the existing classifiers in the existing order
> (merchant-side → earliest FAILED step → real MISSING → enrichment Failed); it never
> re-implements one, and it honours `isFullyOnboarded`, the enrichment-before-Live carve-out
> and fleet-wide-missing exactly as the sheets do. No PiRow ⇒ `not indexed`, its own bucket,
> never clean. An **unread** step table derives nothing (`undefined` in, `undefined` out); an
> **empty** one is read-and-everything-missing, which is a real blocker. Sorted band first,
> then oldest — a P1 carried nine days outranks a P3 that arrived this morning.

> **A baseline that is about a DIFFERENT POPULATION is no baseline** (2026-09-29, ops).
> `RosterSnap.issues` is written by the MCP daily pull and by nothing else, so it is a
> baseline for the MCP fleet. The first non-MCP state slice diffed against it reported **20
> merchants as NEW** — they had merely never been in the MCP population — and would have
> called every MCP merchant absent from the narrower pull `RESOLVED — gone from the pull`.
> Inventing both halves of a delta is worse than showing none. `TriageInput.baselineAvailable`
> is the gate: **a population that does not WRITE the snapshot does not READ it**
> (`LiveDataset.baseline`, kept separate from `persist` so the next dataset cannot inherit the
> wrong one silently). NEW and RESOLVED then print the word, every blocked merchant lands in
> CARRIED with `since = UNKNOWN`, and the note names the dataset. "No baseline" had only ever
> meant *no file*; it now also means *a file about somebody else*. An **uploaded** MCP export
> still diffs exactly as before — the flag defaults to true.

> **The signature is written by the same function that reads it.** Each index run stores
> `adID → worstBlocker().signature` into `RosterSnap.issues` for tomorrow. A second
> derivation at write time would make every merchant look changed the first time the two
> disagreed. `issueHistoryDays()` walks back for the age in **run-days**: a day with no run
> at all (no EOD — weekend, holiday) is skipped, neither counted nor breaking; a day that
> RAN and did not see the signature (or did not read the merchant) **breaks the chain** — we
> cannot claim a blocker persisted through a day nobody looked at. More than the gap cap of
> run-less days in a row also breaks it; past `TRIAGE_HISTORY_MAX_DAYS` (30) it answers `≥30d`.

### 8. Sheet & reporting conventions

- **Related sheets are MERGED, never dropped** (2026-10-20, ops). `MERGED_SHEETS` in
  `mcp-validation.ts` is the list: `Product Index Issues` · `Onboarding Failures` (incl. the
  `Onboarding Partial / In Progress` list — `onboardingProgress()`, only the portal's
  not-finished verdict, never Fully Onboarded or UNKNOWN) · `Enrichment Issues` · `Portal
  Disagreements` · `Merchant-Side Ingestion`. Each part is still built by its own code, then
  folded by `mergeWorkbookSheets()`: column 1 `Kind` = the old sheet's name, columns = the
  union of the parts' headers, nothing deleted. A zero-row part has no row, so the WHERE TO
  LOOK guide lists **every Kind with its count, 0 included**. `readSheetPart()` gives an old
  sheet back exactly (header, order, positions). Pinned by `tests/merged-sheets.spec.ts`.
  **…one row per merchant where the parts overlap** (2026-12-07, ops: "enrichment has some
  duplicate") — `ONE_ROW_PER_MERCHANT` (`Enrichment Issues` · `Onboarding Failures`): a merchant
  on both `EnrichmentStage2 Issues` and `Enrichment Skipped (Discussion)` — or on both
  `Onboarding Partial / In Progress` and `Onboarding Failures` — is ONE row, `Kind` =
  `A + B`, both parts' columns filled. Folded only when every shared column agrees — a clash
  keeps both rows. `readSheetPart` still returns each part whole, in its own order; the guide
  counts the folded rows. Pinned by `tests/enrichment-skipped.spec.ts`.
  **A part with ZERO rows has its own FOCUS columns hidden** (they are blank on every row) —
  hidden, never deleted; its guide line reads `0 · its columns hidden — no rows`, plus any
  `noteKind()` sentence saying why it is empty. Pinned by `tests/merged-sheets.spec.ts`.
- **`Green - Test Not Run`** (2026-10-20, ops) — every readiness signal green
  (`computeGreenReady`) with no test verdict: the test queue, `greenTestNotRun()`. Tier 1
  Queue now · 2 Confirm first (verdict UNKNOWN / enrichment disagrees) · 3 Not testable
  (`IsJSEnabled` false; blank is UNKNOWN and NOT cut), then band, then oldest enrichment.
- **Written even when EMPTY** — "no rows" must read as *nothing matched*, not *the classifier
  did not run*.
- **FOCUS: hide, never delete** (2026-09-22). `focusWorkbook()` hides every column outside a
  sheet's `FOCUS` list so the decisive ones are on screen; the data stays in the file and one
  Unhide brings it back — deleting would delete the evidence a verdict rests on. adID and
  Platform are never hidden; a sheet **absent** from the map keeps ALL its columns (so a new
  sheet is never quietly trimmed); `Step Matrix` · `Readiness` · `Webhook Issues` ·
  `JSON - Review` are deliberately untouched. The Visual Summary's **WHERE TO LOOK** guide
  names every sheet, what it answers, its rows and `N of M (K hidden)` — the trimming is
  announced, never discovered. Headers carrying a live count match by prefix. No sheet may
  print the same header twice.
- **Worst first**, and the ordering is stated: REVIEW → JSON → Merchant → Ours; failed →
  missing → no_status → skipped → na_timing.
- **The earliest failure is the blocker**, not the loudest — later ones are cascades.
  `primaryFailedStep()`, the BA-upgrade gate cascade and the blocking-TC rule all share this.
- Carry **both** the normalised signature and a **verbatim** sample of an error: the signature
  is lossy by design, the verbatim one is what goes into a ticket.
- Owner/heuristic columns say **"confirm before escalating"** on their face.
- A new sheet is covered the day it is added — the leak test enumerates `wb.SheetNames` and
  scans every cell; a stale allow-list entry fails.
- Every count that moved is reconciled in the Summary (`portal ≈ sheet + excluded`).

---

## Stack

- Playwright `@playwright/test`
- TypeScript (strict)
- Node.js 18+
- GitHub Actions / Azure DevOps CI

---

## Critical Rules

### Locators

**This ladder is canonical.** It lived in five places with four different orderings —
`/find-locator` ranked `getByTestId()` *fifth*, below a `getByText()` tier this list did
not have, and `copilot-instructions.md` collapsed the first three tiers into one. Every
other surface (`.cursorrules`, `copilot-instructions.md`, `/find-locator`,
`/heal-selectors`) now points here instead of restating it.

1. `getByRole()` — always first choice
2. `getByTestId()` — second choice
3. `getByLabel()` / `getByPlaceholder()` — forms
4. `locator('[data-*]')` — data attributes only
5. `getByText(/pattern/i)` — last resort; fragile across locales and theme copy
6. ❌ No nth-child, no XPath with class names, no auto-generated IDs

### Waits
- ❌ `waitForTimeout()` is banned
- ✅ `waitFor({ state: 'visible' })`
- ✅ `expect(locator).toBeVisible()`
- ✅ `waitForLoadState('networkidle')`

### Shopify Multi-Site
- Themes differ across stores — always use fallback locator chains
- Never assume DOM structure is identical between sites

---

## File Conventions

- Reports: `YYYY-MM-DD_Title.docx`
- Test data: `YYYY-MM-DD_Title.xlsx`
- Tests: `/tests/`
- Page Objects: `src/pages/`

---

## Response Style

- Conclusions first
- English for code/technical content
- Minimal explanation (experienced SDET)
- Diffs over full rewrites

---

## Architecture

### Test Framework

```
src/
  pages/
    BasePage.ts       # Shared navigation, click, and screenshot utilities
    ChatAgent.ts      # Chat entry detection, suggestions, responses, new-chat reset
    ProductPage.ts    # Product card interactions, add-to-cart, cart count, carousel
  helpers/
    Logger.ts         # Namespaced console logger (format: HH:MM:SS [Module] message)
    DebugHelper.ts    # Captures screenshot + debug report on test failure
    ScreenshotApi.ts  # Azure Function HTTP client (checkWidget, fetchResult)
    constants.ts      # Shared constants
  fixtures/
    index.ts          # Custom Playwright fixtures (chatAgent, productPage)
tests/
  shopping-agent.spec.ts      # Full flow: TC1–TC6 per site
  sanity.spec.ts              # Smoke tests: S1–S6 per site
  screenshot-fallback.spec.ts # API-first capture with Playwright manual fallback
  chat-presence.spec.ts       # Chat widget presence check
  site-accessibility.spec.ts  # Single-site accessibility scan
  merchant-accessibility.spec.ts  # Bulk merchant accessibility scan
test-data/
  sites.json              # EMPTY by default (2026-08-20) — filled by the hub Test Runner from pasted adIDs
                          #   {name, url, adID?, status?, jsEnabled?, …}; read via loadSites() in tests/helpers.ts
  sites.default.json      # not in the public copy — supply your own store list (SITES_FILE=test-data/sites.default.json)
  .run-sites.json         # gitignored: the merchants ticked for ONE run (SITES_FILE points here)
  scan-list.json          # URL array — was read by tools/scan-sites.ts (archived 2026-12-07)
  bulk-scan-list.json     # URL array — was read by tools/bulk-accessibility-excel.ts (archived 2026-12-07)
  admin-sites.json        # Shopify admin credentials {name, adminUrl, email, password} — used by tests/admin/
playwright.config.ts      # open:"never" for html reporter (table-reporter handles open)
table-reporter.ts         # Custom reporter: colourised table + auto-opens browser report
```

### Merchant Issue Detection hub (localhost:3336)

The hub server provides a single-page UI with **six tabs** — Merchant Issue Detection on
SemantIQ data — each implemented as a self-contained module behind its own route prefix and
SSE namespace. Run with `npm run hub`. **🧰 Testing Tools** — one muted entry at the far right of the
tab bar, never a main tab — opens 📸 Screenshot, 🧪 Test Runner and 🔍 Accessibility (local
storefront QA, outside the SemantIQ proposal). Team Map and the pre-hub standalone servers were
archived on 2026-12-02: see `archive/README.md`.

```
tools/
  hub-server.ts         # Entry point: HTTP server + SSE + route delegation (port 3336)
  watchdog.js           # Auto-restart hub on crash (npm run hub:watch)
  open-report.js        # Spawns playwright show-report (dynamic port), scans stdout+stderr for URL,
                        #   strips trailing punctuation, opens browser via cmd /c start on Windows
  modules/
    shared.ts           # BroadcastFn type, stripAnsi, readBody, serveFile, jsonRes
    screenshot.ts       # MODULE ss (🧰 Testing Tools) — Azure Screenshot API capture + Playwright manual fallback
    csv-runner.ts       # MODULE csv (🧰 Testing Tools) — bulk CSV screenshot run + skip list logic
    skip-list.ts        # Persistent skip list (tools/data/skip-list.json)
    report.ts           # Run manifest + /report/viewer routes (Screenshot runs)
    test-runner.ts      # MODULE tr (🧰 Testing Tools) — adID resolve → scoped Playwright run → classified failures + xlsx
    tr-diagnose.ts      # WHY a TC failed: gate cascade + widget probe + screenshot receipt
    accessibility.ts    # MODULE ac (🧰 Testing Tools) — Phase 1 HTTP + Phase 2 Browser scan + Excel export
                        #   + probeStorefronts() — same path, called by the MCP index run
                        #   to CONFIRM a dead storefront before Store Unavailable (§7d)
    site-verdict.ts     # THE store classifier — candidateHosts · preFilter · collectEvidence ·
                        #   classifyRendered · captureShot. All five scanners delegate here
    mcp-validation.ts   # MODULE mcp — the MCP dashboard, the live pull, and the whole workbook
                        #   + LIVE_DATASETS — THE selectable populations (MCP · per-state
                        #   non-MCP · combined), each declaring its population + baseline
    product-index.ts    # The verdict layer: analyzeSteps · EXPECTED_STEPS / stepGaps ·
                        #   classifyBlocker · isClientBlocked · merchantIngestBlocker · test parsing
                        #   + platformLabel() — THE platform rule, shared by the export,
                        #   the Step Matrix tab and the Merchant Fixer
                        #   + FetchTuning / pool() — per-population throughput (defaults =
                        #   pre-existing behaviour, so MCP is unchanged) + countBrandFilters()
    verify.ts           # Double verification — a failure needs 2 agreeing sources + attempt integrity
    step-matrix.ts      # MODULE sm  — paste adIDs → the onboarding step table as a grid (+ xlsx)
    index-snapshot.ts   # SOD/EOD roster snapshots + daily / overnight diffs
                        #   + RosterSnap.issues — the blocker signatures the triage diffs
    daily-triage.ts     # MODULE — TODAY: new · carried · resolved · do-now. One function,
                        #   two surfaces (Visual Summary + GET /mcp/today)
    case-log.ts         # Daily merchant case-resolution log (tools/data/case-log.csv)
    discussion-scraper.ts # MODULE ds — Discussion API: status timeline, MT dwell, categories
                        #   blocked episodes (Blocked→Shipped) + reversions
    merchant-fixer.ts   # MODULE mf — segment audit + guarded retrigger writes
                        #   SEGMENTS — MCP · Processing · Merchant Testing (each ×MCP/BA) ·
                        #   Waitlisted · Blocked on Safety · Pending Analysis; + MF_SEG_BAND
                        #   (the non-default band a segment is wholly made of) — both served
                        #   by GET /mf/segments, so hub.html keeps no second copy
                        #   + /mf/webhooks/{check,register,export} — a PASTED adID list:
                        #   check → register MISSING only (re-read first, UNKNOWN never
                        #   written, stop on 429) → re-check. Pure part: webhook-list.ts
    retrigger-guard.ts  # Shopify 429 guard: runs/day · cooldown · hourly cap · ledger · STEP_KEYS
                        #   + stepCandidates() — THE portal-name → candidate canonicaliser,
                        #   shared by the fixer's write path and Missing Steps (Action)
    retrigger-policy.ts # THE guardrail: statePriority (P1-P5 bands) · stepRetriggerDecision
                        #   (MISSING + never-triggered only) · the enrichment backlog-vs-stall rule
    status-check.ts     # MODULE sc — adID / domain / Clarity project ID → status + JS signals
    email-ledger.ts     # MODULE em  — Email Tools: sent ledger (tools/data/email-sent.json), per email
                        #   type: sent · rejected (Clarity error, verbatim). The batch is DERIVED —
                        #   first N listed ids with no entry (never an offset cursor); an unread
                        #   ledger builds no URL. EMAIL_STREAMS = who each email goes to, pulled
                        #   LIVE from SemantIQ list pages (no readiness calls): Final = Merchant
                        #   Testing · Script = Blocked on Merchant AND IsJSEnabled false (blank JS
                        #   listed, never mailed) · Script · MCP Shipped = MCP AND Shipped AND JS
                        #   false (can't be moved or tested — asked to enable JS); a STREAM is who
                        #   is pulled, its type the email, so both Script streams share one
                        #   ledger · Follow-up coming soon. Auto-clean opens each
                        #   wave in the debug Chrome and files Clarity's banners; never clicks Send
    rfm-offwaitlist.ts  # MODULE rfm — Ready for Merchant tab: Clarity /admin/ba/offwaitlist, ONE adID at a time:
                        #   Preview → send only on "Processed 1 request · 1 succeeded" for THAT adID → SENT only when
                        #   Clarity's "Emails sent successfully … advertiserId: <adID>" matches. Raw CDP (own tab via
                        #   /json/new) — connectOverCDP hangs on the Gemini chrome://glic targets. Ledger
                        #   tools/data/rfm-offwaitlist-ledger.json: SENT + UNKNOWN (clicked, unread) are never re-sent.
                        #   Dry run (Preview only) is the default. Export: Summary · Not Sent - Review · All Results
    portal.ts           # SemantIQ over the CDP debug Chrome: attach · brand search · adID → storefront URL
  gui-reporter.js       # Playwright reporter for the Test Runner: emits PW_EVENT:{json} for test cards
  data/
    case-log.csv        # Append-only case log
    index-snapshots/    # <date>-{SOD,EOD,seen,newsince}.json roster snapshots
    retrigger-ledger.json · hub-runs.json   # Retrigger guard state
    tr-shots/ · access-shots/               # Screenshot receipts (gitignored)
  public/
    hub.html            # Single-page UI — 6 tabs: 📋 MCP (landing; opens on 🎯 Overview — one screen, numbers
                        #   in boxes, top-5 lists; reads /mcp/today · journal · failures · ba-upgrade ·
                        #   real-unsafe · /mf/retrigger-outcomes, derives no verdict) · 🔎 Ready for Merchant ·
                        #   🛠 Merchant Fixer · 🔦 Status & JS · 🧩 Step Matrix · 📧 Email Tools
                        #   + 🧰 Testing Tools (far right, muted): 📸 Screenshot · 🧪 Test Runner · 🔍 Accessibility
    report-viewer.html  # Screenshot run report viewer — served at GET /report/viewer
    clarity.html        # Clarity Email Admin — served at GET /clarity
```

#### SSE Event Namespacing

All modules share one `/events` SSE channel. **Each namespace has its own handler in hub.html** — events do NOT cross between handlers.

| Namespace  | Module         | Handler in hub.html | Key event fields |
|------------|----------------|---------------------|-----------------|
| `ns:"ss"`  | screenshot.ts (🧰 Testing Tools) | `handleSsEvent` | `type: log\|site_update\|api_done\|manual_done` — failed sites go to `ssRuns` as `outcome:'pending'` so the manual fallback finds them |
| `ns:"csv"` | csv-runner.ts (🧰 Testing Tools) | `handleCsvEvent` | `line`, `rowStatus`, `progress`, `done`, `skipAdded` |
| `ns:"tr"`  | test-runner.ts (🧰 Testing Tools) | `handleTrEvent` | `testEvent` (carries `diag` on fail/gated skip), `resolveRow`, `resolveDone`, `line`, `done` |
| `ns:"ac"`  | accessibility.ts (🧰 Testing Tools) | `handleAcEvent` | `type: p1\|p2\|p1done\|done\|error`, `domain`, `verdict` |
| `ns:"mcp"` | mcp-validation.ts | `handleMcpEvent` | `type: log\|row\|stats\|done\|error` — the live pull + index run |
| `ns:"ds"`  | discussion-scraper.ts | `handleDsEvent` | `type: row\|log\|done`, `stateTimeline`, `mtDwell`, `blockedAt`/`unblockedAt`/`revertCount` |
| `ns:"rfm"` | rfm-offwaitlist.ts | `handleRfmEvent` | `type: log\|row\|done` — `row.outcome`: SENT · PREVIEW OK · PREVIEW FAILED · SEND FAILED · UNKNOWN · SKIPPED · ERROR |
| `ns:"mf"`  | merchant-fixer.ts | `handleMfEvent`  | `type: row\|fix\|log\|done` — dry-run gated writes |
| `ns:"sc"`  | status-check.ts | `handleScEvent`    | `type: row\|log\|done` — resolution ladder `Match` per row |
| `ns:"sm"`  | step-matrix.ts | `handleSmEvent`     | `type: log\|row\|done\|error`, `row.cells` (closed `SM_CELLS` vocabulary) |

#### Archived tools

Team Map (`clarity:team`) and the pre-hub standalone servers (3333–3335) live in `archive/`
since 2026-12-02 — what each was and how to restore one: `archive/README.md`. Screenshot, Test
Runner and Accessibility are back in the hub behind 🧰 Testing Tools.

---

## Commands

```bash
# ── Tests ──────────────────────────────────────────────
npm test                    # Full suite (all sites, TC1–TC6)
npm run test:sanity         # Smoke tests (S1–S6)
npm run test:shopping       # Full shopping flow
npm run test:presence       # Chat widget presence check
npm run test:accessibility  # Single-site accessibility
npm run test:unit           # Pure-logic + hermetic-browser suites (no network)
npm run test:chrome         # Chromium only
npm run test:headed         # Headed browser (visible)
npm run test:mobile         # Mobile Chrome viewport

# ── Tools (Hub — recommended) ──────────────────────────
npm run hub                 # Start the Merchant Issue Detection hub at localhost:3336 (ts-node --transpile-only:
                            #   type-check mode kept the TS compiler in the hub, 372 → 190 MB RSS)
npm run typecheck           # tsc --noEmit over tools/ — the hub no longer type-checks on start
npm run hub:watch           # Start hub with watchdog (auto-restart on crash)

# ── Standalone CLIs (CDP debug Chrome — signed into SemantIQ / Clarity) ──
npm run case-report         # Daily case-resolution report from tools/data/case-log.csv
npm run semantiq:status     # adID / domain / Clarity ID → status + JS signals (CLI form of the sc tab)
npm run woo:errors          # Unique WooCommerce/onboarding errors + merchant counts (read-only)

# ── Utilities ──────────────────────────────────────────
npm run report              # Open HTML test report (starts server + opens browser)
npm run verify:access       # Replay the 15 reported adIDs through site-verdict.ts
npm run clean               # Delete reports, screenshots, test-results
```

---

## Test Suites

### shopping-agent.spec.ts — Full Flow (TC1–TC6)

Runs serially per site (each TC builds on the previous, sharing one page instance):

| TC  | Name                               | What it does                                                     |
|-----|------------------------------------|------------------------------------------------------------------|
| TC1 | Open Site and Find Chat            | Navigate, dismiss popups, find chat entry point, open chat       |
| TC2 | Left Suggestion – Add to Cart      | Click leftmost suggestion → wait for cards → add left card       |
| TC3 | Middle Suggestion + Sub-suggestion | New chat → middle → handle sub-suggestion if needed → add middle |
| TC4 | Right Suggestion + Scroll Carousel | New chat → right → scroll carousel → add rightmost card          |
| TC5 | Suggestion Text, Product Detail, Image Validation | Validate suggestion text, product detail and images |
| TC6 | Mobile Widget Presence (Screenshot API) | Mobile widget presence, judged on the Screenshot API's answer |

### sanity.spec.ts — Smoke Tests (S1–S6)

Lightweight per-site checks, each test independent:

| S#  | Name                                  | What it does                                         |
|-----|---------------------------------------|------------------------------------------------------|
| S1  | Site opens, no JS errors, chat entry visible | Navigate + open chat — passes if chat log is visible and no JS errors |
| S2  | At least 3 initial suggestions appear | Assert `getSuggestionCount() >= 3`                   |
| S3  | Suggestions respond within SLA and products add to cart | left / middle / right → add to cart → verify count |
| S4  | Product cards have image, name, price and add button | Card integrity per suggestion        |
| S5  | Cumulative cart count matches items added | Cart count after every add                       |
| S6  | Chat response language matches site language | Response language vs `<html lang>`            |

### screenshot-fallback.spec.ts — API-first Capture

Per-site flow:
1. Call Azure Screenshot API (`ScreenshotApi.fetchResult`)
2. On API failure → Playwright manual emulation (open chat → add to cart → screenshot)
3. Saves `Desktop/<today>/<site>/after.png`

Environment variables:
- `SKIP_API=true` — skip API step, go straight to Playwright (set by Hub manual trigger)
- `GREP_SITES=a,b,c` — comma-separated shopIds to target (set by Hub manual trigger)

---

## Page Object Model

### ChatAgent (`src/pages/ChatAgent.ts`)

| Method | Description |
|--------|-------------|
| `openChat(url)` | Navigate, close popups (max 3 iterations, 300 ms check / 500 ms settle, isClosed guards), find entry point (icon or nav bar), open chat |
| `getSuggestionCount()` | Count visible suggestion buttons |
| `clickSuggestionByPosition('left'\|'middle'\|'right')` | Click by position index |
| `clickDynamicSubSuggestion(index)` | Click a dynamically rendered sub-suggestion |
| `waitForResponseOrError(minCards?)` | Wait for AI response / product cards to load |
| `startNewChat()` | Reset chat to initial state (with retry + rate-limit backoff) |
| `checkSiteStatus(url)` | Pre-flight: detect coming-soon, password wall, DNS errors |
| `detectChatContext()` | Find chat log in main page or iframes (19 iframe selectors + CSS fallback) |

### ProductPage (`src/pages/ProductPage.ts`)

| Method | Description |
|--------|-------------|
| `setContext(root)` | Point to chat frame (call after `openChat`) |
| `addToCartByPosition('left'\|'middle'\|'right')` | Add product from chat carousel |
| `verifyCartCount(expected)` | Assert cart item count in header |
| `getCurrentCartCount()` | Read current cart count |
| `scrollProductCarousel()` | Click scroll-right on product carousel |

### ScreenshotApi (`src/helpers/ScreenshotApi.ts`)

| Method | Description |
|--------|-------------|
| `checkWidget(shopId)` | Fast presence gate — no screenshot, 30s timeout, non-blocking |
| `fetchResult(shopId, opts)` | Full capture — screenshot + email assets, 120s timeout |
| `buildShopId(siteUrl)` | Extract hostname from URL for use as API shopId param |
| `buildApiUrl(shopId, opts, format)` | Build full Azure Function URL with all query params |
| `extractFailReason(data)` | Parse API response for human-readable failure reason |

---

## Error Handling

All test actions wrapped in `safe()`:
```typescript
await safe(page, site.name, "TC2", testInfo, async () => {
  // test logic
});
```
On failure: logs error, writes debug report (`reports/`), re-throws.

---

## Configuration

| Setting            | Value                                                |
|--------------------|------------------------------------------------------|
| Test timeout       | 240 s                                                |
| Expect timeout     | 15 s                                                 |
| Action timeout     | 15 s                                                 |
| Navigation timeout | 30 s                                                 |
| Workers            | 1 (serial — TC interdependency)                      |
| Retries            | 1                                                    |
| Viewport           | 1280 × 720                                           |
| Browsers           | Chromium (incognito), Firefox, WebKit, Mobile Chrome |
| Headless           | true                                                 |

---

## URL Parameters

```bash
# Default flight parameter injected to every URL:
setflight=test_traffic%2Caichat

# Override via env var:
URL_PARAMS="setflight=test_traffic%2Caichat" npm test
```

---

## Reports & Outputs

| Output            | Location                                       |
|-------------------|------------------------------------------------|
| HTML test report  | `reports/html/` — run `npm run report`         |
| JSON test report  | `reports/report.json`                          |
| Screenshots       | `screenshots/` (tests) · `Desktop/<today>/` (hub) |
| Debug reports     | `reports/` (on failure)                        |
| Playwright traces | `test-results/` (on first retry)               |
| Accessibility XLS | Downloaded from hub `/ac/export`               |
| Run manifests     | `tools/data/runs/<runId>/manifest.json`        |
| HTML fragments    | `tools/data/runs/<runId>/html-fragments/`      |
| Report viewer     | `GET /report/viewer` — card grid with filter + "Queue N →" button |

---

## Conventions

- Use `test.describe.serial()` for tests that share page state
- Always wrap test logic in `safe()` for consistent error capture
- Call `productPage.setContext(chatAgent.root)` after `openChat()` (handles iframes)
- Press `Escape` after add-to-cart to close cart drawer before next assertion
- Logger: `const log = new Logger("ModuleName")`
- Cart count assertions: try exact count first, fall back to `>= 1`

---

## Skills

The 26 `/commands` are listed to the agent by the harness on every request, with their
descriptions — restating them here duplicated that list and left it to rot (this section
was already missing `/hub`). The catalogue for humans lives in
[`README.md`](README.md) § Repo Skills; the definitions live in `.claude/commands/`.
