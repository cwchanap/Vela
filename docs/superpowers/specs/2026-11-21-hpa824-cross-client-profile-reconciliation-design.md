# HPA-824 — Cross-client preference reconciliation (design)

**Originally written:** 2026-11-21; **revised against main:** 2026-12-03  
**Linear:** https://linear.app/cwchanap/issue/HPA-824  
**Reviewed main:** [a9380b78](https://github.com/cwchanap/Vela/commit/a9380b78fe7284938685a6eb27a0b0f0ae6dc98e) (includes merged BYOK PRs #107, #108, #106).  
**Delivery:** PR #103 is the only PR for HPA-824; design, implementation, tests and review changes stay together. Sync the branch with current main before implementation.

## Decision after reviewing current main

HPA-824 remains valid, but **only for non-secret profile preferences**. HPA-1323 moved credential storage out of profile preferences. Its code is already merged; its Linear operational cutover/acceptance is still In Progress. HPA-824 does not depend on real provider keys, production cleanup, or live cutover acceptance.

- `apps/vela-api/src/dynamodb.ts` still uses `preferences_version` UUID CAS and strongly consistent profile GET. `apps/vela-api/src/routes/profiles.ts` still returns 409 on failed CAS and 428 for missing expected version.
- `packages/common/src/contracts/llm.ts` now defines `LlmPreferences` with **only** `thinking` and `defaultModel`. Credentials have separate server APIs, status metadata and revocation-generation fences. Never add `llm.keys`, read saved keys, or compare/replay credential operations in the profile store.
- `apps/vela/src/stores/llmSettings.ts` now has `saveThinking(provider, patch)` and `saveDefault(pair)`. `LlmProviderCard.vue` tracks `editedEffortModels`, submits only touched thinking rows and keeps failed drafts; its independent key Save/Remove actions are out of scope.
- `apps/vela/src/stores/auth.ts` still blindly retries the preference updater once after a 409 and filters loaded profiles by `updated_at`/fingerprint, so the original ordering and overlap risks remain. Its BYOK-era `preferencesOmitted` recovery path deliberately blocks preference writes and bypasses fresh cache until a complete server read succeeds.
- `apps/vela/e2e/llm-settings.spec.ts` already tests disjoint thinking changes across two tabs (the original provider-key concurrency test was replaced), clearing an override, and unsafe 409 refetches. Reuse those tests. No second BYOK suite.

## Remaining problem

1. A stale tab editing a non-secret preference receives a 409, but automatic replay can overwrite another tab's change to the same field.
2. A strongly consistent newer preference snapshot can legitimately remove a previously acknowledged thinking override (Default) with an equal or earlier wall-clock `updated_at`. An opaque UUID does not tell us its chronological order; the current timestamp gate can discard it.
3. A locally cached profile that covers an acknowledgment fingerprint can still lag unrelated preferences. Cached data is not proof of an authoritative read.

## Small conflict policy

Preserve the existing preference mutation queue and one CAS retry for genuinely disjoint edits. After 409, refresh directly from the API, update the local store/cache from an accepted authoritative snapshot, and:

- If the same preference leaf moved remotely from the original baseline to a value different from the originally submitted value, **do not retry**. Return false with the existing conflict notification ("Settings changed elsewhere. Please try saving again."). Keep the dirty draft for an explicit subsequent Save against the refreshed baseline.
- If changes are disjoint, evaluate the existing functional updater once against the fresh snapshot and retry with its version. If the remote value already equals the submitted value, do not treat it as an overwrite conflict.
- Treat ordinary preference fields and `llm.thinking[modelId]` as individual leaves, including deletion; treat `llm.defaultModel` (provider + model) as atomic. Use existing value equality/fingerprint helpers. Do not infer intent from the full PUT payload.
- Freeze the first attempt's changed paths and desired values. Before replay, ensure the re-evaluated update does not touch additional paths or replace any requested value with a different one. For example, an explicit Default on an initially absent override must not delete an override added remotely after the first attempt; a snapshot-style object patch must not reintroduce stale siblings. If not demonstrably safe, return the same conflict rather than implementing a generalized merge engine. A fully satisfied/no-op preference-only retry need not issue a second PUT; preserve other explicitly requested profile fields if present, and do not silently report success for a discarded change.
- Keep the existing complete-snapshot check on initial and retry LLM replacements, including the current `preferencesOmitted` guard. A second 409 stops, with no loop. Preserve account/session guards and do not send a write for a different session.

This is a **409 reconciliation policy**, not a general detection of editing an old form whose underlying store already refreshed before its first PUT. A user's later explicit Save against an accepted current snapshot may overwrite a setting. No background cross-tab synchronization, per-leaf revision protocol, or credential conflict redesign.

## Authoritative profile reads

Keep profile API, database version generation, and read/write contracts unchanged. Implement the smallest store-local reconciliation adjustment:

1. Use direct network GET for reconciliation after a tracked local acknowledgment or conflict, and for omitted-preference recovery. Ordinary initial loads may still use TanStack Query cache. Do not promote a rejected or incomplete recovery snapshot into fresh cache evidence.
2. Capture account/session and acknowledgment identity/epoch when the network read starts. Reject completions from a different session, or reads started before a later accepted local acknowledgment. Protect against overlapping refresh completions (e.g. serialize/coalesce reconciliation GETs, or ignore an earlier-started completion once a later read has been accepted and refresh again if ambiguous); no unbounded retry or polling. The 409 refresh must not bypass the same freshness/identity guard.
3. Reject known superseded `preferences_version` tokens. When an authoritative post-ack GET accepts a different token, record the replaced token as superseded; UUID inequality alone is not evidence of order. Accept the actual fresh snapshot, even if it removes a tracked thinking override or `updated_at` is equal/earlier. Do not graft old preference values or metadata onto it.
4. For a same-version complete snapshot, preserve existing acknowledged preference fingerprint guards; compare timestamps only where version ordering does not decide freshness (non-preference updates), rather than letting unrelated progress timestamps veto a new preference version. Avoid treating changed username/avatar/progress as a preference-version conflict.
5. Preserve BYOK omitted-preference recovery: a successful PUT can omit preferences if sanitization fails; `authService` exposes `preferencesOmitted`, and `lastAcknowledgedProfile.preferencesOmitted` marks display-only state. Never use that fallback as an editable baseline or promote its contract; only an accepted complete network snapshot can clear the guard. Reject unmarked/incomplete recovery reads even if their version differs, and keep existing reload-required behavior and tests. The contract marker must belong to the accepted snapshot.
6. Keep the existing same-session direct-successor acknowledgment behavior. Do not merge an older PUT response's preference values onto an already accepted different newer snapshot merely because its timestamp is greater; where ordering is ambiguous, use the existing post-save network refresh. Do not order UUID strings or build another versioning system.

## Implementation boundaries

**Primary changes:** `apps/vela/src/stores/auth.ts`, `apps/vela/src/stores/auth.test.ts`, `apps/vela/e2e/llm-settings.spec.ts`. Use `profileHydration.test.ts` or existing component tests only if required to protect the current recovery/draft behavior; avoid changes to `LlmProviderCard.vue` if its existing dirty-row/Notify handling suffices. Extend the existing synthetic auth fixture only for a deterministic timing hook if required.

**Unchanged:** DynamoDB CAS, profile routes, non-secret LLM schema, HPA-1323 credential endpoints/operation state/revocation fences, TTS, model availability, account isolation, Settings layout, native app, art/SFX. No migration, compatibility layer, new endpoint, generic merge framework or separate implementation PR.

## Acceptance

- Unit: overlapping thinking edit/edit and edit/delete stop after one rejected PUT; disjoint edits retry once; same desired value and no-op reset behave safely; no new paths on replay; atomic default model; second 409 stops; stale snapshot-style patch and account switch cannot overwrite a new value.
- Reconciliation: authoritative post-ack GET with a changed token and removed override wins with equal/earlier timestamp; known superseded tokens, delayed/overlapping reads and stale fingerprint-covering cache do not roll back preferences. Existing direct-successor, same-version, incomplete/omitted-preference and unsafe-replay regressions remain green.
- Backend: existing profile CAS/409/428 route and DynamoDB tests pass; preserve strict secret-free read/write contracts. No backend behavior changes planned.
- Browser: extend the existing non-secret two-tab Settings spec with one scenario using the **same thinking override**. A saves high, B chooses another valid effort from a stale snapshot, B gets 409, no automatic retry on overlap, A's value persists, B sees negative feedback and keeps its draft. B's deliberate second Save succeeds and reload reflects B's choice. Existing disjoint thinking and clear-to-Default flows stay green. A remote clear with timestamp skew is covered deterministically in unit tests; no duplicate browser fixture.
- Visual: capture one ~375px Settings screenshot showing conflict notification and dirty thinking selection, no clipping/overflow. Do not put real keys in inputs, screenshots, logs or fixtures.
- MCP: run actual Playwright via the existing mocked runner/CI `mocked-settings`, verify passing test outcomes and uploaded screenshot through GitHub MCP (inspect the actual image via the available artifact/runtime viewer, not only the artifact name). No native acceptance, live-provider run or human acceptance. Use existing CI checks; if new backend behavior is introduced, add a real API E2E regression as well.

Keep PR #103 draft and HPA-824 open until implementation and automated/MCP verification pass. The present revision is documentation only.
