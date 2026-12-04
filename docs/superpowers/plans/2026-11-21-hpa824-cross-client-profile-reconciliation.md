# HPA-824 — Single-PR implementation plan

**Revised:** 2026-12-03, after [design review](https://github.com/cwchanap/Vela/pull/103#pullrequestreview-6183669882)  
**Linear:** https://linear.app/cwchanap/issue/HPA-824  
**Design:** [Cross-client preference reconciliation](../specs/2026-11-21-hpa824-cross-client-profile-reconciliation-design.md)  
**Reviewed main:** [a9380b78](https://github.com/cwchanap/Vela/commit/a9380b78fe7284938685a6eb27a0b0f0ae6dc98e)  
**Delivery:** PR #103 is the only PR for design, implementation and verification.

## Summary

Add one server-owned integer `profile_revision` to order committed profile snapshots; keep the existing UUID preference CAS, 409/428, queue and one retry. Replace the client's timestamp/superseded-token/fingerprint ordering machinery with a revision comparison. Freeze and apply only the first attempt's changed paths on a 409 instead of re-running an updater. Retain same-field conflict refusal per Linear; keep BYOK credential operations entirely separate.

## Task 0 — Sync and reproduce

1. Sync this docs-only branch onto current main before implementation. Verify no unrelated diffs. Read the design and current profile persistence, auth store, Settings and tests.
2. Add focused failing tests for a newer remote override clear with equal/earlier timestamp, delayed read/ack ordering and overlapping preference changes. Use controlled promises, not timers. Do not claim a separate stale-cache regression unless a production-path test reproduces it; ordinary reads can be cached and post-save/conflict/recovery reads already bypass or invalidate cache.
3. Inspect all profile writers: `profiles.update` (including progress route), `claimUsername`, conditional creation and the direct retired-profile-key removal in the existing cleanup script. Read-only methods and credential/TTS rows do not participate.

## Task 1 — Atomic profile revision

**Files:** `apps/vela-api/src/dynamodb.ts`, `apps/vela-api/src/routes/profiles.ts`, corresponding API tests; `apps/vela-api/scripts/remove-legacy-api-keys.ts` and its existing tests for the direct profile writer.

- Start at 0 for new rows and normalize missing stored revisions to 0. No migration/backfill. Append `ADD #profileRevision :one` to the same conditional update in `profiles.update` and `claimUsername`, with expression names/values and unchanged `ALL_NEW`. No increment on failed condition. UUID preference CAS remains unchanged and only preference updates rotate it. Progress goes through the same helper. Do not trust client revision fields.
- Add the same atomic increment to successful conditional legacy **profile** field removals; do not alter TTS cleanup, deployment or dry-run behavior.
- Include the revision in GET and successful PUT responses, including the existing safe projection when preferences are omitted. Normalize absent to 0; validate metadata. GET does not write except existing conditional create behavior.
- Add command/route tests covering missing revision, successful updates, stale CAS, non-preference write, username claim, cleanup, omitted-preferences response and client-supplied revision. Reuse existing DynamoDB Local tooling for one API end-to-end test against actual route + database: first read 0, preference PUT, stale PUT 409 without increment, fresh retry, non-preference update, GET confirming final revision/value. Exercise actual atomic update conditions, not only mocked command shapes. Verify result through MCP; no AWS/provider requirement.

**Gate:** All profile writers have coherent revision semantics and the real API/database regression passes. No new table, resource, endpoint or version migration.

## Task 2 — Replace client ordering machinery

**Files:** web `src/services/authService.ts`, `src/types/shared.ts`, `src/stores/auth.ts`, relevant service/store tests and `e2e/fixtures/syntheticAuth.ts`.

1. Propagate the server-owned revision through normalization and the session's accepted profile snapshot; mock successful PUT increments it, failures do not. Do not send it as a client write condition.
2. Route network GET, PUT acknowledgment and 409 refetch through the same small acceptance rule: lower revision ignored, higher accepted as the actual snapshot, equal represents the same committed row. Retain identity and completeness checks. Update store and cache from the accepted result. Preserve current cache invalidation, conflict GET and recovery bypass; no separate cache subsystem.
3. Preserve BYOK omitted-preferences behavior. For a newer omitted projection, record its actual revision but keep preferences display-only and remove the write-enabling marker. Only a complete accepted network GET at the same/higher revision unlocks edits. A late lower or equal incomplete acknowledgment cannot degrade a newer/equal complete snapshot. A successful PUT with no profile has no known new revision: require direct refresh; on failure retain display-only state, block subsequent preference saves until refresh succeeds, and do not falsely fail a committed save. Update obsolete no-profile fixtures accordingly; do not fabricate revisions or authorize writes from cache.
4. Remove `supersededPreferencesVersions`, timestamp-based acceptance, direct-successor inference, and acknowledgment reconcile/retain/merge helpers once no longer used. Keep small reusable equality, diff, deletion/coverage code for Task 3. Preserve `sessionGeneration`/account guard and optimistic local XP/streak display behavior, not as server ordering evidence.
5. Tests: newer override removal despite equal/earlier timestamps; lower revision with newer timestamp; late GET and late PUT acknowledgment; overlapping read completions; stale conflict refresh; complete versus omitted at equal revision; failed refresh after omitted/no-profile PUT; authoritative complete recovery; account switch; current read/write contract protection. Use deterministic controlled responses.

**Gate:** One revision rule orders all accepted server snapshots; no timestamp/order heuristic or regression of write safety.

## Task 3 — Apply frozen intent on the existing 409 retry

**Files:** `apps/vela/src/stores/auth.ts`, `apps/vela/src/stores/auth.test.ts`.

1. Evaluate the first attempt once, diff only submitted preference subtrees (or their merged outcome) against the captured baseline, and freeze changed paths with desired and original values. Use existing equality and removal semantics. Keep `llm.defaultModel` atomic in the diff, coverage and apply operations (an object leaf cannot be mistaken for a branch). Track changed accompanying scalar profile fields; do not interpret missing patch fields as deletions.
2. On 409, direct GET through Task 2's acceptance rule, preserving the actual latest safe snapshot. If a touched leaf differs from both original and desired value, refuse auto-retry, return false and show existing negative notification with an explicit message: another session changed settings; reload to view saved values or Save again to intentionally overwrite. Keep the form's draft. This is the existing ticket requirement, not a new modal.
3. Otherwise use a small intent walk to apply only frozen leaves to fresh preferences; never invoke the original updater again. A no-op Default cannot delete a remotely added override; stale snapshot patches cannot restore untouched siblings. Skip retry if all submitted changes already satisfied, including scalar fields. Preserve omitted-`llm` behavior for unrelated writes, complete-snapshot marker when replacing LLM, current UUID CAS, one retry only, session guard and serialized queue. Do not reuse post-ack reconcile semantics for this operation.
4. Regression tests: same-field edit/edit and edit/delete refused; disjoint edits retained; stale sibling in object patch; no-op Default with remote override; atomic provider/model pair; already satisfied no-op; accompanying scalar fields; incomplete recovery/refetch and account switch cannot replay; retry 409 stops. Assert updater invoked once and exact outgoing paths.

**Gate:** No unintended remote-field overwrite, existing disjoint retry remains valid, and overlapping edit is not silently retried.

## Task 4 — Browser E2E and final acceptance

- Extend existing `apps/vela/e2e/llm-settings.spec.ts` non-secret two-tab Settings block. Use thinking override controls, not the independent credential key controls. Add one same-override case: A saves, B's stale different choice gets 409, no automatic second profile PUT, stored A value remains, B sees conflict feedback and keeps the dirty dropdown, B explicitly saves again and reload verifies its choice. Keep the disjoint two-tab and clear-to-Default scenarios. Use synthetic status metadata only.
- Run real mocked Settings Playwright suite (`cd apps/vela && bun run test:e2e:mocked -- e2e/llm-settings.spec.ts`). Verify actual CI results through MCP; no duplicate browser driver. Capture one ~375px screenshot during the existing run, inspect conflict feedback and selection for legibility and no clipping/overflow. No mockup attached. Use the existing artifact directory; no committed screenshots.
- Run affected app unit tests and existing root lint/typecheck/build; API `bun --cwd=apps/vela-api run test:unit` (isolated runner), compile, plus the actual API/DynamoDB Local E2E from Task 1. Verify automated test outcomes and visual evidence through available MCP tooling. If artifact inspection is unavailable in a particular environment, use available MCP artifact/runtime viewer; report any unverified gate rather than claiming acceptance.
- Review code and address feedback within PR #103; keep HPA-824 open until acceptance passes. One web platform suffices, no native/live-provider/human acceptance.

## End-to-end acceptance checklist

- [ ] API/DynamoDB Local E2E proves atomic revision increments, 0 baseline, unchanged preference CAS, rejected stale write without increment, and non-preference writes ordered. Existing API/cleanup tests and strict secret-free profile contract pass.
- [ ] Unit/store regressions prove revision ordering, omitted/no-profile recovery and account isolation; old timestamp/UUID ordering code removed; ordinary cache behavior preserved.
- [ ] Frozen intent rebase preserves untouched remote preferences, deletes only intended paths, treats default model as atomic and refuses overlap; maximum one retry.
- [ ] Existing disjoint and clear Settings E2E plus same-override conflict scenario pass; one ~375px screenshot visually checked against existing layout; API/browser test evidence and screenshot verified through MCP.
- [ ] Unit/compile/lint/typecheck/build gates pass; no credential changes, migration, new endpoints or generalized reconciliation framework. All implementation and evidence in PR #103.

**Status:** docs only. The revised design accepts a small backend change to reduce client complexity. Same-field refusal and MCP visual/E2E gates remain deliberate requirements; no implementation or test pass is claimed.
