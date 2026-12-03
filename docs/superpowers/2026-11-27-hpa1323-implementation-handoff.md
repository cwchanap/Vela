# HPA-1323 implementation handoff

## Current state

Work remains on `docs/hpa-1323-server-byok-credentials` in [PR #106](https://github.com/cwchanap/Vela/pull/106), the third and final PR in the HPA-1323 stack. PR #107 (additive contracts/infrastructure) and PR #108 (strict backend) are merged. The client implementation is present, but PR #106 remains draft until fresh CI, final review, and the remaining pre-merge checks are complete.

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

## Earlier pre-merge verification (2026-11-29, head `54c4227e`)

These gates were complete for that earlier head. They are evidence for the implementation approach, not fresh final-head verification; the same gates must pass again at the final post-review head before merge:

1. PR title/body describe the implementation.
2. Whole-branch architecture review: **APPROVED** after seven converging review rounds. Six initial Important findings (post-decrypt plaintext acquisition, blank-key fence bypass, silent TTS `apiKey` acceptance, cleanup table-swap acceptance, OpenAI SDK debug logging, stale missing-status declines) plus all follow-up race findings were fixed and regression-tested; each fix verified by tests that fail without it. Accepted residuals documented by the reviewer: UI-level status staleness is advisory only because the server re-checks the credential before every provider call.
3. Fresh verification at the final head: all 13 plan-named gates pass (common build+tests, API compile+tests, web unit tests, web lint, web build, root typecheck, mobile tests, CDK lambda build+tests+lint+synth). Mocked browser E2E 57/57 pass. DynamoDB Local cleanup fixture: dry-run/apply/dry-run round trip ends at zero legacy fields with unrelated data preserved (the cleanup script is unchanged since that validated run).
4. Screenshot inspection (desktop 1280px and narrow 375px): Settings saved/missing states, default-model picker, TTS section, and chat model picker show no clipping or overflow. One apparent narrow-width overlap was investigated to conclusion: it is the `vite-plugin-vue-devtools` floating launcher, dev-server-only chrome that never ships in production builds — not an application defect.
5. PR #106 is PR 3/3: web/mobile clients, E2E, and documentation.

No native-device or human acceptance gate is required. Remaining work is the owner-operated maintenance window below; the merge itself must coincide with the start of that window because merging deploys.

## Release decision and assumptions

Vela is treated as a one-owner hobby project with no real users. Brief downtime, key re-entry, and fix-forward are acceptable. The release assumes no intentional direct DynamoDB writers or asynchronous Lambda event sources outside the known application path.

If those assumptions change, stop and redesign the cutover before release.

## Maintenance cutover

The work ships as a three-PR stack: PR #107 (`hpa-1323/1-foundation`, additive contracts + CDK infrastructure) and PR #108 (`hpa-1323/2-api-backend`, strict backend + cleanup script) are merged; PR #106 (clients + documentation) is PR 3/3. Follow the [cleanup and cutover runbook](runbooks/2026-11-24-hpa1323-legacy-api-key-cleanup.md):

1. record the current Lambda concurrency setting;
2. set reserved concurrency for `vela-api` to `0` and verify it;
3. stop known clients and wait 120 seconds;
4. verify the merged strict-backend deployment and new KMS/table configuration while concurrency remains `0`;
5. run cleanup dry-run → apply → dry-run;
6. merge/deploy the client PR (#106) while concurrency remains `0`;
7. rotate old provider keys, restore concurrency, and re-enter the new keys;
8. perform the deployed MCP smoke and visual check.

The 120-second drain is an owner-accepted operational margin, not formal distributed-settlement proof.

## Rollback

Do not roll back to a backend that reads or writes plaintext credentials. If deployment or cleanup fails, keep Lambda concurrency at `0`, retain KMS/ciphertext/tombstones, and fix forward. Restore service only after the strict backend is healthy and the cleanup state is understood.

## Separate follow-ups

Tracked outside this ticket:

- [HPA-1381](https://linear.app/cwchanap/issue/HPA-1381) — upgrade the API Lambda off the deprecated Node.js 20 runtime (creation disabled 2027-02-01, updates disabled 2027-03-03), including the `S3Origin` CDK deprecation. Does not block this BYOK implementation unless AWS prevents the planned deployment.
- [HPA-1383](https://linear.app/cwchanap/issue/HPA-1383) — chat thread rename/delete mutations can hang silently when offline or hidden. Pre-existing on `main`; HPA-1323 fixed only the history-save path.
