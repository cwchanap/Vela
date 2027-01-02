# VELA-25 — Zero-cost credential encryption design

Date: 2027-01-01
Status: tasks 1–4 implemented on PR #135 (revised after [design review](https://github.com/cwchanap/Vela/pull/135#pullrequestreview-6585897634) and [follow-up review](https://github.com/cwchanap/Vela/pull/135#pullrequestreview-6586051072)); Tasks 5 (AWS/post-deploy acceptance) and 6 (deletions/cleanup) pending
Plane: VELA-25, "Cut AWS bill to ~$0: replace KMS key and drop unused Secrets Manager secret" (formerly [HPA-1156](https://linear.app/cwchanap/issue/HPA-1156))
Companion: [implementation plan](../plans/2027-01-01-vela25-zero-cost-credential-encryption.md)

## 1. Goal

Take the AWS bill from about $1.50 a month to a few cents by removing the two resources behind almost all of it, without changing what users see.

| Resource | Cost now | Why it can go |
| --- | --- | --- |
| Secrets Manager secret `vela/google-oauth-client-secret` | $0.40/mo | Nothing reads it. Cognito takes the Google secret from the `GoogleOAuthClientSecret` deploy parameter. |
| KMS key `VelaCredentialsKmsKey` | $1.00/mo, rising to $3 by Dec 2028 through yearly rotation | The API can encrypt saved LLM and TTS keys itself under one master key. |

## 2. Scope

In scope:

- Replace KMS with AES-256-GCM inside the API credentials module.
- Deliver the master key from a GitHub Actions secret to the Lambda environment.
- Remove the Secrets Manager secret, the KMS grant, the KMS env var and the KMS SDK dependency.
- Update tests, env examples and the API README.

Non-goals:

- Master key rotation tooling, key versioning, or a fallback that still reads KMS ciphertext. No saved keys existed on 2026-12-18, so there is nothing to migrate.
- Changes to credential routes, response shapes, table schemas, the revocation fence or any UI.
- Further hardening, such as hiding the key from people who can read the Lambda configuration.

## 3. Architecture

```text
GitHub secret CREDENTIALS_MASTER_KEY
  -> deploy workflow (format check)
  -> ApiStack NoEcho parameter CredentialsMasterKey
  -> Lambda env CREDENTIALS_MASTER_KEY
  -> apps/vela-api/src/credentials.ts (encrypt / decrypt)
  -> existing DynamoDB binary field encrypted_api_key
```

### 3.1 Encryption module

`credentials.ts` keeps its three exported functions and their signatures, so the LLM, dictionary and TTS routes keep the same calls. Only the internals change.

- **Cipher:** AES-256-GCM from `node:crypto`, with the tag length fixed at 16 bytes for both encryption and decryption. No new dependency.
- **Stored value:** random 12-byte nonce, then the 16-byte tag, then the ciphertext, in the existing binary field. There is no version byte, because there is only one format.
- **Minimum length:** decryption rejects stored values shorter than 29 bytes (nonce, tag and at least one byte of ciphertext) and fails closed with 503.
- **Binding:** the associated data is the UTF-8 bytes of `JSON.stringify(['vela', userId, purpose, provider])`. This replaces the KMS encryption context, and a value copied to another user, purpose or provider fails to decrypt. The encoding is fixed here because changing it later would make every stored key unreadable. JSON also avoids the ambiguity of joining the parts with a delimiter.
- **Master key format:** 64 hexadecimal characters (32 bytes), generated with `openssl rand -hex 32`. The trimmed value must match `/^[0-9a-fA-F]{64}$/` before it is decoded, because Node silently truncates invalid hex. Hex also avoids the `=` padding of base64 inside CDK's `Name=Value` parameter syntax.
- **Failure:** the key is read and validated when it is used. A missing or malformed key makes credential operations return the existing 503, and the rest of the API keeps working. There is no plaintext fallback.

**Fixed test value.** This example was produced with a separate implementation (Python `cryptography`) and decrypts correctly with Node. It catches a change to the layout or associated data that a round-trip test would miss.

| Input | Value |
| --- | --- |
| Master key (hex) | `000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f` |
| Nonce (hex) | `000102030405060708090a0b` |
| Context | user `user-a`, purpose `llm`, provider `openai` |
| API key | `synthetic-key-é` |
| Stored value (hex) | `000102030405060708090a0bb8a4e6d6ac626804dabbdc866b43398a347bb86fad80b672ee6cfceec8c4bbc4` |

The fixed nonce is for this example only. Production always uses a random one.

The master key stays out of the Hono `Env` object. Routes never need it, and the current KMS entry there is unused.

### 3.2 Infrastructure

- **AuthStack:** remove the secret and `GOOGLE_OAUTH_CLIENT_SECRET_NAME`. Keep the deploy parameter and the Cognito provider as they are.
- **ApiStack:** add the NoEcho parameter, pass it to the Lambda, and remove the KMS grant and ARN. The parameter carries `allowedPattern: '^[0-9a-fA-F]{64}$'` and a clear constraint message, so CloudFormation also rejects a bad key in a manual deploy. Local synth with `ALLOW_LOCAL_OAUTH_PLACEHOLDERS=true` drops the pattern and uses a placeholder that is deliberately not a valid key, so a mistaken deploy still fails closed.
- **DatabaseStack:** remove the `CredentialsKmsKeyArn` output and the public key property. Keep the key itself and its cross-stack export for this deploy.
- **Deploy workflow:** extend the existing validation step to reject a missing or malformed master key before any stack changes.

### 3.3 Why the KMS key stays for one more deploy

ApiStack currently imports the key ARN from DatabaseStack. `cdk deploy --all` updates DatabaseStack first, and CloudFormation refuses to remove an export that is still imported. This PR therefore pins the export with CDK `exportValue` while ApiStack stops importing it.

Checked on 2027-01-01 against the repository's CDK version: `exportValue` synthesizes the same logical ID, value and export name as today's automatic export, so DatabaseStack's export does not change.

## 4. Delivery

One implementation PR, continued on this planning PR. The owner approved one exception on 2026-12-18: a small cleanup PR after the deploy, which removes the leftover KMS key and export from the stack.

Both paid resources use `RETAIN`, so CloudFormation only detaches them. Each one is detached from its stack first and deleted from the account second:

1. This PR's deploy detaches the Secrets Manager secret. Then force-delete it.
2. The cleanup PR's deploy detaches the KMS key and its export. Then schedule the key for deletion with the 7-day minimum window.

Both deletions are irreversible and need the owner's explicit approval at that time. Detaching the key first costs about $0.03 for each day of waiting, and no stack ever refers to a deleted key.

## 5. Trade-offs and risks

| Risk | Handling |
| --- | --- |
| The master key is visible to anyone who can read the Lambda configuration | Accepted. This is a single-admin account. |
| The master key is lost or changed | Saved keys become unreadable and users enter them again. |
| The CloudTrail record of each decrypt is lost | Accepted. |
| A key is saved before the release | It becomes unreadable. Recount stored keys just before merge and report any that need re-entry. |
| API Gateway invokes the unqualified Lambda while CloudFormation updates config, code, and IAM sequentially | The old KMS handler can run without `CREDENTIALS_KMS_KEY_ARN` or its KMS grant and return 503 during deploy. Hold credential saves and decrypts in a controlled cutover window from the final recount through post-deploy verification; if continuous availability is required instead, stage removal of `CREDENTIALS_KMS_KEY_ARN` and the KMS grant into the cleanup PR. |
| The release is reverted after deploy | Recreating the secret would collide with the retained one of the same name, and newly saved keys would not decrypt with KMS. Fix forward instead. |
| A local API with its own master key writes to the deployed tables, whose names are the defaults | The Lambda could not read those rows. The local setup docs pair a generated key with DynamoDB Local or separate tables. |
| [PR #134](https://github.com/cwchanap/Vela/pull/134) also edits `apps/vela-api/package.json` and `bun.lock` | Merge it first, or regenerate the lockfile after syncing with main. |

## 6. Alternatives rejected

- **SSM SecureString:** needs manual creation, an IAM grant and a fetch on cold start.
- **AWS-managed KMS key:** AWS does not allow direct Encrypt and Decrypt calls with these keys.
- **KMS with rotation off:** still costs $1 a month.
- **Plaintext storage:** exposes provider keys to anyone who can read the tables.
