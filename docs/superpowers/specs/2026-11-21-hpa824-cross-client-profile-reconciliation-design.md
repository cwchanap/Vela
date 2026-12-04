# HPA-824 — Cross-client preference reconciliation (design)

**Revised:** 2026-12-03, after [design review](https://github.com/cwchanap/Vela/pull/103#pullrequestreview-6183669882)  
**Linear:** https://linear.app/cwchanap/issue/HPA-824  
**Reviewed main:** [a9380b78](https://github.com/cwchanap/Vela/commit/a9380b78fe7284938685a6eb27a0b0f0ae6dc98e), including merged HPA-1323.  
**Delivery:** One draft PR #103; sync with main before implementation.

## Decision

Accept the review's two simplifications: a server-owned monotonic **profile_revision** orders snapshots, and a frozen change-intent diff makes the one existing CAS retry safe by construction. This replaces the previous UUID/timestamp/fingerprint ordering heuristics, proposed read epochs/coalescing, and updater re-execution/verification. The earlier no-backend-change restriction is superseded: one small atomic server increment removes substantially more client complexity.

Keep HPA-824 limited to non-secret profile preferences. BYOK credentials use separate endpoints and revocation generations; `LlmPreferences` contains only thinking/defaultModel. Keep the existing UUID `preferences_version` CAS and 409/428 contract: it guards preference replacements, whereas the new revision orders **all profile snapshots**, including progress and username updates that should not invalidate preference CAS. Do not combine the two concerns.

## 1. Server revision

- Add `profile_revision: number` to the returned profile contract; it is server-owned and must never be writable through the profile request schema. Existing rows without the attribute represent revision **0**; new rows start at 0. No scan, migration, extra read, CDK resource or endpoint.
- In `apps/vela-api/src/dynamodb.ts`, append atomic `ADD #profileRevision :one` to the existing `profiles.update` UpdateExpression (preference and non-preference writes), and to `claimUsername`. Use the same UpdateItem, conditions and `ALL_NEW`; a failed CAS/username condition does not advance the revision. Initialize new rows in the create path without overriding an existing row. Progress route writes already call `profilesDB.update`.
- The only additional direct profile writer found is `apps/vela-api/scripts/remove-legacy-api-keys.ts`. Its conditional removal of either retired profile key field should increment the same revision in that update (no TTS change); keep cleanup dry-run/idempotency and secret-free output. No change to the cutover procedure. This keeps revision semantics consistent even if cleanup runs again.
- Normalize an absent stored revision to 0 in the API projection on GET and successful PUT, including the omitted-preferences safe projection. Reject invalid revision metadata rather than treating it as a new authoritative version. Keep strongly consistent GET and current sanitization, request validation and write/read markers. Do not accept client-supplied revision or synthesize a revision from a timestamp.
- Carry the server number through web `ProfileApiRecord`, normalized `Profile`, auth store and synthetic auth fixture. Mock successful profile writes advance it; failed writes do not. No mobile or credential operation changes unless required to compile the shared contract.

## 2. One authoritative snapshot rule

For a given session/user, compare `profile_revision` on GET, PUT acknowledgment and 409 refetch alike. A higher revision replaces the accepted **whole** server snapshot; a lower one never rolls it back. Equal revision represents the same committed row, not permission to upgrade completeness or combine different projections. Prefer an actual complete, marked snapshot at that revision over an omitted projection, and do not let a late omitted acknowledgment poison an already accepted complete snapshot. A fresh complete network GET at the pending revision or higher may recover an omitted snapshot.

Keep `sessionGeneration` and HPA-833/BYOK completeness fences. In particular:

- A PUT may commit but return a profile without preferences when sanitization fails. Track its actual revision, keep display-only preferences if needed, and withhold the read contract and block preference writes until a complete accepted network GET recovers. Never treat an incomplete/unmarked recovery read or cache echo as recovery. If the successful PUT returns no profile at all, there is no authoritative revision to invent: refresh directly; if that fails, keep the last known state display-only and require successful refresh before another preference write. Do not report the committed operation as failed or label an optimistic fallback as a server snapshot.
- A delayed acknowledgment below the accepted revision still represents a successful save but cannot replace newer state. Equal revision must not turn an already accepted complete snapshot display-only. Account changes clear the watermark.
- Keep existing post-save invalidation, direct conflict GET and recovery cache bypass. Ordinary cached reads may be old, but cannot regress an accepted higher revision; no new cache invalidation bus or unconditional network fetch. The review could not reproduce a separate cache rollback on main. Do not invent a stale-cache bug or a second cache policy.

Delete the superseded UUID set, direct-successor heuristic, timestamp ordering, and old acknowledgment reconciliation/retain/merge helpers that exist only to infer ordering. Keep the reusable equality/diff/delete helpers for retry intent. Do not treat local optimistic XP/streak display fields as authoritative server snapshots or change progress calculation. `updated_at` remains data, not an ordering key.

## 3. One bounded retry from frozen intent

Evaluate a functional or object preference patch once against the actual first-attempt baseline. Freeze the changed paths, their baseline values, and desired values. Reuse `isSameJsonValue`, `diffToFingerprint` and `REMOVED_VALUE` where suitable. Diff only submitted top-level fields (or the merged outcome); never diff the raw partial patch against all preferences as though omitted fields were deletes. Treat `llm.defaultModel` as one atomic pair; represent its object value as a leaf in the apply/coverage walk, not a recursively merged pair. Preserve explicitly requested changed scalar profile fields alongside preference intent, without re-sending unchanged form siblings.

On first 409:

1. Fetch a fresh profile directly and pass it through the same revision/session/completeness rule. If a lower or incomplete response cannot establish a safe current baseline, stop and report reload/conflict rather than replay on it.
2. Compare each frozen changed leaf against its original baseline and desired value. If the remote changed that leaf to a different value, **refuse the automatic replay**, as the existing Linear scope requires. Retain the dirty draft and notify clearly: another session changed the settings; reload to see saved values, or Save again to intentionally overwrite. No conflict dialog. The review's touched-leaves-win alternative would change the agreed product behavior, not just simplify implementation.
3. Otherwise, apply only the frozen changed leaves to the latest accepted preferences (including actual deletions), leaving all untouched remote values alone. Do not re-run the updater. A reset of an already absent override is not an intent leaf, so it cannot delete a newly remote override. A stale object patch cannot restore untouched siblings. Check the whole atomic pair when determining coverage. Omit `llm` for unrelated writes as today; when changing LLM, send a complete non-secret replacement with the proper marker and fresh UUID CAS. Preserve explicit changed non-preference fields; no retry PUT if every submitted change is already satisfied. A second 409 stops.
4. Keep the serialized mutation queue and identity checks. This detects conflicts on the first attempt's stale CAS, not old forms whose underlying store refreshed before their initial submission.

A small path-aware walk is sufficient. Do not reuse `reconcileFingerprintNode`'s post-ack merge semantics, add a general merge engine, or couple credentials to the profile store.

## Acceptance

- **Backend:** real route + DynamoDB Local end-to-end flow: legacy row starts at 0; GET does not increment; preference PUT increments and rotates UUID; a second write with stale UUID gets 409 and increments neither; retry with fresh UUID increments once; non-preference/progress update and conditional username claim advance revision without changing preference UUID; GET/PUT expose the committed revision (including safe omitted-preferences projection); client-supplied revision cannot set it. Verify direct cleanup removal increments only on success with unrelated data preserved. Reuse existing local DB tooling, not a new infrastructure system. Verify automated API E2E results via MCP.
- **Store:** revision comparison handles timestamp ties/skew, remote Default clear, delayed/overlapping GET/PUT/409 results, equal-revision recovery and account switches. Complete/omitted/no-profile acknowledgments and unsafe refetches preserve the write gate. Frozen intent tests cover stale siblings, disjoint model changes, no-op Default, edit/delete, atomic pair, already-satisfied values, overlapping edit refusal and one retry maximum.
- **Browser:** keep existing mocked two-tab disjoint-thinking and clear-to-Default tests. Add one same-override two-tab case: first save wins; stale second attempt receives 409 and no automatic retry; dirty selection survives with negative feedback; explicit second Save succeeds. Use one ~375px screenshot from the existing Playwright evidence run (no mockup attached), inspect readable conflict message, preserved draft, no clipping/overflow. Run existing mocked Settings suite, verify actual CI results and screenshot through MCP. No duplicate browser runner or native/human acceptance.
- **Delivery:** one PR for implementation/tests/evidence, with existing API/app tests, compile, lint/typecheck/build passing. No real provider keys, credential changes, new art/SFX, migration or realtime sync.

This revision is documentation only; implementation and acceptance remain outstanding.
