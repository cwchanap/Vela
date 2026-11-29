# HPA-1323 Implementation Handoff

## Status

Work remains on branch `docs/hpa-1323-server-byok-credentials` for
[PR #106](https://github.com/cwchanap/Vela/pull/106). The implementation is
**not ready** and must not be merged to auto-deploying `main`, deployed, or
treated as accepted. The local Task 8 fence is implemented and scoped-reviewed;
production cutover and live acceptance remain blocked below.

At the last fetch the remote head was
`3d4ec60ff6da2075caa1071998d4321ca64a281f` (`3d4ec60f`). The local implementation
through `e6060c40051929f7b2e65d55ff655914717949ac` (`e6060c40`) is unpushed.
No fresh remote lifecycle, PR title/body or CI state has been confirmed; check
and update the PR description and obtain fresh review/CI before readiness.

## Whole-branch review fix wave

The local review wave fixed cleanup identity verification, cache replay after
TTS key removal, stale initial Settings metadata, the profile-recovery fence,
and mocked purpose/subject and concurrent-session regressions. Production
cleanup requires `--expected-account` and `bun --no-env-file`; follow the
updated runbook only after the cutover blockers are resolved and the operation
is separately authorized.

The user approved Task 8's per-slot monotonic revocation fence to replace the
previous unresolved cross-client delayed **key-save after removal** race.
It is implemented and locally scoped-reviewed through five fix rounds; its
guarantee applies to fenced writers, not an unfenced mixed-version cutover.

The authoritative requirements remain the
[design](specs/2026-11-24-hpa1323-server-byok-credentials-design.md) and
[implementation plan](plans/2026-11-24-hpa1323-server-byok-credentials.md);
their pending-implementation status text describes the earlier docs revision,
not the current local implementation. Keep work on this branch and PR. The
local worktree is
`/Users/chanwaichan/orca/workspaces/Vela/docs-hpa-1323-server-byok-credentials`.

## Revocation fence and limits

LLM slots are scoped by subject/provider; TTS has one slot per subject. Strong
metadata reads return configured-provider IDs and per-provider generations for
LLM, or `hasApiKey`, selections and generation for TTS, never saved keys or
ciphertext. Generations are safe non-negative integers or `null` for an absent
attribute. Key-bearing saves capture the loaded generation and send `null` or
its canonical unsigned decimal string as `expectedGeneration`; numeric JSON,
missing or malformed preconditions are rejected before encryption.

Each committed removal atomically increments the generation and removes the
credential, retaining a non-secret tombstone even for an absent slot. A
conditional key save with a pre-removal generation cannot commit after that
removal; a stale condition returns 409. Saves sharing a generation remain
last-committed-wins. Each conditional mutation attempt uses a single wire
dispatch; only a definitive conditional rejection permits a bounded DELETE
retry. An ambiguous acknowledgement is unknown, not proof of no write.

The fence does not revoke a key already acquired for an in-flight provider
request. An unknown or delayed DELETE can still arrive after and erase a later
save. A pending/unknown blank-key TTS settings-only retention is not fenced by
generation: if another tab or device reinstalls its provider, the old write can
still change selections. The provider-only warning/guard is per tab, can be
cleared and is not global. A GET, reload, retry, timer or Lambda timeout does
not prove an ambiguous earlier operation settled.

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

## Approved pre-fence DynamoDB Local fixture result

Before Task 8's fence was implemented, and after explicit user approval, a
real local DynamoDB Local container was started with a loopback endpoint and
dummy credentials. The Task 5 fixture runner created two fresh uniquely named
fixture tables, seeded synthetic rows, and completed dry-run → apply → dry-run
successfully:

- first dry-run: 3 legacy profile fields and 2 legacy TTS fields detected, with
  no writes;
- apply: the same 3 profile fields and 2 TTS fields removed;
- second dry-run: zero remaining legacy fields;
- non-secret data, timestamps/`preferences_version`, clean rows and ciphertext
  verified unchanged;
- the runner deleted only the two fixture tables it had created.

The fixture container's new volume initially required ownership correction to
UID/GID 1000 before DynamoDB Local could open its SQLite database. No shared
AWS table was scanned or mutated. This pre-fence fixture result does not verify
the new fence or perform or authorize production cleanup.

## Disabled live BYOK suite — containment only

The live suite remains deliberately disabled and unrun. The previously
authored live BYOK journey was unsafe and has been removed. The repository-owned
package preflight, `playwright.byok.config.ts`, and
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

Task 8's scoped local API run after the wire-format fix passed **275** tests;
it includes the locally installed real SDK and retry middleware with an offline
fake request handler, not AWS. The latest round-5 web run passed **348** tests
in ten explicitly named files, and the named mocked `llm-settings` browser spec
passed **40/40**. Web source typecheck, scoped lint and formatting also passed.
The browser uses synthetic sessions, mocked APIs and a loopback server; this
does not establish Cognito, AWS, KMS, S3, provider, real playback or visual
acceptance. Exact commands and earlier results are in the ignored Task 8 report.

A Task 8 verification incident accidentally ran full API discovery, including
prohibited synthetic/mock cleanup-apply cases and an unrelated temporary Lambda
fixture.
Full web/mobile/CDK suites also included prohibited unrelated synthetic script
tests. Source inspection found mock senders and synthetic temporary data and
identified no real AWS cleanup; network activity was **not independently
traced**. Those full runs are not cleanly scoped evidence and must not be
repeated without reviewing exclusions. The earlier Task 7 results predate the
fence; root typecheck there was replayed from Turbo cache.

Task 7's historical remote inspection at `3d4ec60f` found skipped Build & Lint
and Unit Test jobs and a mocked-settings E2E job cancelled at its timeout.
That stale evidence does not validate the current local implementation or count
as passing CI; no current remote status has been checked.

## Remaining gates and blockers

1. **Production cutover:** independently review a complete mixed-writer
   settlement or storage-isolation design covering every old dispatched write,
   including lost acknowledgements and legacy TTS writers, for the serving
   slots. Separately prove old writes cannot reintroduce `preferences.llm.keys`
   or `preferences.llm_keys` in the profile table, or `api_key` in the TTS
   table, even after the final zero-count scan. Serving-slot isolation alone
   is insufficient.
2. **Pre-update gate and runtime:** implement and verify a fail-closed mutation
   gate before the first backend update across old/new routes and direct,
   background and retry writers. Test the actual deployment paths, including
   automatic `main` deployment, manual dispatch, queued runs, failure,
   cancellation and rollback; preserve the closed gate until the reviewed
   design permits opening. The current auto-deploy workflow does not enforce
   it. Independently verify the actual Lambda runtime SDK's `wrapNumbers`
   compatibility; the local fake-handler test only exercised the installed SDK.
   Until these conditions are met, do not merge to `main`, deploy or start
   cutover; a closed gate stays closed.
3. **Cloud bootstrap:** the additive DatabaseStack-only bootstrap remains an
   external pending gate. It requires explicit confirmation of the intended
   account, region, operator identity and additive-only diff. No AWS resources
   were provisioned by this worktree, and no app/API/auth/storage deployment is
   authorized by this handoff.
4. **Live acceptance:** real one-user AWS/Cognito/DynamoDB/KMS/S3/provider E2E
   remains **blocked**, not merely unrun. A future suite needs a separately
   reviewed design that establishes actual resource/account isolation or
   supported atomic ownership-safe operations for every write/delete/ambiguous
   commit, trusted deployment/writer identity and SDK routing, secret-safe
   diagnostics with mandatory scan coverage, guarded profile restoration,
   correct persisted TTS assertions, precise visual states and real playback.
   Attestation, clean initial reads, ciphertext readback, or best-effort
   cleanup are insufficient.
5. **Acceptance evidence still absent:** there is no live evidence for exact
   KMS encryption context, ciphertext-only storage, independent purposes under
   real services, two-subject backend isolation, TTS retention/rotation/cached
   audio, real provider failures, playback, or safe visual/MCP evidence. Unit
   and mocked coverage must not be represented as filling those gaps.
6. **Post-deployment operations:** shared-table cleanup and deployed Lambda
   smoke testing are post-deployment only. Behind the closed gate, first verify
   the strict backend and satisfy the reviewed settlement/isolation conditions;
   then follow the runbook's account/region/table verification and
   dry-run → apply → dry-run order. A 60-second drain is not settlement proof.
   No production cleanup is claimed.
7. **Publication:** the local commits need publication review, an authorized
   push, an accurate PR body/title and fresh CI. Confirm current PR state and
   job behavior rather than assuming the earlier draft status still applies.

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
