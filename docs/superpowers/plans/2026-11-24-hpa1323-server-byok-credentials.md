# HPA-1323 — remaining delivery plan

**PR:** [#106](https://github.com/cwchanap/Vela/pull/106) (PR 3/3)
**Spec:** [secure server-side BYOK credentials](../specs/2026-11-24-hpa1323-server-byok-credentials-design.md)  
**Decision:** [maintenance-window cutover](../2026-11-29-hpa1323-cutover-feasibility.md)

The implementation is present on PR #106, the client/E2E/documentation PR at the top of the three-PR HPA-1323 stack. PRs #107 and #108 are merged. This plan covers the remaining review, verification, merge, cutover, and deployed acceptance work. It supersedes the earlier seven-stage implementation checklist.

## Constraints

- Preserve the three-PR stack boundaries; do not reopen or rewrite the merged foundation/backend PRs.
- Preserve direct KMS encryption, separate LLM/TTS storage, metadata-only reads, explicit replace/remove, server-side resolution, and targeted cleanup.
- Do not restore raw keys to profile or inference contracts.
- No GSI type guards, replacement tables, AWS Support clarification, special live AWS runner, or zero-downtime migration.
- No backward-compatibility layer for old key-bearing clients.
- No native acceptance, new art/SFX, provider expansion, billing system, or broad profile rewrite.
- Fix forward after cleanup; never roll back to plaintext credential handling.

## Task 1 — final whole-branch review

- [ ] Review the full diff from `main` to the current PR head, not only the latest commits.
- [ ] Resolve valid Critical/Important findings in this PR.
- [ ] Confirm the PR title/body describe an implementation, not a two-document draft.
- [ ] Confirm the live BYOK runner remains disabled and is not included in ordinary test discovery.
- [ ] Confirm no raw saved key can appear in profile/settings/status responses, ordinary inference requests, logs, screenshots, traces, or committed fixtures.

## Task 2 — fresh pre-merge verification

Run the affected gates at the final PR head and inspect the output:

```bash
bun --cwd=packages/common run build
bun --cwd=packages/common run test:unit
bun --cwd=apps/vela-api run compile
bun --cwd=apps/vela-api run test:unit
bun --cwd=apps/vela run test:unit
bun --cwd=apps/vela run lint
bun --cwd=apps/vela run build
bun run typecheck
bun --cwd=apps/vela-mobile run test:unit
bun --cwd=packages/cdk run lambda:build
bun --cwd=packages/cdk run test:unit
bun --cwd=packages/cdk run lint
bun --cwd=packages/cdk run cdk:synth
```

Also run the focused mocked browser suites:

```bash
bun --cwd=apps/vela run test:e2e:mocked -- \
  e2e/llm-settings.spec.ts \
  e2e/chat-sidebar.spec.ts
```

Run the cleanup fixture:

```bash
docker compose -f packages/cdk/docker-compose.yml up -d dynamodb
bun apps/vela-api/test/fixtures/remove-legacy-api-keys.local-fixture.ts \
  --region us-east-1 \
  --endpoint http://127.0.0.1:8000
```

Acceptance for this task:

- [ ] all named commands pass at the final head;
- [ ] cleanup fixture ends with zero remaining legacy fields and unchanged unrelated data;
- [ ] no test uses a real provider key or shared AWS cleanup target;
- [ ] MCP screenshot inspection covers Settings and the model picker at desktop and narrow widths with no clipping/overflow. No mockup is attached, so screenshot comparison with the existing UI is sufficient.

## Task 3 — prepare the maintenance window

- [ ] Confirm owner-approved assumptions still hold: no real users, one operator, no intentional direct DynamoDB writer, no intentional async Lambda event source.
- [ ] Confirm no active/pending deployment, agent, automation, or browser test can write during the window.
- [ ] Record AWS account, region, table names, and the current `vela-api` reserved-concurrency state.
- [ ] Prepare provider-console access for rotating old keys after cleanup.
- [ ] Keep PR #106 draft until final review and CI are green; then mark ready and merge only when the maintenance window can start immediately.

## Task 4 — merge and deploy under Lambda throttle

Follow the [runbook](../runbooks/2026-11-24-hpa1323-legacy-api-key-cleanup.md):

- [ ] set `vela-api` reserved concurrency to `0` and verify;
- [ ] stop known clients and wait 120 seconds;
- [ ] merge PR #106 to `main` and observe the serialized full-stack deployment;
- [ ] verify reserved concurrency remains `0` after deployment;
- [ ] verify the strict backend, LLM credentials table, KMS key, Lambda environment, and IAM wiring;
- [ ] on failure, leave concurrency at `0` and fix forward.

The 120-second drain is an explicitly accepted operational margin, not formal settlement proof.

## Task 5 — cleanup and restore

- [ ] run production cleanup dry-run with explicit account, region, and table names;
- [ ] inspect counts only;
- [ ] run `--apply` when needed;
- [ ] run the final dry-run and require zero active legacy fields;
- [ ] restore the exact prior concurrency state;
- [ ] rotate old provider keys and re-enter replacements through Settings;
- [ ] do not restore or deploy plaintext credential code.

## Task 6 — deployed MCP acceptance

Use one dedicated owner/test account on one web platform:

- [ ] save one LLM key, reload, and complete Chat or dictionary analysis;
- [ ] save a separate TTS key, reload, and complete uncached generation/playback;
- [ ] verify credential inputs are empty after reload and reads expose metadata only;
- [ ] replace and remove LLM/TTS credentials independently;
- [ ] verify missing/invalid credentials produce clear feedback and no shared fallback;
- [ ] verify model/thinking/voice and unrelated preferences do not alter credentials;
- [ ] verify cached audio remains available after TTS key removal;
- [ ] inspect normal network contracts without recording secret-bearing request bodies;
- [ ] inspect desktop and narrow screenshots for saved, missing, replacement, removal, loading, and error states with no clipping or overflow;
- [ ] record safe pass/fail evidence, final deployed SHA, region, cleanup counts, and final concurrency state on PR #106 and HPA-1323.

No native-device or human acceptance gate is required.

## End-to-end acceptance

HPA-1323 is complete when:

1. the final branch review and fresh CI are green;
2. pre-merge mocked E2E and DynamoDB Local cleanup verification pass;
3. the strict implementation deploys while Lambda is throttled;
4. production cleanup ends with zero active legacy fields;
5. old provider keys are rotated/re-entered;
6. MCP verifies real deployed LLM and TTS use plus screenshot quality on one web platform;
7. the PR/ticket record only safe evidence and the implementation is not rolled back to plaintext handling.
