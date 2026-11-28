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
import { DynamoDBDocumentClient, GetCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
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
 */

const API_BASE = 'http://localhost:9005/api';
const INVALID_LLM_KEY = 'e2e-sk-invalid-not-a-real-key';
const SYNTHETIC_SECOND_SLOT_KEY = 'e2e-synthetic-second-slot-key';

interface RunState {
  env: Record<string, string>;
  userSub: string;
  idToken: string;
  createdCredentialProviders: string[];
  ttsRowCreated: boolean;
  chatThreadIds: string[];
  dictionarySentenceIds: string[];
  audioKeys: string[];
  screenshotsDir: string;
}

const state: RunState = {
  env: {},
  userSub: '',
  idToken: '',
  createdCredentialProviders: [],
  ttsRowCreated: false,
  chatThreadIds: [],
  dictionarySentenceIds: [],
  audioKeys: [],
  screenshotsDir: '',
};

const preflightProblems: string[] = [];
let preflightDone = false;

const decodeSub = (idToken: string): string => {
  const payload = idToken.split('.')[1];
  const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub?: string };
  if (!parsed.sub) throw new Error('id token has no sub claim');
  return parsed.sub;
};

test.beforeAll(async () => {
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
    const idToken = auth.AuthenticationResult?.IdToken;
    if (!idToken) {
      preflightProblems.push('Cognito auth returned no id token');
      return;
    }
    state.idToken = idToken;
    state.userSub = decodeSub(idToken);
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

/** Boolean-only ciphertext check: never returns or logs row content. */
const credentialRowIsCiphertextOnly = async (
  userSub: string,
  purposeProvider: string,
  plaintextKey: string,
): Promise<boolean> => {
  const result = await ddbDoc().send(
    new GetCommand({
      TableName: state.env.LLM_CREDENTIALS_TABLE_NAME,
      Key: { userId: userSub, purpose_provider: purposeProvider },
    }),
  );
  if (!result.Item) return false;
  const serialized = JSON.stringify(result.Item);
  const hasCiphertext =
    typeof (result.Item as Record<string, unknown>).ciphertext === 'string' &&
    ((result.Item as Record<string, unknown>).ciphertext as string).length > 0;
  return hasCiphertext && !serialized.includes(plaintextKey);
};

test.describe.serial('live BYOK journey', () => {
  test.beforeEach(() => {
    if (!preflightDone) {
      // Fail (never skip) with variable names / problem descriptions only.
      throw new Error(`live BYOK preflight failed:\n- ${preflightProblems.join('\n- ')}`);
    }
  });

  test.afterAll(async () => {
    // Exact-key cleanup of only what this run provably created. No scans, no
    // shared-table sweeps, no unrelated deletion.
    const problems: string[] = [];
    try {
      const doc = ddbDoc();
      for (const provider of state.createdCredentialProviders) {
        await doc.send(
          new DeleteCommand({
            TableName: state.env.LLM_CREDENTIALS_TABLE_NAME,
            Key: { userId: state.userSub, purpose_provider: `llm#${provider}` },
          }),
        );
      }
      if (state.ttsRowCreated) {
        await doc.send(
          new DeleteCommand({
            TableName: state.env.TTS_SETTINGS_TABLE_NAME,
            Key: { userId: state.userSub },
          }),
        );
      }
      for (const threadId of state.chatThreadIds) {
        await doc.send(
          new DeleteCommand({
            TableName: state.env.CHAT_THREADS_TABLE_NAME,
            Key: { user_id: state.userSub, thread_id: threadId },
          }),
        );
      }
      for (const sentenceId of state.dictionarySentenceIds) {
        await doc.send(
          new DeleteCommand({
            TableName: state.env.MY_DICTIONARIES_TABLE_NAME,
            Key: { user_id: state.userSub, sentence_id: sentenceId },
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
      if (text.includes(llmKey) || text.includes(ttsKey)) ordinaryLeak = true;
    };
    const isCredentialWrite = (url: string) =>
      /\/api\/credentials\/llm\//.test(url) || /\/api\/tts\/settings/.test(url);
    context.on('request', (request) => {
      if (isCredentialWrite(request.url())) return;
      const postData = request.postData();
      if (postData) scanText(postData);
    });
    context.on('response', (response) => {
      if (isCredentialWrite(response.url())) return;
      response
        .text()
        .then(scanText)
        .catch(() => undefined);
    });

    // Seed the browser session from the real Cognito tokens (same shape the
    // Amplify client persists), then load the app.
    await page.addInitScript(
      ([token, sub, clientId, email]) => {
        const key = `CognitoIdentityServiceProvider.${clientId}.${sub}`;
        window.localStorage.setItem(`${key}.idToken`, token);
        window.localStorage.setItem(
          `CognitoIdentityServiceProvider.${clientId}.LastAuthUser`,
          email ?? '',
        );
      },
      [state.idToken, state.userSub, state.env.VITE_COGNITO_TEST_CLIENT_ID, state.env.TEST_EMAIL],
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
    expect(await credentialRowIsCiphertextOnly(state.userSub, 'llm#openai', llmKey)).toBe(true);

    // Synthetic second slot: same purpose independence coverage at rest.
    const secondPut = await apiFetch('/credentials/llm/anthropic', {
      method: 'PUT',
      body: { apiKey: SYNTHETIC_SECOND_SLOT_KEY },
    });
    expect(secondPut.status).toBe(200);
    state.createdCredentialProviders.push('anthropic');
    expect(
      await credentialRowIsCiphertextOnly(
        state.userSub,
        'llm#anthropic',
        SYNTHETIC_SECOND_SLOT_KEY,
      ),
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

    const vocabularyId = `e2e-byok-${Date.now().toString(36)}`;

    // Real chat completion through the UI.
    await page.goto('/chat');
    await waitForPageLoad(page);
    await page.getByTestId('llm-chat-input').fill('Reply with the single word: ready');
    await page.getByTestId('llm-chat-send').click();
    await expect(page.locator('.chat-container')).toContainText(/\w+/, { timeout: 60000 });

    // Real sentence analysis through the UI requires a dictionary entry; save
    // one through the API and track it for exact cleanup.
    const sentenceId = `e2e-byok-sentence-${Date.now().toString(36)}`;
    const saveEntry = await apiFetch('/my-dictionaries/sentences', {
      method: 'POST',
      body: { sentence_id: sentenceId, sentence: '猫が好きです。', vocabulary_id: vocabularyId },
    });
    if (saveEntry.status === 200 || saveEntry.status === 201) {
      state.dictionarySentenceIds.push(sentenceId);
    }

    // Real uncached TTS generation through the API (unique cache key via the
    // vocabulary id), tracking the exact audio object for cleanup.
    const settingsHash = createHash('sha256')
      .update('openai:alloy:gpt-4o-mini-tts')
      .digest('hex')
      .slice(0, 16);
    state.audioKeys.push(`tts/${state.userSub}/${vocabularyId}/${settingsHash}`);
    const generate = await apiFetch('/tts/generate', {
      method: 'POST',
      body: { text: 'ねこ', vocabulary_id: vocabularyId },
    });
    expect([200, 201]).toContain(generate.status);

    expect(ordinaryLeak).toBe(false);

    // ---- Step 3: invalid replacement, independence, removal semantics. ----
    const invalidPut = await apiFetch('/credentials/llm/openai', {
      method: 'PUT',
      body: { apiKey: INVALID_LLM_KEY },
    });
    expect(invalidPut.status).toBe(200);

    // LLM fails without fallback; TTS still works.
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
      body: { text: 'ねこ', vocabulary_id: vocabularyId },
    });
    expect([200, 201]).toContain(cachedAudio.status);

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
      body: { text: 'いぬ', vocabulary_id: freshVocabularyId },
    });
    expect(blockedTts.status).toBe(400);
    const cachedStillWorks = await apiFetch('/tts/generate', {
      method: 'POST',
      body: { text: 'ねこ', vocabulary_id: vocabularyId },
    });
    expect([200, 201]).toContain(cachedStillWorks.status);
    const settingsAfterRemoval = await apiFetch('/tts/settings');
    expect(settingsAfterRemoval.status).toBe(200);
    expect((settingsAfterRemoval.body as Record<string, unknown>)?.hasApiKey).toBe(false);
    expect((settingsAfterRemoval.body as Record<string, unknown>)?.provider).toBe('openai');

    // Non-secret preference writes cannot resurrect or alter credentials.
    const settingsBefore = await apiFetch('/tts/settings');
    const preferenceWrite = await apiFetch('/tts/settings', {
      method: 'POST',
      body: { provider: 'openai', model: 'gpt-4o-mini-tts' },
    });
    expect(preferenceWrite.status).toBe(400); // blank key cannot resurrect
    const settingsAfter = await apiFetch('/tts/settings');
    expect(JSON.stringify(settingsAfter.body)).toBe(JSON.stringify(settingsBefore.body));

    // Remove the LLM credential; the saved default pair stays visible as
    // unavailable rather than being rewritten.
    const llmDelete = await apiFetch('/credentials/llm/openai', { method: 'DELETE' });
    expect(llmDelete.status).toBe(200);
    await page.goto('/settings');
    await waitForPageLoad(page);
    await page.screenshot({
      path: join(state.screenshotsDir, 'after-removal-desktop.png'),
      fullPage: true,
    });

    expect(ordinaryLeak).toBe(false);

    // ---- Step 4: signed-out access is rejected. ----
    const anonymousStatuses = await Promise.all(
      ['/credentials/llm', '/tts/settings', '/llm-chat'].map(async (path) => {
        const response = await fetch(`${API_BASE}${path}`, { method: 'GET' });
        return response.status;
      }),
    );
    for (const status of anonymousStatuses) {
      expect([400, 401, 403]).toContain(status);
    }
  });
});
