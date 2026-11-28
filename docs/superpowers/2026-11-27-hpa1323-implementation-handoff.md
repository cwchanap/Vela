# HPA-1323 Implementation Handoff

## Status

Work is paused on the existing draft [PR #106](https://github.com/cwchanap/Vela/pull/106),
branch `docs/hpa-1323-server-byok-credentials`. The implementation is incomplete
and must not be merged or deployed as ready. The PR title and body still
describe a design-only change and need updating when work resumes.

The authoritative requirements are the
[design](specs/2026-11-24-hpa1323-server-byok-credentials-design.md) and
[implementation plan](plans/2026-11-24-hpa1323-server-byok-credentials.md).
Keep all work on this branch and PR. The local worktree used for this work is
`/Users/chanwaichan/orca/workspaces/Vela/docs-hpa-1323-server-byok-credentials`.

At implementation commit `4410c57d`, the branch contains:

- Additive credential contracts, the LLM DynamoDB table and retained KMS key,
  Lambda configuration and scoped IAM permissions.
- Authenticated LLM credential management and ciphertext-backed TTS settings,
  removal and generation.
- An initial coordinated LLM, profile and frontend cutover, followed by one
  review-fix commit.

Task 1's local implementation and Task 2 were reviewed. The Task 2 IAM
permission was corrected to match the repository's `UpdateItem` operation.
Tasks 3-4 remain in review: the most recent re-review found four important
items still open.

## Resume Here

Address and re-review these remaining Tasks 3-4 findings before proceeding:

1. Credential save/remove guards currently live inside
   `LlmProviderCard.vue` and `TtsSection.vue`. A pending save can outlive a
   component remount, allowing a later remove to finish first and the old
   save to restore the key. Keep the in-flight guard scoped to the subject
   and credential across remounts; test a deferred save followed by a remount
   and removal.
2. Restore the lost non-secret reconciliation coverage in
   `llmSettings.account.test.ts`: exercise a genuinely queued write during
   same-subject reauthentication and inject stale or null reads while theme
   and LLM writes overlap. In `profiles.test.ts`, the PUT-to-GET test must
   have GET read the state actually persisted by PUT, not an independent
   fixture.
3. In `SettingsPage.test.ts`, start real deferred credential saves, switch
   sessions or remount, then resolve the old requests and verify the new
   forms and notifications remain isolated. Setting loading flags directly
   does not exercise this scenario.
4. In the inference and profile route tests, install and restore console
   spies around the actual validation requests. Assert both responses and
   logs exclude synthetic secret sentinels and raw `ZodError` details. Some
   current spies are installed only after the requests.

The re-review confirmed fixes for stale-profile recovery, subject-bound
dictionary analysis, stale chat sends after status refetch, omitted-profile
acknowledgment ordering, thinking draft reconciliation, TTS unknown status,
retired LLM defaults and distinct credentials at the provider boundary.

Additional deferred observations: share the expected-subject check between
the HTTP helpers; correct stale comments referring to raw profile fallback
or shared server keys; and add focused same-user/same-provider LLM/TTS
independence coverage. Task 6 also owns migration of mocked browser fixtures
that still use the retired capabilities endpoint.

If resuming in the same worktree, the ignored
`.superpowers/sdd/2026-11-24-hpa1323-server-byok-credentials/` directory
contains the review findings, local task reports and progress ledger. Those
files are not committed and may not exist in another checkout.

## Remaining Plan

- Finish the Tasks 3-4 fixes and review, retaining the non-secret preference
  CAS, session protections and existing functionality.
- Implement Task 5's bounded legacy cleanup and verify it against uniquely
  named DynamoDB Local fixtures. Do not run shared-table cleanup before the
  normal deployment. Table deletion or other destructive actions require
  explicit approval for the specific operation.
- Complete Task 1's separate DatabaseStack-only bootstrap after confirming
  the intended account, region, authorized identity and additive-only diff.
  No AWS resources have been provisioned by this session. Do not deploy the
  branch's running app, API, auth or storage stacks.
- Complete Task 6's mocked browser migration, real authenticated
  web/Hono/Cognito/DynamoDB/KMS/provider E2E, and MCP inspection of safe
  reports and screenshots. Do not treat skipped live tests as acceptance.
- Run Task 7's final checks and whole-branch review. Shared-table cleanup and
  deployed Lambda smoke testing belong after the normal main deployment and
  the specified old-writer drain.

The live acceptance variables and local `.env` files were absent in this
session. Docker Desktop was started and its daemon responded, but no
DynamoDB Local container or fixture tables were created.

## Verification Recorded

At `4410c57d`, the implementer reported API unit tests passing (922), web
unit tests passing (2161), CDK tests passing (94), web lint/build, API
compile/build, root and mobile typechecks, extension build, and local CDK
synthesis. A fresh `bun --cwd=packages/common run test:unit` passed 300
tests. The implementer also reported two tokenizer failures under the
different `bun test` invocation in `packages/common`; their cause was not
established. A combined ad hoc API test invocation showed cross-file mock
interference, although the reported full API suite passed.

No live provider acceptance, deployed Lambda IAM smoke, real AWS bootstrap,
or DynamoDB Local cleanup round trip has been performed. Do not include
credentials, raw rows or request bodies in logs, screenshots or reports.
