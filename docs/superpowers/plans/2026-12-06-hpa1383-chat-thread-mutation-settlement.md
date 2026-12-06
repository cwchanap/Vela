# HPA-1383 — Implementation and acceptance plan

Date: 2026-12-06  
Issue: [HPA-1383](https://linear.app/cwchanap/issue/HPA-1383/chat-thread-renamedelete-mutations-can-hang-silently-when-offline-or)  
Design: [Fail-fast chat thread mutations](../specs/2026-12-06-hpa1383-chat-thread-mutation-settlement-design.md)  
Base reviewed: `198953a34214c7827264b4ada136f5b3b6169e0a`.

Deliver all changes on this draft PR (no separate implementation PR). This document is the implementation checklist, not evidence that work already passed. HPA-1381 has its own draft #116; HPA-1323's code is on main, but its operational cutover acceptance is separate. This work can use synthetic authenticated local web tests without AWS/provider credentials or deployment.

## 1. Red tests at the composable seam

Files: `apps/vela/src/composables/queries/useChatThreads.test.ts`, existing `withQueryClient` helper. Reuse deferred promises, `retryClient()` (retry: 1, retryDelay: 0), focusManager/onlineManager, cache fixtures and query cache state. Do not use the ordinary retry:false test client to demonstrate the defect. Ensure every pending promise has a rejection observer immediately; use a bounded wait/race with cleanup and restore online/focus state in finally/afterEach. If the old behavior pauses, explicitly restore managers and drain pending work during teardown so a red test cannot leak to another test.

- [ ] For each of PATCH (title and model cases) and DELETE: sign in and seed the list online, then set offline before calling mutateAsync. Assert settlement with error while still offline, no service invocation for the explicit offline guard, no paused mutation in the cache, correct title/model rollback or retained delete row, and no call on reconnect. Use fresh mutation variables and client per case.
- [ ] For PATCH and DELETE separately: start online, hold first service call on a deferred promise; hide via focusManager.setFocused(false), set offline, then reject first attempt. Verify original error and state error/isPaused false before reconnect (bounded wait, e.g. 1–3 s), restore focus while still offline and assert no replay; restore online and assert call count is exactly one. For PATCH verify field-scoped rollback and unrelated row/model evidence preservation; for DELETE verify no success cache removal.
- [ ] Verify online-but-hidden rejection also settles once. Verify ordinary online rejection attempts exactly once despite client retry:1. Existing online success tests continue to assert cache writes and non-awaited invalidation.
- [ ] Adapt the existing patch-order tests titled "keeps a retried rename ahead of a later same-thread rename under the production retry count" and "never transmits a retried rename whose session ended after the first attempt failed": the old automatic retry is intentionally removed. Replace with production-default cases proving a failed predecessor releases its slot, later explicitly issued PATCH transmits in order and wins both server/cache (hold refresh GETs so they cannot mask a rollback bug); an old-session in-flight rejection cannot retransmit or publish stale cache/notify; an old queued PATCH is never sent after session change. Retain the other concurrency, field ownership, timestamp, and generation tests.
- [ ] Keep existing save regression and successful rename/delete tests. Check no default-config tests are weakened or changed to make regressions pass.

## 2. Minimal production change

File: `apps/vela/src/composables/queries/useChatThreads.ts`.

- [ ] Add explicit `networkMode: 'always'` and `retry: false` to both useUpdateThread and useDeleteThread. Brief comments reference focus gate and why replay of title/model/delete is undesirable. Use onlineManager.isOnline() for a fail-fast dispatch guard, with ordinary Error and the existing caller notifications. For PATCH, guard after acquiring/awaiting its existing predecessor and checking stale-session fence. For DELETE, guard immediately before calling deleteChatThread. Do not change save or shared defaults.
- [ ] Remove only retry-specific issued.queued / re-entry logic if redundant; preserve per-thread/session slot acquisition, predecessor await, stale placeholder on a queued ended session, releaseSlot onSettled, cache settlement ordering and field ownership. Update obsolete retry and HTTP-timeout comments to reflect single attempt and current 30-second HTTP fetch timeout (not an auth timeout). Never await invalidation. Avoid broad composable refactors.
- [ ] Leave page markup and success/failure handlers unchanged if tests establish they work. Only fix a proven missing existing cleanup/error behavior within this scope if needed; retain dialog token/pending-delete guards and session-generation fences. No new API contracts or styles.

## 3. Page-level integration tests

File: `apps/vela/src/pages/chat/AIChatPage.test.ts`. Reuse real VueQueryPlugin, existing auth setup, seeded threadRows, fetch mock, notifyCreateSpy, deferred gates and test IDs. Override client mutations retry to 1/retryDelay 0 in the relevant tests (mirror save's production-default regression test). Intercept the actual first PATCH/DELETE; fail with a rejected promise, not just an immediately resolved HTTP error. Ensure managers and deferreds are cleaned up.

- [ ] Rename: enter a new title, observe optimistic text, hide/disconnect while request pending, reject; refocus still offline, assert original title, exactly one negative "Failed to rename conversation" notification, no paused mutation and ability to open the row menu/edit again. Test already-offline submit too (zero mutation requests). After reconnect no replay, explicit rename succeeds.
- [ ] Delete active and/or non-active saved thread: click confirm, observe pending state; hide/disconnect and reject; refocus still offline; assert exactly one negative "Failed to delete conversation", confirmation closed/loading released, pending marker cleared (can reopen/reselect same row), existing row and active transcript retained. Also test already-offline confirm, no request. Reconnect, no replay, explicitly confirm again and verify existing success semantics. No stale-operation notifications after logout/switch.
- [ ] Saved-model PATCH: select valid alternate configured pair on saved thread, force same failed-hidden-offline interleaving; verify "Failed to change model", prior active model and cache evidence retained, modelPatchPending false, composer/controls usable, no second attempt. Online success remains covered.
- [ ] Assert network attempt counts after focus and online restoration; do not depend solely on arbitrary sleeps. Use bounded waits and clear timers; assert no query-cache mutation with state.isPaused.

## 4. Browser E2E and MCP visual acceptance

File: `apps/vela/e2e/chat-sidebar.spec.ts`, reuse syntheticAuth, MockApi.seedThread/seedMessage/seedLlmCredentials and existing test IDs. Existing `playwright.mocked.config.ts` includes chat-sidebar and loopback guard. No live provider call. Use method-specific, exact thread-route interception with a one-shot abort (or hold then abort) and let other methods/requests fall through to the existing mock. Do not rely only on navigator.onLine if Playwright routing still fulfills requests offline. Restore context online and remove temporary routes in finally; no persistent global test hooks.

- [ ] Seed a saved conversation, open /chat and verify baseline. Offline rename attempt: toggle browser context offline after load, submit, observe failure toast + original title; restore online and verify no silent replay; rename explicitly, verify persisted title after reload. For a separate already-started case, hold PATCH until dispatch observed then set offline, abort, and verify failure + rollback before reconnect; record actual attempt count. Unit/page tests deterministically simulate hidden focusManager state; do not rely on headless tab focus behavior for the browser gate.
- [ ] Offline DELETE confirmation and in-flight abort: verify toast, closed dialog, retained thread/transcript and usable menu; reconnect with no automatic replay, explicit confirmation succeeds, removed row remains removed after reload. Assert no unintended requests using route counters and mock state. Run existing normal send/rename/reload/delete and saved-model switching regression flows.
- [ ] Use MCP browser to run the user journeys on the local web app using the existing synthetic authenticated harness. If MCP attaches to a separate browser, start the existing harness with synthetic session and route fixtures there (do not add production dev backdoors); use the browser's real offline control or deterministic route abort for errors. Capture evidence before fix from main with equivalent seeded state and after fix from PR head: desktop (1280x800) and narrow web (375x667), sidebar, rename UI, delete confirmation, error notification/cleared pending state, normal recovered layout. Compare against baseline; no Linear UI mockup attached. Check no clipping, horizontal overflow, dialog stuck open, disabled composer from failed model PATCH, or lost transcript. Error-state toast is expected to be the only visual difference from normal baseline. Capture transient toast promptly, not after long background suspension. Do not commit screenshots/traces or secrets; attach safe evidence to PR or CI artifact.
- [ ] A single browser/web platform is sufficient; desktop + narrow viewport are responsive checks, not separate native platforms. No iOS/device/manual approval gate. If MCP cannot run the interaction or inspect screenshots, report as blocked, keep acceptance unchecked and do not mark issue Done.

## 5. Validation and finish

From repository root with locked deps:

```sh
bun install --frozen-lockfile
cd apps/vela
bun run test:unit -- src/composables/queries/useChatThreads.test.ts src/pages/chat/AIChatPage.test.ts
bun run test:unit
bun run lint
bun run build
bun run test:e2e:mocked -- chat-sidebar.spec.ts
bun run test:e2e:mocked
```

- [ ] Verify CLI forwarding at implementation time (use `bunx vitest run <files>` / `bunx playwright test --config playwright.mocked.config.ts chat-sidebar.spec.ts` if the script does not forward filters). Run root lint/build/typecheck/test:unit as required by existing CI and ensure fresh CI at final head.
- [ ] Confirm only web chat code/test/docs changed; shared defaults, backend and native unaffected. No new backend E2E needed; existing backend suite must remain green in normal CI. Do not deploy to production just for this client-only regression.
- [ ] Record final SHA, exact commands, pass/fail counts, MCP screenshots/observations, request counts for offline and in-flight failure and no replay, and any unverified gates. Complete in this same PR. Keep Linear open until automated and MCP evidence passes.

## Acceptance matrix

| Scenario | Required observable result |
| --- | --- |
| Offline before PATCH/DELETE dispatch | Error, no HTTP mutation, no pause, no reconnect replay |
| Online first attempt fails hidden + offline | Exactly one service attempt; original error and UI notification; settle before reconnect, no pause on refocus |
| Failed PATCH title/model | Rollback only owned fields; previous model/cache evidence preserved; subsequent same-thread request releases and completes |
| Failed DELETE | Row and transcript retained, pending marker/dialog cleaned; explicit retry works after reconnect |
| Successful operations | Same existing persisted rename/model/delete behavior and user/session guards |
| Visual / responsive | MCP screenshot comparison to main; same layout, visible failure feedback and no stuck controls at both sizes |

Known limits: browser suspension, a never-settling auth SDK promise, or an ambiguous server commit are not solved by disabling TanStack retries. No promise of a universal wall-clock deadline or exactly-once mutation. Existing HTTP timeout handles fetch stalls after auth; reload after a lost response to reconcile. These are deliberate scope limits for this hobby project.
