# HPA-1323 legacy API-key cleanup runbook

**Scope:** remove only retired plaintext credential fields from the explicitly named DynamoDB profile and TTS settings tables during the HPA-1323 cutover.

**Production cutover is blocked.** This runbook has no established evidence source or completeness check proving the fate of every old dispatched write, especially lost acknowledgements. A separately reviewed, complete settlement or storage-isolation design must establish how all such writes, including legacy TTS writers, cannot later affect serving slots. It must separately prove that no old write can reintroduce `preferences.llm.keys` or `preferences.llm_keys` in the named profile table, or `api_key` in the named TTS table, including after the final zero-count scan. Serving-slot isolation alone is insufficient. Both guarantees must be established before cleanup is declared complete or the gate is opened. This runbook does not invent that proof or approve an isolation solution. Do not start production cutover while it is unresolved; if the gate has been closed, it stays closed.

Retired fields:

- `preferences.llm.keys` in profile rows
- `preferences.llm_keys` in profile rows
- `api_key` in TTS settings rows

The cleanup does **not** copy plaintext into the encrypted store, rewrite whole rows, overwrite `encrypted_api_key` or `revocation_generation`, delete tombstones, update timestamps, or bump `preferences_version`. Users must re-enter keys after cutover; recommend rotation because previously exposed keys can remain in old backups, client caches, or logs.

## Safety invariants

- The script defaults to dry-run. Data is changed only with explicit `--apply`.
- `--region`, `--profiles-table`, and `--tts-table` are required. There are no deployed-name defaults.
- Production runs require an explicit 12-digit `--expected-account`. The script resolves one credential snapshot, checks it with STS, and uses that same snapshot for DynamoDB; a mismatch stops before any scan. Expired credentials fail the run rather than silently switching identities.
- Use `bun --no-env-file` so Bun cannot silently load workspace `.env` credentials. Production cleanup sets `AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true` before credential resolution, for the lifetime of its process, so SDK-created nested clients as well as the final STS and DynamoDB clients ignore endpoint overrides from SDK environment/shared configuration.
- This setting cannot control endpoints used by an external `credential_process`, arbitrary custom credential provider, or proxy. Treat these as trusted operator infrastructure and verify their configuration separately; do not assume the final account check makes an untrusted credential chain safe.
- The script paginates a strongly consistent `Scan` of only the two named tables.
- Writes are targeted conditional `REMOVE` updates for a retired field that is still present. There are no `PutItem`/whole-row writes and no non-secret attribute updates.
- Normal output is one JSON line containing counts and categories only. Do not paste row values, user IDs, keys, ciphertext, access keys, or AWS session material into the ticket or chat.
- Before merge, run the full-table round trip only against fresh uniquely named DynamoDB Local fixture tables. Never scan or clean shared AWS tables before deployment, even in dry-run mode.
- Run production cleanup only after the separately reviewed design and deployment controls are approved and separately authorized, through the serialized deployment flow behind the closed mutation gate, and after the strict secret-free backend is live and that design's settlement or storage-isolation conditions are satisfied.
- The gate must actually reject new LLM/TTS credential saves and removals (including TTS settings writes and legacy profile writes carrying plaintext credentials, or all profile writes) without a successful response or new KMS/storage dispatch across every serving route/version. Also block alternate, background and direct old-writer paths. Previously dispatched old writes may still complete while the gate is closed.
- A proposed gate is to switch the existing API Gateway `ANY /api/{proxy+}` integration to a maintenance `503` that blocks **all** API requests, including reads, without adding a resource. Verify effective stages/direct URLs and block direct Lambda, alternate and background writer bypasses. This control is not implemented or verified by this runbook; if it cannot be enforced for all paths, stop.
- A stopped Lambda, elapsed timeout, successful read/scan or lack of traffic is not proof that an ambiguous DynamoDB write has settled. Keep the gate closed and do not perform cutover or claim the revocation guarantee until the separately reviewed design's complete conditions are met.
- `.github/workflows/deploy.yml` automatically runs `cdk deploy --all` on a push to `main` and permits `workflow_dispatch`; it does not currently enforce this gate. Do not merge/push a backend update to `main`, dispatch that workflow or use another backend update path while cutover is blocked or before gate closure is verified. This docs revision changes no workflow.

## Pre-merge DynamoDB Local fixture verification

The fixture runner is deliberately narrow: it requires an explicit loopback HTTP endpoint, generates its own unique fixture table names, supplies dummy credentials to the cleanup child process, does not read deployed table names or a cloud endpoint from the environment, and deletes only the fixture tables it created.

From the repository root:

```bash
# Start DynamoDB Local. This is a local container mutation; perform it only when approved.
docker compose -f packages/cdk/docker-compose.yml up -d dynamodb

# The runner creates, seeds, verifies, and deletes its own unique local tables.
bun apps/vela-api/scripts/remove-legacy-api-keys.local-fixture.ts \
  --region us-east-1 \
  --endpoint http://127.0.0.1:8000
```

Expected result: the runner exits zero and prints JSON with `result: "ok"`. Its first dry-run finds the seeded legacy rows without changing them, the apply phase reports the seeded removals, the second dry-run reports zero rows with legacy fields, and `remainingLegacyRows` is zero for both tables. The output contains counts/categories only.

The runner itself invokes the cleanup script with explicit generated table names, the loopback endpoint, and dummy credentials. A manual equivalent for already-created local fixture tables is:

```bash
AWS_ACCESS_KEY_ID=fixture AWS_SECRET_ACCESS_KEY=fixture \
  bun --no-env-file apps/vela-api/scripts/remove-legacy-api-keys.ts \
  --region us-east-1 \
  --profiles-table "$LOCAL_PROFILES_TABLE" \
  --tts-table "$LOCAL_TTS_TABLE" \
  --endpoint http://127.0.0.1:8000

# Only after inspecting the dry-run counts:
AWS_ACCESS_KEY_ID=fixture AWS_SECRET_ACCESS_KEY=fixture \
  bun --no-env-file apps/vela-api/scripts/remove-legacy-api-keys.ts \
  --region us-east-1 \
  --profiles-table "$LOCAL_PROFILES_TABLE" \
  --tts-table "$LOCAL_TTS_TABLE" \
  --endpoint http://127.0.0.1:8000 \
  --apply
```

Use only fresh fixture names for manual local tables. Do not use `vela-profiles`, `vela-tts-settings`, or any deployed table name for the fixture round trip.

## Before the first backend update and eventual cleanup

The following steps are future prerequisites and actions, **not an authorization to deploy or clean up**. Step 0 is unresolved. If a gate is not yet closed, do not begin a backend update; once closed, leave it closed until the separately reviewed design permits opening.

0. Obtain the separately reviewed, complete settlement or storage-isolation design. It must cover every old dispatched attempt and explain its evidence/completeness or isolation guarantee for serving slots **and separately for both named cleanup targets**, preventing restoration of all three retired plaintext fields even after the final scan. No such design exists in this runbook. If it is unavailable, stop; the gate stays closed once established.
1. Close and verify an enforced, fail-closed mutation traffic gate **before the first production backend update**, including one triggered by a `main` push, `workflow_dispatch` or another deployment path. Reject new LLM/TTS saves, removals, TTS settings writes and legacy credential-bearing profile writes across old/new routes and versions; block direct/background writers and retry sources too. A checklist or frontend disablement alone is not a gate. Confirm no fenced mutation is acknowledged as successful while the gate is closed. The future reviewed deployment control must fail closed if verification is unavailable and preserve the closed gate through queued runs, stack updates, failures, cancellation, rollback and retries; no update or rollback may replace or reopen it.
2. Only after steps 0–1 and separate authorization, retire all old plaintext and unfenced ciphertext writers, including their alternate versions and retry sources. Deploy the strict fenced backend behind the gate through the safe serialized deployment flow. Confirm through a controlled read-only check or independently validated deployment evidence that it serves secret-free profile/settings responses and ignores legacy plaintext for generation; old key-bearing clients have no unfenced fallback. Do not open a mutation-capable bypass for verification; if the strict boundary cannot be confirmed safely, keep the gate closed.
3. Satisfy the separately reviewed design's complete settlement or storage-isolation conditions before proceeding. The configured 60-second Lambda timeout, a delay, a clean GET/scan or stopping ingress alone is **not** proof. If its conditions are unmet or cannot be verified, leave the gate closed and stop; no successful fenced save/delete or cleanup cutover is allowed.
4. With the gate still closed, confirm the intended 12-digit AWS account, region, and exact table names using deployment outputs or the normal operator inventory. Set `EXPECTED_AWS_ACCOUNT` to that account. Record only non-secret resource names internally; do not paste row data.
5. Run the dry-run from the repository root with the operator's normal AWS credential chain. Do not place credential values in the command line:

   ```bash
   bun --no-env-file apps/vela-api/scripts/remove-legacy-api-keys.ts \
     --region "$AWS_REGION" \
     --profiles-table "$PROFILES_TABLE" \
     --tts-table "$TTS_TABLE" \
     --expected-account "$EXPECTED_AWS_ACCOUNT"
   ```

6. Inspect the single JSON summary. It should contain only counts/categories. If it reports zero rows with legacy fields, skip apply and record the zero-remaining result.
7. Obtain the required operator approval for mutation, then run apply explicitly:

   ```bash
   bun --no-env-file apps/vela-api/scripts/remove-legacy-api-keys.ts \
     --region "$AWS_REGION" \
     --profiles-table "$PROFILES_TABLE" \
     --tts-table "$TTS_TABLE" \
     --expected-account "$EXPECTED_AWS_ACCOUNT" \
     --apply
   ```

8. Run the dry-run command again against the same tables. Declare cleanup complete only when both tables report zero rows with legacy fields and zero retired-field counts **and** the reviewed design separately proves no old write can reintroduce retired fields on either cleanup target after the scan.
9. Only after both the serving-slot and cleanup-target guarantees and zero-remaining-fields check are complete, open the gate if the separately reviewed design permits and verify the new client with re-entered test credentials. Non-secret model/thinking/voice preferences, TTS ciphertext, `preferences_version`, timestamps, history, dictionaries, cached audio, S3 objects and revocation tombstones must remain intact.
10. Record only safe counts, the deployment label, region, and completion status on the PR/ticket. Do not record table row values or key material.

## Interruption and rerun behavior

The apply mode is idempotent. If the process is interrupted or a conditional write loses a race because another writer already removed a field, rerun the dry-run to establish the current counts, then rerun apply if legacy rows remain. `alreadyAbsent` counts mean a field observed in the scan was already absent when its conditional removal reached DynamoDB; they are not plaintext restoration.

A nonzero exit means the round trip is not verified. Fix the access, endpoint, table-name, or service problem and rerun the dry-run first. Do not compensate with handwritten whole-row updates, direct plaintext copies, timestamp edits, or preference-version edits.

## Rollback boundary

After cleanup, do not restore a plaintext-reading/writing or unfenced backend. Retain the KMS key, ciphertext and revocation tombstones, keep the strict secret boundary, and fix forward or temporarily disable affected credential-dependent features. Preserve a closed gate through every failed deployment and rollback; before any later rollback could expose an unfenced writer, close and verify the gate first and quiesce previously admitted fenced mutations. Do not reopen until the separately reviewed design's conditions are re-established. Historical backups retain their normal retention and are not modified by this cleanup.
