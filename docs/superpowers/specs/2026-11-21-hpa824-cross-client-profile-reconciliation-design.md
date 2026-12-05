# HPA-824 — Cross-client preference reconciliation (design)

**Revised:** 2026-12-03, after [follow-up design review](https://github.com/cwchanap/Vela/pull/103#pullrequestreview-6183899335)  
**Linear:** https://linear.app/cwchanap/issue/HPA-824  
**Reviewed main:** [a9380b78](https://github.com/cwchanap/Vela/commit/a9380b78fe7284938685a6eb27a0b0f0ae6dc98e), including merged HPA-1323.  
**Delivery:** One draft PR #103; sync with main before implementation.

## Decision

Keep the two simplifications from the [first design review](https://github.com/cwchanap/Vela/pull/103#pullrequestreview-6183669882): a server-owned monotonic **profile_revision** orders snapshots, and frozen change intent makes the existing CAS retry safe by construction. Replace timestamp/superseded-UUID/post-ack fingerprint ordering, not add read epochs or another merge system.

Non-secret profile preferences only. BYOK credentials have separate endpoints and revocation generations. UUID `preferences_version` remains the CAS for preference replacements (409/428); `profile_revision` orders **client-visible profile snapshots**, including progress and username writes. Keep the mutation queue, session guards and same-field conflict refusal.

## 1. Server revision

- Store optional `profile_revision` on the DynamoDB profile; normalize only an absent stored attribute to **0** when returning a profile. New rows start at 0. Use a small non-negative safe-integer check (no exact-number machinery). No migration, backfill, table or new endpoint.
- Append atomic `ADD #profileRevision :one` to `profiles.update` and `claimUsername`, in the existing conditional UpdateItem with `ALL_NEW`. Failed conditions do not increment. Progress already calls the profile update helper. Narrow the update argument to `Partial<Omit<Profile, 'user_id' | 'profile_revision'>>` and defensively exclude the reserved revision from generated SET paths so SET and ADD cannot overlap. Explicitly reject client-supplied `profile_revision` with the existing safe 400 validation style (`z.never().optional()`).
- **Leave the legacy key cleanup script and fixtures unchanged.** Its direct conditional REMOVE operations only delete retired key fields that the existing profile sanitizer already excludes from every client-visible projection. They do not change the revision invariant. Any future direct writer of client-visible profile fields must increment the revision; no requirement to version invisible cleanup.
- Return a valid revision on GET and successful PUT, including the safe PUT projection that omits preferences. Invalid stored revision on GET returns a sanitized 500. A nonnumeric attribute that makes ADD fail is a pre-commit write failure. If the write committed but returned invalid revision metadata (e.g. corrupt numeric value or malformed response), log a fixed safe diagnostic and return HTTP 200 `{ success: true }` without a profile; never turn a committed operation into a failed save or expose the invalid projection.
- In web `authService`, require a non-negative safe-integer revision on an actual returned profile; missing/invalid response metadata is not revision 0 (the server already normalizes legacy rows). GET normalization rejects malformed metadata. On successful PUT, handle normalization failure separately from transport/write failure: report success without an authoritative profile, use the existing no-profile recovery below, and log no raw payload. Preserve the distinct `preferencesOmitted` signal for a returned valid-revision projection without preferences.
- Carry revision through the web profile types, store and synthetic fixture. The fixture seeds revision 0, increments on successful profile updates, and does not increment on rejected writes.

## 2. One authoritative snapshot rule

For the same session/user, accept higher revisions as whole server snapshots; ignore lower revisions across GET, PUT acknowledgments and 409 refetches. Equal revision represents the same visible row, not necessarily the same response projection: prefer an actual complete marked snapshot over an incomplete projection. A late equal/lower incomplete response cannot degrade an already accepted complete snapshot.

Keep the existing identity and completeness safeguards; distinguish two cases:

- **Returned profile without preferences** (`response.preferencesOmitted === true`): its valid new revision and preference UUID can be current even though values were withheld. Keep display-only fallback preferences, clear the write-enabling marker, and block preference writes. Only a complete accepted network GET at the pending revision or higher recovers; never recover from an unmarked/incomplete read or cache echo. An older omitted acknowledgment must not poison a newer accepted snapshot.
- **No profile at all** (`response.profile == null`, including invalid-revision success projection): retain the existing optimistic local fallback for a successful save, preserve previous revision and UUID, invalidate and perform the existing network refresh. The fallback is not an authoritative server snapshot: do not advance the accepted watermark, mark/cache it as a newer server response, overwrite a higher accepted snapshot that arrived in flight, or upgrade an incomplete baseline's write permissions. If refresh fails, retain the known prior CAS token and current behavior; do not introduce a new write lock. A committed preference PUT rotated that token, so the next preference attempt gets 409 and must refetch safely before replay. A scalar-only PUT does not change preferences or their UUID. The existing no-profile/failed-GET → 409/refetch/retry browser test must remain green.

Account changes clear the accepted watermark. Keep current invalidation, direct conflict GET, and omitted-preference cache bypass. No separate cache policy without a reproducible defect. Remove the superseded-token set, direct-successor heuristic, timestamp-based acceptance and post-ack merge helpers; retain equality/diff/delete helpers for intent. Do not use local optimistic XP/streak state as server ordering evidence.

## 3. One bounded retry from frozen intent

Evaluate the initial functional or object patch once. Freeze changed leaves with original and desired values. Diff only submitted preference subtrees (or the merged outcome); omission of a top-level patch field is not deletion. Reuse existing equality/diff/removal helpers; treat the entire `llm.defaultModel` pair as atomic in diff, coverage, overlap and apply. Keep explicitly changed accompanying scalar profile fields.

**Implicit LLM baseline:** New profiles from GET/create lack `preferences.llm`, while the LLM store already displays and materializes `emptyLlm()`. Extract that existing factory into a small feature-local utility used by both stores (avoid an auth↔LLM store dependency and duplicated model constants). When the first patch contains LLM settings, compare against the effective default LLM value if the complete baseline lacks LLM. On conflict, use the same effective default for comparison and seed a complete fresh LLM subtree from the factory only when applying a real LLM change to a still-absent subtree. This prevents a default pair materialized by Save Thinking from becoming false intent, a first Save Default from conflicting with that same materialization, and a thinking-only retry from emitting an invalid partial LLM object. No default materialization on unrelated saves; preserve complete-snapshot fences.

On first 409:

1. Refetch directly and pass the response through the common revision/session/completeness rule. Stop if the read cannot provide a safe baseline. Never replay on an omitted or unsafe LLM snapshot.
2. Refuse automatic replay if a frozen changed leaf moved remotely to a different value from both its baseline and desired value. Use the existing negative toast with clear reload-or-intentional-resave wording, preserve dirty draft, no modal. Retain same-field preference refusal per Linear; scalar updates retain their existing non-CAS semantics.
3. Apply only outstanding frozen intent leaves (including actual deletions) to the fresh values; do not invoke the updater again. Already-absent Default is no intent; stale siblings survive; already-satisfied leaves need no write. If only scalar fields remain, omit preferences, expected preference UUID and LLM marker. If nothing remains, skip retry entirely. Otherwise send merged preferences with fresh UUID; omit LLM for unrelated writes, or include a complete non-secret LLM replacement with the marker if LLM actually changes. A second 409 stops.
4. Preserve serialized mutations and session guards. This handles a stale first-attempt CAS, not a form whose store already refreshed before submission or a new concurrency protocol for scalar fields.

## Acceptance

- **Backend:** real route + DynamoDB Local standalone E2E proves legacy GET baseline 0, preference PUT increment/UUID rotation, rejected stale UUID without increment, successful fresh retry, non-preference update increment without UUID rotation and final GET. Command/route tests cover conditional username claim, creation, safe omitted-preferences projection, invalid revision/committed success and client field rejection. Leave existing cleanup tests unchanged. See plan for explicitly invoked loopback fixture; no new CI database service.
- **Store:** revision comparison under timestamp skew, delayed/overlapping GET/PUT/409, equal-revision completeness, account isolation, omitted/no-profile recovery. Frozen intent tests cover absent-LLM disjoint thinking/default writes in both orders, absent fresh LLM after unrelated conflict, stale siblings, no-op Default, edit/delete, atomic pair, scalar-only retry, overlap refusal and one retry maximum.
- **Browser:** existing disjoint-thinking, clear-to-Default and no-profile/failed-refresh retry tests stay green. Add one overlapping thinking two-tab scenario: stale B gets 409, no automatic retry, A persists, dirty B sees conflict feedback, explicit resave succeeds. Capture one ~375px screenshot directly in this test/evidence run; inspect against existing layout for legibility and overflow. No mockup or new visual harness.
- **Delivery:** API and web unit/compile/lint/typecheck/build, standalone real API E2E and green existing mocked-settings CI; verify E2E outcomes and visual evidence through available MCP tools (not a particular provider). No native or human acceptance. No credential changes, new assets or new PR.

Implemented and accepted on PR #103 (design-to-impl run, 2026-12-05); evidence and rulings are in the PR body. The one deliberate deviation from §1 is `ReturnValues: 'NONE'` + consistent read instead of `ALL_NEW` (ledger R7).
