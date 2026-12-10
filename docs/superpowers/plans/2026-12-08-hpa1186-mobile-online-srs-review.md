# HPA-1186 — Mobile online due-card SRS review implementation plan

Status: proposed; revised following [design review](https://github.com/cwchanap/Vela/pull/124#pullrequestreview-6253616889) and [re-review](https://github.com/cwchanap/Vela/pull/124#pullrequestreview-6253828976). No implementation or acceptance performed.
Linear: [HPA-1186](https://linear.app/cwchanap/issue/HPA-1186/mobile-mvpm2-deliver-the-online-due-card-srs-review-flow).
Design: [Mobile online due-card SRS review](../specs/2026-12-08-hpa1186-mobile-online-srs-review-design.md).

**Goal:** one online JP→EN review flow of up to ten due vocabulary cards, using the existing server SRS and confirming each write before advancing. Home refetches stats on remount.

**Delivery:** all tasks below are checkpoints in this single PR. No new API route, database resource, shared engine, dependency, native integration or asset. Do not claim offline M2 completion.

## Task 0 — Baseline

- [ ] Sync latest main and recheck Linear/design, existing Review stub, Home remount/refetch behavior, auth service and SRS route response. Frozen Bun install; use repository Node pin and existing CI-style synthetic env for mobile builds. Check baseline targeted tests.
- [ ] Confirm availability of MCP browser, dedicated Cognito test account and local real-API environment for Task 4. Use existing E2E credentials/config and only disposable test-account rows; never the owner's learning data. Missing credentials or backend access is an acceptance blocker, not justification to build a replacement harness. Do not alter production auth or CDK.

## Task 1 — Narrow shared contract and service

Modify:

- `packages/common/src/contracts/srs.ts`, `packages/common/src/contracts/srs.test.ts`, `packages/common/src/index.ts`, `packages/common/package.json` (SRS subpath export)
- `apps/vela-api/tsconfig.json` (SRS source alias)
- `apps/vela/src/stores/flashcards.ts` and existing web regression tests as needed
- `apps/vela-mobile/src/services/mobile-srs.ts`, `mobile-srs.test.ts` and typed service doubles (search usages, including mobile-services and useDueReviewCount tests)
- `apps/vela-api/test/routes/srs.test.ts` (test-only, no production handler changes)

- [ ] Write parser tests: items array, usable vocabulary id/japanese_word/english_translation, optional hiragana absent/null/empty/whitespace-only (normalize to undefined), nonblank padded reading (trim), non-string non-null readings (reject numbers/objects/booleans), short/empty/null-only arrays, invalid envelope, malformed item wrappers, and malformed nonnull vocabulary shapes. Ignore unused total/progress; skip explicit null vocabulary and skip a row with malformed vocabulary fields only while usable siblings remain, rethrowing the first row error when no usable vocabulary row remains. No extra ownership checks/dedup/cap. Reuse `createContractReaders` from `contracts/parsers.ts` for new due-card record/string checks; leave the existing stats parser and its error format untouched.
- [ ] Add shared SRS_QUALITY_RATINGS (1/3/4/5), SrsQualityRating, SrsReviewCard and parseSrsDueCards; export via index for clients. Add `"./contracts/srs": { "types": "./dist/contracts/srs.d.ts", "import": "./dist/contracts/srs.js" }` to common package exports, and `"@vela/common/contracts/srs": ["../../packages/common/src/contracts/srs.ts"]` to the API tsconfig paths, following existing LLM/TTS entries. API tests consume the pure subpath, not the root Vue/query-client barrel. Web flashcards store imports/re-exports the existing rating names/types with unchanged behavior.
- [ ] Extend MobileSrsService: getDueCards(options?) calls getJson('srs/due?limit=10', options), parses consumed fields and maps parser errors to invalid_response; recordReview({vocabularyId, quality}, options?) calls postJson('srs/review', {vocabulary_id, quality}, options), returns void on successful resolution. No ack parser: response body ignored after existing transport successfully JSON-decodes it. Any rejected postJson, including body decode failure on a 2xx, is a write failure. No changes to MobileApiClient, timeout, auth refresh or retry behavior. Use `MobileApiRequestOptions` for all three service methods, including getStats; forward signal/timeoutMs unchanged. Test exact path/body, option forwarding, parser errors, successful resolution and rejection; preserve getStats response/parser.
- [ ] Pin boundary in API route tests: import `parseSrsDueCards` from `@vela/common/contracts/srs`; use production-shaped vocabulary fixture (japanese_word, english_translation, optional hiragana, not the old word-only fixture). Assert parseSrsDueCards(await response.json()) returns the expected deck from actual GET handler; cover empty/null path. For POST assert HTTP 200 and parseable JSON after mocked update succeeds and existing quality payload reaches update; preserve existing failure tests. No new ack parser solely for tests, no real DB fixture added to CI.
- [ ] Run `bun --filter @vela/common test:unit`, `bun --filter @vela/common build`, targeted mobile service and web flashcard store Vitest tests, API SRS route tests (Bun).

## Task 2 — Pure model and thin page-owned composable

Create:

- `apps/vela-mobile/src/features/review/model.ts` and `model.test.ts`
- `apps/vela-mobile/src/features/review/useOnlineSrsReview.ts` and `useOnlineSrsReview.test.ts`

- [ ] Model tests first: pure immutable ReviewRun, question→revealed→saving→question/summary, stopped on failure, all four values, counts and progress for one/short/ten cards. beginRating is a no-op before reveal or while saving; duplicate confirm is a no-op outside saving. Summary contains confirmed total plus four counts only.
- [ ] Implement pure transitions (reveal, beginRating, confirmRating, stopRun, selectSummary or equivalent). Capture pending card and quality in saving state; derive counts from confirmed ratings. No Vue/IO, extra shared abstraction or client SM-2.
- [ ] Composable owns loading/empty/read-error plus model ref, `showFurigana = ref(true)` (outside ReviewRun), one generation token, AbortController and existing selectMobileFeatureSessionStatus watcher (`flush: 'sync'`, as in Mystery Messenger). Load fresh GET on mount/first usable session, not on every refresh. Retry read and Review again issue fresh GET; preserve showFurigana across both while mounted. Reset preference on remount; test this in controller/page, not model. No second entry action or deck cache. Guard new actions when not usable; initial recovery waits for usable session. Same-user transient recovery retains run and in-flight request while mounted (including middleware 401 refresh/retry); disables new actions. Auth gate remount starts fresh.
- [ ] Assign beginRating transition synchronously before any await, then await existing recordReview; check generation/owner before applying success/failure. Every rejection stops the run with one uncertainty message; no automatic retry, Retry-rating, preflight error classification or optimistic rating. Preserve existing coordinator refresh retry on middleware 401 only. Read errors can retry GET; no raw serverBody in UI.
- [ ] Test exact one dispatch on rapid taps and one advance, all write errors including ambiguous network/timeout/JSON decode, late read/write result after exit, sign-out, same-subject reauth, A→B and transient recovery. Retire generation/abort on unmount or terminal identity transition, including sign-out before async watcher flush; old responses cannot reappear or mutate successor state. Abort is not rollback. Cover safe explicit fresh GET after stopped state, no automatic replay of old POST. Do not claim exactly-once across sessions.
- [ ] No stats invalidation or QueryClient dependency: plain router-view unmounts Home; existing useDueReviewCount refetches on mount/focus. No arithmetic cache updates. Verify remount behavior through UI acceptance rather than introducing invalidation tests.
- [ ] Run model and controller tests before UI.

## Task 3 — Mobile Review page and Home entry

Modify:

- `apps/vela-mobile/src/pages/HomePage.vue`, `HomePage.test.ts`
- `apps/vela-mobile/src/pages/ReviewPage.vue`; add `ReviewPage.test.ts`
- `apps/vela-mobile/src/pages/StubPages.test.ts` (remove Review placeholder assertions only)

- [ ] Home positive-count primary Start Review uses useRouter + pushMobileRoute(router, '/review') and existing navigation failure pattern. Update Home test mount with memory router and old negative Start Review assertion; check positive navigation and unchanged zero/loading/cached-error/retry states.
- [ ] Replace Review stub at existing authenticated route. GET automatically when mounted with usable session; no landing/second confirm. Render loading, one empty (including all-null deck), read error/retry, question, revealed, saving, stopped and summary. Actual deck length; ruby/rt when reading present and toggle on; answer absent before reveal. Responsive 2×2 rating buttons, reuse `.mobile-touch-target` from `src/css/app.scss` for 44px minimum width and height, clear role/status/alert, long text wrap and bottom-nav clearance.
- [ ] End session / Back to Home via existing navigation; Review again loads fresh. Tab/back/unmount discards run; pending write might still commit. No navigation guard or native changes. Keep confirmed counts only, no correctness metric.
- [ ] Mount real page under Quasar with injected service/auth in Vitest: auto-load, reveal→rate→summary, short/empty, error and read retry, disabled saving and stopped copy, toggle retained across Review again and reset on remount, and return action. Model/controller tests cover fault/identity/double-tap detail; no duplicated full matrices. Keep other stub and shell/route/Mystery Messenger tests.
- [ ] Run full mobile unit, lint/typecheck/build with existing CI-style environment.

## Task 4 — MCP E2E and visual acceptance (one mobile-web browser)

Use **MCP-controlled mobile web browser** (390×844 and one narrower viewport), against the real local Vela API and existing dedicated Cognito E2E account. No native/device/human gate or new mobile E2E framework.

### Minimal real-account setup

- [ ] Start the real local API as the existing web Playwright setup does (`apps/vela/playwright.config.ts`): configure `COGNITO_CLIENT_ID` with `VITE_COGNITO_TEST_CLIENT_ID`, real pool/region, and authorized test-data backend. Existing `apps/vela/e2e/fixtures/auth.ts` uses AdminInitiateAuth and the dedicated test credentials; reuse that token-acquisition procedure. Production API does not necessarily accept that test-client token; use the existing local API override, not a production auth change. Verify an authenticated GET stats succeeds for the dedicated subject before testing UI.
- [ ] Native-only mobile sign-in cannot run in browser, and Amplify localStorage injection does not establish MobileAuthCoordinator state. For this smoke only, use a temporary local test-only boot composition in the Quasar dev session: reuse actual app, router/layout/pages, Vue Query and `provideMobileServices`; inject the existing MobileAuthCoordinator interface with a usable state for the real token subject and requestAuthenticatedApi forwarding the full request init/signal to `http://localhost:9005/api/` with the valid ID token. Run the mobile dev server at `http://localhost:9100` and call the local API directly using the existing dev CORS allowlist in `apps/vela-api/src/env.ts` (verify no env override excludes that origin). Resolve the relative path against the API base; use `new Headers(request.init?.headers)` and set Authorization on that copy, then spread the original init and supply merged headers, preserving method, body, JSON Content-Type and AbortSignal. No dev proxy. No synthetic token/subject, fake server responses, alternate feature UI, persistent token storage, product auth flag or committed test framework. The existing local API actually verifies the JWT. This is feature E2E, not verification of native OAuth/refresh; those remain unit/foundation coverage. Keep token in memory, do not log/commit it, remove the temporary composition after evidence. If prerequisites cannot be met, report blocked rather than adding a different harness.
- [ ] Prepare a disposable test account with 13 usable due vocabulary items (or seed only missing due progress via existing DB helpers/config, scoped to that account; verify target first, do not mutate any real learner). Record baseline GET stats due_today and total_reviews. Use real catalog IDs/normal progress rows. No separate DynamoDB Local stack, fake subject, second account or per-ID audit. If existing unrelated test rows interfere, use isolated test data and confirm counts before starting; restore/remove only explicitly seeded test rows afterward.

| Case                 | Action and expected observation                                                                                                                                                                                                                                                                                                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ten-card happy path  | From positive Home count tap Start Review; auto-load with GET limit=10. Reveal and toggle furigana, exercise all four ratings, see successful real POSTs and correct summary of ten confirmed ratings. Return Home, observe a new GET stats and rendered server result.                                                                                                                       |
| Short run            | Enter via Review tab; fresh due GET returns remaining short deck (e.g. three cards from thirteen seeded). Complete with correct summary and return Home.                                                                                                                                                                                                                                      |
| Empty                | After server due list settles, enter again and observe normal empty state; no rating POST. No fixed sleep assumption: bounded reread after eventual consistency, report failure if not settled.                                                                                                                                                                                               |
| Persistence evidence | Verify server GET stats after successful writes: total_reviews increases by the number of confirmed ratings on this isolated account and due count reflects settled server data. Match displayed Home count to response; no per-ID counter inspection or re-testing SM-2 algorithm. Capture sanitized status/count evidence, never bearer values.                                             |
| Visual               | Inspect MCP screenshots at 390×844 and a narrower width for Home entry, question with furigana, reveal/ratings, summary and empty state; verify readable text, touch target sizes, wrapping, no clipping/overflow or footer overlap, consistent shell. Loading/error/saving/stopped UI is covered in page/controller tests, not artificial live failure injection. No ticket mockup attached. |

- [ ] Record tested SHA, environment/actual API authentication evidence, counts and screenshot assessment in PR. No post-commit failure injection, cross-account simulation or new synthetic harness; ambiguous failures, account switch, double tap and late resolution are deterministic unit cases (Task 2/3).
- [ ] Clean up temporary smoke composition and test data added for this run; keep screenshots/logs under ignored artifacts or temporary storage. No credentials committed. If MCP/account/API access blocked, do not mark E2E or visual acceptance passed or substitute mocks/manual approval.

## Task 5 — Final gates and self-review

- [ ] Run root frozen install, lint, typecheck; common build + unit, mobile unit + build (`bun run build:mobile` with valid env), web unit/build (shared constants), API compile/unit including route contract tests; verify the SRS subpath resolves through the same common export/API source-alias convention as LLM/TTS. Existing CI gates pass.
- [ ] Recheck current Linear scope and design, diff vs main: no production API/CDK/native/auth changes, Pinia/engine, cached deck, QueryClient invalidation, background retry, unrelated UI or new assets. No committed temporary harness/artifacts. Record pre-existing failures separately and actual test evidence.
- [ ] Keep design, implementation and acceptance on this PR; do not close HPA-194. Later slices: server event idempotency and durable outbox, reverse/cram, JLPT and Home metrics; pronunciation after pending M1 audio decision. Separate art/SFX ticket if later needed.

## Acceptance checklist

- [ ] Home and Review tab immediately load usable JP→EN flow; ten-card, short and empty sessions complete as appropriate.
- [ ] Four ratings, reveal, furigana (blank readings omitted; toggle survives a fresh deck while mounted), progress and confirmed-only summary correct. Real API writes acknowledged and Home mount refetch reflects server stats.
- [ ] Pure-model and controller tests prove no duplicate dispatch/ambiguous replay, late completion and route/account isolation; no claim of offline or exactly-once behavior.
- [ ] Existing API handler response compatibility pinned in CI; common/mobile/web/API regression, lint, typecheck and builds pass.
- [ ] MCP mobile-web E2E on real test account/API plus narrow screenshot inspection pass; no native/human gate or synthetic backend.
