# HPA-1323 Implementation Handoff

## Current state

Work remains on `docs/hpa-1323-server-byok-credentials` for
[PR #106](https://github.com/cwchanap/Vela/pull/106). It is **not ready**:
do not merge to auto-deploying `main`, deploy, or claim live acceptance.
The final local whole-branch review covered
`0fe3a4e0b9a8c404b5673490f88fcbfccadc5372` through
`1d8f9d47dfb3fe799509979db9d8be5982bc2e49` and requested changes for
redirect replay, TTS playback/retention blocked by corrupt fence status,
overlapping LLM refreshes losing a draft, and two documentation comments.
The following local fix wave addresses these; it still needs fresh review.
The last observed remote head was `3d4ec60ff6da2075caa1071998d4321ca64a281f`;
no current PR or CI state has been verified.

The [design](specs/2026-11-24-hpa1323-server-byok-credentials-design.md)
and [plan](plans/2026-11-24-hpa1323-server-byok-credentials.md) describe
the contract and release constraints. Their earlier pending-implementation
text is historical. For detailed local history see the
[ignored progress ledger](../../.superpowers/sdd/2026-11-24-hpa1323-server-byok-credentials/progress.md)
and the nearby review findings and fix report; they may not exist in another
checkout.

## Fence and limitations

LLM slots are per subject/provider; TTS has one separate slot per subject.
Strong status reads expose no saved key or ciphertext. Key saves require the
loaded generation and each committed removal increments it, so an older fenced
save cannot resurrect a removed key. Same-generation saves remain last-commit-
wins. Ambiguous write outcomes are unknown; only a definitive conditional
rejection permits a bounded removal retry.

The TTS selection-only read does not supply a generation. It permits playback
and same-provider blank-key retention despite an invalid fence; key-bearing
saves and removal still fail closed. Selection-only retention remains guarded
by provider/key-presence conditions, not by generation. A pending or unknown
retention can change selections if another tab or device reinstalls its
provider. Its warning is per tab, not global. An unknown or delayed DELETE can
still erase a later save; a GET, reload, retry, timer or Lambda timeout does not
prove settlement. The fence cannot revoke a key already acquired by an
in-flight provider request and is not a mixed-version cutover guarantee. New
web/mobile playback requires the new selection endpoint; coordinate client
rollout with the backend without bypassing the cutover gate.

## Evidence and incident

Scoped local tests and synthetic browser coverage do not establish real
Cognito, AWS, provider, playback, visual, or deployed Lambda behavior. The
live BYOK suite is unconditionally disabled and unrun after safety review;
containment is not live acceptance. The approved live scope is **one dedicated
test account**; two-subject isolation is local synthetic route coverage, not a
claim of a two-account live gate. Pre-fence DynamoDB Local fixture evidence
covered cleanup only, not the new fence or production cleanup.

A Task 8 test-scope incident accidentally ran full API discovery including
prohibited mock/synthetic cleanup-apply cases and an unrelated temporary Lambda
fixture; full web/mobile/CDK suites also ran unrelated synthetic script tests.
Source inspection identified mocked senders and temporary data and no real AWS
cleanup, but **network activity was not independently traced**. Those full
runs are not cleanly scoped evidence and must not be repeated without reviewed
exclusions. Historical Task 7 root typecheck was replayed from Turbo cache.

## Ordered release gates

1. **Review and CI:** review the complete local fix wave, then obtain authorized
   publication, accurate PR title/body and fresh CI. Earlier remote jobs were
   skipped or cancelled and are not current evidence.
2. **Cutover design and pre-update gate:** independently review complete
   settlement or storage isolation for every old dispatched credential write,
   including lost acknowledgements and legacy TTS writers. Separately prove old
   writers cannot reintroduce retired plaintext profile/TTS attributes after
   cleanup. Implement and verify a fail-closed gate across all mutation paths
   **before the first backend update**, including automatic/manual deployment,
   queued runs, failures, cancellation and rollback. Keep it closed until the
   reviewed design permits opening. The current workflow does not enforce it.
   Independently verify deployed Lambda SDK `wrapNumbers` compatibility.
3. **Cloud bootstrap:** separately authorize the additive DatabaseStack-only
   bootstrap after confirming account, region, operator and diff. No resources
   were provisioned for this implementation, and this handoff authorizes no
   deployment.
4. **Live acceptance:** remains blocked until a separately reviewed live-suite
   design proves resource identity, isolated or atomic ownership-safe writes
   and cleanup, trusted routing, secret-safe diagnostics, guarded profile
   restoration, real provider/playback assertions and safe visual/MCP evidence.
   Run only with explicit authorization and one dedicated account. Mocked
   tests do not fill these gaps.
5. **Post-deployment:** behind the closed gate and after satisfying the reviewed
   settlement/isolation conditions, follow the authorized cleanup runbook's
   account/region/table checks and dry-run → apply → dry-run. Then verify the
   deployed Lambda path and open the gate only as the reviewed design permits.
   A 60-second drain is not settlement proof; no production cleanup is claimed.

Never include credentials, raw rows, auth state, ciphertext, request bodies or
unreviewed screenshots in reports or PR evidence.
