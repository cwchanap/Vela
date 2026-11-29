# HPA-1323 cutover feasibility — PRELIMINARY / UNAPPROVED decision memo

**Date:** 2026-11-29

**Status:** PRELIMINARY / UNAPPROVED. This is a decision-support memo, **not** a complete
cutover design, not the "separately reviewed, complete settlement or storage-isolation design"
the [design](specs/2026-11-24-hpa1323-server-byok-credentials-design.md) §7 requires, and not an
approval of any candidate, exception, migration, deletion, or data loss. It changes no
specification, plan, runbook, handoff, workflow, or product code.

**Evidence boundary:** read-only inspection of this repository at local HEAD `61f98f58`, with
pre-fence writer behavior taken from the pinned baseline `0fe3a4e0`. No AWS account, deployment
state, IAM policy, credential, log, or live data was inspected. Repository evidence does not
prove what is actually deployed or that no additional writers exist. The prior test-scope
incident and the exact status of real acceptance evidence are cited only through the
[implementation handoff](2026-11-27-hpa1323-implementation-handoff.md) (see its "Evidence and
incident" and "Ordered release gates" sections); nothing here strengthens or weakens that
evidence, and all local test evidence remains synthetic, mocked, or local — not live acceptance.

## 1. Question

Production cutover is blocked. Three candidates exist: **(A)** in-place gated settlement in the
existing tables, **(B)** distinct replacement serving tables plus retirement of the original
tables, or **(C)** keeping the cutover blocked. This memo compares what each candidate must
prove, what each actually isolates, and what each costs. **No candidate is ready.**

## 2. Approved constraints this memo may not weaken

- **No TTS migration.** The approved storage layout keeps TTS ciphertext in the existing
  per-user TTS settings row; only LLM credentials move to the new `vela-llm-credentials` table
  (design §3, [plan constraints](plans/2026-11-24-hpa1323-server-byok-credentials.md)). Any
  distinct replacement TTS or profile serving table is an exception requiring separate approval.
- **Named cleanup targets.** The original tables are `vela-profiles` and `vela-tts-settings`
  (hardcoded in [packages/cdk/lib/database-stack.ts](../../packages/cdk/lib/database-stack.ts)).
  The retired plaintext fields are `preferences.llm.keys` and `preferences.llm_keys` in profile
  rows and `api_key` in TTS rows, per the
  [cleanup runbook](runbooks/2026-11-24-hpa1323-legacy-api-key-cleanup.md). Cleanup uses targeted
  conditional `REMOVE`s only; users re-enter keys; plaintext is never copied into ciphertext
  storage. Replacement serving tables alone do not keep these originals clean.
- **Cutover stays blocked** until both proof obligations in §3 below are satisfied, and the
  fail-closed gate is enforced before the first backend update. No destructive table deletion
  is authorized anywhere in the current design, plan, or runbook.

## 3. Proof obligations any cutover candidate must satisfy

1. **Settlement/isolation for serving slots.** Account for every old dispatched credential
   write — including lost or ambiguous acknowledgements, retries, and legacy TTS writers — and
   demonstrate each cannot later alter the serving credential slots.
2. **No reintroduction in cleanup targets.** Separately prove no old write can reintroduce
   `preferences.llm.keys` or `preferences.llm_keys` in `vela-profiles`, or `api_key` in
   `vela-tts-settings`, even after the final zero-count scan. Serving-slot isolation alone is
   explicitly insufficient.
3. **Enforced fail-closed gate before the first backend update.** The gate must cover every
   route, version, direct or background writer, and retry path. Its safety must be **independent
   of deployment outcomes**: closure and continued closure may not depend on any deployment
   succeeding, failing, being cancelled, or rolling back, and neither an update nor a rollback
   may silently replace or reopen it.
4. **(Migration candidates only) copy fidelity.** Prove a complete copy of all non-secret data
   despite in-flight writes, before any serving switch.
5. **(Migration candidates only) retirement integrity.** Prove retired tables cannot be written,
   recreated under the same name, restored, or re-exposed through rollback in a way that
   reintroduces old writers or plaintext.

A clean scan, a successful GET, elapsed time, the configured 60-second Lambda timeout, IAM
propagation delay, CloudTrail observation, or a repeated scan is **not** a proof of settlement:
none of them fences a write that commits afterwards. This memo makes **no blanket claim that AWS
can or cannot guarantee the fate of unknown in-flight requests**; no authoritative evidence
source or service-side settlement fence either way has been identified in this read-only pass.

## 4. Repository-known old writers and failure examples

From the pinned baseline `0fe3a4e0` (paths below resolve to the current tree; the cited
behavior is the pre-fence baseline behavior):

- **Profile plaintext reinsertion.** `preserveStoredLlm()` in
  [apps/vela-api/src/profile-preferences.ts](../../apps/vela-api/src/profile-preferences.ts)
  copies the raw stored `llm` subtree into any preference write that omits it, so an unrelated
  preference save through
  [apps/vela-api/src/routes/profiles.ts](../../apps/vela-api/src/routes/profiles.ts) can preserve
  and reinsert legacy plaintext keys after they were removed. The preference CAS helps only if
  all writers and profile-creation paths are accounted for.
- **Unconditional TTS plaintext writes.** `ttsSettings.put` in
  [apps/vela-api/src/dynamodb.ts](../../apps/vela-api/src/dynamodb.ts) issues an unconditional
  `UpdateItem` setting plaintext `api_key` together with provider/model/voice on the original
  TTS row — the same row the approved design keeps serving from. A late write can restore
  plaintext, and can also overwrite non-secret selections while leaving newer ciphertext in
  place.
- **Retries were not disabled.** The baseline DynamoDB client construction sets no single-attempt
  configuration, so SDK-level transparent replays apply; browser retries, Lambda asynchronous
  retry sources, direct IAM writers, and older still-reachable deployed versions are additional
  write paths that source inspection cannot enumerate.
- **Deployment path is not a gate.**
  [.github/workflows/deploy.yml](../../.github/workflows/deploy.yml) deploys `cdk deploy --all`
  on push to `main` or `workflow_dispatch`. Its concurrency group serializes workflow runs but
  does not gate direct deployments, and its own comment notes a cancelled in-flight deploy can
  leave a server-side stack update racing the next run — cancellation is not synchronous
  server-side.
- **Single serving surface in source.**
  [packages/cdk/lib/api-stack.ts](../../packages/cdk/lib/api-stack.ts) defines one 60-second
  Lambda behind a REST API `ANY /api/{proxy+}` proxy, with no aliases, extra stages, or function
  URLs in source. Absence from this source does not establish absence in the actual AWS account.

## 5. Candidates compared

### A. In-place gated settlement

Keep serving in the existing tables; close the gate; prove every in-flight old write settled;
clean; open.

- **Isolates nothing new.** In the approved design, LLM serving is already assigned to the
  separate credentials table, but TTS ciphertext keeps serving from the original TTS row — the
  exact row old unconditional writers target — and profiles keep serving from `vela-profiles`.
  Both proof obligations 1 and 2 must be met in full, on the original tables.
- **Open proof gap.** No complete source of already-dispatched and unknown-outcome requests and
  no authoritative service-side settlement fence is identified. IAM attribute conditions cannot
  selectively forbid the nested legacy keys while allowing the containing `preferences` map,
  because DynamoDB fine-grained attribute conditions enumerate only top-level attribute names
  (references §9).
- **Constraint fit:** the only candidate fully inside the approved layout — no migration or new
  resource exception needed.

### B. Distinct serving tables plus retirement

Serve profiles/TTS settings from new tables; retire `vela-profiles` and `vela-tts-settings`.

- **What it isolates:** new serving state — including the TTS ciphertext row — moves to tables
  old writers do not target, so serving-slot correctness no longer depends on settling unknown
  in-flight writes to the old tables (obligation 1 for serving slots).
- **What it does not isolate or resolve:** unresolved late writes still land in **both** old
  targets, which remain the named cleanup targets — plaintext can be reintroduced there after
  any final scan of them, so obligation 2 survives migration unchanged. Retirement itself is not
  a write fence: DynamoDB may continue to accept writes on a table in `DELETING` state until
  deletion completes (references §9). **Name reuse and rollback** — recreating a same-named
  table, restoring a backup, or rolling back to an old backend that writes the old names — must
  be separately prevented and proven. **Data-copy fidelity** — copying non-secret profile and
  TTS selection data while writes are in flight cannot be proven complete from scans, because a
  committed read does not prevent subsequent modification; an incomplete copy is user data loss.
- **Constraint fit:** requires the explicit exceptions enumerated in §7. Destructive table
  deletion is not authorized and is not recommended here.

### C. Keep the cutover blocked

- **What it isolates:** nothing — but it also risks nothing new. It is the safest posture under
  the current constraints and requires no proof beyond maintaining the block and the closed
  gate once established.
- **Cost:** legacy plaintext remains at rest in the original rows (and in historical backups,
  caches, and logs — rotation on re-entry is already recommended); the server-side credential
  feature cannot ship to production; the security defect this ticket exists to fix stays open
  indefinitely. This is a real cost, not a free option.

### Impact, permissions, maintenance

| Aspect                     | A — in-place settlement                                            | B — replacement tables + retirement                                                         | C — stay blocked                                    |
| -------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| User impact during cutover | Gate rejects mutations; the proposed 503 control blocks even reads | Same gate requirement, plus copy/switch window risks to non-secret data                     | None new; feature unavailable                       |
| AWS permissions needed     | Scan/conditional-update on the two existing tables only            | Create/write new tables, extended operator rights; any delete right is a separate exception | None beyond existing operations                     |
| New resources              | None beyond the already-approved LLM table/KMS key                 | At least two serving tables — an unapproved resource exception                              | None                                                |
| Ongoing maintenance        | Lowest; no dual-running storage                                    | Highest: parallel tables, retirement watch, name-reuse/restore/rollback prevention          | Plaintext exposure persists; rotation advice stands |
| Proof burden               | Obligations 1–3, none currently met                                | Obligations 1–3 plus 4–5; obligation 2 not reduced                                          | None new                                            |
| Exceptions required (§7)   | None for layout; proof gap unresolved                              | TTS migration, new resources, possibly deletion and data-loss acceptance                    | None                                                |

## 6. Inventory and external operator facts needed before any candidate can advance

None of these exist in the repository; each requires explicit, action-specific authorization to
inspect, and this memo performs no such inspection:

- Actual deployed API surface: stages, direct invoke paths, aliases, function URLs, event-source
  or asynchronous invocation sources, and whether any older unfenced backend version remains
  reachable.
- Every IAM principal (human, role, pipeline, or otherwise) able to write `vela-profiles` or
  `vela-tts-settings` directly, and what data-plane logging, if any, covers those tables.
- Concrete retry sources in practice: deployed artifact SDK retry behavior, live Lambda async
  retry configuration, and client/browser retry behavior against the production endpoint.
- The true account/region/operator identity and deployment-role posture the runbook's
  `--expected-account` check assumes.
- Whether any enforcement mechanism for retirement (for example a table-wide write deny) could
  be verified tightly enough to satisfy obligation 2, given that IAM changes propagate
  eventually and enforcement timing is itself unproven. This is an open question, not a
  proposal.

## 7. Exact exceptions the user must approve before migration can even be considered

None of these are granted or recommended by this memo; each is a separate, specific approval:

1. **TTS migration exception** — moving TTS ciphertext/selection serving out of the existing
   per-user settings row, overriding the approved storage layout.
2. **New-resource exception** — replacement serving tables beyond the already-approved LLM
   credentials table and KMS key.
3. **Destructive-action exception** — any deletion of `vela-profiles` or `vela-tts-settings`
   (or any other table), each action individually. Nothing here recommends deletion.
4. **Data-loss acceptance exception** — any approach that knowingly accepts an incomplete copy
   or abandonment of non-secret user data. Nothing here recommends accepting data loss.

## 8. What this memo does not conclude

- No candidate — A, B, or C — is ready, and this memo is not evidence for any of them.
- No claim is made that AWS can or cannot guarantee the fate of unknown in-flight requests;
  that question is unresolved in both directions.
- No recommendation to delete any table, retire any writer, deploy any backend, run any
  cleanup, or accept any data loss is made; each requires separate specific approval.
- Production cutover remains blocked exactly as the design §7, plan, runbook, and handoff
  already state; this memo adds no new authorization and removes none.

## 9. References

AWS documentation (public, read-only access only):

- [DynamoDB read consistency](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.ReadConsistency.html) —
  read-committed isolation does not prevent modification of the item immediately after the read.
- [DynamoDB error handling](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Programming.Errors.html) —
  a 500 on a single-item write means the operation may have succeeded or failed; retries need
  conditions/re-reads.
- [IAM troubleshooting — changes not always immediately visible](https://docs.aws.amazon.com/IAM/latest/UserGuide/troubleshoot.html) —
  IAM changes propagate eventually; verify propagation before production workflows depend on it.
- [DynamoDB fine-grained IAM conditions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/specifying-conditions.html) —
  `dynamodb:Attributes` enumerates top-level attribute names only; nested attributes are
  represented by their top-level parent.
- [Lambda asynchronous invocation error handling](https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-error-handling.html) —
  async errors retry up to two more times by default and the queue is eventually consistent, so
  duplicate delivery occurs.
- [DynamoDB DeleteTable](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_DeleteTable.html) —
  DynamoDB might continue to accept reads and writes on a table in `DELETING` state until
  deletion completes.

Repository (relative paths; behavior at pinned baseline `0fe3a4e0` where noted):

- [Design, §7 profile boundary and breaking cutover](specs/2026-11-24-hpa1323-server-byok-credentials-design.md)
- [Implementation plan, constraints and Task 7 gates](plans/2026-11-24-hpa1323-server-byok-credentials.md)
- [Legacy API-key cleanup runbook](runbooks/2026-11-24-hpa1323-legacy-api-key-cleanup.md)
- [Implementation handoff — evidence, incident, and release gates](2026-11-27-hpa1323-implementation-handoff.md)
- [apps/vela-api/src/profile-preferences.ts](../../apps/vela-api/src/profile-preferences.ts),
  [apps/vela-api/src/routes/profiles.ts](../../apps/vela-api/src/routes/profiles.ts),
  [apps/vela-api/src/dynamodb.ts](../../apps/vela-api/src/dynamodb.ts) — baseline writer examples
- [apps/vela-api/scripts/remove-legacy-api-keys.ts](../../apps/vela-api/scripts/remove-legacy-api-keys.ts) —
  bounded cleanup script the runbook governs
- [packages/cdk/lib/api-stack.ts](../../packages/cdk/lib/api-stack.ts),
  [packages/cdk/lib/database-stack.ts](../../packages/cdk/lib/database-stack.ts),
  [.github/workflows/deploy.yml](../../.github/workflows/deploy.yml) — serving surface, fixed
  table names, and deployment path
