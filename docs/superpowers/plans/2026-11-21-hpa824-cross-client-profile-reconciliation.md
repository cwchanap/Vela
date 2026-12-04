# HPA-824 — Single-PR implementation plan

**Originally written:** 2026-11-21; **revised against main:** 2026-12-03  
**Linear:** https://linear.app/cwchanap/issue/HPA-824  
**Design:** [Cross-client preference reconciliation](../specs/2026-11-21-hpa824-cross-client-profile-reconciliation-design.md)  
**Reviewed main:** [a9380b78](https://github.com/cwchanap/Vela/commit/a9380b78fe7284938685a6eb27a0b0f0ae6dc98e), including HPA-1323 server-side BYOK.  
**Delivery:** One draft PR (#103) for this entire ticket, including this plan, implementation, tests, and review fixes.

## Scope correction

Do not implement a second version mechanism. Current main still has UUID `preferences_version` CAS, strongly consistent GET, 409/428, and one client retry. The remaining problems are overlapping preference writes, authoritative read ordering, and stale cache reconciliation.

**BYOK is now merged.** Profile `LlmPreferences` contains only `thinking` and `defaultModel`. Key save/remove and status are separate endpoints with revocation fences. Replace every old key-based HPA-824 scenario with non-secret preference scenarios. No credential changes, key fixtures, secret readback, live BYOK provider calls, or production cutover tasks belong in this ticket. HPA-1323's Linear operational acceptance may remain open; that is not a code dependency.

## Task 0 — Sync and establish the baseline

1. Sync/rebase this planning branch onto current `main` before coding (the docs-only branch was 109 main commits behind at this review). Keep all work in PR #103; do not create a second PR. Verify only the planned docs/changes differ from main.
2. Read `apps/vela/src/stores/auth.ts`: `diffToFingerprint`, `registerAcknowledgedProfile`, `loadUserProfile`, `updateProfile`, `updatePreferences`. In particular inspect the `preferencesOmitted` recovery branch, not just the older CAS/fingerprint code. Read `authService.ts`'s omitted-preferences response handling.
3. Read `apps/vela/src/stores/llmSettings.ts` (`saveThinking`, `saveDefault`) and `LlmProviderCard.vue` (dirty thinking rows and error notifications). Preserve BYOK credential Save/Remove flows unchanged.
4. Reuse `apps/vela/e2e/llm-settings.spec.ts`'s "rebases a stale tab save without losing another tab’s thinking override", "saves and clears a model thinking override through the profile write contract", and incomplete-contract replay regressions. Existing API `profiles.test.ts` and `dynamodb.test.ts` cover the version contract.
5. Add failing store tests first: same thinking leaf replay overwrites a remote change; a fresh different-token GET removing an override is rejected when timestamps tie/skew; cached profile with matching fingerprint contains stale unrelated preferences. Add the smallest deterministic recovery/order tests needed to protect the changed paths.

**Gate:** New tests fail for the intended baseline behavior; existing non-secret two-tab test and BYOK recovery baseline remain passing. Record actual runs only during implementation.

## Task 1 — Bound the existing 409 replay

**Files:** `apps/vela/src/stores/auth.ts`, `apps/vela/src/stores/auth.test.ts`.

1. In the queued preference write, capture the first resolved preference outcome, its baseline and changed paths before the first PUT. Use the existing JSON equality and fingerprint/deletion utilities. `llm.thinking[modelId]` and ordinary preference fields are leaves; `llm.defaultModel` is an atomic pair. No key paths.
2. On the first 409, fetch directly via the existing API. Apply the accepted fresh profile/store/cache via the same read freshness and session guard (Task 2). If a requested path changed remotely from baseline to a different value than requested, do not retry, return false with the existing conflict message, and retain the dirty component draft.
3. If disjoint, resolve the same updater once against the fresh baseline. Before sending the second PUT, verify its effect is confined to the original changed paths and desired values. If a stale object patch or newly effective no-op reset would overwrite a remote sibling/override, stop and notify rather than building a general-purpose merge engine. If all original preference changes are already satisfied, a no-op preference-only retry can return success without a second write; do not drop explicit accompanying profile fields. If the retry itself returns 409, stop.
4. Preserve `preferencesOmitted` blocking, complete read/write-contract validation on both attempts, account/session checks after awaits, and existing mutation serialization. No change to credential status or credential operations.
5. Test same thinking edit/edit and edit/delete; disjoint model IDs; atomic default pair; same desired remote value; no-op reset made destructive by concurrent set; snapshot patch stale sibling; second 409; sign-out/account switch during conflict. Adjust obsolete snapshot-mock expectations only if they conflict with this explicit policy; do not weaken incomplete-contract tests.

**Gate:** The stale same-leaf attempt never sends an automatic second PUT; the existing disjoint flow still does exactly one retry. The latest accepted profile is available for a deliberate second Save, and the failed save is not reported as successful.

## Task 2 — Authoritative read and recovery ordering

**Files:** `apps/vela/src/stores/auth.ts`, `apps/vela/src/stores/auth.test.ts`; optionally existing `profileHydration.test.ts`.

1. Keep ordinary initial/profile caching where no tracked local acknowledgment needs reconciliation. For reconciliation after a local acknowledgment, conflict refresh, or omitted-preferences recovery, use a direct `authService.getUserProfile` call instead of trusting cache age or fingerprint coverage.
2. Use a small session/acknowledgment epoch or identity check and a read completion guard. Reject cross-session and pre-ack delayed completions. Serialize/coalesce same-session reconciliation reads or discard superseded overlapping completions and refetch if ambiguous; do not implement polling or a generic state machine. A 409 GET must share this protection rather than directly publishing an arbitrarily late result.
3. Reject known superseded UUIDs; accept a different unseen token from an authoritative post-ack network read even when `updated_at` is equal/earlier, the previous fingerprint is not covered because of a remote clear, or another non-secret field changed. Record the replaced token as superseded. Preserve the actual accepted snapshot and its contract marker; don't order UUIDs or mix old preference values into it.
4. Preserve same-version acknowledged preference protection, existing non-preference timestamp handling and direct-successor acknowledgment behavior. Do not let an older PUT acknowledgment's preference values override a different authoritative accepted version due to timestamp alone; use existing post-save refresh if ambiguous.
5. **Preserve new BYOK safety behavior:** if a committed PUT omits preferences, its fallback is display-only (`preferencesOmitted`, no write contract). Do not authorize edits, infer intent, re-mark it complete, or use its cached echo to clear the guard. Only an accepted complete network GET may recover. Keep reload-required behavior for incomplete/failed recovery and no false save failure for a committed write.
6. Test: changed token with equal/earlier timestamp removing a thinking override; stale matching-fingerprint cache with unrelated preference lag; delayed superseded version; two network reads completing out of order; progress timestamp before a committed preference save; omitted-response recovery (incomplete/rejected read cannot unlock; complete authoritative read can); unsafe LLM 409 refetch cannot send another PUT. Use controllable promises, not real time delays.

**Gate:** A valid remote clear and unrelated edits win over stale local preferences; stale reads cannot roll them back. All existing BYOK omitted/recovery, account isolation and HPA-833 marker regressions pass.

## Task 3 — One targeted browser E2E

**Files:** `apps/vela/e2e/llm-settings.spec.ts`; existing synthetic fixture only if needed.

- Extend the existing **LLM Settings - Non-secret two-tab settings** describe block. Seed the same synthetic profile in two tabs; use `llm-effort-gemini-3.8-flash` and `llm-save-google` (thinking Save, not `llm-save-key-google`). Use two different supported registry effort options, e.g. high and another valid option, verified against the current fixture/registry. If seeded credential-status metadata is needed for the UI, use `seedLlmCredentials` only (no secret values).
- Both tabs load the same baseline. A saves one thinking override; B's stale same-model different edit gets 409. Assert no automatic second profile PUT, stored A value remains, B's negative Notify is visible, and B's dirty dropdown selection remains its draft. B explicitly saves again after the refresh, succeeds, and reload verifies B's selected value.
- Keep the current disjoint thinking two-tab and clear-to-Default E2E green. Timestamp-skew remote clear is covered deterministically in Task 2; do not add another browser-only simulation just for that case. No changes to credential endpoints or mock behavior except a narrowly needed timing hook.
- In an evidence run, at ~375px capture a single screenshot showing the non-secret conflict notification and preserved thinking draft. No mockup is attached; inspect readability, no clipping/overflow, and correct selection. Use the existing Playwright `.artifacts/pw-mocked-*/results/` artifact path, not committed screenshot assets.
- Run the actual Playwright runner: `cd apps/vela && bun run test:e2e:mocked -- e2e/llm-settings.spec.ts`. On the implementation push, inspect the actual `mocked-settings` GitHub Actions run/logs and artifact via GitHub MCP; inspect the screenshot itself through the available artifact/runtime viewer. The in-process synthetic fixture cannot be substituted with a separate interactive browser script.

**Gate:** Overlap E2E, disjoint E2E, clear-to-Default and existing BYOK regressions pass; one visual check via MCP. Web alone is sufficient. No native device, real key, live provider, or human sign-off.

## Task 4 — Final quality checks

- Run affected store tests (including `auth.test.ts`, `profileHydration.test.ts` and existing LLM Settings store/component tests), then `bun --cwd=apps/vela run test:unit`, root lint/typecheck/build or the equivalent existing affected CI gates.
- Run existing backend profile and DynamoDB regression tests: `cd apps/vela-api && bun test test/routes/profiles.test.ts test/dynamodb.test.ts` (use the repository's current full API runner if required to avoid cross-file mock pollution; PR #115 addresses a test isolation issue). No backend changes expected. If implementation needs a backend behavior change, add an API E2E regression and run the existing API test gates.
- Verify current `mocked-settings` CI results and screenshot artifact through GitHub MCP, including no leaked secret in ordinary profile requests or evidence. Follow repository draft/ready CI rules; do not substitute a green unrelated job for this acceptance.
- Address review comments on the same PR. No separate implementation PR. Keep HPA-824 open until code, tests and automated/MCP acceptance pass.

## End-to-end acceptance checklist

- [ ] Disjoint non-secret edits: existing two-tab thinking test passes, both values persist, exactly one CAS retry.
- [ ] Overlap: same-thinking-field stale save gets 409 and conflict feedback, does not overwrite A or retry; B's draft stays editable and explicit resave succeeds; no credential request emitted by thinking Save.
- [ ] Version ordering: authoritative fresh remote Default/clear is accepted despite timestamp tie/skew; known old and delayed results cannot restore it; stale cached unrelated preferences do not replace current values.
- [ ] Safety: complete-snapshot/write-contract and omitted-preferences recovery gates remain intact, including account changes; strict secret-free profile and credential separation unchanged.
- [ ] Existing API CAS/409/428, affected app unit tests, lint/typecheck/build and mocked Settings suite pass. No new backend work unless separately justified by findings.
- [ ] GitHub MCP confirms actual Playwright outcomes/request sequence and screenshot artifact; one ~375px screenshot inspected for legible conflict feedback, draft, and no overflow.
- [ ] All implementation and evidence in PR #103; no native/human/live-provider acceptance or new assets.

**Deliberately out of scope:** credential cross-client replacement/removal policies, BYOK cutover/cleanup, new versions or endpoints, migration, generalized merges, realtime sync, modal, native work, art/SFX. This revision changes documents only; no implementation or test pass is claimed.
