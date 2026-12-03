# HPA-1323 maintenance cutover and legacy API-key cleanup

**Purpose:** deploy the strict server-side BYOK implementation and remove retired plaintext credential fields from the active DynamoDB profile and TTS settings tables.

**Decision:** use a brief in-place maintenance window. This runbook intentionally accepts a bounded residual risk appropriate to a one-owner hobby project with no real users. It does not attempt formal proof of every historical or ambiguous write.

Retired fields:

- `preferences.llm.keys` in profile rows;
- `preferences.llm_keys` in profile rows;
- `api_key` in TTS settings rows.

The cleanup never copies plaintext into ciphertext storage, rewrites whole rows, deletes revocation tombstones, changes timestamps, or bumps `preferences_version`.

## Preconditions

- The HPA-1323 PR stack has passed review and CI at its final heads. The stack is, bottom to top:
  1. `hpa-1323/1-foundation` → `main` — additive shared contracts and CDK infrastructure (KMS key, `vela-llm-credentials` table, IAM grants);
  2. `hpa-1323/2-api-backend` → `hpa-1323/1-foundation` — strict backend, credential routes, revocation fence, cleanup script;
  3. PR #106 (`docs/hpa-1323-server-byok-credentials`) → `hpa-1323/2-api-backend` — web/mobile clients, E2E, and documentation.
- The foundation PR has already merged and deployed before the maintenance window. Its infrastructure changes are additive only, so that deploy carries no behavioral risk and pre-provisions the KMS key and credentials table.
- The DynamoDB Local cleanup fixture passes before merge.
- The operator knows the intended AWS account, region, Lambda function name, and table names.
- No other deployment is running or queued.
- Known browser sessions, test agents, and automations that could write are stopped.
- The owner accepts brief downtime and the residual risk documented in the [cutover decision](../2026-11-29-hpa1323-cutover-feasibility.md).

If Vela has acquired real users, additional operators, intentional direct table writers, or asynchronous Lambda sources, stop and redesign the cutover.

## Pre-merge local cleanup verification

From the repository root:

```bash
docker compose -f packages/cdk/docker-compose.yml up -d dynamodb

bun apps/vela-api/test/fixtures/remove-legacy-api-keys.local-fixture.ts \
  --region us-east-1 \
  --endpoint http://127.0.0.1:8000
```

Expected result: exit zero; the first dry-run finds seeded legacy fields, apply removes them, the second dry-run reports zero remaining legacy rows, and unrelated data/ciphertext/version values remain unchanged.

Never point the local fixture runner at `vela-profiles`, `vela-tts-settings`, or a cloud endpoint.

## 1. Record identity and current concurrency

Set the intended values without placing AWS credentials in the command line:

```bash
export AWS_REGION="us-east-1"
export EXPECTED_AWS_ACCOUNT="123456789012"
export API_FUNCTION_NAME="vela-api"
export PROFILES_TABLE_NAME="vela-profiles"
export TTS_SETTINGS_TABLE_NAME="vela-tts-settings"

aws sts get-caller-identity --region "$AWS_REGION"
aws lambda get-function-concurrency \
  --function-name "$API_FUNCTION_NAME" \
  --region "$AWS_REGION"
```

Record whether reserved concurrency was absent or set to a specific positive value. You will restore exactly that state later.

Confirm there is no active or pending deployment that could replace the code while the maintenance window is being prepared.

## 2. Stop new Lambda invocations

AWS documents reserved concurrency `0` as the mechanism to intentionally throttle all invocations for a function. Apply and verify it:

```bash
aws lambda put-function-concurrency \
  --function-name "$API_FUNCTION_NAME" \
  --reserved-concurrent-executions 0 \
  --region "$AWS_REGION"

aws lambda get-function-concurrency \
  --function-name "$API_FUNCTION_NAME" \
  --region "$AWS_REGION"
```

The verification must show `ReservedConcurrentExecutions: 0`.

Stop known clients, then wait 120 seconds:

```bash
sleep 120
```

This is twice the configured 60-second Lambda timeout. It is a practical drain margin, not formal settlement proof; that residual risk is explicitly accepted for this release.

Official reference: <https://docs.aws.amazon.com/lambda/latest/dg/configuration-concurrency.html>

## 3. Merge and deploy the strict implementation

Merge `hpa-1323/2-api-backend` into `main` while reserved concurrency remains `0`. (Merging the foundation PR retargets it automatically if branches are deleted in order; verify the base is `main` before merging.) Allow the existing serialized deployment workflow to deploy the full stack.

During deployment:

- do not restore concurrency;
- do not dispatch an older SHA;
- do not start a second deployment;
- if deployment fails or is cancelled, keep concurrency at `0` and fix forward.

The strict backend rejects the retired plaintext request fields, so the still-deployed old web client cannot use chat or TTS generation until the client PR deploys. That outage is expected and is why the client merge in section 5a happens inside this same window.

After deployment, verify:

- the deployed Lambda is the HPA-1323 strict implementation;
- reserved concurrency is still `0`;
- `vela-llm-credentials` exists;
- the Lambda has `LLM_CREDENTIALS_TABLE_NAME` and `CREDENTIALS_KMS_KEY_ARN`;
- the KMS key and expected role permissions exist;
- profile and inference schemas reject retired key fields;
- no plaintext fallback environment variables were restored.

Do not run cleanup until the strict backend is deployed successfully.

## 4. Dry-run the production cleanup

Use the operator's normal credential chain with `bun --no-env-file`:

```bash
bun --no-env-file apps/vela-api/scripts/remove-legacy-api-keys.ts \
  --region "$AWS_REGION" \
  --profiles-table "$PROFILES_TABLE_NAME" \
  --tts-table "$TTS_SETTINGS_TABLE_NAME" \
  --expected-account "$EXPECTED_AWS_ACCOUNT"
```

Inspect the single JSON summary. It must contain counts/categories only. Never copy raw rows, user IDs, keys, ciphertext, AWS credentials, or tokens into the PR or ticket.

Outside loopback mode the script refuses to run unless `--profiles-table` is `vela-profiles` and `--tts-table` is `vela-tts-settings`, so a swapped pair fails before the account check, any scan, or any write. No additional IAM permission is needed; the check is name-based because both deployed tables share the same `user_id` key schema.

If both tables already report zero retired fields, skip apply and continue to section 5a so the new client deploys before restoration and smoke testing.

## 5. Apply and verify cleanup

After inspecting the dry-run:

```bash
bun --no-env-file apps/vela-api/scripts/remove-legacy-api-keys.ts \
  --region "$AWS_REGION" \
  --profiles-table "$PROFILES_TABLE_NAME" \
  --tts-table "$TTS_SETTINGS_TABLE_NAME" \
  --expected-account "$EXPECTED_AWS_ACCOUNT" \
  --apply

bun --no-env-file apps/vela-api/scripts/remove-legacy-api-keys.ts \
  --region "$AWS_REGION" \
  --profiles-table "$PROFILES_TABLE_NAME" \
  --tts-table "$TTS_SETTINGS_TABLE_NAME" \
  --expected-account "$EXPECTED_AWS_ACCOUNT"
```

The final dry-run must report zero active legacy fields. Because the script is idempotent, interruption is handled by rerunning dry-run and then apply only if counts remain.

Historical backups and caches are not purged by this operation. Rotate previously stored provider keys.

## 5a. Merge and deploy the client PR

Merge PR #106 (the top of the stack: web/mobile clients and documentation) into `main` while reserved concurrency remains `0`. Wait for the deployment workflow to finish. The new web client is required for the key re-entry and smoke steps below, because the strict backend rejects the old client's plaintext credential fields.

Keep concurrency at `0` through this deployment; restore it only in the next section.

## 6. Restore service

Restore exactly the prior concurrency state.

If the function previously had no reserved-concurrency configuration:

```bash
aws lambda delete-function-concurrency \
  --function-name "$API_FUNCTION_NAME" \
  --region "$AWS_REGION"
```

If it previously had a positive value:

```bash
aws lambda put-function-concurrency \
  --function-name "$API_FUNCTION_NAME" \
  --reserved-concurrent-executions "$PREVIOUS_RESERVED_CONCURRENCY" \
  --region "$AWS_REGION"
```

Verify the result with `get-function-concurrency`.

Rotate the old provider keys in their provider consoles, then sign in with the dedicated owner/test account and save the replacement LLM and TTS keys through Settings.

## 7. MCP deployed acceptance

On one web platform:

- save an LLM key and complete real Chat or dictionary analysis;
- save a distinct TTS key and generate/play uncached audio;
- reload and verify configured metadata with empty key inputs;
- remove each credential independently and verify the other purpose remains unaffected;
- verify normal requests/responses never expose a saved key;
- inspect Settings and model-picker screenshots at desktop and narrow widths for saved, missing, replace, remove, loading, and error states.

No mockup is attached, so use screenshot visual checks against the existing UI. No native-device or human acceptance gate is required.

Do not capture secrets, JWTs, ciphertext, request bodies, HAR, traces, video, or screenshots while a real key is visible.

## Failure and rollback

- If the strict deployment fails: keep concurrency at `0` and fix forward.
- If cleanup fails: keep concurrency at `0`, rerun dry-run, diagnose, and fix forward.
- If deployed smoke fails after service restoration: remove the new keys if needed, set concurrency back to `0`, and fix forward.
- Never restore a plaintext-reading or plaintext-writing backend after cleanup.
- Retain the KMS key, ciphertext records, and revocation tombstones.

## Completion record

Record only:

- final deployed commit SHA;
- AWS account alias/number and region without credentials;
- cleanup count summaries;
- final concurrency state;
- CI and MCP pass/fail status;
- links to safe screenshots or reports.
