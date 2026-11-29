# HPA-1323 live-isolation feasibility — PRELIMINARY / UNAPPROVED decision memo

**Date:** 2026-11-29

**Status:** PRELIMINARY / UNAPPROVED. This is a decision-support memo, **not** an executable
test suite, not the "separately reviewed design" the
[design](specs/2026-11-24-hpa1323-server-byok-credentials-design.md) §8 requires, and not an
authorization to run, create, modify, or delete any AWS resource, user, or credential. It
changes no specification, plan, handoff, live entrypoint, or product code.

**Evidence boundary:** read-only inspection at local HEAD `97656298`, building on the read-only
isolation research in the ignored SDD ledger. No AWS account, cloud resource, credential chain,
or provider was inspected or contacted. The named live-test, resource-name, provider-key, and
AWS credential environment variables are unset in the authoring shell, but the AWS credential
chain, profile files, and actual account identity were **not** checked; unset variables do not
establish that no credential or account access exists.

## 1. Approved constraint and hard stop

The approved live scope is: **one dedicated Cognito test account**, local web/Hono servers, and
the **actual shared AWS resources**, with only an additive DatabaseStack bootstrap permitted
(design §8 "Real integration path",
[plan](plans/2026-11-24-hpa1323-server-byok-credentials.md) constraints). The live suite is
unconditionally disabled: `refuseLiveByok()` in `apps/vela/e2e-live/liveByokDisabled.ts` throws
from the package preflight (`preflight-gate.ts`), `playwright.byok.config.ts`, and
`byok-live.spec.ts`; it must not be removed before a complete reviewed design. The environment
is shared with production: only the test account's rows and uniquely test-created artifacts may
be touched, with no shared-table scans or cleanup.

## 2. Write paths any runner must isolate (verified in code)

- `apps/vela-api/src/routes/chat-history.ts` derives the message partition key as
  `sha256(JSON.stringify([userId, threadId]))`. A DynamoDB policy scoped to the Cognito subject
  via `dynamodb:LeadingKeys` does not automatically constrain rows whose partition key is that
  hash; per AWS's IAM documentation, `ForAllValues` conditions evaluate true when the key is
  absent from the request, so scans are not fenced by `LeadingKeys` at all.
- `apps/vela-api/src/routes/profiles.ts`: profile GET **creates** a missing profile; loading a
  page is not read-only.
- `apps/vela-api/src/routes/tts.ts`: cache objects live at `tts/{userId}/{vocabularyId}/{settingsHash}`.
  Isolation needs an enforceable test-owned S3 prefix, not a list of URLs the runner remembers.
- `apps/vela-api/src/dynamodb.ts` instantiates DynamoDB clients at module load, and
  `apps/vela-api/src/index.ts` statically imports the route modules **before** its development
  dotenv handling. Endpoint, credential, and table overrides must be fixed before module loading;
  late overrides are not proof of actual routing.
- Credential writes are conditional single-wire-attempt `UpdateItem`s; ambiguous outcomes
  (timeout, lost acknowledgement) are **unknown**, not absent. Concurrent same-generation saves
  are last-commit-wins. A clean read, an apparently empty account, or a ciphertext readback
  cannot prove exclusive ownership or settlement.

## 3. Candidates

**(A) Shared tables, dedicated subject, constrained runner role.** Could reduce blast radius
only if the effective runner role is verifiably bounded to the test subject's rows and
test-owned objects across **all** services (including hashed chat keys, batch/transaction/scan
bypasses), every SDK client's credential chain and endpoints are verified before startup, and
all other writers — other users, background writers, previously accepted in-flight writes,
same-subject concurrent sessions — are demonstrably excluded or accounted for. Restricting
production IAM/table policies may itself violate the additive-only bootstrap. No such proof
exists yet; this memo does not claim the candidate is impossible — only that ownership under
concurrency and ambiguous outcomes is unproven.

**(B) Per-run resources or a separate AWS sandbox.** Test-owned tables, bucket, KMS key, and
Cognito pool (or a separate account) could avoid shared-data writes, but require an explicit
exception to the approved shared-resource/additive-only plan and a separately reviewed
ownership design. The evidence differs in kind: it would not exercise production table identity,
production Lambda IAM, or production configuration. Sandboxed local Hono evidence already does
not prove deployed Lambda behavior; changing the acceptance scope needs explicit separate human
approval, not an implementer decision. Retained per-run resources carry cost and lifecycle
obligations; deleting them still needs action-specific authorization. This memo does not claim
the candidate is safe.

**(C) Simple conditional cleanup or clean reads.** Insufficient: existing writers do not
uniformly carry a test-ownership fence, a concurrent or delayed writer can act between
observation and mutation, and a read showing absence proves nothing about in-flight writes.

## 4. Actions needing later action-specific approval

A viable design must enumerate, per AWS service, the exact actions, resources, and principal:
target account/region identity (e.g. `sts:GetCallerIdentity` attestation), `cognito-idp:Admin*`
operations on the pool, `dynamodb:GetItem/PutItem/UpdateItem/DeleteItem/Query/Scan/Batch*/Transact*`
per named table, `kms:Encrypt/Decrypt` on the credentials key, and `s3:GetObject/PutObject/DeleteObject/ListBucket`
on the audio bucket and `tts/` prefix. Each carries distinct risk: unintended shared-data
mutation, real provider API spend, KMS/S3/storage cost for retained resources, and IAM-change
blast radius. None is approved here. Provider keys must never be pasted into chat; keys stay in
runner env only, and no log, report, trace, video, HAR, or screenshot may contain keys, JWTs,
raw rows, ciphertext, or request bodies.

## 5. Retention default and gates for a viable runner

Default is **safe retention: no cleanup** unless separately authorized. Fence tombstones are
permanent; nothing is deleted merely because a run believes it owns it. Minimum gates before
any design could be reviewed: fail-closed preflight attesting account/region, resource names,
and subject before any server start or mutation; proof of write ownership under concurrency and
unknown outcomes for every touched resource; verified pre-import endpoint/credential routing;
secret-safe diagnostics; scoped, race-safe cleanup of provably test-owned artifacts only; and a
separate check that deployed-Lambda properties still require post-deployment verification.

## 6. References

- [Design §8](specs/2026-11-24-hpa1323-server-byok-credentials-design.md) and
  [implementation handoff](2026-11-27-hpa1323-implementation-handoff.md) (ordered release gates).
- [DynamoDB fine-grained access control](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/specifying-conditions.html)
  and [IAM condition element evaluation](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_elements_condition.html).

No candidate above is an approved live-test design or permission to run one.
