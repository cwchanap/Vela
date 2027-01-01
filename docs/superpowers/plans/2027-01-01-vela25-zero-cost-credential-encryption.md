# VELA-25 — Zero-cost credential encryption implementation plan

Date: 2027-01-01
Status: proposed, revised after [design review](https://github.com/cwchanap/Vela/pull/135#pullrequestreview-6585897634); no implementation or acceptance performed
Plane: VELA-25 (formerly [HPA-1156](https://linear.app/cwchanap/issue/HPA-1156))
Design: [Zero-cost credential encryption design](../specs/2027-01-01-vela25-zero-cost-credential-encryption-design.md)

**Delivery:** tasks 1 to 4 are checkpoints in this one PR. Task 6 is the separate cleanup PR that the owner approved on 2026-12-18.

## Prerequisite (owner)

- [ ] Generate a key with `openssl rand -hex 32` and save it as the GitHub Actions secret `CREDENTIALS_MASTER_KEY`. Merging to main deploys automatically, so the secret must exist first. Without it, the workflow stops before it changes any stack.

## Task 1 — Replace KMS in the API

- [ ] Sync with main. Check whether PR #134 has merged, because it edits the same package and lock files.
- [ ] Write the new `credentials.test.ts` cases first:
  - a key round-trips for both LLM and TTS;
  - two saves of the same key give different stored values;
  - decryption fails under another user, purpose or provider, for tampered values, and for values shorter than 29 bytes;
  - a master key that is missing, too short, too long or not hexadecimal fails without storing or returning plaintext.
- [ ] Rewrite the internals of `apps/vela-api/src/credentials.ts` as designed. Keep the exported functions, the key length limits and the revocation fence.
- [ ] Remove the KMS ARN from `env.ts` and `types.ts`, and rename the `credential_kms` log category to `credential_crypto`.
- [ ] In `sanitize-error.ts`, remove the nine names that only KMS used: `DependencyTimeoutException`, `DisabledException`, `InvalidArnException`, `InvalidCiphertextException`, `InvalidKeyUsageException`, `KeyUnavailableException`, `KMSInternalException`, `KMSInvalidStateException` and `NotFoundException`. Keep `AccessDeniedException` and `LimitExceededException`, which DynamoDB also returns, and move them to the DynamoDB group.
- [ ] Remove `@aws-sdk/client-kms` and update `bun.lock`.
- [ ] Run the targeted API tests and API compile.

## Task 2 — Backend end-to-end scenario

- [ ] In `byok-purpose-isolation.scenario.ts`, remove the KMS mock so the real routes run with real encryption and a synthetic master key. Keep its save, use and remove steps for LLM and TTS keys across two users.
- [ ] In the same scenario, copy one user's stored value to another user and to another purpose. Both requests must return 503 and never reach a provider. Add these checks inside the existing test, because `byok-isolation.test.ts` expects exactly three passing tests.
- [ ] Add an opt-in DynamoDB Local test that follows `profile-revision.local.test.ts`. Through the real credential and TTS settings routes, it saves an LLM and a TTS key, confirms each stored field is binary without the plaintext, and decrypts both. It then removes the master key and confirms that saving returns 503 and stores nothing.
- [ ] Update the remaining KMS fixtures in the API tests, the CDK `lambda-bundle.test.ts` and `liveByokDisabled.test.ts`. The live BYOK suite stays disabled.
- [ ] Run the targeted API tests and `bunx vitest run e2e-live/liveByokDisabled.test.ts` from `apps/vela`.

## Task 3 — Infrastructure and deploy workflow

- [ ] **AuthStack:** remove the Secrets Manager secret and its name setting. Tests assert that no such resource is synthesized and that Cognito still reads the deploy parameter.
- [ ] **ApiStack:** add the `CredentialsMasterKey` NoEcho parameter and Lambda env var, then remove the KMS grant and ARN. Apply the `allowedPattern` only outside placeholder mode. Tests cover the parameter in both modes, its wiring, no `kms:` permission and no import of the KMS key.
- [ ] **DatabaseStack:** remove the named output and public property, and pin the existing export with `exportValue`. Tests assert that the key is unchanged and its export is still present.
- [ ] **`deploy.yml`:** check that the secret is 64 hexadecimal characters in the existing validation step, and pass it to ApiStack next to the Google parameter. Never print the value.
- [ ] Build the Lambda bundle and run the CDK tests.

## Task 4 — Documentation and final checks

- [ ] Update both `.env.example` files and the API README: the new variable, how to generate it, and what happens if it changes.
- [ ] Search for leftover KMS, `CREDENTIALS_KMS_KEY_ARN` and `GOOGLE_OAUTH_CLIENT_SECRET_NAME` references. Only the retained DatabaseStack key, its tests, unrelated CDK feature flags and historical documents may remain.
- [ ] On the final commit, rebuild the Lambda bundle, then run lint, API compile, the API and CDK tests, and `liveByokDisabled.test.ts` once.

## Task 5 — Acceptance (run by an agent through MCP)

There is no UI change, so no mockup or new screenshot check applies. The existing `mocked-settings` browser suite already covers the Settings screens. One web platform is enough, and no native check is needed.

Before merge:

- [ ] GitHub MCP shows Build & Lint, Unit Test and E2E (including `mocked-settings`) green on the final commit.
- [ ] The Task 2 route scenario passes. It is the end-to-end check that real encryption works for LLM chat and TTS generation, with only storage, S3 and the providers mocked.
- [ ] The Task 2 DynamoDB Local test passes. It needs no AWS access.
- [ ] The infrastructure diff shows only the intended changes: the secret detached, the named output removed, the KMS use removed and the parameter added. The KMS key and its export stay unchanged. Run it from `packages/cdk` with read access to the deployed account, the production `GOOGLE_OAUTH_CLIENT_ID` and other non-secret deploy settings, `CDK_SPA_DIST_PATH` set to a temporary directory, and `ALLOW_LOCAL_OAUTH_PLACEHOLDERS` unset:

  ```bash
  bunx aws-cdk diff AuthStack DatabaseStack ApiStack --exclusively --method=template
  ```

- [ ] AWS MCP recounts the stored LLM and TTS keys. Report any that will need re-entry.

After deploy:

- [ ] GitHub MCP shows the Deploy run succeeded for the merged commit.
- [ ] AWS MCP confirms that the Lambda is active, has the new variable name and lacks the old one, has no KMS permission, and that nothing imports the KMS export. Return variable names only, never values.
- [ ] Through the deployed site, `/api/credentials/llm` without a sign-in returns the API's 401 JSON.
- [ ] **Live round trip.** In a browser MCP session that is already signed in, pick an LLM provider with no saved key. Save a synthetic key, send one chat message, confirm a provider error rather than a credential 503, and remove the key. If no signed-in session is available, record this check as blocked, not passed.

Record the evidence on the PR and VELA-25, without keys or tokens.

## Task 6 — Stop the billing and clean up

These steps follow a successful Task 5. The two deletions cannot be undone, so each needs the owner's explicit approval.

- [ ] Force-delete the secret `vela/google-oauth-client-secret`.
- [ ] Open and deploy the cleanup PR that removes the KMS key, its export and the matching tests from DatabaseStack.
- [ ] After that deploy, schedule the detached KMS key for deletion with a 7-day window. AWS does not bill a key while it is pending deletion.
- [ ] AWS MCP confirms that the secret is gone, the key is pending deletion, and daily cost for both services falls to $0 once billing data catches up. Then close VELA-25.

## Done when

- [ ] Credentials save, decrypt and delete as before, with no KMS or Secrets Manager dependency in the running app.
- [ ] A stored key cannot be used for another user, purpose or provider, and a missing master key never leads to plaintext storage.
- [ ] Every Task 5 check passed, and Task 6 has stopped both charges.
