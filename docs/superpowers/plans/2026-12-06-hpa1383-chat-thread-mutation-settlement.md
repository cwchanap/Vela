# HPA-1383 — Implementation and acceptance plan

Date: 2026-12-06 (revised after PR #117 reviews)  
Issue: [HPA-1383](https://linear.app/cwchanap/issue/HPA-1383/chat-thread-renamedelete-mutations-can-hang-silently-when-offline-or)  
Design: [Fail-fast mutation defaults and chat thread settlement](../specs/2026-12-06-hpa1383-chat-thread-mutation-settlement-design.md)  
Base reviewed: `198953a34214c7827264b4ada136f5b3b6169e0a`.

Implement and accept on this same draft PR. No new implementation PR, backend or deployment work. HPA-1381 remains separate; local synthetic authentication avoids dependence on live BYOK cutover or provider credentials.

## 1. Red tests and existing test migration

Use `createQueryClient()` from @vela/common for the new regression tests, not a copy of production defaults. Where needed merge only test-specific gcTime/retryDelay into its options (retain actual mutation retry/networkMode); for deterministic tests use retryDelay:0, mock the service rejection explicitly, and reset focus/online managers in teardown. Do not modify the global withQueryClient helper. Attach rejection observers immediately; bounded wait/race with timer cleanup, drain old paused work after restoring managers so a failing red test cannot leak. Distinguish mutation state from unrelated paused read queries.

- [x] `packages/common/src/config.test.ts`: change old retry:1 expectation to retry:false and assert networkMode:'always' for mutations; retain all query default assertions.
- [x] `apps/vela/src/composables/queries/useChatThreads.test.ts`: add four cases using the real client (PATCH title and DELETE × offline-at-start / hidden+offline mid-flight rejection). Seed cache online. Offline-at-start must reach the mocked service, which rejects with a known transport error, and settle before reconnect; a service invocation is expected, not zero calls. Mid-flight: start online, hold first service promise, hide and disconnect, reject, assert original error and no paused mutation before reconnect, refocus while still offline, then restore online. Both scenarios require exactly one service call and no automatic replay after restoration. Verify PATCH rollback and DELETE row retention using existing cache fixtures. No separate model-PATCH scenario: same hook, existing model rollback tests remain.
- [x] Adapt the existing "keeps a retried rename ahead of a later same-thread rename under the production retry count" test: retain an intentionally retry:1 custom client to prove the explicit PATCH override is necessary. First PATCH rejects once, releases slot, later issued PATCH sends in order and wins in server/cache. Observe first rejection eagerly and hold list refreshes so they cannot mask cache ordering. Remove the now-impossible "never transmits a retried rename whose session ended after the first attempt failed" scenario; retain the existing stale queued PATCH, field ownership, concurrency, success and session-generation tests. Preserve existing save regression; label custom retry:1 clients as deliberately adversarial, not production defaults. Add the variables-object reuse regression, the online-only ambient-client dispatch regression, and move the failed-rename cache assertion onto the non-zero-gc cache client.
- [x] `apps/vela/src/composables/queries/useChatThreads.auth.test.ts`: replace "rejects a retried delete once the session switches accounts" with a single-attempt failed DELETE using a real production client (do not reuse retryingClient for DELETE). After first authenticated fetch starts, switch auth session, reject with 'network failure', expect original error, exactly one fetch and no second auth lookup, account B cache untouched. Preserve identity-at-dispatch coverage with a focused deferred-auth DELETE case: auth resolves to B for expected A, reject account changed before any fetch, keep B cache unchanged. Keep the existing list read retry tests and PATCH identity test using their custom client. Include this file in targeted commands.
- [x] Existing `AIChatPage.test.ts`: update misleading comment labeling retry:1 as production in the save test (keep it as a deliberate override check). Add one new page test for DELETE (step 3). Existing rename/model failure and success coverage remains.

## 2. Small production diff

- [x] `packages/common/src/config.ts`: set mutation defaults to `networkMode: 'always'`, `retry: false`. Comment why interactive writes should settle on failure and must not replay automatically after lost responses. Leave all query options untouched.
- [x] `apps/vela/src/composables/queries/useChatThreads.ts`: explicitly pin `networkMode: 'always'` and retry:false on useUpdateThread, and `networkMode: 'always'` on useDeleteThread. Delete IssuedPatch.queued, unwrap initial slot acquisition, delete retry-only else-if re-entry, and key the bridge by TanStack's per-mutation callback context rather than the caller-owned variables object. Preserve predecessor await, stale-session check after await, stale placeholder, releaseSlot onSettled, field ownership, confirmed baselines and non-awaited invalidation. Fix obsolete retry and timeout comments (the 30 s fetch/JSON timeout starts after auth, so stuck auth/predecessors have no wall-clock bound). DELETE removes its row only on success but invalidates the initiating list on final settlement either way, reconciling a lost response after a committed tombstone; useSaveChatMessage otherwise unchanged.
- [x] No onlineManager dispatch guard, page changes, new retry or timeout mechanism. Service/auth failure must propagate normally. No auto-replay or treating 404 as success.
- [x] Recheck all shared-client consumers on implementation head (web chat/auth/progress/vocabulary/personal dictionaries, mobile and extension bootstraps). Confirm no intended offline outbox, mutation scope or automatic replay dependency; retain existing explicit service-level recovery, with the proven idempotent add-flashcard mutation keeping explicit retry:1. If a concrete regression is found, address minimally or report a blocker before changing unrelated feature behavior. Scope is shared config, chat queue cleanup and tests; no unrelated feature refactor.

## 3. One page regression

`apps/vela/src/pages/chat/AIChatPage.test.ts`: use the existing mounting/auth/seed/fetch mock and notifyCreateSpy, supplying createQueryClient with test-only query timing overrides if needed. Mirror the existing hidden/offline save regression, but confirm active-thread DELETE, hold the actual DELETE request, hide/disconnect, reject, refocus still offline.

- [x] Verify existing "Failed to delete conversation" notification, confirmation closes, loading/pending token released (reopen same thread), row and active transcript retained, mutation settles without pause. Restore connectivity and confirm no automatic retry. Existing normal delete and rename/model failure tests cover remaining UI behavior. Restore managers/deferreds and use bounded waits.

## 4. Browser regression and MCP acceptance

- [x] Run existing `chat-sidebar.spec.ts` through the existing mocked Playwright configuration (normal send/rename/reload/delete, saved-model switching and responsive overflow) and full mocked suite. No new scripted E2E flows, fixture framework or duplicate hidden-tab simulation: deterministic Vitest tests cover the actual focus gate.
- [x] Required MCP E2E: use the existing synthetic authenticated harness on one web browser/platform. Seed a conversation, exercise normal rename, fail one DELETE by aborting/rejecting the actual DELETE request (method-specific existing mock or browser offline with actual network failure; interception alone may still fulfill while offline). Observe failure toast, dialog closed, row/transcript retained and controls usable; restore network, verify no replay, explicitly confirm delete and verify removal. No new production test hooks or live credentials. Reuse existing locators. Do not attempt to reproduce focusManager timing in browser; unit/page tests own that.
- [x] MCP screenshot visual check on the same desktop viewport (e.g. 1280x800): inspect chat and failure/recovered state against existing UI layout, with visible notification and no stuck dialog, clipping, overflow or lost transcript. No UI mockup, no CSS/markup change, no separate before/after or narrow screenshot matrix. Existing responsive E2E covers narrow viewport. Save minimal screenshot evidence as PR/CI artifact, not source files. If MCP cannot use the existing harness or inspect the UI, report the blocker rather than add new infrastructure or waive acceptance. No native or human acceptance.

## 5. Validation and finish

Use locked dependencies and existing CI. On a fresh checkout, create the synthetic production env files written by `.github/workflows/build-lint.yml` before `bun run build`; the mobile production validator requires `VITE_MOBILE_API_URL` and the Cognito values, and validation stays enabled. The mocked Playwright suite requires the Chromium binary; CI installs it with `(cd apps/vela && bunx playwright install --with-deps chromium)` in `.github/workflows/e2e.yml`.

```sh
bun install --frozen-lockfile
(cd packages/common && bunx vitest run src/config.test.ts)
(cd apps/vela && bunx vitest run src/composables/queries/useChatThreads.test.ts src/composables/queries/useChatThreads.auth.test.ts src/pages/chat/AIChatPage.test.ts)
(cd apps/vela && bunx vitest run src/composables/queries/useAuthQueries.test.ts src/composables/queries/useProgressQueries.test.ts src/composables/queries/useVocabularyQueries.test.ts src/composables/queries/useMyDictionariesQueries.test.ts src/pages/dictionary/MyDictionariesPage.test.ts)
bun run test:unit
bun run lint
bun run build
(cd apps/vela && bun run test:e2e:mocked)
```

- [x] Check root typecheck and all existing CI gates on final head. Common policy change affects all shared-client consumers; run full workspace tests/build including mobile/extension through existing CI, no separate native E2E. No backend change, no new backend acceptance.
- [x] Confirm no API/infra/markup change; only the shared mutation policy, queue simplification and required regression tests. Record concise final SHA, validation results, MCP screenshot/behavior and any blocker in PR. Keep Linear open until acceptance passes, same PR.

## Validation record

- Targeted common/chat/auth/vocabulary suites: 74 tests passed; AIChatPage plus personal-dictionary regression suites: 244 tests passed.
- Full workspace unit tests: 2552 web tests passed; all 7 turbo unit tasks passed.
- `bun run lint`: all 5 lint tasks passed. Root `bun run typecheck` and direct app `vue-tsc --noEmit`: passed.
- `bun run build`: all 6 turbo build tasks passed.
- Mocked-browser evidence from `.artifacts/pw-mocked-mxcmsg96-1627956/results.json`: 61 expected, 0 unexpected, 0 flaky. MCP evidence in `.artifacts/hpa1383-mcp/` shows the failed-delete toast with retained row/transcript and the recovered successful delete with no stuck dialog or layout regression.
- Final-head mocked E2E rerun `.artifacts/pw-mocked-mxcwamvh-1873723/results.json`: 61 passed, 0 unexpected, 0 flaky. The run used the already installed Chromium headless-shell r1248 because the exact r1255 download was unavailable in the shared cache; no config change was committed.

## Acceptance summary

| Scenario                                           | Required result                                                                               |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Offline-start PATCH/DELETE with rejected transport | One attempt, original failure, no pause or replay on reconnect                                |
| Hidden/offline first-attempt rejection             | Settles before reconnect, existing rollback or retained row                                   |
| Queued PATCH after failed predecessor              | Explicit retry:false defeats custom retry-enabled client; no self-deadlock, later intent wins |
| Authentication changes                             | No retry into another account; original expected-user dispatch fence preserved                |
| DELETE UI failure and recovery                     | Existing error notification; pending marker/dialog clear; explicit new intent succeeds        |
| Shared defaults                                    | Writes fail fast; read retry/refetch policy unchanged; other consumers pass regression suites |
| E2E / visual                                       | Existing mocked suite plus one MCP web smoke and screenshot check; no native/human gate       |

Limits: underlying auth/transport and predecessor must settle; no universal wall-clock guarantee. Lost response can leave server outcome unknown; DELETE settlement invalidation reconciles it when reachable, without exactly-once semantics. No generalized offline or idempotency work beyond the proven flashcard retry.
