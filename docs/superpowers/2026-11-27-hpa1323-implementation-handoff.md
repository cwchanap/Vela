# HPA-1323 Implementation Handoff

## Status

Work remains on the existing draft [PR #106](https://github.com/cwchanap/Vela/pull/106),
branch `docs/hpa-1323-server-byok-credentials`. The implementation is **not ready**
and must not be merged, deployed, or treated as accepted. The PR title and body
still describe the original design-only revision and must be updated before the
implementation is published for review.

## Whole-branch review fix wave

The local review wave fixes cleanup identity verification, cache replay after
TTS key removal, stale initial Settings metadata, the profile-recovery fence,
and mocked purpose/subject and concurrent-session regressions. Production
cleanup now requires `--expected-account` and `bun --no-env-file`; follow the
updated runbook. No cleanup or cloud call was performed for this wave.

**Mutation timeout remains a merge blocker.** An ambiguous credential write is
guarded and visibly marked unknown while this page remains alive, even after
Settings remounts. A fresh metadata read is informative, not proof that an
earlier write cannot still commit. The in-memory guard does not survive a full
page reload or coordinate other tabs/devices, and no fixed delay has been
proven to bound every queued request and downstream DynamoDB commit. This
partial mitigation is not an end-to-end serialization guarantee. Resolve the
architecture and establish a provable safe recovery before merge; do not
represent the Lambda timeout or an arbitrary waiting period as that proof.

The authoritative requirements remain the
[design](specs/2026-11-24-hpa1323-server-byok-credentials-design.md) and
[implementation plan](plans/2026-11-24-hpa1323-server-byok-credentials.md).
Those files were not rewritten during implementation. Keep all work on this
branch and PR. The local worktree used for this work is
`/Users/chanwaichan/orca/workspaces/Vela/docs-hpa-1323-server-byok-credentials`.

At the start of Task 7, local implementation/review commits reached
`4b64228ab328976924723d9fc7d91cbca608c431` (`4b64228a`). The remote PR head was
still `3d4ec60ff6da2075caa1071998d4321ca64a281f` (`3d4ec60f`), so the remote
branch and CI evidence were stale relative to local work. No push was performed
in Task 7.

## Implemented and reviewed local work

The branch now contains the server-side BYOK implementation across the shared
contracts, API, web client, mobile error mapping and CDK infrastructure:

- additive LLM credential contracts/table, retained KMS key, Lambda
  configuration and scoped IAM permissions;
- KMS-backed credential encryption/decryption, authenticated LLM credential
  save/status/remove routes, ciphertext-backed TTS settings and backend
  credential resolution for chat, dictionary analysis and TTS;
- removal of saved keys from profile responses and ordinary inference request
  contracts, while retaining non-secret model/thinking/voice preferences and
  profile CAS behavior;
- Settings, Chat and model-picker use of per-user credential metadata,
  including signed-out/account-switch handling and independent LLM/TTS keys;
- bounded legacy plaintext cleanup tooling and its post-deployment runbook;
- migration of the mocked browser suite to the server-BYOK contract.

Scoped reviews approved the Task 1 and Task 2 implementations after fixes, the
coordinated Tasks 3-4 implementation after two fix rounds, and the Task 5
cleanup implementation after two fix rounds. Task 6's mocked migration was
reviewed and completed. Task 6 round 4 approved only the containment decision
that removed the unsafe live journey; it did **not** approve live acceptance.

Task 7 also removed the now-unused `@aws-sdk/client-kms`,
`@aws-sdk/client-s3` and `@aws-sdk/client-sts` web-workspace devDependencies.
Those packages had no remaining web callers after the unsafe runner was
removed. The API workspace retains its actual KMS/S3 dependencies.

## Approved DynamoDB Local fixture result

After explicit user approval, a new DynamoDB Local container was started with a
loopback endpoint and dummy credentials. The Task 5 fixture runner created two
fresh uniquely named fixture tables, seeded synthetic rows, and completed
dry-run → apply → dry-run successfully:

- first dry-run: 3 legacy profile fields and 2 legacy TTS fields detected, with
  no writes;
- apply: the same 3 profile fields and 2 TTS fields removed;
- second dry-run: zero remaining legacy fields;
- non-secret data, timestamps/`preferences_version`, clean rows and ciphertext
  verified unchanged;
- the runner deleted only the two fixture tables it had created.

The fixture container's new volume initially required ownership correction to
UID/GID 1000 before DynamoDB Local could open its SQLite database. No shared
AWS table was scanned or mutated. This local fixture result does not perform or
authorize production cleanup.

## Disabled live BYOK suite — containment only

The previously authored live BYOK journey was unsafe and has been removed. The
repository-owned package preflight, `playwright.byok.config.ts`, and
`e2e-live/byok-live.spec.ts` now all invoke one unconditional refusal before
importing SDKs, reading live configuration, constructing servers,
authenticating, or making requests. There is no environment override.

Offline regression coverage verifies that those entry points fail closed with
no environment, with a complete synthetic environment, and with endpoint/config
overrides, without echoing synthetic key material. This proves only that the
repository-owned unsafe paths are disabled. It is **not** live implementation,
live test evidence, or acceptance.

A separately authored arbitrary Playwright configuration can still start its
own server before loading any spec; no repository spec can control unrelated
external configuration. The removed journey and cleanup logic remain in git
history only as unsafe reference material, not as a basis for re-enablement.

## Verification already recorded

The strongest current browser evidence is the local mocked suite: the focused
`llm-settings` and `chat-sidebar` mocked Playwright run passed **45/45**. That
run uses synthetic sessions/mocked APIs and a loopback server; it verifies UI
contract behavior but not Cognito, AWS, KMS, S3, provider integration, or real
playback. The focused web unit regression for the TTS settings query-key bug
also passed.

Task 7 final local gates were run after the dependency and reference-audit
fixes. `bun install --frozen-lockfile`, common build, API compile, web lint,
web build, CDK Lambda build/lint/synth and all canonical unit suites exited 0:
common 300/300, API 935/935, web 2190/2190, mobile 1383/1383 and CDK 94/94
tests passed. Root typecheck also exited 0, but both Turbo tasks were replayed
from cache rather than freshly recomputed. CDK synth emitted the existing
Node.js 20 runtime deprecation and other non-failing warnings. Exact commands
and output are in the ignored Task 7 report. These local gates do not supply
live AWS/provider acceptance evidence.

GitHub MCP inspection during Task 7 found only stale remote CI for PR #106 at
`3d4ec60f`: Build & Lint and Unit Test were skipped because the PR is draft,
and the mocked-settings E2E job was cancelled at its 15-minute timeout. An
artifact was uploaded after cancellation, but a cancelled job is not passing
E2E evidence. That stale evidence does not validate the current local
implementation and cannot be counted as passing CI or E2E acceptance.

## Remaining gates and blockers

1. **Cloud bootstrap:** the additive DatabaseStack-only bootstrap remains an
   external pending gate. It requires explicit confirmation of the intended
   account, region, operator identity and additive-only diff. No AWS resources
   were provisioned by this worktree, and no app/API/auth/storage deployment is
   authorized by this handoff.
2. **Live acceptance:** real one-user AWS/Cognito/DynamoDB/KMS/S3/provider E2E
   remains **blocked**, not merely unrun. A future suite needs a separately
   reviewed design that establishes actual resource/account isolation or
   supported atomic ownership-safe operations for every write/delete/ambiguous
   commit, trusted deployment/writer identity and SDK routing, secret-safe
   diagnostics with mandatory scan coverage, guarded profile restoration,
   correct persisted TTS assertions, precise visual states and real playback.
   Attestation, clean initial reads, ciphertext readback, or best-effort
   cleanup are insufficient.
3. **Acceptance evidence still absent:** there is no live evidence for exact
   KMS encryption context, ciphertext-only storage, independent purposes under
   real services, two-subject backend isolation, TTS retention/rotation/cached
   audio, real provider failures, playback, or safe visual/MCP evidence. Unit
   and mocked coverage must not be represented as filling those gaps.
4. **Post-deployment operations:** shared-table cleanup and deployed Lambda
   smoke testing remain strictly after normal main deployment, strict-backend
   verification, old-writer shutdown and the specified 60-second drain. They
   require the runbook's explicit account/region/table verification and
   dry-run → apply → dry-run order. No production cleanup is claimed.
5. **Publication:** the local implementation commits need review, push, PR
   body/title update and fresh CI. Draft-PR skipping means important CI jobs
   may not run until the PR is marked ready or workflow policy changes.

Deferred minor observations carried forward include the compose healthcheck
wait, duplicate expected-subject checks, stale/null read-matrix style, and
account-switch timing shape in Settings tests. Task 7 corrected the retired
`apiKey` response fixture, stale server-key/capabilities wording and outdated
API documentation found by the reference audit. They do not alter the blockers
above.

If resuming in the same worktree, the ignored
`.superpowers/sdd/2026-11-24-hpa1323-server-byok-credentials/` directory
contains review findings, local task reports, command logs and the progress
ledger. Those files are not committed and may not exist in another checkout.

## Handling credentials and evidence

Do not include credentials, raw rows, request bodies, auth state, ciphertext
dumps or unreviewed screenshots in logs, reports, comments or PR evidence.
Record counts, outcomes, commit SHAs and safe screenshots only after verifying
they contain no secret material.
