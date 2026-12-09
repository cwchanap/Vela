# HPA-1186 — Mobile online due-card SRS review implementation plan

Status: proposed; implementation and acceptance are not yet performed.
Linear: [HPA-1186](https://linear.app/cwchanap/issue/HPA-1186/mobile-mvpm2-deliver-the-online-due-card-srs-review-flow).
Design: [Mobile online due-card SRS review](../specs/2026-12-08-hpa1186-mobile-online-srs-review-design.md).

**Goal:** replace the mobile Review placeholder with one online JP→EN session of up to ten due vocabulary items, acknowledging each existing server-side SRS write before progression.

**Delivery:** all tasks below are sequential checkpoints within this one draft PR; no separate implementation PR, no new API infrastructure, no art/SFX. Do not mark HPA-194/M2 complete. Use the design as the contract, and update it if a verified implementation seam requires a small adjustment.

## Task 0 — Baseline and fixture choice

- [ ] Sync/review latest main before implementation; check the latest Linear description and attachments again. Verify ReviewPage remains a stub, Home count service only uses getStats, and server routes still return the documented due/review shapes.
- [ ] Run frozen Bun install and relevant baseline commands. Use repository Node pin, build common first where needed; use CI's synthetic mobile production environment (see AGENTS.md, build-lint workflow) without weakening production validation. Keep test artifacts in ignored .artifacts/ or temporary storage.
- [ ] Establish test platform early. Prefer one local narrow mobile-web browser session via a test-only entry mounting actual mobile pages, existing router/layout, Vue Query and injected auth/transport services. Use a local Hono SRS router + real DynamoDB Local seeded vocabulary/progress; a fixed synthetic subject is allowed only in a standalone test process, never runtime auth code. An authenticated iOS Simulator with isolated test account is equivalent if available. Browser production auth gate intentionally reports unsupported native session; do not bypass it in product code. If a mock-only browser fixture is used, separately run real API/storage E2E and distinguish evidence. No new permanent cross-app E2E framework.
- [ ] Check fixture seed has at least ten distinct real-shaped due vocabulary/progress rows and one unrelated account, with known total_reviews and last_quality; no live production data mutation. Local AWS credentials are synthetic; use explicit loopback DynamoDB endpoint, isolated table names/config, and stop if targeting a non-local endpoint. Existing DynamoDB Local config is in apps/vela-api/src/dynamodb.ts, apps/vela-api/README.md and packages/cdk/docker-compose.yml. Route tests in apps/vela-api/test/routes/srs.test.ts currently mock persistence; those alone are not E2E evidence.

## Task 1 — Shared wire boundary and service

Modify:
- `packages/common/src/contracts/srs.ts`, `packages/common/src/contracts/srs.test.ts`, `packages/common/src/index.ts`
- `apps/vela/src/stores/flashcards.ts` (share four-point mapping; existing exported names and behavior remain)
- `apps/vela-mobile/src/services/mobile-srs.ts`, `mobile-srs.test.ts`
- Update test doubles typed as MobileSrsService (search all usages, including `mobile-services.test.ts`, `useDueReviewCount.test.ts`); no change to injection registration unless required.

- [ ] Write failing parser tests for exact backend envelope (total, items, progress identity and vocabulary), optional reading absent/null, one and ten cards, null vocabulary rows, null-only positive total, duplicate IDs, malformed envelopes/fields/ID mismatch and owner mismatch. Ack tests cover expected user/vocabulary/quality/total_reviews, extra ignored fields, malformed success. Use actual backend vocabulary field names (japanese_word, english_translation, hiragana; do not copy outdated test fixture word).
- [ ] Implement narrow projection and shared four rating constants; no complete web database type extraction. Preserve parseSrsStats and stats query key. Avoid adding dependencies. Existing web flashcard tests must prove behavior unchanged.
- [ ] Extend MobileSrsService using existing getJson('srs/due?limit=10', {signal}) and postJson('srs/review', {vocabulary_id, quality}, {signal}); user ID is only a validation argument, not payload. Map parser errors to invalid_response. Preserve 8s default transport timeout and normal auth recovery. Add test for literal query path and exact body, signal, failure mapping, no client retry; update injected mocks.
- [ ] Run `bun --filter @vela/common test:unit` (check package.json for exact alias), common build, mobile targeted Vitest and web flashcard-store tests. Use repo's defined scripts if aliases differ.

## Task 2 — Feature-local online controller

Create:
- `apps/vela-mobile/src/features/review/useOnlineSrsReview.ts` and focused `.test.ts`.
- Optional small `model.ts` only for pure state/summary helpers if it improves tests; no generic engine.

- [ ] First test idle→load→empty/readError→retry, question→reveal→saving→next question→summary, one/short/ten-card runs, furigana toggle, exact four ratings and summary counts, distinct IDs, rating disallowed before reveal, start and rating double taps.
- [ ] Implement a single page-owned run with controller-owned card list, index, confirmed rating list, visibility, saving state and local run token. Start loads fresh cards only on explicit action; fresh start discards prior deck; no TanStack due cache. A read retry is a fresh GET. Only usable authenticated owner can issue actions. Same-user recovery disables new actions while pending; never start a new recovery worker.
- [ ] Lock rating synchronously before awaiting, snapshot owner/run/card and abort signal. Confirm success only after service validates response. Record one confirmed rating and advance once; no mutation auto-retry, optimistic advance, or queue. Existing coordinator's one refresh retry on middleware 401 is unchanged. All other ambiguous errors stop the current run with confirmed count and explicit uncertainty; fresh Review after reconnect refetches due deck, never automatically replays last POST. Distinguish read failure from writeStopped; do not expose raw error/serverBody.
- [ ] Invalidate only `srsKeys.stats(owner)` on ack, ambiguous outcome and pending-write exit when still same live owner. Do not await refetch to progress, patch due count arithmetically or clear other users' keys. Existing Home refetch-on-mount/focus remains authoritative. Test invalidation counts and capture exact key; use a fresh real query client or spy.
- [ ] Add deferred-promise tests: route leave, sign-out (including same-subject reauth), user A→B, stale read/review completion, abort during save and same-account session recovery. Discard state and invalidate run token on terminal identity transition/unmount; a stale result must neither render nor invalidate successor cache. Aborting observation is not rollback. Keep query isolation implementation unchanged unless a demonstrated regression demands a local fix.
- [ ] Test transport failures before/after simulated commit, malformed/mismatched ack, 409, timeout, offline/hidden and rejected double tap. One invocation, no retry, no confirmed count increase. Test short/empty and null-only states; no infinite retries. Do not test exactly-once guarantees not delivered by the existing endpoint.

## Task 3 — Mobile UI and entry

Modify:
- `apps/vela-mobile/src/pages/HomePage.vue`, `HomePage.test.ts`
- `apps/vela-mobile/src/pages/ReviewPage.vue`; create `ReviewPage.test.ts`
- `apps/vela-mobile/src/pages/StubPages.test.ts` (remove Review from placeholder table, retain Words/More tests)
- Add narrowly scoped components under `features/review/` only if needed, e.g. card/presentation.

- [ ] Render primary Start Review only for positive Home count; use useRouter + pushMobileRoute(router, '/review'), with existing navigation-failure handling pattern (LearnPage.vue). Keep current Home states. Update Home test mount to install memory router (existing test currently has Quasar only) and change explicit negative Start Review assertion; test positive navigation, zero/loading/cached errors, existing retry accessibility.
- [ ] Existing authenticated /review route and tab layout stay unchanged. Replace stub with landing/start, loading, zero or unavailable-data, retryable read failure, question/revealed/saving, stopped and summary states. Start on explicit button from either Home or tab; use actual number of usable cards. Furigana uses ruby/rt when present. Do not leave answer in accessible DOM before reveal. Rate via responsive 2×2 buttons; disable while saving; use clear role/status/alert, 44px targets, wrapping and nav clearance. No animation/assets/new native gestures.
- [ ] Implement End session/Back to Home using existing mobile navigation helper, and Review again with fresh GET; no persistence or new route stack. Already confirmed saves stay on server. On back/tab/unmount discard run; allow departure during saving, do not claim canceled write was undone. Screen copy makes uncertainty clear.
- [ ] Mount real ReviewPage under Quasar layout and injected controller/services in Vitest. Test visible flow through summary, all four labels and exact payload via service/controller tests, failed write no advance, read retry, 1/10 vs short, toggle, accessibility and Home return. Retain Learn/Mystery Messenger and existing routes/layout tests.
- [ ] Run focused mobile unit tests then full mobile unit, lint/typecheck/build with valid synthetic env.

## Task 4 — E2E acceptance (MCP, single platform)

Use MCP to drive one platform at final implementation SHA. Primary plan: local test browser at 390×844 against seeded local API/storage via test-only composition from Task 0; alternate authenticated iOS Simulator only if more practical. Do not add auth bypass to production bundle. Screenshots are evidence, not golden files or committed artifacts. No native/physical-device or human acceptance.

| Case | Action and expected observation |
| --- | --- |
| Entry / initial data | Seed ten or more due items with known progress; Home count matches actual stats. Tap Start Review; Review landing also reachable by tab. Start and confirm GET limit=10; loading settles, ten distinct cards. |
| Review completion | Reveal before rating; toggle furigana on a card with reading; use all four ratings across ten cards. Observe ten successful POSTs with correct vocabulary IDs and values, no duplicate tap dispatch, question progress and summary exactly ten confirmed. Inspect actual stored counters/last_quality for each rated ID against seed; each acknowledged write increments total_reviews by one and server SM-2 fields update. Verify unrelated account untouched. |
| Home / refresh | Return via Home action; observe fresh GET stats and displayed server due_today, not an assumed subtraction of ten. New session fetches fresh list rather than previous deck. |
| Short / empty / null data | Seed 1–9 cards; finish with actual length. Seed zero due and verify caught-up view; return null-only vocabulary with positive total and verify no reviewable words message. |
| Read failure | Force a read failure (network or injected test error), observe visible Retry and no writes, recover to a fresh loaded deck. |
| Ambiguous write | Test-only failure injection drops a POST response after real write or simulates timeout. UI stops with uncertainty and previous confirmed count, no next card/no retry; inspect actual store to distinguish committed/uncommitted case. Reconnect and fresh GET without automatic replay. Do not claim exactly-once across new runs; no explicit retry of the old rating. |
| Isolation / exit | In test fixture, leave during delayed request and switch synthetic account, ensure old deck/summary cannot reappear and no old-key update of new owner's Home. Unit coverage supplies deterministic late-resolution checks. |
| Visual | MCP screenshots at 390×844 and one narrower view: Home entry, Review start/load, empty/error, Japanese prompt with furigana, revealed answer and ratings, saving/uncertain status, summary. Inspect long text wrapping, no horizontal overflow/clipping under nav, visible reachable 44px actions, consistent Quasar theme. No ticket mockup; existing Home/shell and web behavior are reference. |

- [ ] Record tested SHA, environment/evidence class (real authenticated test account vs synthetic test-only subject), seed counts, actual API/database observations and screenshot review. If only mocks used for UI, run actual Hono/DynamoDB end-to-end separately; clearly distinguish. If local DB/test account or MCP is unavailable, report incomplete acceptance; do not mark passed or substitute manual/human approval. Never commit credentials, raw tokens or screenshots.
- [ ] Run existing API SRS route tests and real backend E2E as above despite no production backend changes, plus targeted common/web tests.

## Task 5 — Final gates and self-review

- [ ] Root `bun install --frozen-lockfile`, `bun run lint`, `bun run typecheck`; `bun --filter @vela/common build`; relevant common, mobile, web and API unit suites (or root test:unit per package scripts). Build mobile via `bun run build:mobile` using CI-style env; build web because shared exports/ratings changed. API compile via `bun --filter vela-api compile` and root CI build/unit/E2E gates. Do not trigger live deploy as part of planning/verification.
- [ ] Recheck Linear goal/acceptance and design scope; compare branch diff to main (no Pinia, extra API/CDK, native config, auth bypass, broad cache clear, client SM-2, background queue, new assets, or committed artifacts). Verify web rating behavior remains identical. Explicitly report any pre-existing test failure and any acceptance blocker.
- [ ] Update PR body with implementation summary, verification commands/results and MCP visual/persistence receipts; keep this same PR. Do not mark umbrella HPA-194 complete. Follow-up planning: server event idempotency + durable mobile outbox (parent offline exit), reverse/cram and optional JLPT/other Home metrics; audio after outstanding M1 adapter decision. Separate new art/SFX task if future design requires it.

## Acceptance checklist

- [ ] Home and Review tab reach usable online JP→EN flow; ten-card and short/empty behavior verified.
- [ ] Four rating values, reveal, furigana, progress and summary correct; confirmed ratings persisted through existing backend, Home stats refreshed.
- [ ] No duplicate dispatch or automatic ambiguous-write replay; account/route isolation tested; limitations clearly documented.
- [ ] MCP E2E on one platform plus real API/persistence evidence; narrow screenshot check passes. No human/native acceptance gate.
- [ ] Common/mobile/web/API regression, lint, typecheck, build/CI pass; no unnecessary infra, dependencies or assets.
