# HPA-1323 implementation handoff

## Current state

Work remains on `docs/hpa-1323-server-byok-credentials` in [PR #106](https://github.com/cwchanap/Vela/pull/106). The implementation is present, but the PR remains draft until fresh CI, final review, and the remaining pre-merge checks are complete.

The former enterprise-style cutover investigation is superseded by the owner-approved [maintenance-window decision](2026-11-29-hpa1323-cutover-feasibility.md). No GSI type guard, replacement-table migration, AWS Support clarification, formal proof of every historical write, or pre-merge production live suite is required.

## Implemented architecture to preserve

- Direct symmetric AWS KMS encryption with context binding for application, Cognito subject, purpose, and provider.
- One LLM credential per user/provider in `vela-llm-credentials`.
- One independent TTS credential stored as ciphertext in the existing TTS settings row.
- Authenticated metadata-only status, explicit save/replace/remove operations, and no saved-key readback.
- Server-side key resolution for Chat, dictionary analysis, and uncached TTS generation.
- Strict rejection of legacy profile and inference key fields; ordinary profile/settings responses are secret-free.
- Revocation generations that prevent a save based on an older generation from succeeding after a confirmed removal.
- Same-provider TTS settings-only updates that retain ciphertext without rewriting or decrypting it.
- Targeted, idempotent removal of `preferences.llm.keys`, `preferences.llm_keys`, and TTS `api_key`.
- Existing generated audio remains usable after key removal.

Do not simplify away these product and storage boundaries. The simplification applies to release ceremony and proof obligations, not to returning keys to clients or storing plaintext.

## Evidence already recorded

Earlier local handoff work recorded focused web, mobile, API, storage/credential, mocked browser, typecheck, build, lint, and CDK verification. That evidence is useful but does not replace fresh CI at the final PR head. The live BYOK runner is intentionally disabled and is no longer required for merge acceptance.

A prior test-scope incident ran broader synthetic tests than intended. Avoid repeating prohibited shared-resource or cleanup scenarios. Production cleanup is performed only through the release runbook.

## Remaining before merge

1. Update the PR title/body to describe the implementation rather than a documentation-only change.
2. Review the complete current diff and resolve valid findings.
3. Run fresh affected unit tests, root typecheck, lint, builds, CDK tests/synth, mocked browser E2E, and the DynamoDB Local cleanup fixture.
4. Inspect safe web screenshots through MCP at desktop and narrow sizes. No mockup is attached, so use screenshot checks against the existing layout.
5. Keep the PR as the single HPA-1323 delivery PR.

No native-device or human acceptance gate is required.

## Release decision and assumptions

Vela is treated as a one-owner hobby project with no real users. Brief downtime, key re-entry, and fix-forward are acceptable. The release assumes no intentional direct DynamoDB writers or asynchronous Lambda event sources outside the known application path.

If those assumptions change, stop and redesign the cutover before release.

## Maintenance cutover

Follow the [cleanup and cutover runbook](runbooks/2026-11-24-hpa1323-legacy-api-key-cleanup.md):

1. record the current Lambda concurrency setting;
2. set reserved concurrency for `vela-api` to `0` and verify it;
3. stop known clients and wait 120 seconds;
4. merge/deploy the strict implementation while concurrency remains `0`;
5. verify the strict deployment and new KMS/table configuration;
6. run cleanup dry-run → apply → dry-run;
7. rotate old provider keys, restore concurrency, and re-enter the new keys;
8. perform the deployed MCP smoke and visual check.

The 120-second drain is an owner-accepted operational margin, not formal distributed-settlement proof.

## Rollback

Do not roll back to a backend that reads or writes plaintext credentials. If deployment or cleanup fails, keep Lambda concurrency at `0`, retain KMS/ciphertext/tombstones, and fix forward. Restore service only after the strict backend is healthy and the cleanup state is understood.

## Separate follow-up

Any Lambda runtime upgrade prompted by Node.js 20 lifecycle warnings is unrelated to HPA-1323 and should be handled separately. It does not block this BYOK implementation unless AWS prevents the planned deployment.
