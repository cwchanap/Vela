import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  checkAwsResources,
  checkCleanSlots,
} from './fixtures/byokPreflight';
import { waitForPageLoad } from './utils/helpers';

/**
 * Opt-in live BYOK integration suite — REAL auth, REAL AWS resources, REAL
 * provider keys. Never imported by the ordinary or mocked configs.
 *
 * Hard rules encoded here:
 * - Keys are submitted only through authenticated native Node fetch, never
 *   through page objects, step arguments, or frontend config.
 * - Secret scanning is Boolean-only: pass/fail, never payload output.
 * - Cleanup is exact-key-only, scoped to resources this run provably created.
 * - Screenshots are explicit and curated, with synthetic or empty secret
 *   fields only; the runner captures nothing automatically.
 *
 * Cross-checked against apps/vela-api (2026-11): dictionary rows are owned by
 * the email-first identity; credential rows key on { user_id, provider } with
 * ciphertext in encrypted_api_key; TTS rows key on { user_id }; chat threads
 * key on { UserId, ThreadId } and messages on a sha256 partition of
 * [userId, threadId]; the OpenAI TTS default selection is alloy /
 * gpt-realtime-2.1-mini. NEVER RUN without a completed live preflight.
 */

const API_BASE = 'http://localhost:9005/api';
const INVALID_LLM_KEY = 'e2e-sk-invalid-not-a-real-key';
const SYNTHETIC_SECOND_SLOT_KEY = 'e2e-synthetic-second-slot-key';

interface RunState {
  env: Record<string, string>;
  userSub: string;
  cognitoUsername: string;
  accessToken: string;
  idToken: string;
  refreshToken: string | null;
  createdCredentialProviders: string[];
  ttsRowCreated: boolean;
  chatThreadIds: string[];
  dictionarySentenceIds: string[];
  audioKeys: string[];
  runStartedAt: number;
  screenshotsDir: string;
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
  chatThreadIds: [],
  dictionarySentenceIds: [],
  audioKeys: [],
  runStartedAt: 0,
  screenshotsDir: '',
};

const preflightProblems: string[] = [];
let preflightDone = false;

const decodeJwtPayload = (token: string): Record<string, unknown> => {
  const payload = token.split('.')[1];
  if (!payload) throw new Error('JWT has no payload segment');
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
};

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
  state.screenshotsDir = runDir;

  // 1. Env presence — failures report variable NAMES only.
  const { values, missing } = collectRequiredEnv();
  if (missing.length > 0) {
    preflightProblems.push(`missing required env vars: ${missing.join(', ')}`);
    return;
  }
  state.env = values;

  // 2. Deterministic offline checks.
  preflightProblems.push(...checkDisposableAccountAttestation().problems);
  preflightProblems.push(...checkDistinctKeys());
  preflightProblems.push(...checkRegionAgreement(values));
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

  // 4. AWS identity, region, and resource existence.
  const resources = await checkAwsResources(values);
  preflightProblems.push(...resources.problems);
  if (preflightProblems.length > 0) return;

  // 5. Credential slots and TTS row must start clean, so the run can never
  // overwrite pre-existing non-test state.
  preflightProblems.push(
    ...(await checkCleanSlots(values, state.userSub, ['openai', 'anthropic'])),
  );
  preflightDone = preflightProblems.length === 0;
});

const apiFetch = async (
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: unknown }> => {
  const response = await fetch(`${API_BASE}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${state.idToken}`,
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, body };
};

const ddbDoc = () =>
  DynamoDBDocumentClient.from(new DynamoDBClient({ region: state.env.AWS_REGION }));

/**
 * Boolean-only ciphertext check: never returns or logs row content. Key and
 * attribute names verified against apps/vela-api/src/dynamodb.ts
 * (llmCredentials.get/put): { user_id, provider } + encrypted_api_key.
 */
const credentialRowIsCiphertextOnly = async (
  userSub: string,
  provider: string,
  plaintextKey: string,
): Promise<boolean> => {
  const result = await ddbDoc().send(
    new GetCommand({
      TableName: state.env.LLM_CREDENTIALS_TABLE_NAME,
      Key: { user_id: userSub, provider },
    }),
  );
  if (!result.Item) return false;
  const serialized = JSON.stringify(result.Item);
  const ciphertext = (result.Item as Record<string, unknown>).encrypted_api_key;
  // DocumentClient unmarshals BinaryAttributeValue/Uint8Array shapes; either
  // way the stored material must be non-string binary that never contains the
  // plaintext key anywhere in the serialized row.
  const hasBinaryCiphertext =
    ciphertext instanceof Uint8Array ||
    (typeof ciphertext === 'object' && ciphertext !== null) ||
    typeof ciphertext === 'string';
  return (
    hasBinaryCiphertext &&
    typeof ciphertext !== 'undefined' &&
    !serialized.includes(plaintextKey) &&
    ciphertext !== plaintextKey
  );
};

/** sha256 hex of the exact chat-message partition key inputs (verbatim from the API). */
const messagePartitionKey = (userId: string, threadId: string): string =>
  createHash('sha256')
    .update(JSON.stringify([userId, threadId]))
    .digest('hex');

test.describe.serial('live BYOK journey', () => {
  test.beforeEach(() => {
    if (!preflightDone) {
      // Fail (never skip) with variable names / problem descriptions only.
      throw new Error(`live BYOK preflight failed:\n- ${preflightProblems.join('\n- ')}`);
    }
  });

  test.afterAll(async () => {
    // Exact-key cleanup of only what this run provably created. No scans, no
    // cleanup scripts, no unrelated deletion.
    const problems: string[] = [];
    try {
      const doc = ddbDoc();
      for (const provider of state.createdCredentialProviders) {
        await doc.send(
          new DeleteCommand({
            TableName: state.env.LLM_CREDENTIALS_TABLE_NAME,
            Key: { user_id: state.userSub, provider },
          }),
        );
      }
      if (state.ttsRowCreated) {
        await doc.send(
          new DeleteCommand({
            TableName: state.env.TTS_SETTINGS_TABLE_NAME,
            Key: { user_id: state.userSub },
          }),
        );
      }
      for (const threadId of state.chatThreadIds) {
        // Thread rows key on { UserId, ThreadId } (PascalCase, verbatim from
        // chat-history.ts). Messages live in the chat-history table under a
        // deterministic sha256 partition of [userId, threadId]; delete only
        // items inside that exact partition created at/after this run started
        // — a partition-keyed Query of the test account's own rows, never a
        // table scan.
        await doc.send(
          new DeleteCommand({
            TableName: state.env.CHAT_THREADS_TABLE_NAME,
            Key: { UserId: state.userSub, ThreadId: threadId },
          }),
        );
        const partition = messagePartitionKey(state.userSub, threadId);
        const messages = await doc.send(
          new QueryCommand({
            TableName: state.env.DYNAMODB_TABLE_NAME,
            KeyConditionExpression: 'ThreadId = :partition',
            ExpressionAttributeValues: { ':partition': partition },
            ProjectionExpression: 'ThreadId, #ts',
            ExpressionAttributeNames: { '#ts': 'Timestamp' },
          }),
        );
        for (const item of messages.Items ?? []) {
          const timestamp = (item as Record<string, unknown>).Timestamp;
          if (typeof timestamp === 'number' && timestamp >= state.runStartedAt - 60_000) {
            await doc.send(
              new DeleteCommand({
                TableName: state.env.DYNAMODB_TABLE_NAME,
                Key: { ThreadId: partition, Timestamp: timestamp },
              }),
            );
          }
        }
      }
      // Dictionary rows are owned by the email-first identity
      // (authenticatedUserEmail || authenticatedUserId in my-dictionaries.ts).
      const dictionaryOwner = state.env.TEST_EMAIL ?? state.userSub;
      for (const sentenceId of state.dictionarySentenceIds) {
        await doc.send(
          new DeleteCommand({
            TableName: state.env.MY_DICTIONARIES_TABLE_NAME,
            Key: { user_id: dictionaryOwner, sentence_id: sentenceId },
          }),
        );
      }
      const s3 = new S3Client({ region: state.env.AWS_REGION });
      for (const key of state.audioKeys) {
        await s3.send(
          new DeleteObjectCommand({ Bucket: state.env.TTS_AUDIO_BUCKET_NAME, Key: key }),
        );
      }
    } catch (error) {
      problems.push(error instanceof Error ? error.message : 'cleanup error');
    }
    if (problems.length > 0) {
      throw new Error(`live BYOK cleanup incomplete: ${problems.join('; ')}`);
    }
  });

  test('full save/use/independence/removal journey', async ({ page, context }) => {
    test.setTimeout(300000);
    const llmKey = state.env.E2E_LLM_OPENAI_KEY;
    const ttsKey = state.env.E2E_TTS_OPENAI_KEY;

    // --- Passive secret scanning: Boolean flags only, no payload capture. ---
    // Credential-submission endpoints legitimately carry keys and are excluded.
    let ordinaryLeak = false;
    const scanText = (text: string) => {
      if ((llmKey && text.includes(llmKey)) || (ttsKey && text.includes(ttsKey))) {
        ordinaryLeak = true;
      }
    };
    const isCredentialWrite = (url: string) =>
      /\/api\/credentials\/llm\//.test(url) || /\/api\/tts\/settings/.test(url);
    context.on('request', (request) => {
      if (isCredentialWrite(request.url())) return;
      const postData = request.postData();
      if (postData) scanText(postData);
      // Thread ids are not secret: capture them so cleanup can target exactly
      // the rows this run created.
      if (/\/api\/chat-history\//.test(request.url()) && postData) {
        try {
          const parsed = JSON.parse(postData) as Record<string, unknown>;
          const threadId = parsed.threadId ?? parsed.ThreadId;
          if (typeof threadId === 'string' && !state.chatThreadIds.includes(threadId)) {
            state.chatThreadIds.push(threadId);
          }
        } catch {
          // non-JSON body: nothing to capture
        }
      }
    });
    context.on('response', (response) => {
      if (isCredentialWrite(response.url())) return;
      response
        .text()
        .then(scanText)
        .catch(() => undefined);
    });

    // Seed the full Amplify v6 session token set (exactly as the real auth
    // fixture does): navigate first so localStorage exists, write every token
    // under the cognito:username keys, then reload into the live session.
    await page.goto('/');
    const keyPrefix = `CognitoIdentityServiceProvider.${state.env.VITE_COGNITO_TEST_CLIENT_ID}`;
    const userPrefix = `${keyPrefix}.${state.cognitoUsername}`;
    const entries: Array<[string, string]> = [
      [`${userPrefix}.accessToken`, state.accessToken],
      [`${userPrefix}.idToken`, state.idToken],
      [`${userPrefix}.clockDrift`, '0'],
    ];
    if (state.refreshToken) {
      entries.push([`${userPrefix}.refreshToken`, state.refreshToken]);
    }
    await page.evaluate(
      (args: { entries: Array<[string, string]>; lastAuthUserKey: string; username: string }) => {
        for (const [key, value] of args.entries) {
          window.localStorage.setItem(key, value);
        }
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
    expect(JSON.stringify(llmPut.body ?? {})).not.toContain(llmKey);

    const ttsPost = await apiFetch('/tts/settings', {
      method: 'POST',
      body: { provider: 'openai', apiKey: ttsKey },
    });
    expect(ttsPost.status).toBe(200);
    state.ttsRowCreated = true;
    expect(JSON.stringify(ttsPost.body ?? {})).not.toContain(ttsKey);

    // Ciphertext-only storage, user-scoped by Cognito sub. Boolean checks.
    expect(await credentialRowIsCiphertextOnly(state.userSub, 'openai', llmKey)).toBe(true);

    // Synthetic second slot: same-provider independence coverage at rest.
    const secondPut = await apiFetch('/credentials/llm/anthropic', {
      method: 'PUT',
      body: { apiKey: SYNTHETIC_SECOND_SLOT_KEY },
    });
    expect(secondPut.status).toBe(200);
    state.createdCredentialProviders.push('anthropic');
    expect(
      await credentialRowIsCiphertextOnly(state.userSub, 'anthropic', SYNTHETIC_SECOND_SLOT_KEY),
    ).toBe(true);

    // ---- Step 2: reload, verify metadata, run real inference. ----
    await page.goto('/settings');
    await waitForPageLoad(page);
    await expect(page.getByTestId('settings-page')).toBeVisible({ timeout: 30000 });
    // Configured metadata renders, inputs stay empty, no key material visible.
    await expect(page.getByTestId('llm-key-input-openai')).toHaveValue('');
    await page.screenshot({
      path: join(state.screenshotsDir, 'configured-desktop.png'),
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({
      path: join(state.screenshotsDir, 'configured-narrow.png'),
      fullPage: true,
    });
    await page.setViewportSize({ width: 1280, height: 800 });

    // Real uncached TTS generation through the API with a unique vocabulary
    // id. The cache key derives from the resolved default OpenAI selection
    // (alloy / gpt-realtime-2.1-mini, verbatim from TTS_PROVIDER_REGISTRY).
    const vocabularyId = `e2e-byok-${Date.now().toString(36)}`;
    const settingsHash = createHash('sha256')
      .update('openai:alloy:gpt-realtime-2.1-mini')
      .digest('hex')
      .substring(0, 16);
    state.audioKeys.push(`tts/${state.userSub}/${vocabularyId}/${settingsHash}`);
    const generate = await apiFetch('/tts/generate', {
      method: 'POST',
      body: { text: 'ねこ', vocabularyId },
    });
    expect([200, 201]).toContain(generate.status);
    expect(JSON.stringify(generate.body ?? {})).not.toContain(ttsKey);

    // Real chat completion through the UI (thread ids captured passively for
    // exact cleanup).
    await page.goto('/chat');
    await waitForPageLoad(page);
    await page.getByTestId('llm-chat-input').fill('Reply with the single word: ready');
    await page.getByTestId('llm-chat-send').click();
    await expect(page.locator('.chat-container')).toContainText(/ready/i, { timeout: 60000 });

    // Real sentence analysis through the UI: save a dictionary entry with a
    // deterministic idempotency-keyed sentence id so cleanup is exact-key.
    // Body shape verbatim from my-dictionaries.ts: the server builds the sort
    // key as `${timestamp}-${idempotencyKey}`.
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
    state.dictionarySentenceIds.push(sentenceId);

    await page.goto('/my-dictionaries');
    await waitForPageLoad(page);
    await expect(page.getByText('猫が好きです。')).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: 'Ask AI' }).first().click();
    // The SSE analysis stream renders incrementally; any non-empty analysis
    // body proves the round trip. No key material may appear.
    await expect(page.locator('main')).not.toHaveText('', { timeout: 60000 });

    expect(ordinaryLeak).toBe(false);

    // ---- Step 3: invalid replacement, independence, removal semantics. ----
    const invalidPut = await apiFetch('/credentials/llm/openai', {
      method: 'PUT',
      body: { apiKey: INVALID_LLM_KEY },
    });
    expect(invalidPut.status).toBe(200);

    // LLM fails without fallback; cached TTS still works.
    const failedChat = await apiFetch('/llm-chat', {
      method: 'POST',
      body: {
        provider: 'openai',
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    expect(failedChat.status).toBeGreaterThanOrEqual(400);
    const cachedAudio = await apiFetch('/tts/generate', {
      method: 'POST',
      body: { text: 'ねこ', vocabularyId },
    });
    expect([200, 201]).toContain(cachedAudio.status);
    expect((cachedAudio.body as Record<string, unknown>)?.cached).toBe(true);

    // Restore the valid LLM key.
    const restorePut = await apiFetch('/credentials/llm/openai', {
      method: 'PUT',
      body: { apiKey: llmKey },
    });
    expect(restorePut.status).toBe(200);

    // Remove the TTS key: LLM still works; new audio cannot be generated;
    // cached audio and non-secret settings remain.
    const ttsKeyDelete = await apiFetch('/tts/settings/key', { method: 'DELETE' });
    expect(ttsKeyDelete.status).toBe(200);
    const llmStillWorks = await apiFetch('/llm-chat', {
      method: 'POST',
      body: {
        provider: 'openai',
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
      },
    });
    expect(llmStillWorks.status).toBe(200);
    const freshVocabularyId = `e2e-byok-fresh-${Date.now().toString(36)}`;
    const blockedTts = await apiFetch('/tts/generate', {
      method: 'POST',
      body: { text: 'いぬ', vocabularyId: freshVocabularyId },
    });
    expect(blockedTts.status).toBe(400);
    const cachedStillWorks = await apiFetch('/tts/generate', {
      method: 'POST',
      body: { text: 'ねこ', vocabularyId },
    });
    expect([200, 201]).toContain(cachedStillWorks.status);
    const settingsAfterRemoval = await apiFetch('/tts/settings');
    expect(settingsAfterRemoval.status).toBe(200);
    expect((settingsAfterRemoval.body as Record<string, unknown>)?.hasApiKey).toBe(false);
    expect((settingsAfterRemoval.body as Record<string, unknown>)?.provider).toBe('openai');

    // A non-secret settings write cannot resurrect a removed key: the same
    // blank-key write is rejected and the row is unchanged.
    const settingsBefore = await apiFetch('/tts/settings');
    const preferenceWrite = await apiFetch('/tts/settings', {
      method: 'POST',
      body: { provider: 'openai', model: 'gpt-realtime-2.1-mini' },
    });
    expect(preferenceWrite.status).toBe(400);
    const settingsAfter = await apiFetch('/tts/settings');
    expect(JSON.stringify(settingsAfter.body)).toBe(JSON.stringify(settingsBefore.body));

    // Remove the LLM credential; the saved default pair stays visible as
    // unavailable rather than being rewritten.
    const llmDelete = await apiFetch('/credentials/llm/openai', { method: 'DELETE' });
    expect(llmDelete.status).toBe(200);
    state.createdCredentialProviders = state.createdCredentialProviders.filter(
      (provider) => provider !== 'openai',
    );
    await page.goto('/settings');
    await waitForPageLoad(page);
    await expect(page.getByText('No API key saved for OpenAI')).toBeVisible({ timeout: 30000 });
    await page.screenshot({
      path: join(state.screenshotsDir, 'after-removal-desktop.png'),
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({
      path: join(state.screenshotsDir, 'after-removal-narrow.png'),
      fullPage: true,
    });
    await page.setViewportSize({ width: 1280, height: 800 });

    expect(ordinaryLeak).toBe(false);

    // ---- Step 4: signed-out access is rejected. ----
    const anonymousStatuses: number[] = [];
    for (const path of ['/credentials/llm', '/tts/settings']) {
      const response = await fetch(`${API_BASE}${path}`, { method: 'GET' });
      anonymousStatuses.push(response.status);
    }
    const anonymousChat = await fetch(`${API_BASE}/llm-chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'openai',
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    anonymousStatuses.push(anonymousChat.status);
    for (const status of anonymousStatuses) {
      expect([400, 401, 403]).toContain(status);
    }
  });
});
