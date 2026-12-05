# HPA-824 — Single-PR implementation plan

**Revised:** 2026-12-03, after [follow-up design review](https://github.com/cwchanap/Vela/pull/103#pullrequestreview-6183899335)  
**Linear:** https://linear.app/cwchanap/issue/HPA-824  
**Design:** [Cross-client preference reconciliation](../specs/2026-11-21-hpa824-cross-client-profile-reconciliation-design.md)  
**Reviewed main:** [a9380b78](https://github.com/cwchanap/Vela/commit/a9380b78fe7284938685a6eb27a0b0f0ae6dc98e)  
**Delivery:** PR #103 is the only PR for design, implementation and verification.

## Task 0 — Sync and reproduce

1. Sync this docs-only branch with current main before coding. Verify no unrelated diffs.
2. Add focused failing tests for newer remote override clear with equal/earlier timestamp, delayed read/ack ordering and overlapping preference changes. Use controlled promises. No separate stale-cache redesign without reproduction.
3. Review `profiles.update` (including progress), conditional create, `claimUsername`, current auth normalization and save/recovery paths. The retired-key cleanup changes no client-visible profile data; leave it and its fixtures unchanged.

## Task 1 — Atomic profile revision

**Files:** `apps/vela-api/src/dynamodb.ts`, `src/routes/profiles.ts`, corresponding API tests; one opt-in local API test below.

- Add optional stored revision, initialize new profiles to 0, normalize absent stored revision to 0 on read, validate non-negative safe integers. Append atomic `ADD #profileRevision :one` to `profiles.update` and `claimUsername` with the existing conditions and `ALL_NEW`; failed writes do not increment. Keep preference UUID CAS and 409/428 unchanged. Narrow the update type to omit `profile_revision` and defensively exclude the reserved field before generating SET expressions. Reject client-supplied revision with safe 400 validation (`z.never().optional()`).
- Emit revision on GET and successful PUT, including a valid omitted-preferences projection. Invalid stored revision on GET returns sanitized 500; invalid committed PUT metadata returns HTTP 200 `{ success: true }` without profile and a fixed safe diagnostic. ADD failures before commit use the current error handling. Do not expose raw data or report a committed write as failed.
- Command/route tests: initial/legacy revision 0, successful preference/non-preference updates, unchanged UUID on non-preference updates, rejected CAS, conditional username claim success/failure, reserved field exclusion and request rejection, invalid revision on GET versus committed PUT success, and valid revision on omitted-preferences projection. No cleanup changes.

**Real API/DynamoDB Local E2E (explicit run, not a new CI service):**

- Add a focused `apps/vela-api/test/fixtures/profile-revision.local.test.ts` with opt-in `RUN_PROFILE_REVISION_LOCAL=1`; skip by default in the normal isolated unit suite. Reuse the existing loopback fixture/table-lifecycle conventions and `packages/cdk/docker-compose.yml`. No change to the legacy cleanup fixture.
- Require an explicit loopback endpoint and dummy AWS credentials; use a unique disposable profile table, never deployed tables. Set `PROFILES_TABLE_NAME`, `DDB_ENDPOINT` and region before loading the real DynamoDB module/route. In an isolated test process use the existing route-test auth seam with a synthetic user, but real Hono requests and real AWS SDK against Local. Create/seed a legacy row and clean up the temporary table in finally.
- Run from repo root:
  ```sh
  docker compose -f packages/cdk/docker-compose.yml up -d dynamodb
  cd apps/vela-api
  RUN_PROFILE_REVISION_LOCAL=1 DDB_ENDPOINT=http://127.0.0.1:8000 DDB_REGION=us-east-1 AWS_ACCESS_KEY_ID=local AWS_SECRET_ACCESS_KEY=local bun test --isolate test/fixtures/profile-revision.local.test.ts
  ```
  Wait for the existing local database to be ready before running. Test first GET=0 without mutation, preference PUT advances revision/UUID, stale UUID PUT=409 with unchanged stored revision, fresh retry advances once, scalar-only PUT advances revision but preserves preference UUID even when the request carries that UUID, final GET matches committed state. Record command and actual results through available MCP execution/evidence tooling; do not make it a human sign-off or substitute mocked SDK assertions.
- Normal API CI remains `bun test --isolate`/coverage; no Docker service added to unit-test.yml. Its jobs skip draft PRs, so run the affected suites explicitly on the implementation head while draft and verify normal jobs when ready. The existing mocked-settings workflow does run on draft pushes.

**Gate:** Atomic revision and actual standalone API/database test pass; no extra infrastructure or migration.

## Task 2 — Replace client ordering machinery

**Files:** web `src/services/authService.ts`, `src/types/shared.ts`, `src/stores/auth.ts`, service/store tests, `e2e/fixtures/syntheticAuth.ts`.

1. Propagate server revision through normalized profile, store and mock. Require a non-negative safe integer whenever an API profile carries the field; accept a missing field only as a rolled-back pre-revision API projection, normalize it to revision 0, and mark it `profile_revision_unavailable`. Invalid present metadata fails normalization; for an HTTP-successful PUT, catch invalid-profile normalization separately and return successful no-profile result. Never synthesize revisions from timestamps or send revision in write payloads.
2. Apply one session-scoped revision comparison across GET, PUT acknowledgment and conflict GET: higher accepted, lower ignored, equal prefers complete marked projection over incomplete. Snapshots normalized as revisionless are unordered and latest-response-wins while either side is legacy, except an unmarked/incomplete revisionless response must not degrade a complete numbered snapshot. Update cache only from accepted server snapshots; keep existing post-save invalidation, direct conflict refresh and recovery bypass.
3. Preserve the two distinct recovery cases:
   - Returned valid-revision profile without preferences: keep `preferencesOmitted` write lock, display fallback, no write marker; only a complete accepted network GET at same/higher revision unlocks. Late omitted equal/lower response cannot degrade complete state.
   - Successful PUT without a profile (including invalid returned revision): preserve current optimistic fallback and the previous revision/UUID, never advance authoritative state or overwrite a newer accepted snapshot; attempt the current network refresh. A failed refresh does **not** create the omitted-preferences write lock, and must not upgrade prior incomplete permissions. Preserve old-token CAS recovery on the next preference write. Do not cache fallback as authoritative or report a committed write as failed. Keep the existing browser no-profile regression (`llm-settings.spec.ts:983-1060`) rather than change its expected 409/refetch/retry.
4. Delete superseded UUID tracking, timestamp ordering, direct-successor inference and obsolete post-ack merge helpers. Keep equality/diff/removal code for intent. Preserve session guards, ordinary cache behavior and local XP/streak display without treating it as authoritative revision evidence.
5. Tests: newer clear despite timestamp skew, lower revision despite greater timestamp, mixed-version revisionless rollback responses, delayed/overlapping GET/ack/409, equal-revision complete/omitted projections, incomplete recovery blocked, complete recovery succeeds, successful no-profile + failed refresh preserves old token and next CAS retry, invalid revision GET/PUT handling, account switches. Update existing route-shaped fixtures to carry revision, not an old-protocol compatibility branch.

**Gate:** One revision rule for real snapshots, no lost recovery behavior.

## Task 3 — Apply frozen intent on the existing 409 retry

**Files:** web `src/stores/auth.ts`, `src/stores/auth.test.ts`, `src/stores/llmSettings.ts`, existing LLM store tests, small shared app-local LLM default factory (e.g. `src/utils/llmPreferences.ts`).

1. Extract the existing `emptyLlm()` factory once, preserving registry-backed Google default pair and empty thinking map. Both stores use it; no circular store imports. When first resolved patch includes LLM, normalize absent complete baseline LLM to that effective default for intent comparison; likewise use the effective default on fresh conflict reads. Seed a full LLM subtree when applying actual LLM intent to a still-absent fresh subtree, never for unrelated writes.
2. Evaluate first patch/updater once. Diff only its submitted subtrees or merged outcome, record original and desired changed values; treat the default pair atomically in diff, coverage, overlap and apply. Preserve changed accompanying scalar fields; omit untouched siblings and distinguish real deletion from absent patch field.
3. On first 409, use direct GET plus Task 2's accepted safe snapshot. If a touched leaf changed remotely to a third value, refuse retry with existing negative Notify (reload to see remote settings or Save again to overwrite), retaining dirty draft. Do not replay an incomplete LLM snapshot.
4. Otherwise apply outstanding frozen changes to fresh values; never re-run updater. Skip satisfied changes. If no preference changes remain but a scalar change does, retry only scalar fields with **no preferences, expected_preferences_version or llm_write_contract**. If nothing remains, skip PUT. For actual preference changes, send complete merged preferences with fresh UUID, omit unrelated LLM or include complete marked LLM replacement only as needed. One retry maximum; keep session/queue. Scalar-only writes keep existing non-CAS semantics.
5. Tests: absent-LLM disjoint thinking/default races in both orders; absent fresh LLM after a dark-mode conflict (complete valid LLM on retry); no-op Default with remote override; stale snapshot sibling; atomic model pair; same-field edit/edit and edit/delete; already-satisfied/no-op; mixed form submission with scalar-only retry (no UUID rotation); incomplete/account-change refusal; second 409 stops. Assert updater called once and inspect exact outbound payload. Preserve existing passing disjoint tests.

**Gate:** Frozen retry is safe by construction for non-secret preference changes, including new profiles, without a second merge framework.

## Task 4 — Browser and final acceptance

- Reuse existing `llm-settings.spec.ts` non-secret Settings suite: disjoint thinking, clear-to-Default, and no-profile failed-refresh recovery stay green. Add one same-override two-tab case: A saves, stale B gets 409 without automatic second PUT, A persists, negative feedback and B's draft remain, explicit resave succeeds. No credential changes.
- Run `cd apps/vela && bun run test:e2e:mocked -- e2e/llm-settings.spec.ts`; require green existing `mocked-settings` CI on implementation head. Capture one ~375px screenshot in the new test/evidence run with existing Playwright `page.screenshot` and `testInfo.outputPath` in the uploaded artifact folder. Inspect conflict text/draft and clipping against existing layout; no mockup or new visual harness.
- Run affected app/API unit tests, API compile, root lint/typecheck/build, and Task 1's explicitly invoked real API E2E. Check actual results and screenshot via available MCP execution/artifact tools (GitHub MCP where available, not tied to one provider); keep the green test gates. If an environment cannot execute/inspect them, disclose outstanding acceptance rather than claim it. No native/human/live-provider acceptance.
- Address review comments and record final evidence in PR #103. Keep ticket open until implementation and automated/MCP acceptance pass.

## Acceptance checklist

- [ ] Atomic server revision, unchanged UUID CAS, successful/failed writes and safe projection behavior verified by API tests and standalone real API E2E.
- [ ] Revision-only ordering and unchanged omitted/no-profile recovery, including invalid metadata and account isolation.
- [ ] Frozen-intent retry handles absent LLM defaults, disjoint and overlapping edits, no-op/deletion, atomic model pair and scalar-only retry.
- [ ] Existing disjoint/clear/no-profile browser regressions plus same-field conflict E2E pass; one narrow screenshot inspected; API/browser evidence verified through MCP.
- [ ] Unit/compile/lint/typecheck/build and normal CI gates pass. All work in one PR; no new database CI service, cleanup script edits, migration, endpoint, credential or layout work.

**Status:** implemented on this branch (PR #103, 2026-12-05); implementation, test evidence and controller rulings are recorded in the PR body. Deviation from §Task 1 text: the conditional Update uses `ReturnValues: 'NONE'` and the projection comes from a consistent read (ledger R7) so a committed write can never be reported as failed.
