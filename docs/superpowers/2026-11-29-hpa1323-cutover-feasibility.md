# HPA-1323 cutover feasibility — PRELIMINARY / UNAPPROVED decision memo

**Date:** 2026-11-29

**Status:** PRELIMINARY / UNAPPROVED. This is decision support only, not the separately reviewed,
complete settlement or storage-isolation design required by the
[design](specs/2026-11-24-hpa1323-server-byok-credentials-design.md) §7, and not approval of any
candidate, exception, migration, deletion, deployment, cleanup, data loss, or live acceptance. It
changes no specification, plan, runbook, handoff, workflow, or product code.

**Evidence boundary:** the original read-only repository inspection was performed at local HEAD
`61f98f58`, with pre-fence writer behavior pinned to `0fe3a4e0`; at that point no AWS account, deployed
resource or state, IAM policy, credential, log, GitHub environment, or live data had been inspected.
Separately authorized, point-in-time metadata was later collected outside that repository-only pass; the
only metadata facts relied on here are the redacted observations stated below. No table rows/items,
CloudTrail logs/events, or provider data were read in that inventory or for this memo. Target-region
queries in that inventory returned zero CloudTrail trails and zero event data stores at that point, and
no logs were read; those results are not proof that historical or other-region audit sources are absent
or that any write settled. Repository evidence still does not prove what is actually deployed or that no
additional writers exist. The prior incident and evidence limits remain those recorded in the
[implementation handoff](2026-11-27-hpa1323-implementation-handoff.md); all local test evidence is
synthetic, mocked, or local, live testing remains deferred, and the runner remains disabled.

## 1. Question and bottom line

Production release and cutover remain blocked. The candidates are **(A)** in-place gated settlement,
**(B)** distinct replacement serving tables plus retirement of the original tables, or **(C)** keeping
cutover blocked. **No candidate is ready.** The absence of an identified settlement proof is not proof
that settlement is impossible; equally, no candidate may advance on unverified assumption, elapsed time,
or a clean scan.

## 2. Binding constraints and non-authorizations

- **Approved storage layout.** TTS ciphertext remains in the existing per-user TTS settings row; only
  LLM credentials move to the approved `vela-llm-credentials` table. The current approval does not
  include a different TTS/profile serving layout; this memo neither approves one nor decides what
  exception a future proposal would require.
- **Named cleanup targets.** The original tables are `vela-profiles` and `vela-tts-settings`. Retired
  plaintext fields are `preferences.llm.keys` and `preferences.llm_keys` in profiles and `api_key` in
  TTS rows. Replacement serving tables alone do not keep those originals clean.
- **Cleanup contract.** The [cleanup runbook](runbooks/2026-11-24-hpa1323-legacy-api-key-cleanup.md)
  permits only targeted conditional `REMOVE`s. It preserves non-secret preferences, TTS selections,
  history, dictionaries, cached audio, S3 objects, ciphertext, revocation generations/tombstones,
  timestamps, and `preferences_version`; it never copies plaintext into ciphertext storage. Users
  re-enter keys, and rotation remains recommended because old backups, caches, and logs may retain
  exposed keys.
- **Gate before update.** An enforced fail-closed admission gate across every mutation route, version,
  direct or background writer, and retry path is required before the first production backend update,
  including blank-key TTS writes and legacy credential-bearing profile writes (or all profile writes),
  the observed direct execute-api endpoint, and the Lambda resource-policy-permitted API Gateway
  invocation paths for `prod` and `test-invoke-stage` on `/api/*`. While closed it must reject new
  mutations without success or new KMS/storage dispatch; closing it does not settle already-dispatched
  writes. It must stay closed through deployment failure, cancellation, rollback, and retries until the
  reviewed design permits opening.
- **No action is authorized here.** This memo does not authorize changing the running API or shared AWS
  state, deploying, scanning or cleaning shared tables, deleting anything, enabling or running live
  acceptance, or accepting data loss. Each requires explicit action-specific authorization.

## 3. Proof obligations

1. **Serving-slot settlement or isolation.** Account for every old dispatched credential write —
   including lost or ambiguous acknowledgements, retries, and legacy TTS writers — and demonstrate each
   cannot later alter serving credential slots.
2. **Cleanup-target non-reintroduction.** Separately prove no old write can reintroduce the retired
   plaintext fields in `vela-profiles` or `vela-tts-settings`, even after the final zero-count scan.
   Serving-slot isolation alone is insufficient.
3. **Release/gate integrity.** The pre-update gate and release interlock must cover replacement of
   pending workflow runs, reruns retaining the original SHA/ref, stale build artifacts, manual dispatch
   attempts including accepted non-main refs, direct deployers, CloudFormation
   failure/cancellation/rollback, and every bypass.
   When verification is unavailable they must fail closed; neither an update nor rollback may silently
   replace or reopen the gate.
4. **Migration candidates only: copy fidelity and indirect-write isolation.** Prove complete copying or
   preservation of all non-secret data, existing ciphertext, and revocation generations/tombstones
   despite in-flight writes, and prove late old writes cannot propagate indirectly through copy/replay,
   before any serving switch.
5. **Migration candidates only: retirement integrity.** Prove retired tables cannot be written,
   recreated under the same name, restored, or re-exposed through rollback in a way that reintroduces
   old writers or plaintext.

A clean scan, successful GET, elapsed time, the configured 60-second Lambda timeout, IAM propagation
delay, CloudTrail observation, or repeated scan is not settlement proof: none fences a later commit.
No complete evidence source or authoritative service-side settlement fence was identified in this
read-only pass. That is a narrow negative result, not impossibility: an authorized inventory might
prove no relevant old dispatch was possible, or a complete settlement/isolation guarantee might be
established and independently reviewed. Neither has happened here.

## 4. Repository-known writer and release facts

Links below resolve to the current tree; writer behavior described at `0fe3a4e0` is pinned baseline
behavior, not a claim about the deployed service.

- **Deployment workflow.** [.github/workflows/deploy.yml](../../.github/workflows/deploy.yml) deploys
  `cdk deploy --all` on pushes to `main` and on `workflow_dispatch`. The workflow condition accepts
  `workflow_dispatch` for non-main refs, but that does not establish that such a dispatch can deploy. At
  the later inventory point, the production environment restricted deployments to protected branches,
  the protected-branch query returned only `main`, and the AWS deployment OIDC trust was scoped to the
  production environment. Stale reruns, direct deployers, and rollback paths remain unblocked by those
  point-in-time observations. The concurrency group does not gate direct deployers, and cancelling a
  workflow does not synchronously stop or roll back a server-side CloudFormation update. GitHub's
  documented default concurrency behavior can replace a pending run in the same group even when
  in-progress cancellation is disabled, and a rerun retains the original SHA/ref. The concurrency setting
  therefore is not a release interlock: pending-run replacement, original-SHA reruns, stale artifacts,
  direct deployers, and actual rollback behavior all require separate controls.
- **Test-invoke permission source.** Both the pinned and current CDK source construct
  `LambdaIntegration(apiLambda)` without overriding `allowTestInvoke`. Installed `aws-cdk-lib`
  `2.277.0` defaults that option to `true`. An offline synthetic template generated a test-invoke
  Lambda permission by default; explicitly setting it to `false` omitted that permission while
  retaining a deployment-stage permission. This does not disable all invocation paths or settle
  writes. An older CDK deployment or rollback could recreate the permission, so a one-time manual
  removal is not a durable release interlock. The synthetic template is not proof of deployed
  CloudFormation state or effective permissions, and no change to the integration is authorized here.
- **Profile plaintext reinsertion.** At `0fe3a4e0`, `preserveStoredLlm()` copies the raw stored `llm`
  subtree into a preference write that omits it, so an unrelated profile preference save can preserve or
  reinsert legacy plaintext. The pinned write that replaces the preferences map is version-conditioned
  (CAS), but the approved cleanup deliberately preserves `preferences_version`; that CAS does not by
  itself fence an old write across the cleanup boundary and cannot silently be given a different version
  contract. Default-only profile creation does not itself introduce plaintext. Any proposed CAS fence
  requires an exact old/direct writer inventory.
- **TTS writes differ by key input.** At `0fe3a4e0`, a nonblank key-bearing TTS save is an unconditional
  update to the original row that sets plaintext `api_key` together with provider/model/voice. A
  blank-key retention write is conditional on the provider and on equality with the previous plaintext
  key; it does not recreate an absent key by itself, so removal defeats that predicate only if plaintext
  cannot be reintroduced. A late nonblank write can restore plaintext and can alter non-secret selections
  while leaving newer ciphertext in place. At the earlier ancestor `834f4d80`, a blank-key save instead
  reads the existing string key and passes it to the same unconditional plaintext update as a nonblank
  save. If such an older write is still outstanding, it could restore the key after cleanup. This source
  history does not establish that the older version was deployed or has a pending write.
- **TTS mixed-version impact.** The current backend encrypts and decrypts with the provider in the KMS
  encryption context. If a late old write changes the row's provider while retaining ciphertext created
  for a different provider, a cache miss should fail KMS decryption before any provider request; the
  route returns a credential-service error on decrypt failure. Cached playback bypasses decryption.
  Settings status checks ciphertext presence, not whether it matches the stored provider, and can still
  report configured. This does not prevent plaintext reintroduction or replace the cutover gate. Local
  tests use mocks and do not establish real KMS or deployed behavior.
- **Known and unknown retries.** The old web query defaults configure one mutation retry, and the old
  TTS settings mutations do not override it. The baseline DynamoDB client also did not disable SDK
  retries. Those are facts about old source, not proof about deployed behavior: actual shipped clients,
  effective SDK settings, Lambda asynchronous sources, direct IAM writers, and older reachable versions
  remain uninventoryed. Source defines one 60-second Lambda behind a REST API proxy with no aliases,
  extra stages, or function URLs, but that does not establish the actual AWS surface.

## 5. Candidates compared

### A. In-place gated settlement

This candidate stays inside the approved storage layout. It also carries the full proof burden on the
original tables: under that layout the serving TTS ciphertext row would remain the row old key-bearing
writers target with unconditional writes, and profiles would remain in `vela-profiles`.

The open gap is not a declared impossibility. No complete source of already-dispatched or
unknown-outcome requests and no authoritative service-side settlement fence has been identified. A
remains potentially viable if an authorized inventory proves no relevant old dispatch was possible or a
complete settlement/isolation guarantee is established and independently reviewed; neither is currently
available. Principal-scoped denies may block future attempts if they are actually applied to every
relevant principal and resource, but IAM/resource-policy propagation is eventually consistent and no
cancellation of already-admitted writes is established. At the later inventory point, neither legacy
table had a DynamoDB resource policy. Resource-policy changes are eventually applied, and AWS documents
that the account root principal can remove a DynamoDB table resource policy even when that policy
explicitly denies root; any policy gate must therefore govern control-plane removal and emergency
authority. DynamoDB attribute conditions enumerate top-level attributes, so they cannot selectively
forbid nested legacy keys while allowing the containing `preferences` map. A blanket `api_key` control
must also account for the strict runtime's legitimate removal of that attribute.

#### Exploratory TTS type guard — unreviewed

A new global secondary index could declare the top-level `api_key` attribute as `Number`, making the
pinned old TTS writer's string value incompatible with its index key schema. This also applies to the
string copied into an unconditional blank-key save at `834f4d80`. AWS documents that, after
backfilling, writes to items that violate an index's key schema are rejected. At the later metadata
check, the TTS table had no secondary indexes and `api_key` was not an existing index-key definition.
This is a research candidate, **not** a proposed or authorized table update:

- The documentation does not establish whether an incompatible write already admitted before index
  activation can commit after activation. During backfill, some violating writes may succeed; an
  `ACTIVE` observation alone is not yet accepted as a settlement proof.
- Existing invalid-key items remain in the table but are omitted from the index. Other updates to
  those items can be rejected, and compatibility of targeted key removal and new credential writes has
  not been verified. A clean index is not a clean base table.
- An index key is projected into the index even with `KEYS_ONLY`. Any existing or later numeric
  `api_key` value could therefore be copied into the index, so secret containment must be proven for
  all stored types and writers. A sparse composite index might avoid some projections, but its
  validation and absence assumptions are unverified.
- This does not guard nested profile fields, valid non-string `api_key` values, other direct mutations
  to the TTS row, or control-plane removal of the index. Simulated deploy/CloudFormation role
  permissions include table updates; effective permissions and emergency authority remain incomplete.
- Creating an index modifies the existing table, adds a resource, backfills table data, and can affect
  availability and cost. It is outside the approved additive-only bootstrap and requires a separately
  reviewed design and specific authorization. Rollback must not remove a relied-upon guard.

The pre-update admission gate, profile cleanup proof, direct-writer controls, and proof of settlement
or non-reintroduction remain mandatory. No index, local fixture, or production data test has been
created for this idea.

#### Exploratory profile version type guard — unreviewed

In the pinned `0fe3a4e0` route, every preferences update requires an observed version and the storage
update writes a new UUID string to the top-level `preferences_version`. An index declaring that
attribute as `Number` could reject that particular writer's versioned preferences updates after
backfill, including updates against a missing row. The later metadata check found no secondary index or
existing index-key definition for `preferences_version` on the profile table.

This is not a solution for profiles as approved. The new backend also writes UUID strings to that
attribute, and the cleanup contract explicitly preserves it. A usable variant would need a separately
approved version-storage and cleanup change, a safe preservation or migration of existing versions,
and unchanged external concurrency behavior. Existing string-version rows could block otherwise
unrelated updates until repaired. The index can copy valid numeric values and user identifiers, and
building it reads the table; privacy, availability, cost, rollback, and control-plane risks need review.
Older or direct writers that replace `preferences` without writing the version remain a bypass. In
particular, the repository version `52d9b882^` accepts LLM keys in preferences and issues an
unconditional profile update without setting `preferences_version`. If such a write can still commit
after the guard is active, an item with a missing or valid numeric version does not violate this index.
The same version also creates default profiles using an unconditional `PutItem` without a version
attribute; a delayed put could replace a subsequently created profile without violating that index.
These are repository counterexamples, not evidence that this version was deployed or has a pending
write. Indexing `preferences` itself with an incompatible scalar type would instead reject the
supported preferences map, including targeted cleanup that leaves the map in place, and would require
a different, separately approved storage and cleanup design.

As with the TTS candidate, the effect on already-admitted writes has not been established, and no
index or data test has been created. Both candidates remain unreviewed and do not release the cutover
hold.

#### Questions requiring authoritative clarification

Before either guard could be evaluated as a cutoff, ask AWS for guarantees applicable to the actual
single-item operations and an existing table:

1. If an `UpdateItem` carrying an index-key type violation was admitted before or during backfill,
   can it commit after `DescribeTable` first reports the index `ACTIVE`? What supported observation,
   if any, proves all such attempts have committed or cannot commit?
2. For an existing row whose index key has the wrong type, does an atomic update that removes that
   key while preserving the other attributes succeed? Do the same validation and cutoff guarantees
   apply to `PutItem`, `UpdateItem`, batch, transaction, and PartiQL writes?
3. With a composite index missing one key attribute, is the type of the other key attribute still
   enforced on every write, and can any qualifying key material be copied during backfill or retained
   after an index change?
4. Can metadata report an index as `ACTIVE` after deletion or rollback has begun, and what supported
   mechanism prevents its removal while the guard is relied upon?

Do not send production credentials or rows. This list is a draft, not an instruction or authorization
to open a support case, alter a table, or perform an experiment.

### B. Distinct serving tables plus retirement

Distinct serving tables could isolate new serving state only if inventory and enforcement prove every
old writer — including direct IAM writers and older deployed versions — is actually unable to target the
replacement tables directly or indirectly through copy/replay. Source inspection alone cannot prove
that. While the original tables exist, unresolved old writes can still land in `vela-profiles` and
`vela-tts-settings`; both remain named cleanup targets requiring their own non-reintroduction proof, so
moving serving state does not itself reduce that obligation. Retirement would need its own proof.

A migration must also prove complete copying or preservation of all non-secret data in scope, including
profile preferences and TTS selections, and of existing ciphertext and revocation generations/tombstones,
despite in-flight writes. Deleting a table is not targeted field cleanup, and a missing table is not a
zero-count scan. DynamoDB may accept writes while a table is `DELETING`; PITR or backups can retain
plaintext; and restore/name-reuse/rollback paths can re-expose old writers. A later retry or new attempt
might target a recreated same-named table, but this memo makes no claim that an already-accepted write
necessarily retargets it. Destructive table deletion is not
authorized or recommended.

### C. Keep cutover blocked

This adds no new storage or migration risk and is the safest current posture. It is not cost-free: any
existing legacy plaintext remains unremediated and may remain in historical backups, caches, or logs;
the server-side credential feature cannot ship, and the security defect stays open. It is the default
while the proof and gate obligations remain unmet.

## 6. Inventory, permissions, and controls still incomplete

The original repository-only pass verified none of the external inventory facts. The later authorized
metadata inventory was point-in-time and partial: it did not read table items, logs/events, or provider
data, and it does not prove inventory completeness, effective permissions, settlement, or absence of
other writers. In particular, target-region queries at that point returned zero CloudTrail trails and
zero event data stores, with no logs read; that is not proof that historical or other-region audit
sources are absent or that any write settled.

Still incomplete or unverified: complete account/region/table ARN/ID and backup/PITR posture; the
deployed stage, alias, function-URL, direct-invoke, asynchronous/background surface and data-plane
logging; every human, role, pipeline, or service principal able to write either original table; complete
GitHub environment/deployment-role posture; prior workflow attempts, outcomes, reruns, and artifacts;
reachable older versions; deployed SDK behavior and compatibility; and control-plane authority for
policy, rollback, and emergency paths.

Consequently, actual permission and rollback requirements are unknown. They must not be reduced to
scan/conditional-update permission on the two existing tables. Any cutover also needs authorized
inventory, release gates, and policy controls appropriate to the reviewed design; a migration design may
additionally need resource, backup, restore, and retirement controls.

## 7. Approval boundary and conclusion

No candidate is approved. Any concrete departure from the approved storage layout, any new resource,
any destructive action, or any acceptance of incomplete non-secret data remains outside current
authorization unless separately and specifically approved. This memo does not decide whether any
particular migration exception is necessary, and no exception is sufficient: the settlement/isolation,
cleanup-target, release-gate, copy-fidelity, and retirement obligations still apply as relevant.

Production release and cutover remain blocked exactly as the design §7, plan, runbook, and handoff
state. This memo adds no authorization and removes none.

## 8. References

AWS and GitHub documentation:

- [DynamoDB read consistency](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.ReadConsistency.html) —
  a committed read does not prevent a later modification.
- [DynamoDB error handling](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Programming.Errors.html) —
  a single-item write failure may have succeeded or failed.
- [DynamoDB Scan](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_Scan.html) — even
  strongly consistent scans are not table-wide snapshots.
- [IAM troubleshooting](https://docs.aws.amazon.com/IAM/latest/UserGuide/troubleshoot.html) — IAM changes
  propagate eventually.
- [DynamoDB fine-grained conditions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/specifying-conditions.html) —
  `dynamodb:Attributes` uses top-level attribute names.
- [DynamoDB online index operations](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/GSI.OnlineOps.html) —
  index creation/backfill and rejection of index-key schema violations.
- [DynamoDB secondary indexes](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/SecondaryIndexes.html) —
  index keys and projected attributes are copied into the index.
- [DynamoDB resource policies](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_PutResourcePolicy.html) —
  policy application is eventually consistent.
- [DynamoDB resource-policy deletion](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_DeleteResourcePolicy.html) —
  the account root principal can delete a table policy even when it explicitly denies root.
- [Lambda asynchronous invocation error handling](https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-error-handling.html) —
  asynchronous retries and duplicate delivery.
- [DynamoDB DeleteTable](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_DeleteTable.html) —
  reads and writes may continue while a table is `DELETING`.
- [DynamoDB point-in-time recovery](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/PointInTimeRecovery.Tutorial.html) —
  backup/restore handling relevant to retained plaintext.
- [GitHub Actions concurrency](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency) —
  default behavior for pending runs in a concurrency group.
- [GitHub Actions reruns](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs) —
  reruns use the original SHA/ref.

Repository references:

- [Design §7](specs/2026-11-24-hpa1323-server-byok-credentials-design.md),
  [implementation plan](plans/2026-11-24-hpa1323-server-byok-credentials.md),
  [cleanup runbook](runbooks/2026-11-24-hpa1323-legacy-api-key-cleanup.md), and
  [implementation handoff](2026-11-27-hpa1323-implementation-handoff.md)
- Writer examples (current-tree links; pinned behavior at `0fe3a4e0` is described above):
  [profile-preferences.ts](../../apps/vela-api/src/profile-preferences.ts),
  [profiles.ts](../../apps/vela-api/src/routes/profiles.ts), and
  [dynamodb.ts](../../apps/vela-api/src/dynamodb.ts)
- Fixed names and deployment surface: [database-stack.ts](../../packages/cdk/lib/database-stack.ts),
  [api-stack.ts](../../packages/cdk/lib/api-stack.ts), and
  [deploy.yml](../../.github/workflows/deploy.yml)
