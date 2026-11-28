# HPA-1323 legacy API-key cleanup runbook

**Scope:** remove only retired plaintext credential fields from the explicitly named DynamoDB profile and TTS settings tables during the HPA-1323 cutover.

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
- After deployment, run cleanup only through the serialized deployment flow, behind the closed mutation gate, after the strict secret-free backend is live and **all** old plaintext and unfenced ciphertext writers are retired and their already-dispatched writes are proven settled.
- The gate must actually reject new LLM/TTS credential saves and removals (including TTS settings writes and legacy profile writes carrying plaintext credentials, or all profile writes) without a successful response or new KMS/storage dispatch across every serving route/version. Also block alternate, background and direct old-writer paths. Previously dispatched old writes may still complete while the gate is closed.
- A proposed gate is to switch the existing API Gateway `ANY /api/{proxy+}` integration to a maintenance `503` that blocks **all** API requests, including reads, without adding a resource. Verify effective stages/direct URLs and block direct Lambda, alternate and background writer bypasses. This control is not implemented or verified by this runbook; if it cannot be enforced for all paths, stop.
- A stopped Lambda, elapsed timeout, successful read/scan or lack of traffic is not proof that an ambiguous DynamoDB write has settled. If every potentially dispatched old write cannot be proven terminal by a validated procedure covering lost responses and late commits, keep the gate closed and do not perform cutover or claim the revocation guarantee.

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

## Post-deployment cutover order

1. Close and verify an enforced, fail-closed mutation traffic gate **before** the fenced backend serves requests. Reject new LLM/TTS saves, removals, TTS settings writes and legacy credential-bearing profile writes across old/new routes and versions; block direct/background writers and retry sources too. A checklist or frontend disablement alone is not a gate. Confirm no fenced mutation is acknowledged as successful while the gate is closed.
2. Retire all old plaintext and unfenced ciphertext writers, including their alternate versions and retry sources. Deploy the strict fenced backend behind the gate through the normal serialized deployment flow. Confirm through a controlled read-only check or independently validated deployment evidence that it serves secret-free profile/settings responses and ignores legacy plaintext for generation; old key-bearing clients have no unfenced fallback. Do not open a mutation-capable bypass for verification; if the strict boundary cannot be confirmed safely, keep the gate closed.
3. Inventory all old writes that may have been dispatched, including requests with ambiguous or lost acknowledgements. Record proof from a validated procedure that every such write is definitively settled at DynamoDB and no old writer or retry can issue another. The configured 60-second Lambda timeout, a delay, a clean GET/scan or stopping ingress alone is **not** that proof. If proof is unavailable, leave the gate closed and stop; no successful fenced save/delete or cleanup cutover is allowed.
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

8. Run the dry-run command again against the same tables. The cleanup is complete only when both tables report zero rows with legacy fields and zero retired-field counts.
9. Only after the writer retirement and settlement proof and zero-remaining-fields check are complete, open the gate and verify the new client with re-entered test credentials. Non-secret model/thinking/voice preferences, TTS ciphertext, `preferences_version`, timestamps, history, dictionaries, cached audio, S3 objects and revocation tombstones must remain intact.
10. Record only safe counts, the deployment label, region, and completion status on the PR/ticket. Do not record table row values or key material.

## Interruption and rerun behavior

The apply mode is idempotent. If the process is interrupted or a conditional write loses a race because another writer already removed a field, rerun the dry-run to establish the current counts, then rerun apply if legacy rows remain. `alreadyAbsent` counts mean a field observed in the scan was already absent when its conditional removal reached DynamoDB; they are not plaintext restoration.

A nonzero exit means the round trip is not verified. Fix the access, endpoint, table-name, or service problem and rerun the dry-run first. Do not compensate with handwritten whole-row updates, direct plaintext copies, timestamp edits, or preference-version edits.

## Rollback boundary

After cleanup, do not restore a plaintext-reading/writing or unfenced backend. Retain the KMS key, ciphertext and revocation tombstones, keep the strict secret boundary, and fix forward or temporarily disable affected credential-dependent features. Before a rollback could expose an unfenced writer, re-close the mutation gate and quiesce previously admitted fenced mutations; do not reopen unless all unfenced writers are retired and every potentially dispatched ambiguous write is proven settled again. Historical backups retain their normal retention and are not modified by this cleanup.
