import { test, expect, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import {
  CognitoIdentityProviderClient,
  AdminInitiateAuthCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  DeleteCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { S3Client, DeleteObjectCommand } from '@aws-sdk/client-s3';
import {
  collectRequiredEnv,
  checkDisposableAccountAttestation,
  checkDistinctKeys,
  checkRegionAgreement,
  checkSdkRoutingPins,
  checkSubjectPin,
  checkAwsResources,
  checkCleanSlots,
} from './byokPreflight';
import {
  scanForSecrets,
  isCredentialWriteExchange,
  urlPath,
  dictionaryCreationProved,
  audioCreationProved,
  isNonEmptyBinaryCiphertext,
  rowHasNoPlaintextKeyMaterial,
  categorizeCleanupError,
  emptyCleanupOutcome,
  renderedSurfaceIsSafe,
  runSummaryIsSafe,
  teardownIsAllowed,
  planProfileCleanup,
  ciphertextMatchesRunWrite,
  createScanTracker,
  scanTrackerIsClean,
  trackScan,
  hasAudioMagicBytes,
  checkNoRemoteBrowserOverrides,
  checkNoEndpointOverrides,
  type CleanupOutcome,
  type RunSummary,
} from './byokSafety';
import { waitForPageLoad } from '../e2e/utils/helpers';

/**
 * Opt-in live BYOK integration suite — REAL auth, REAL AWS resources, REAL
 * provider keys. Lives outside every shared testDir and additionally requires
 * the E2E_BYOK_LIVE gate, the expected-account pin, the Cognito-subject pin,
 * and a completed live preflight before any setup or write.
 *
 * Ownership model: the unconditional API upserts cannot be guarded server-
 * side, so exclusivity of the disposable account is the ownership guarantee.
 * Everything else is defense in depth: consistent-read clean-slot preflight,
 * exact run-start watermarks (no lookback), creation evidence from responses
 * (uncached audio, in-run created_at), and conditional deletes that REFUSE to
 * delete any row whose creation watermark predates this run. A row raced in
 * by a foreign writer is never deleted — it is reported as ownership-unproven.
 *
 * Secret hygiene: keys exist only in the runner process; child processes get
 * blanked variables (playwright.byok.config.ts); every assertion is Boolean-
 * only or fixed-string; screenshots are gated on a rendered-surface scan.
 *
 * Cross-checked against apps/vela-api (2026-11): credential rows key on
 * { user_id, provider } with ciphertext in encrypted_api_key and a numeric
 * created_at if_not_exists watermark; TTS rows key on { user_id } with the
 * same watermark; chat threads key on { UserId, ThreadId } with numeric
 * createdAt; messages live under the sha256 partition of [userId, threadId]
 * with numeric Timestamp sort keys; dictionary rows are owned by the
 * email-first identity with numeric created_at; profile rows key on
 * { user_id }. OpenAI default TTS selection: alloy / gpt-realtime-2.1-mini.
 * Valid OpenAI registry model: gpt-6.1-sol (gpt-4o-mini is rejected by the
 * registry BEFORE credential lookup — never use it).
 */

const API_BASE = 'http://localhost:9005/api';
const INVALID_LLM_KEY = 'e2e-sk-invalid-not-a-real-key';
const INVALID_TTS_KEY = 'e2e-sk-invalid-tts-not-real';
const SYNTHETIC_SECOND_SLOT_KEY = 'e2e-synthetic-second-slot-key';
const VALID_OPENAI_MODEL = 'gpt-6.1-sol';

interface RunState {
  env: Record<string, string>;
  userSub: string;
  cognitoUsername: string;
  accessToken: string;
  idToken: string;
  refreshToken: string | null;
  createdCredentialProviders: string[];
  ttsRowCreated: boolean;
  confirmedThreadIds: string[];
  pendingThreadIds: Map<string, string>;
  dictionarySentenceIds: string[];
  audioKeys: string[];
  profilePreExisted: boolean;
  profileOriginalNativeLanguage: string | null;
  finalLlmCiphertextHex: string | null;
  openAiCiphertextHex: string | null;
  finalTtsCiphertextHex: string | null;
  ttsKeyRemovedInJourney: boolean;
  profileEditCommitted: boolean;
  fixturePreferences: unknown;
  runStartedAt: number;
  artifactsDir: string;
  counts: {
    credentialWrites: number;
    inferenceCalls: number;
    ttsGenerations: number;
    screenshots: number;
  };
}

const state: RunState = {
  env: {},
  userSub: '',
  cognitoUsername: '',
  accessToken: '',
  idToken: '',
  refreshToken: null,
  createdCredentialProviders: [],
  ttsRowCreated: false,
  confirmedThreadIds: [],
  pendingThreadIds: new Map(),
  dictionarySentenceIds: [],
  audioKeys: [],
  profilePreExisted: false,
  profileOriginalNativeLanguage: null,
  finalLlmCiphertextHex: null,
  openAiCiphertextHex: null,
  finalTtsCiphertextHex: null,
  ttsKeyRemovedInJourney: false,
  profileEditCommitted: false,
  fixturePreferences: null,
  runStartedAt: 0,
  artifactsDir: '',
  counts: { credentialWrites: 0, inferenceCalls: 0, ttsGenerations: 0, screenshots: 0 },
};

const preflightProblems: string[] = [];
let preflightDone = false;
const cleanupOutcome: CleanupOutcome = emptyCleanupOutcome();

const decodeJwtPayload = (token: string): Record<string, unknown> => {
  const payload = token.split('.')[1];
  if (!payload) throw new Error('JWT has no payload segment');
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
};

const ddbDoc = () =>
  DynamoDBDocumentClient.from(new DynamoDBClient({ region: state.env.AWS_REGION }));

test.beforeAll(async () => {
  state.runStartedAt = Date.now();
  const runDir = join(
    fileURLToPath(new URL('.', import.meta.url)),
    '..',
    '..',
    '..',
    '.artifacts',
    `pw-byok-live-${Date.now().toString(36)}`,
  );
  if (!existsSync(runDir)) mkdirSync(runDir, { recursive: true });
  state.artifactsDir = runDir;

  // 1. Env presence — includes the E2E_BYOK_LIVE gate and both identity pins.
  const { values, missing } = collectRequiredEnv();
  if (missing.length > 0) {
    preflightProblems.push(`missing required env vars: ${missing.join(', ')}`);
    return;
  }
  if (values.E2E_BYOK_LIVE !== '1') {
    preflightProblems.push('E2E_BYOK_LIVE must be exactly "1" — the explicit live-run gate');
    return;
  }
  state.env = values;

  // 2. Deterministic offline checks, including SDK routing pins.
  preflightProblems.push(...checkDisposableAccountAttestation().problems);
  preflightProblems.push(...checkDistinctKeys());
  preflightProblems.push(...checkRegionAgreement(values));
  preflightProblems.push(...checkSdkRoutingPins(process.env, values.AWS_REGION));
  preflightProblems.push(...checkNoEndpointOverrides(process.env));
  preflightProblems.push(...checkNoRemoteBrowserOverrides(process.env));
  if (preflightProblems.length > 0) return;

  // 3. Authenticate the disposable test account through Cognito.
  try {
    const cognito = new CognitoIdentityProviderClient({ region: values.AWS_REGION });
    const auth = await cognito.send(
      new AdminInitiateAuthCommand({
        UserPoolId: values.VITE_COGNITO_USER_POOL_ID,
        ClientId: values.VITE_COGNITO_TEST_CLIENT_ID,
        AuthFlow: 'ADMIN_USER_PASSWORD_AUTH',
        AuthParameters: {
          USERNAME: values.TEST_EMAIL,
          PASSWORD: values.TEST_PASSWORD,
        },
      }),
    );
    const result = auth.AuthenticationResult;
    if (!result?.AccessToken || !result.IdToken) {
      preflightProblems.push('Cognito auth returned incomplete tokens');
      return;
    }
    state.accessToken = result.AccessToken;
    state.idToken = result.IdToken;
    state.refreshToken = result.RefreshToken ?? null;
    const accessPayload = decodeJwtPayload(result.AccessToken);
    const sub = accessPayload.sub;
    if (typeof sub !== 'string' || !sub) {
      preflightProblems.push('access token has no sub claim');
      return;
    }
    state.userSub = sub;
    state.cognitoUsername =
      typeof accessPayload['cognito:username'] === 'string'
        ? (accessPayload['cognito:username'] as string)
        : sub;
  } catch {
    preflightProblems.push('Cognito AdminInitiateAuth failed for the test account');
    return;
  }

  // 4. The signed-in subject must exactly match the operator pin.
  preflightProblems.push(...checkSubjectPin(state.userSub, values.E2E_BYOK_EXPECTED_SUB));
  if (preflightProblems.length > 0) return;

  // 5. AWS identity, region, resource existence, KMS state, bucket region.
  const resources = await checkAwsResources(values);
  preflightProblems.push(...resources.problems);
  if (preflightProblems.length > 0) return;

  // 6. Credential slots and TTS row must start clean (consistent reads).
  preflightProblems.push(
    ...(await checkCleanSlots(values, state.userSub, ['openai', 'anthropic'])),
  );

  // 7. Profile fixture: the disposable account MUST already carry a
  // provisioned profile. App-driven auto-creation is an unconditional upsert
  // whose ownership can never be positively proven, so the suite refuses to
  // run without the fixture and never deletes the profile. The original
  // editable field value is recorded for the guarded reversible edit.
  try {
    const profile = await ddbDoc().send(
      new GetCommand({
        TableName: values.PROFILES_TABLE_NAME,
        Key: { user_id: state.userSub },
        ConsistentRead: true,
      }),
    );
    if (!profile.Item) {
      preflightProblems.push(
        'provisioned fixture profile missing — create one for the disposable account before running',
      );
      return;
    }
    state.profilePreExisted = true;
    const nativeLanguage = (profile.Item as Record<string, unknown>).native_language;
    state.profileOriginalNativeLanguage =
      typeof nativeLanguage === 'string' ? nativeLanguage : null;
  } catch {
    preflightProblems.push('profile table unreadable for fixture-state check');
    return;
  }

  // 8. Clean-slate requirements for ownership proof: no pre-existing chat
  // threads for this user and no pre-existing dictionary entries for the
  // email-first identity. With exclusivity attested, anything present during
  // the run is then run-created by construction — not by time watermark.
  try {
    const threads = await ddbDoc().send(
      new QueryCommand({
        TableName: values.CHAT_THREADS_TABLE_NAME,
        KeyConditionExpression: 'UserId = :u',
        ExpressionAttributeValues: { ':u': state.userSub },
        ProjectionExpression: 'UserId',
        ConsistentRead: true,
        Limit: 1,
      }),
    );
    if ((threads.Items ?? []).length > 0) {
      preflightProblems.push(
        'chat threads already exist for the test account — clean slate required',
      );
    }
    const dictionaryOwner = values.TEST_EMAIL ?? state.userSub;
    const entries = await ddbDoc().send(
      new QueryCommand({
        TableName: values.MY_DICTIONARIES_TABLE_NAME,
        KeyConditionExpression: 'user_id = :u',
        ExpressionAttributeValues: { ':u': dictionaryOwner },
        ProjectionExpression: 'user_id',
        ConsistentRead: true,
        Limit: 1,
      }),
    );
    if ((entries.Items ?? []).length > 0) {
      preflightProblems.push(
        'dictionary entries already exist for the test account — clean slate required',
      );
    }
  } catch {
    preflightProblems.push('clean-slate queries failed (tables unreadable)');
    return;
  }

  preflightDone = preflightProblems.length === 0;
});

const apiFetch = async (
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: unknown }> => {
  const serializedBody = init.body !== undefined ? JSON.stringify(init.body) : undefined;
  // Native fetch bodies are constructed in this file; scan anyway — no key
  // material may ever ride a non-credential-write request.
  if (serializedBody && !isCredentialWriteExchange(init.method ?? 'GET', `/api${path}`)) {
    expect(
      scanForSecrets(serializedBody, [state.env.E2E_LLM_OPENAI_KEY, state.env.E2E_TTS_OPENAI_KEY]),
    ).toBe(false);
  }
  const response = await fetch(`${API_BASE}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${state.idToken}`,
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(serializedBody !== undefined ? { body: serializedBody } : {}),
  });
  const text = await response.text();
  // Scan the raw response text BEFORE parsing: every non-credential-write
  // native exchange is verified centrally — no per-call opt-in.
  // Request bodies on credential writes legitimately carry keys; RESPONSES
  // never may. Scan every response — including credential-write responses.
  trackScan(scanTracker, text, keys());
  if (scanForSecrets(text, keys())) {
    // Reject contaminated responses before any caller can print them into a
    // Playwright diff or error-context. Fixed message — never the payload.
    throw new Error('response contained secret material — aborting');
  }
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, body };
};

const keys = (): string[] => [
  state.env.E2E_LLM_OPENAI_KEY,
  state.env.E2E_TTS_OPENAI_KEY,
  SYNTHETIC_SECOND_SLOT_KEY,
];

/** Central scan tracker: every non-credential-write exchange, browser or native. */
const scanTracker = createScanTracker();

/** Boolean-only: the serialized payload contains no key material. */
const expectSecretFree = (payload: unknown): void => {
  expect(scanForSecrets(JSON.stringify(payload ?? {}), keys())).toBe(false);
};

/**
 * Read a credential row and assert — Booleans only — that it carries nonempty
 * binary ciphertext, no plaintext key material anywhere, and report its
 * ciphertext fingerprint for retention comparison. Never returns row content.
 */
const inspectCredentialRow = async (
  provider: string,
): Promise<{
  ciphertextOnly: boolean;
  ciphertextHex: string | null;
  hasPlaintextField: boolean;
}> => {
  const result = await ddbDoc().send(
    new GetCommand({
      TableName: state.env.LLM_CREDENTIALS_TABLE_NAME,
      Key: { user_id: state.userSub, provider },
      ConsistentRead: true,
    }),
  );
  if (!result.Item) return { ciphertextOnly: false, ciphertextHex: null, hasPlaintextField: false };
  const item = result.Item as Record<string, unknown>;
  const ciphertext = item.encrypted_api_key;
  const serialized = JSON.stringify(item, (key, value) =>
    // Never serialize raw ciphertext bytes into the scanned string.
    key === 'encrypted_api_key' ? '<binary>' : value,
  );
  const ciphertextOnly =
    isNonEmptyBinaryCiphertext(ciphertext) && rowHasNoPlaintextKeyMaterial(serialized, keys());
  const ciphertextHex =
    ciphertext instanceof Uint8Array ? Buffer.from(ciphertext).toString('hex') : null;
  return {
    ciphertextOnly,
    ciphertextHex,
    hasPlaintextField: 'api_key' in item || 'apiKey' in item,
  };
};

const inspectTtsRow = async (): Promise<{
  exists: boolean;
  ciphertextOnly: boolean;
  ciphertextHex: string | null;
  hasPlaintextField: boolean;
  ciphertextAttributePresent: boolean;
}> => {
  const result = await ddbDoc().send(
    new GetCommand({
      TableName: state.env.TTS_SETTINGS_TABLE_NAME,
      Key: { user_id: state.userSub },
      ConsistentRead: true,
    }),
  );
  if (!result.Item) {
    return {
      exists: false,
      ciphertextOnly: false,
      ciphertextHex: null,
      hasPlaintextField: false,
      ciphertextAttributePresent: false,
    };
  }
  const item = result.Item as Record<string, unknown>;
  const ciphertext = item.encrypted_api_key;
  const serialized = JSON.stringify(item, (key, value) =>
    key === 'encrypted_api_key' ? '<binary>' : value,
  );
  return {
    exists: true,
    ciphertextOnly:
      isNonEmptyBinaryCiphertext(ciphertext) && rowHasNoPlaintextKeyMaterial(serialized, keys()),
    ciphertextHex:
      ciphertext instanceof Uint8Array ? Buffer.from(ciphertext).toString('hex') : null,
    hasPlaintextField: 'api_key' in item || 'apiKey' in item,
    ciphertextAttributePresent: 'encrypted_api_key' in item,
  };
};

/** sha256 hex of the exact chat-message partition key inputs (verbatim from the API). */
const messagePartitionKey = (userId: string, threadId: string): string =>
  createHash('sha256')
    .update(JSON.stringify([userId, threadId]))
    .digest('hex');

/**
 * Screenshot gate: scan the full rendered surface plus every input value for
 * key material before capturing. Failure throws a fixed string — never the
 * offending content — and no capture happens.
 */
const captureSafely = async (page: Page, name: string): Promise<void> => {
  const surface = await page.evaluate(() => {
    const inputs = Array.from(document.querySelectorAll('input, textarea')).map(
      (el) => (el as HTMLInputElement).value,
    );
    return { text: document.body.innerText, inputs };
  });
  if (!renderedSurfaceIsSafe(surface.text, surface.inputs, keys())) {
    throw new Error('screenshot aborted: rendered surface failed the secret scan');
  }
  await page.screenshot({ path: join(state.artifactsDir, `${name}.png`), fullPage: true });
  state.counts.screenshots += 1;
};

/** Boolean-only empty-input check: never prints the field content. */
const expectInputEmpty = async (page: Page, testId: string): Promise<void> => {
  const value = await page.getByTestId(testId).inputValue();
  expect(value.length === 0).toBe(true);
};

test.describe.serial('live BYOK journey', () => {
  test.beforeEach(() => {
    if (!preflightDone) {
      throw new Error(`live BYOK preflight failed:\n- ${preflightProblems.join('\n- ')}`);
    }
  });

  test.afterAll(async () => {
    // HARD GATE: a failed preflight means zero mutations. The pins were never
    // verified, so nothing can prove whose resources teardown would touch.
    if (!teardownIsAllowed(preflightDone)) {
      return;
    }
    // Every cleanup step is attempted independently; one failure never blocks
    // the rest. Ownership is proven by ciphertext correlation — a row is only
    // deleted when its ciphertext exactly matches the fingerprint read back
    // after this run's own final write. Foreign modification after that write
    // changes the ciphertext: ambiguous state is left untouched, counted as
    // ownership-unproven, never retried. Time watermarks are never ownership
    // evidence. Reports are sanitized categories and counts only.
    const doc = ddbDoc();
    const runStart = state.runStartedAt;
    const attempt = async (fn: () => Promise<unknown>): Promise<void> => {
      cleanupOutcome.attempted += 1;
      try {
        await fn();
        cleanupOutcome.deleted += 1;
      } catch (error) {
        const category = categorizeCleanupError(error);
        cleanupOutcome.failed[category] += 1;
        if (category === 'ownership-unproven') cleanupOutcome.skippedUnproven += 1;
      }
    };

    // Full-lifecycle cleanup: every successful write updated the provider's
    // fingerprint, so an early failure still leaves exact knowledge of the
    // last run-owned state. The atomic condition delete removes the row only
    // when its ciphertext is byte-identical inside DynamoDB — a row that is
    // absent (already deleted in-journey) makes the delete a no-op. A
    // mismatch means foreign interference: left untouched, reported as
    // ownership-unproven — and a surviving credential row is NEVER silent.
    for (const provider of state.createdCredentialProviders) {
      const fingerprint =
        provider === 'anthropic' ? state.finalLlmCiphertextHex : state.openAiCiphertextHex;
      if (fingerprint === null) {
        cleanupOutcome.attempted += 1;
        cleanupOutcome.failed['ownership-unproven'] += 1;
        cleanupOutcome.skippedUnproven += 1;
        continue;
      }
      await attempt(() =>
        doc.send(
          new DeleteCommand({
            TableName: state.env.LLM_CREDENTIALS_TABLE_NAME,
            Key: { user_id: state.userSub, provider },
            ConditionExpression: 'encrypted_api_key = :fp',
            ExpressionAttributeValues: {
              ':fp': new Uint8Array(Buffer.from(fingerprint, 'hex')),
            },
          }),
        ),
      );
    }
    if (state.ttsRowCreated) {
      // Exact end-state discrimination. Two legitimate end states exist: the
      // completed journey leaves a KEYLESS row (correlated by the in-journey
      // removal), while an early failure leaves a ciphertext row correlated by
      // the latest write fingerprint. Anything else is foreign — untouched.
      let ttsCurrent: Awaited<ReturnType<typeof inspectTtsRow>> | null = null;
      try {
        ttsCurrent = await inspectTtsRow();
      } catch {
        ttsCurrent = null;
      }
      if (ttsCurrent !== null && ttsCurrent.exists) {
        if (ttsCurrent.ciphertextAttributePresent) {
          const fingerprint = state.finalTtsCiphertextHex;
          if (
            fingerprint !== null &&
            ciphertextMatchesRunWrite(ttsCurrent.ciphertextHex, fingerprint)
          ) {
            await attempt(() =>
              doc.send(
                new DeleteCommand({
                  TableName: state.env.TTS_SETTINGS_TABLE_NAME,
                  Key: { user_id: state.userSub },
                  ConditionExpression: 'encrypted_api_key = :fp',
                  ExpressionAttributeValues: {
                    ':fp': new Uint8Array(Buffer.from(fingerprint, 'hex')),
                  },
                }),
              ),
            );
          } else {
            cleanupOutcome.attempted += 1;
            cleanupOutcome.failed['ownership-unproven'] += 1;
            cleanupOutcome.skippedUnproven += 1;
          }
        } else if (state.ttsKeyRemovedInJourney) {
          // Keyless row correlated by the in-journey removal — guarded
          // atomically against a foreign writer re-adding key material.
          await attempt(() =>
            doc.send(
              new DeleteCommand({
                TableName: state.env.TTS_SETTINGS_TABLE_NAME,
                Key: { user_id: state.userSub },
                ConditionExpression: 'attribute_not_exists(encrypted_api_key)',
              }),
            ),
          );
        } else {
          // A keyless row never correlated to this run — NOT owned. Untouched.
          cleanupOutcome.attempted += 1;
          cleanupOutcome.failed['ownership-unproven'] += 1;
          cleanupOutcome.skippedUnproven += 1;
        }
      }
    }
    for (const threadId of state.confirmedThreadIds) {
      // Thread ownership evidence: clean-slate preflight + exact id captured
      // from this run's own save traffic + exclusivity attestation. No time
      // watermark is claimed as proof.
      await attempt(() =>
        doc.send(
          new DeleteCommand({
            TableName: state.env.CHAT_THREADS_TABLE_NAME,
            Key: { UserId: state.userSub, ThreadId: threadId },
          }),
        ),
      );
      // Exact watermark — no lookback. Messages at/after run start inside the
      // exact partition only.
      const partition = messagePartitionKey(state.userSub, threadId);
      try {
        const messages = await doc.send(
          new QueryCommand({
            TableName: state.env.DYNAMODB_TABLE_NAME,
            KeyConditionExpression: 'ThreadId = :partition',
            ExpressionAttributeValues: { ':partition': partition },
            ProjectionExpression: 'ThreadId, #ts',
            ExpressionAttributeNames: { '#ts': 'Timestamp' },
            ConsistentRead: true,
          }),
        );
        // The partition key embeds this run's exact thread id — every item
        // inside it belongs to the owned thread. Delete all of them; partial
        // deletion would strand run artifacts.
        for (const item of messages.Items ?? []) {
          const timestamp = (item as Record<string, unknown>).Timestamp;
          if (typeof timestamp === 'number') {
            await attempt(() =>
              doc.send(
                new DeleteCommand({
                  TableName: state.env.DYNAMODB_TABLE_NAME,
                  Key: { ThreadId: partition, Timestamp: timestamp },
                }),
              ),
            );
          }
        }
      } catch (error) {
        cleanupOutcome.failed[categorizeCleanupError(error)] += 1;
      }
    }
    const dictionaryOwner = state.env.TEST_EMAIL ?? state.userSub;
    for (const sentenceId of state.dictionarySentenceIds) {
      // Ownership evidence: clean-slate preflight + unique per-run
      // idempotency keys embedded in the exact sort id + response creation
      // proof. No time watermark is claimed as proof.
      await attempt(() =>
        doc.send(
          new DeleteCommand({
            TableName: state.env.MY_DICTIONARIES_TABLE_NAME,
            Key: { user_id: dictionaryOwner, sentence_id: sentenceId },
          }),
        ),
      );
    }
    // Profile: never deleted. The reversible edit is restored ONLY when the
    // journey committed it — and the restore itself is verified: a non-2xx
    // counts as a cleanup failure, never as success. Both edited fields are
    // restored: native_language and the persisted LLM default preferences.
    if (planProfileCleanup(state.profilePreExisted, preflightDone) === 'restore-only') {
      if (state.profileEditCommitted || state.fixturePreferences !== null) {
        cleanupOutcome.attempted += 1;
        try {
          const restoreBody: Record<string, unknown> = { user_id: state.userSub };
          if (state.profileEditCommitted && state.profileOriginalNativeLanguage !== null) {
            restoreBody.native_language = state.profileOriginalNativeLanguage;
          }
          if (state.fixturePreferences !== null) {
            // Compare-and-set: read the current version immediately before
            // restoring so a concurrent change fails the write instead of
            // being silently overwritten.
            const currentProfile = await apiFetch('/profiles/', { method: 'GET' });
            const currentVersion = (
              (currentProfile.body as Record<string, unknown>)?.profile as Record<string, unknown>
            )?.preferences_version;
            restoreBody.preferences = state.fixturePreferences;
            if (typeof currentVersion === 'number') {
              restoreBody.expected_preferences_version = currentVersion;
            }
          }
          const restoreResult = await apiFetch('/profiles/update', {
            method: 'PUT',
            body: restoreBody,
          });
          if (![200, 204].includes(restoreResult.status)) {
            cleanupOutcome.failed['unknown'] += 1;
          } else {
            cleanupOutcome.deleted += 1;
          }
        } catch {
          cleanupOutcome.failed['unknown'] += 1;
        }
      }
    }
    const s3 = new S3Client({ region: state.env.AWS_REGION });
    for (const key of state.audioKeys) {
      await attempt(() =>
        s3.send(new DeleteObjectCommand({ Bucket: state.env.TTS_AUDIO_BUCKET_NAME, Key: key })),
      );
    }

    // Persist the sanitized run summary for MCP inspection — counts,
    // categories, SHA, environment label only. Verify safety before writing.
    let gitSha = 'unknown';
    try {
      // execSync inherits the runner environment by default — which carries
      // the live keys. Pass an explicit sanitized environment.
      gitSha = execSync('git rev-parse HEAD', {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
      }).trim();
    } catch {
      // not a git checkout — label stays unknown
    }
    const summary: RunSummary = {
      gitSha,
      environmentLabel: `local-${state.env.AWS_REGION ? 'pinned-region' : 'unknown'}`,
      startedAt: new Date(runStart).toISOString(),
      counts: { ...state.counts },
      cleanup: cleanupOutcome,
    };
    if (runSummaryIsSafe(summary, keys())) {
      writeFileSync(join(state.artifactsDir, 'run-summary.json'), JSON.stringify(summary, null, 2));
    }

    const failures = Object.entries(cleanupOutcome.failed).filter(([, count]) => count > 0);
    if (failures.length > 0) {
      const detail = failures.map(([category, count]) => `${category}=${count}`).join(', ');
      throw new Error(`live BYOK cleanup incomplete (sanitized): ${detail}`);
    }
  });

  test('full save/use/independence/removal journey', async ({ page, context }) => {
    test.setTimeout(300000);
    const llmKey = state.env.E2E_LLM_OPENAI_KEY;
    const ttsKey = state.env.E2E_TTS_OPENAI_KEY;

    // --- Passive secret scanning into the central tracker: Boolean only,
    // every scan awaited, and dropped scans counted as failures. ---
    const scanPromises: Promise<void>[] = [];
    context.on('request', (request) => {
      if (isCredentialWriteExchange(request.method(), urlPath(request.url()))) return;
      const postData = request.postData();
      if (postData) trackScan(scanTracker, postData, keys());
      if (/\/api\/chat-history\//.test(request.url()) && postData) {
        try {
          const parsed = JSON.parse(postData) as Record<string, unknown>;
          const threadId = parsed.threadId ?? parsed.ThreadId;
          if (typeof threadId === 'string') {
            // Pending until a success response proves creation — an attempted
            // request alone is not ownership evidence.
            state.pendingThreadIds.set(threadId, request.url());
          }
        } catch {
          // non-JSON body: nothing to capture
        }
      }
    });
    context.on('response', (response) => {
      const path = urlPath(response.url());
      if (/\/api\/chat-history\//.test(path) && response.status() < 300) {
        // Correlate exact writes and responses: only the thread id embedded in
        // THIS response's request is confirmed — never every pending id.
        const request = response.request();
        const postData = request.postData();
        if (postData) {
          try {
            const parsed = JSON.parse(postData) as Record<string, unknown>;
            const threadId = parsed.threadId ?? parsed.ThreadId;
            if (typeof threadId === 'string' && state.pendingThreadIds.has(threadId)) {
              state.pendingThreadIds.delete(threadId);
              if (!state.confirmedThreadIds.includes(threadId)) {
                state.confirmedThreadIds.push(threadId);
              }
            }
          } catch {
            // non-JSON body: no correlation possible
          }
        }
      }
      if (isCredentialWriteExchange(response.request().method(), path)) return;
      scanPromises.push(
        response
          .text()
          .then((text) => trackScan(scanTracker, text, keys()))
          .catch(() => {
            // A dropped scan is unverified traffic — counted, never ignored.
            scanTracker.failedCount += 1;
          }),
      );
    });

    // Seed the full Amplify v6 session token set, then reload into the live
    // session.
    await page.goto('/');
    const keyPrefix = `CognitoIdentityServiceProvider.${state.env.VITE_COGNITO_TEST_CLIENT_ID}`;
    const userPrefix = `${keyPrefix}.${state.cognitoUsername}`;
    const entries: Array<[string, string]> = [
      [`${userPrefix}.accessToken`, state.accessToken],
      [`${userPrefix}.idToken`, state.idToken],
      [`${userPrefix}.clockDrift`, '0'],
    ];
    if (state.refreshToken) entries.push([`${userPrefix}.refreshToken`, state.refreshToken]);
    await page.evaluate(
      (args: { entries: Array<[string, string]>; lastAuthUserKey: string; username: string }) => {
        for (const [key, value] of args.entries) window.localStorage.setItem(key, value);
        window.localStorage.setItem(args.lastAuthUserKey, args.username);
      },
      { entries, lastAuthUserKey: `${keyPrefix}.LastAuthUser`, username: state.cognitoUsername },
    );

    // ---- Step 1: save distinct keys through authenticated Node fetch. ----
    const llmPut = await apiFetch('/credentials/llm/openai', {
      method: 'PUT',
      body: { apiKey: llmKey },
    });
    expect(llmPut.status).toBe(200);
    state.createdCredentialProviders.push('openai');
    state.counts.credentialWrites += 1;
    expectSecretFree(llmPut.body);

    const ttsPost = await apiFetch('/tts/settings', {
      method: 'POST',
      body: { provider: 'openai', apiKey: ttsKey },
    });
    expect(ttsPost.status).toBe(200);
    state.ttsRowCreated = true;
    state.counts.credentialWrites += 1;
    expectSecretFree(ttsPost.body);

    // At-rest ciphertext proofs for BOTH purposes: nonempty binary, no
    // plaintext fields, no plaintext key material in the serialized row.
    const llmRow = await inspectCredentialRow('openai');
    expect(llmRow.ciphertextOnly).toBe(true);
    expect(llmRow.hasPlaintextField).toBe(false);
    state.openAiCiphertextHex = llmRow.ciphertextHex;
    const ttsRow = await inspectTtsRow();
    expect(ttsRow.exists).toBe(true);
    expect(ttsRow.ciphertextOnly).toBe(true);
    expect(ttsRow.hasPlaintextField).toBe(false);
    const ttsCiphertextBefore = ttsRow.ciphertextHex;
    state.finalTtsCiphertextHex = ttsRow.ciphertextHex;

    // Synthetic second slot: same-provider independence coverage at rest.
    const secondPut = await apiFetch('/credentials/llm/anthropic', {
      method: 'PUT',
      body: { apiKey: SYNTHETIC_SECOND_SLOT_KEY },
    });
    expect(secondPut.status).toBe(200);
    state.createdCredentialProviders.push('anthropic');
    state.counts.credentialWrites += 1;
    const synthRow = await inspectCredentialRow('anthropic');
    expect(synthRow.ciphertextOnly).toBe(true);
    expect(synthRow.hasPlaintextField).toBe(false);
    // Ownership fingerprint: the exact ciphertext this run's write produced.
    state.finalLlmCiphertextHex = synthRow.ciphertextHex;

    // ---- Step 2: reload, verify metadata, select OpenAI, run inference. ----
    await page.goto('/settings');
    await waitForPageLoad(page);
    await expect(page.getByTestId('settings-page')).toBeVisible({ timeout: 30000 });
    // Exact credential-control state: the configured badge uses exact text
    // scoped to the OpenAI card ('Key saved' can never match 'No key saved'),
    // and BOTH credential inputs are empty.
    await expect(
      page.getByTestId('llm-card-openai').getByText('Key saved', { exact: true }),
    ).toBeVisible({ timeout: 15000 });
    await expectInputEmpty(page, 'llm-key-input-openai');
    await expectInputEmpty(page, 'tts-api-key-input');
    // TTS control state: exact configured status text.
    await expect(page.getByText('TTS configured: OpenAI', { exact: false }).first()).toBeVisible({
      timeout: 15000,
    });
    await captureSafely(page, 'configured-desktop');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('settings-page')).toBeVisible();
    await captureSafely(page, 'configured-narrow');
    await page.setViewportSize({ width: 1280, height: 800 });

    // Ciphertext retention across a REAL non-secret TTS preference edit: the
    // API parameter is voiceId (verified in the settings schema); the new
    // selection must actually persist, and ciphertext must not rotate or drop.
    const voiceEdit = await apiFetch('/tts/settings', {
      method: 'POST',
      body: { provider: 'openai', voiceId: 'ash' },
    });
    expect(voiceEdit.status).toBe(200);
    const settingsAfterVoiceEdit = await apiFetch('/tts/settings');
    expect((settingsAfterVoiceEdit.body as Record<string, unknown>)?.voiceId === 'ash').toBe(true);
    const ttsRowAfterEdit = await inspectTtsRow();
    expect(ttsRowAfterEdit.ciphertextHex === ttsCiphertextBefore).toBe(true);
    // Restore default voice for deterministic cache keys downstream.
    const voiceRestore = await apiFetch('/tts/settings', {
      method: 'POST',
      body: { provider: 'openai', voiceId: 'alloy' },
    });
    expect(voiceRestore.status).toBe(200);
    const settingsAfterVoiceRestore = await apiFetch('/tts/settings');
    expect((settingsAfterVoiceRestore.body as Record<string, unknown>)?.voiceId === 'alloy').toBe(
      true,
    );

    // Real uncached TTS generation — fresh vocabulary id, creation proven by
    // an uncached response before the audio key is tracked for cleanup.
    const vocabularyId = `e2e-byok-${Date.now().toString(36)}`;
    const generate = await apiFetch('/tts/generate', {
      method: 'POST',
      body: { text: 'ねこ', vocabularyId },
    });
    expect([200, 201]).toContain(generate.status);
    expectSecretFree(generate.body);
    expect(audioCreationProved(generate.body)).toBe(true);
    const settingsHash = createHash('sha256')
      .update('openai:alloy:gpt-realtime-2.1-mini')
      .digest('hex')
      .substring(0, 16);
    state.audioKeys.push(`tts/${state.userSub}/${vocabularyId}/${settingsHash}`);
    state.counts.ttsGenerations += 1;
    // Playback proof: decode the audio bytes twice — deterministic magic-byte
    // pre-filter in the runner, then REAL decoding through the browser's
    // decodeAudioData. Nonempty bytes alone prove nothing.
    const audioUrl = (generate.body as Record<string, unknown>)?.audioUrl;
    if (typeof audioUrl !== 'string' || !audioUrl.startsWith('https://')) {
      throw new Error('generate response carried no playable audio URL');
    }
    const audioResponse = await fetch(audioUrl);
    expect(audioResponse.status).toBe(200);
    const audioBytes = new Uint8Array(await audioResponse.arrayBuffer());
    expect(hasAudioMagicBytes(audioBytes)).toBe(true);
    await page.goto('/');
    const decodedDuration = await page.evaluate(async (bytes: number[]) => {
      const buffer = new Uint8Array(bytes).buffer;
      const ctx = new AudioContext();
      try {
        const decoded = await ctx.decodeAudioData(buffer);
        return decoded.duration;
      } finally {
        void ctx.close();
      }
    }, Array.from(audioBytes));
    expect(decodedDuration > 0).toBe(true);

    // Persist the supported OpenAI default pair through the real Settings
    // flow — dictionary analysis uses the PERSISTED default, so selecting in
    // the chat picker alone would leave analysis on the Google default.
    await page.goto('/settings');
    await waitForPageLoad(page);
    await page.getByTestId('llm-default-model-select').click();
    await expect(page.getByRole('option').first()).toBeVisible({ timeout: 10000 });
    await captureSafely(page, 'model-picker-desktop');
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId('llm-default-model-select').click();
    // Prove the picker is actually open: at least one option must be visible.
    await expect(page.getByRole('option').first()).toBeVisible({ timeout: 10000 });
    await captureSafely(page, 'model-picker-narrow');
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByTestId('llm-default-model-select').click();
    await page.getByRole('option', { name: `OpenAI — ${VALID_OPENAI_MODEL}`, exact: true }).click();
    // Await the actual profile PUT before reloading: clicking the async save
    // and navigating away can lose the write entirely.
    const defaultSaveResponse = page.waitForResponse(
      (response) => response.url().includes('/api/profiles/update') && response.status() === 200,
      { timeout: 15000 },
    );
    await page.getByTestId('llm-default-save').click();
    await defaultSaveResponse;
    // Reload and verify persistence through the rendered Active: caption —
    // Quasar's native input carries a value, not the selected label as text.
    await page.goto('/settings');
    await waitForPageLoad(page);
    const activeCaption = page.locator('.text-caption').filter({ hasText: 'Active:' }).first();
    await expect(activeCaption).toBeVisible({ timeout: 15000 });
    const activeText = await activeCaption.innerText();
    expect(scanForSecrets(activeText, keys())).toBe(false);
    expect(activeText.includes(VALID_OPENAI_MODEL)).toBe(true);

    // Real chat completion through the UI with the persisted default.
    await page.goto('/chat');
    await waitForPageLoad(page);
    await page.getByTestId('llm-chat-input').fill('Reply with the single word: ready');
    await page.getByTestId('llm-chat-send').click();
    // Assistant-only reply: the user echo must not satisfy this assertion.
    await expect(page.locator('.ai-message .message-content').last()).toContainText(/ready/i, {
      timeout: 60000,
    });
    state.counts.inferenceCalls += 1;

    // Real sentence analysis: save with deterministic idempotency-keyed sort
    // id; creation must be proven by an in-run created_at before tracking.
    const entryTimestamp = state.runStartedAt;
    const entryIdempotencyKey = `e2e-byok-${Date.now().toString(36)}`;
    const sentenceId = `${entryTimestamp}-${entryIdempotencyKey}`;
    const saveEntry = await apiFetch('/my-dictionaries', {
      method: 'POST',
      body: {
        sentence: '猫が好きです。',
        idempotencyKey: entryIdempotencyKey,
        timestamp: entryTimestamp,
      },
    });
    expect([200, 201]).toContain(saveEntry.status);
    expect(dictionaryCreationProved(saveEntry.body, state.runStartedAt)).toBe(true);
    state.dictionarySentenceIds.push(sentenceId);

    await page.goto('/my-dictionaries');
    await waitForPageLoad(page);
    // Select the EXACT entry: scope the Ask AI click to the card containing
    // this run's sentence — the first button on the page proves nothing.
    const entryCard = page.locator('.q-card').filter({ hasText: '猫が好きです。' });
    await expect(entryCard).toBeVisible({ timeout: 30000 });
    await entryCard.getByRole('button', { name: 'Ask AI' }).click();
    // Terminal-frame proof: the dialog must show THIS entry's sentence, and
    // the provider-info footer renders only when the SSE stream has completed
    // (!analyzing && analysisResult) — streamed partial text cannot satisfy it.
    await expect(page.locator('.sentence-text')).toContainText('猫が好きです。', {
      timeout: 15000,
    });
    await expect(page.locator('.provider-info')).toBeVisible({ timeout: 90000 });
    await expect(page.locator('.provider-info')).toContainText('openai');
    const analysisText = await page.locator('.analysis-content .analysis-text').innerText();
    expect(analysisText.trim().length > 20).toBe(true);
    state.counts.inferenceCalls += 1;

    await Promise.all(scanPromises);
    expect(scanTrackerIsClean(scanTracker)).toBe(true);

    // ---- Step 3: invalid replacement, independence, removal semantics. ----
    const invalidPut = await apiFetch('/credentials/llm/openai', {
      method: 'PUT',
      body: { apiKey: INVALID_LLM_KEY },
    });
    expect(invalidPut.status).toBe(200);
    state.counts.credentialWrites += 1;
    state.openAiCiphertextHex = (await inspectCredentialRow('openai')).ciphertextHex;

    // Replacement-state capture: the credential is configured (the write
    // succeeded) but the key is invalid — settings at both widths.
    await page.goto('/settings');
    await waitForPageLoad(page);
    await expect(
      page.getByTestId('llm-card-openai').getByText('Key saved', { exact: true }),
    ).toBeVisible({ timeout: 15000 });
    await captureSafely(page, 'replacement-desktop');
    await page.setViewportSize({ width: 390, height: 844 });
    await captureSafely(page, 'replacement-narrow');
    await page.setViewportSize({ width: 1280, height: 800 });

    // Error-state capture: a UI chat attempt with the invalid key surfaces
    // error feedback — captured at both widths after it is visible.
    await page.goto('/chat');
    await waitForPageLoad(page);
    await page.getByTestId('llm-chat-input').fill('hi');
    await page.getByTestId('llm-chat-send').click();
    // The app surfaces provider failure as a Quasar notification OUTSIDE the
    // chat container — assert the real notification surface.
    await expect(page.locator('.q-notification').first()).toBeVisible({ timeout: 60000 });
    await captureSafely(page, 'error-desktop');
    await page.setViewportSize({ width: 390, height: 844 });
    await captureSafely(page, 'error-narrow');
    await page.setViewportSize({ width: 1280, height: 800 });

    // Provider rejection is distinguishable from validation failure: the
    // invalid key reaches OpenAI and fails upstream (502), while a registry-
    // unknown model fails validation (400) before any credential lookup.
    const failedChat = await apiFetch('/llm-chat', {
      method: 'POST',
      body: {
        provider: 'openai',
        model: VALID_OPENAI_MODEL,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    expect(failedChat.status).toBe(502);
    const validationChat = await apiFetch('/llm-chat', {
      method: 'POST',
      body: {
        provider: 'openai',
        model: 'definitely-not-a-registry-model',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    expect(validationChat.status).toBe(400);

    // TTS independence while LLM is invalid: a FRESH vocabulary id must still
    // generate uncached audio — cached playback alone cannot prove this.
    const independenceVocab = `e2e-byok-ind-${Date.now().toString(36)}`;
    const independenceGen = await apiFetch('/tts/generate', {
      method: 'POST',
      body: { text: 'いぬ', vocabularyId: independenceVocab },
    });
    expect([200, 201]).toContain(independenceGen.status);
    expect(audioCreationProved(independenceGen.body)).toBe(true);
    state.audioKeys.push(`tts/${state.userSub}/${independenceVocab}/${settingsHash}`);
    state.counts.ttsGenerations += 1;

    // Restore the valid LLM key, then invalidate the TTS key: generation
    // fails upstream while LLM inference still succeeds — independence in
    // the opposite direction.
    const restoreLlm = await apiFetch('/credentials/llm/openai', {
      method: 'PUT',
      body: { apiKey: llmKey },
    });
    expect(restoreLlm.status).toBe(200);
    state.openAiCiphertextHex = (await inspectCredentialRow('openai')).ciphertextHex;
    const invalidateTts = await apiFetch('/tts/settings', {
      method: 'POST',
      body: { provider: 'openai', apiKey: INVALID_TTS_KEY },
    });
    expect(invalidateTts.status).toBe(200);
    state.finalTtsCiphertextHex = (await inspectTtsRow()).ciphertextHex;
    const ttsInvalidVocab = `e2e-byok-badtts-${Date.now().toString(36)}`;
    const failedTts = await apiFetch('/tts/generate', {
      method: 'POST',
      body: { text: 'とり', vocabularyId: ttsInvalidVocab },
    });
    // Exact provider-failure outcome: 500 with the tts_generation_failed code —
    // any other 5xx would be an infrastructure failure, not key rejection.
    expect(failedTts.status).toBe(500);
    expect((failedTts.body as Record<string, unknown>)?.code === 'tts_generation_failed').toBe(
      true,
    );
    const llmWhileTtsInvalid = await apiFetch('/llm-chat', {
      method: 'POST',
      body: {
        provider: 'openai',
        model: VALID_OPENAI_MODEL,
        messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
      },
    });
    expect(llmWhileTtsInvalid.status).toBe(200);
    state.counts.inferenceCalls += 1;
    // Restore the valid TTS key — and PROVE restoration with a fresh
    // uncached generation, not just a 200 on the write.
    const restoreTts = await apiFetch('/tts/settings', {
      method: 'POST',
      body: { provider: 'openai', apiKey: ttsKey },
    });
    expect(restoreTts.status).toBe(200);
    state.finalTtsCiphertextHex = (await inspectTtsRow()).ciphertextHex;
    const restoredVocab = `e2e-byok-restored-${Date.now().toString(36)}`;
    const restoredGen = await apiFetch('/tts/generate', {
      method: 'POST',
      body: { text: 'ねずみ', vocabularyId: restoredVocab },
    });
    expect([200, 201]).toContain(restoredGen.status);
    expect(audioCreationProved(restoredGen.body)).toBe(true);
    state.audioKeys.push(`tts/${state.userSub}/${restoredVocab}/${settingsHash}`);
    state.counts.ttsGenerations += 1;

    // Remove the TTS key: LLM still works; new generation is refused with the
    // exact missing-key outcome; retained audio is served through the audio
    // route (NOT generate, which correctly refuses before touching S3).
    const ttsKeyDelete = await apiFetch('/tts/settings/key', { method: 'DELETE' });
    expect(ttsKeyDelete.status).toBe(200);
    state.ttsKeyRemovedInJourney = true;
    const blockedTts = await apiFetch('/tts/generate', {
      method: 'POST',
      body: { text: 'しか', vocabularyId: `e2e-byok-fresh-${Date.now().toString(36)}` },
    });
    expect(blockedTts.status).toBe(400);
    expect(JSON.stringify(blockedTts.body ?? {}).includes('tts_not_configured')).toBe(true);
    const retainedAudio = await apiFetch(`/tts/audio/${vocabularyId}`);
    expect(retainedAudio.status).toBe(200);
    const settingsAfterRemoval = await apiFetch('/tts/settings');
    expect(settingsAfterRemoval.status).toBe(200);
    expect((settingsAfterRemoval.body as Record<string, unknown>)?.hasApiKey).toBe(false);
    expect((settingsAfterRemoval.body as Record<string, unknown>)?.provider).toBe('openai');

    // Removal did not lose non-secret selections, and the ciphertext
    // ATTRIBUTE is absent — a nonbinary or empty value cannot pass.
    const ttsRowAfterRemoval = await inspectTtsRow();
    expect(ttsRowAfterRemoval.exists).toBe(true);
    expect(ttsRowAfterRemoval.ciphertextAttributePresent).toBe(false);
    expect((settingsAfterRemoval.body as Record<string, unknown>)?.provider === 'openai').toBe(
      true,
    );
    expect((settingsAfterRemoval.body as Record<string, unknown>)?.voiceId === 'alloy').toBe(true);
    expect(
      (settingsAfterRemoval.body as Record<string, unknown>)?.model === 'gpt-realtime-2.1-mini',
    ).toBe(true);

    // A REAL non-secret profile edit (the app writes profiles on ordinary
    // use) must not resurrect any key material. Baseline is taken IMMEDIATELY
    // before the edit: re-encrypting the same plaintext rotates ciphertext,
    // so comparing against pre-rotation ciphertext would be meaningless.
    const credBaselineBeforeProfileEdit = await inspectCredentialRow('openai');
    const profilePut = await apiFetch('/profiles/update', {
      method: 'PUT',
      body: { user_id: state.userSub, native_language: 'en' },
    });
    expect([200, 204]).toContain(profilePut.status);
    state.profileEditCommitted = true;
    const ttsAfterProfileEdit = await apiFetch('/tts/settings');
    expect((ttsAfterProfileEdit.body as Record<string, unknown>)?.hasApiKey).toBe(false);
    const credRowAfterProfileEdit = await inspectCredentialRow('openai');
    expect(
      credRowAfterProfileEdit.ciphertextHex === credBaselineBeforeProfileEdit.ciphertextHex,
    ).toBe(true);

    // Remove the LLM credential; the saved default pair stays visible as
    // unavailable rather than being rewritten.
    const llmDelete = await apiFetch('/credentials/llm/openai', { method: 'DELETE' });
    expect(llmDelete.status).toBe(200);
    state.openAiCiphertextHex = null;
    // Missing-key outcome is exact and structured: inference now fails with
    // the llm_not_configured code, not a provider error.
    const unconfiguredChat = await apiFetch('/llm-chat', {
      method: 'POST',
      body: {
        provider: 'openai',
        model: VALID_OPENAI_MODEL,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    expect(unconfiguredChat.status).toBe(400);
    expect((unconfiguredChat.body as Record<string, unknown>)?.code === 'llm_not_configured').toBe(
      true,
    );
    await page.goto('/settings');
    await waitForPageLoad(page);
    await expect(page.getByText('No API key saved for OpenAI')).toBeVisible({ timeout: 30000 });
    await expectInputEmpty(page, 'llm-key-input-openai');
    // TTS end state: key removed — exact status text.
    await expect(
      page.getByText('No TTS API key saved for OpenAI', { exact: false }).first(),
    ).toBeVisible({ timeout: 15000 });
    // The persisted default pair remains visible-but-unavailable: the default
    // selector still shows the OpenAI model (the pair is not rewritten to
    // another provider), while the credential is gone.
    await expect(page.getByTestId('settings-page')).toContainText('OpenAI');
    // The persisted default remains visible-but-unavailable: the Active:
    // caption still shows the OpenAI model AND the no-key marker.
    const captionAfterRemoval = page
      .locator('.text-caption')
      .filter({ hasText: 'Active:' })
      .first();
    await expect(captionAfterRemoval).toBeVisible({ timeout: 15000 });
    const captionText = await captionAfterRemoval.innerText();
    expect(scanForSecrets(captionText, keys())).toBe(false);
    expect(captionText.includes(VALID_OPENAI_MODEL)).toBe(true);
    expect(captionText.includes('No API key saved')).toBe(true);
    await captureSafely(page, 'after-removal-desktop');
    await page.setViewportSize({ width: 390, height: 844 });
    await captureSafely(page, 'after-removal-narrow');
    await page.setViewportSize({ width: 1280, height: 800 });

    await Promise.all(scanPromises);
    expect(scanTrackerIsClean(scanTracker)).toBe(true);

    // ---- Step 4: signed-out access is rejected with exact 401s. ----
    // Response bodies are scanned here too — no exchange is exempt.
    for (const path of ['/credentials/llm', '/tts/settings']) {
      const response = await fetch(`${API_BASE}${path}`, { method: 'GET' });
      trackScan(scanTracker, await response.text(), keys());
      expect(response.status).toBe(401);
    }
    const anonymousChat = await fetch(`${API_BASE}/llm-chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'openai',
        model: VALID_OPENAI_MODEL,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    trackScan(scanTracker, await anonymousChat.text(), keys());
    expect(anonymousChat.status).toBe(401);
  });
});
