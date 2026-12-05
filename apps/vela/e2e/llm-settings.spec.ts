import type { BrowserContext, Page } from '@playwright/test';
import type { QueryClient } from '@tanstack/vue-query';
import {
  test,
  expect,
  buildSessionEntries,
  makeSyntheticTokens,
  stageSessionFor,
  authenticateRequest,
  installSyntheticAuth,
} from './fixtures/syntheticAuth';
import { SYNTHETIC_USER_A, SYNTHETIC_USER_B } from './fixtures/syntheticEnv';
import { waitForPageLoad } from './utils/helpers';
import { startFenceServer } from './fixtures/fenceServer';

/**
 * E2E tests for server-managed BYOK credentials: key drafts are submitted to
 * the credential endpoints and never stored in profile preferences or echoed
 * back, non-secret model/thinking/voice preferences still travel through the
 * profile write contract, and inference requests carry no key material.
 */

const GOOGLE_KEY = 'e2e-google-key-0001';
const OPENAI_KEY = 'e2e-openai-key-0001';
const TTS_OPENAI_KEY = 'e2e-tts-openai-key-0001';

type FenceReadWitness = {
  client: QueryClient;
  raw?: Promise<unknown>;
  settled: Promise<string>;
  staleStates: unknown[];
  staleViews: string[];
};

const cardHeader = (page: Page, provider: string) =>
  page.getByTestId(`llm-card-${provider}`).locator('.q-expansion-item__container > .q-item');

const keyInput = (page: Page, provider: string) => page.getByTestId(`llm-key-input-${provider}`);

const openCard = async (page: Page, provider: string) => {
  if (await keyInput(page, provider).isHidden()) {
    await cardHeader(page, provider).click();
  }
  await expect(keyInput(page, provider)).toBeVisible();
};

const gotoSettings = async (page: Page) => {
  await page.goto('/settings');
  await waitForPageLoad(page);
  await expect(page.getByTestId('settings-page')).toBeVisible();
  await expect(page.getByTestId('llm-card-google')).toBeVisible();
};

async function proxyFenceServer(
  context: BrowserContext,
  purpose: 'llm' | 'tts',
  server: Awaited<ReturnType<typeof startFenceServer>>,
  ownsServer = true,
) {
  const pathPrefix = purpose === 'llm' ? '/api/credentials/llm' : '/api/tts/settings';
  let closing = false;
  let settleRead!: (_outcome: 'delivered' | 'cancelled') => void;
  const heldReadSettled = new Promise<'delivered' | 'cancelled'>((resolve) => {
    settleRead = resolve;
  });
  const pending = new Set<Promise<void>>();
  await context.route(`**${pathPrefix}**`, async (route) => {
    if (closing) return route.abort().catch(() => {});
    const work = (async () => {
      const request = route.request();
      const user = authenticateRequest(request.headers()['authorization'] ?? null);
      if (!user) {
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: '{"error":"Unauthorized"}',
        });
        return;
      }
      const response = await fetch(`${server.url}${new URL(request.url()).pathname}`, {
        method: request.method(),
        headers: { 'content-type': 'application/json', 'x-synthetic-subject': user.userId },
        ...(request.postData() ? { body: request.postData() } : {}),
      });
      const body = await response.text();
      const heldRead = response.headers.get('x-fence-held-read') === 'true';
      try {
        await route.fulfill({ status: response.status, contentType: 'application/json', body });
        if (heldRead) settleRead('delivered');
      } catch {
        if (heldRead) settleRead('cancelled');
      }
    })();
    pending.add(work);
    try {
      await work;
    } finally {
      pending.delete(work);
    }
  });
  const close = async () => {
    closing = true;
    server.release();
    await Promise.allSettled([...pending]);
    if (ownsServer) await server.close();
  };
  return Object.assign(close, { heldReadSettled });
}

const waitForProfilePut = (page: Page) =>
  page.waitForResponse(
    (r) => r.url().includes('/api/profiles/update') && r.request().method() === 'PUT',
  );

const waitForTtsSettingsGet = (page: Page) =>
  page.waitForResponse(
    (r) => r.url().includes('/api/tts/settings') && r.request().method() === 'GET',
  );

const waitForCredentialPut = (page: Page, provider: string) =>
  page.waitForResponse(
    (r) => r.url().includes(`/api/credentials/llm/${provider}`) && r.request().method() === 'PUT',
  );

const llmOf = (body: Record<string, unknown> | undefined) => {
  const prefs = (body?.preferences ?? {}) as Record<string, unknown>;
  return (prefs.llm ?? {}) as {
    thinking?: Record<string, string>;
    defaultModel?: { provider: string; model: string };
  };
};

const dictionaryEntry = (userId: string) => ({
  user_id: userId,
  sentence_id: 'e2e-sentence-1',
  sentence: '猫が好きです。',
  created_at: 1_700_000_000_000,
  updated_at: 1_700_000_000_000,
});

test.describe('LLM Settings - Credential lifecycle', () => {
  test('renders all four provider cards with missing-key badges', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A);
    await gotoSettings(page);

    for (const provider of ['google', 'openai', 'anthropic', 'openrouter']) {
      await expect(page.getByTestId(`llm-card-${provider}`)).toBeVisible();
    }
    await openCard(page, 'openrouter');
    await expect(page.getByText('Free-form model IDs; no thinking controls.')).toBeVisible();
    // No key material exists yet and inputs always start empty.
    await openCard(page, 'google');
    await expect(page.getByTestId('llm-card-google').getByText('No key saved')).toBeVisible();
    await expect(keyInput(page, 'google')).toHaveValue('');
  });

  test('saves a key through the credential endpoint and reloads to an empty input with configured status', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A);
    await gotoSettings(page);

    await openCard(page, 'google');
    await keyInput(page, 'google').fill(GOOGLE_KEY);
    const putResponse = waitForCredentialPut(page, 'google');
    await page.getByTestId('llm-save-key-google').click();
    expect((await putResponse).status()).toBe(200);

    // The draft is the only key material in flight: exactly one credential
    // write carries it, and the input clears after the committed save.
    expect(apiMock.llmCredentialPuts).toEqual([
      { userId: SYNTHETIC_USER_A.userId, provider: 'google', apiKey: GOOGLE_KEY },
    ]);
    await expect(keyInput(page, 'google')).toHaveValue('');
    await expect(
      page.getByTestId('llm-card-google').getByText('Key saved', { exact: true }),
    ).toBeVisible();
    // No profile write participates in a credential operation.
    expect(apiMock.profilePuts).toHaveLength(0);

    await page.reload();
    await waitForPageLoad(page);
    await openCard(page, 'google');
    // The saved key can never be retrieved: the input stays empty and only
    // configured metadata renders.
    await expect(keyInput(page, 'google')).toHaveValue('');
    await expect(
      page.getByTestId('llm-card-google').getByText('Key saved', { exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId('llm-remove-key-google')).toBeVisible();
    await expect(
      page.getByText('Enter a replacement key, or leave blank to keep the saved key'),
    ).toBeVisible();
  });

  test('replaces a saved key with a nonblank draft and never writes on a blank field', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A);
    apiMock.seedLlmCredentials(SYNTHETIC_USER_A, ['google']);
    await gotoSettings(page);

    await openCard(page, 'google');
    await keyInput(page, 'google').fill('e2e-google-key-replacement');
    const putResponse = waitForCredentialPut(page, 'google');
    await page.getByTestId('llm-save-key-google').click();
    expect((await putResponse).status()).toBe(200);
    expect(apiMock.llmCredentialPuts.at(-1)).toEqual({
      userId: SYNTHETIC_USER_A.userId,
      provider: 'google',
      apiKey: 'e2e-google-key-replacement',
    });

    // A blank replacement field makes no credential request at all.
    const writesBefore = apiMock.llmCredentialPuts.length;
    await page.getByTestId('llm-save-key-google').click();
    await expect(page.getByText('Enter an API key before saving')).toBeVisible();
    expect(apiMock.llmCredentialPuts).toHaveLength(writesBefore);
  });

  test('removes a saved key through the credential endpoint and keeps the default model pair', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {
      llm: { thinking: {}, defaultModel: { provider: 'google', model: 'gemini-4-argon' } },
    });
    apiMock.seedLlmCredentials(SYNTHETIC_USER_A, ['google']);
    await gotoSettings(page);

    await expect(page.getByText('Active: Google • gemini-4-argon')).toBeVisible();
    await openCard(page, 'google');
    const deleteResponse = page.waitForResponse(
      (r) => r.url().includes('/api/credentials/llm/google') && r.request().method() === 'DELETE',
    );
    await page.getByTestId('llm-remove-key-google').click();
    expect((await deleteResponse).status()).toBe(200);
    expect(apiMock.llmCredentialDeletes).toEqual([
      { userId: SYNTHETIC_USER_A.userId, provider: 'google' },
    ]);

    await expect(page.getByTestId('llm-card-google').getByText('No key saved')).toBeVisible();
    await expect(page.getByTestId('llm-remove-key-google')).toBeEnabled();
    // Removal never rewrites the non-secret selection; the saved default stays
    // visible as unavailable.
    await expect(page.getByText('Active: Google • gemini-4-argon')).toBeVisible();
    await expect(page.getByText('No API key saved for Google')).toBeVisible();

    await page.reload();
    await waitForPageLoad(page);
    await expect(page.getByText('Active: Google • gemini-4-argon')).toBeVisible();
    await expect(page.getByText('No API key saved for Google')).toBeVisible();
    await openCard(page, 'google');
    await expect(keyInput(page, 'google')).toHaveValue('');
  });

  test('keeps the draft and shows an error when the credential write fails', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A);
    await gotoSettings(page);

    apiMock.credentialWriteError = 503;
    await openCard(page, 'google');
    await keyInput(page, 'google').fill(GOOGLE_KEY);
    const putResponse = waitForCredentialPut(page, 'google');
    await page.getByTestId('llm-save-key-google').click();
    expect((await putResponse).status()).toBe(503);

    // The unsubmitted draft survives for retry; no configured state appears.
    await expect(keyInput(page, 'google')).toHaveValue(GOOGLE_KEY);
    await expect(
      page.getByTestId('llm-card-google').getByText('Key saved', { exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByTestId('llm-card-google').getByText('Key outcome unknown'),
    ).toBeVisible();

    apiMock.credentialWriteError = null;
    const removeResponse = page.waitForResponse(
      (r) => r.url().includes('/api/credentials/llm/google') && r.request().method() === 'DELETE',
    );
    await page.getByTestId('llm-remove-key-google').click();
    expect((await removeResponse).status()).toBe(200);
    await expect(page.getByTestId('llm-card-google').getByText('No key saved')).toBeVisible();
    const retryResponse = waitForCredentialPut(page, 'google');
    await page.getByTestId('llm-save-key-google').click();
    expect((await retryResponse).status()).toBe(200);
    await expect(keyInput(page, 'google')).toHaveValue('');
    await expect(
      page.getByTestId('llm-card-google').getByText('Key saved', { exact: true }),
    ).toBeVisible();
  });

  test('surfaces a credential status failure with retry and recovers', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A);
    apiMock.credentialStatusError = 503;
    await gotoSettings(page);

    await expect(page.getByText('API key status could not be checked').first()).toBeVisible({
      timeout: 15000,
    });
    await openCard(page, 'google');
    await expect(page.getByTestId('llm-card-google').getByText('Key status unknown')).toBeVisible();

    apiMock.credentialStatusError = null;
    apiMock.seedLlmCredentials(SYNTHETIC_USER_A, ['google']);
    await page.getByTestId('retry-credential-status').click();
    await expect(
      page.getByTestId('llm-card-google').getByText('Key saved', { exact: true }),
    ).toBeVisible();
    await expect(page.getByText('API key status could not be checked')).toHaveCount(0);
  });

  test('isolates unsaved drafts between provider cards', async ({ authedPage: page, apiMock }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A);
    apiMock.seedLlmCredentials(SYNTHETIC_USER_A, ['google']);
    await gotoSettings(page);

    // A configured card never shows a retrievable key; unconfigured cards are empty.
    await openCard(page, 'google');
    await expect(keyInput(page, 'google')).toHaveValue('');
    await openCard(page, 'openai');
    await expect(keyInput(page, 'openai')).toHaveValue('');

    await openCard(page, 'anthropic');
    await keyInput(page, 'anthropic').fill('e2e-unsaved-anthropic-draft');
    await openCard(page, 'google');
    await expect(keyInput(page, 'google')).toHaveValue('');
    await openCard(page, 'anthropic');
    await expect(keyInput(page, 'anthropic')).toHaveValue('e2e-unsaved-anthropic-draft');

    // Saving a different card leaves the unsaved draft untouched.
    await openCard(page, 'openai');
    await keyInput(page, 'openai').fill(OPENAI_KEY);
    const putResponse = waitForCredentialPut(page, 'openai');
    await page.getByTestId('llm-save-key-openai').click();
    expect((await putResponse).status()).toBe(200);
    await openCard(page, 'anthropic');
    await expect(keyInput(page, 'anthropic')).toHaveValue('e2e-unsaved-anthropic-draft');
    expect(
      apiMock.llmCredentialPuts.filter((put) => put.apiKey === 'e2e-unsaved-anthropic-draft'),
    ).toHaveLength(0);
  });
});

test.describe('LLM Settings - Same-provider purpose independence', () => {
  test('refuses TTS saves while the revocation fence status is unknown', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A);
    apiMock.seedTtsSettings(SYNTHETIC_USER_A, {
      provider: 'elevenlabs',
      hasApiKey: true,
    });
    apiMock.ttsSettingsGetError = 503;
    await gotoSettings(page);
    await expect(page.getByText('Status unknown', { exact: true })).toBeVisible();
    await expect(page.getByTestId('tts-save')).toBeEnabled();

    // GET /tts/settings fails over to the selection endpoint, which carries no
    // revocation fence, so every save fails closed instead of posting unfenced.
    const refusal = 'Check saved TTS key status, then click Save again.';
    await page.getByTestId('tts-voice-id-input').fill('synthetic-voice');
    await page.getByTestId('tts-save').click();
    await expect(page.getByText(refusal).first()).toBeVisible();
    expect(apiMock.ttsSettingsPosts).toHaveLength(0);

    // Key replacement is refused the same way while the fence is unknown.
    await page.getByTestId('tts-api-key-input').fill('synthetic-replacement');
    await page.getByTestId('tts-save').click();
    await expect(page.getByText(refusal).first()).toBeVisible();
    expect(apiMock.ttsSettingsPosts).toHaveLength(0);
    await expect(page.getByTestId('tts-api-key-input')).toHaveValue('synthetic-replacement');

    // The user can recover in-page once the status endpoint is healthy again.
    apiMock.ttsSettingsGetError = null;
    const retryGet = waitForTtsSettingsGet(page);
    await page.getByTestId('tts-retry-settings').click();
    await retryGet;
    await expect(page.getByText('Status unknown', { exact: true })).toBeHidden();
  });

  test('keeps same-provider LLM and TTS keys independent across save and removal', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A);
    await gotoSettings(page);

    // Save an OpenAI LLM key and an OpenAI TTS key: distinct writes, distinct stores.
    await openCard(page, 'openai');
    await keyInput(page, 'openai').fill(OPENAI_KEY);
    const llmPut = waitForCredentialPut(page, 'openai');
    await page.getByTestId('llm-save-key-openai').click();
    expect((await llmPut).status()).toBe(200);

    await page.getByTestId('tts-provider-select').click();
    await page.getByRole('option', { name: 'OpenAI', exact: true }).click();
    await page.getByTestId('tts-api-key-input').fill(TTS_OPENAI_KEY);
    const ttsPost = page.waitForResponse(
      (r) => r.url().includes('/api/tts/settings') && r.request().method() === 'POST',
    );
    await page.getByTestId('tts-save').click();
    expect((await ttsPost).status()).toBe(200);

    expect(apiMock.llmCredentials.get(SYNTHETIC_USER_A.userId)?.get('openai')).toBe(OPENAI_KEY);
    expect(apiMock.ttsSubmittedKeys.get(SYNTHETIC_USER_A.userId)).toBe(TTS_OPENAI_KEY);
    await expect(page.getByText('Configured', { exact: true })).toBeVisible();
    await expect(
      page.getByTestId('llm-card-openai').getByText('Key saved', { exact: true }),
    ).toBeVisible();

    // Removing the LLM key leaves the same-provider TTS key configured.
    const llmDelete = page.waitForResponse(
      (r) => r.url().includes('/api/credentials/llm/openai') && r.request().method() === 'DELETE',
    );
    await page.getByTestId('llm-remove-key-openai').click();
    expect((await llmDelete).status()).toBe(200);
    await expect(page.getByTestId('llm-card-openai').getByText('No key saved')).toBeVisible();
    await expect(page.getByText('Configured', { exact: true })).toBeVisible();
    expect(apiMock.ttsSettingsFor(SYNTHETIC_USER_A)?.hasApiKey).toBe(true);

    // Removing the TTS key does not resurrect or alter LLM credential state.
    const ttsKeyDelete = page.waitForResponse(
      (r) => r.url().includes('/api/tts/settings/key') && r.request().method() === 'DELETE',
    );
    await page.getByTestId('tts-remove-key').click();
    expect((await ttsKeyDelete).status()).toBe(200);
    await expect(page.getByText('Not configured')).toBeVisible();
    expect(apiMock.configuredLlmProviders(SYNTHETIC_USER_A)).toEqual([]);
    // TTS removal retains the non-secret provider/model/voice selection.
    expect(apiMock.ttsSettingsFor(SYNTHETIC_USER_A)?.provider).toBe('openai');

    // Saving a fresh TTS key never configures an LLM provider.
    await page.getByTestId('tts-api-key-input').fill(TTS_OPENAI_KEY);
    const ttsRepost = page.waitForResponse(
      (r) => r.url().includes('/api/tts/settings') && r.request().method() === 'POST',
    );
    await page.getByTestId('tts-save').click();
    expect((await ttsRepost).status()).toBe(200);
    expect(apiMock.configuredLlmProviders(SYNTHETIC_USER_A)).toEqual([]);
  });
});

test.describe('LLM Settings - Request boundary', () => {
  test('keeps saved keys out of every ordinary request and response', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {
      llm: { thinking: {}, defaultModel: { provider: 'google', model: 'gemini-3.8-flash' } },
    });
    apiMock.dictionaryEntries = [dictionaryEntry(SYNTHETIC_USER_A.userId)];
    await gotoSettings(page);

    // The only legitimate key-bearing write: the credential PUT itself.
    await openCard(page, 'google');
    await keyInput(page, 'google').fill(GOOGLE_KEY);
    const putResponse = waitForCredentialPut(page, 'google');
    await page.getByTestId('llm-save-key-google').click();
    expect((await putResponse).status()).toBe(200);

    // Ordinary inference traffic carries provider/model choices only.
    await page.goto('/chat');
    await waitForPageLoad(page);
    const chatRequest = page.waitForRequest(
      (r) => r.url().includes('/api/llm-chat') && r.method() === 'POST',
    );
    await page.getByTestId('llm-chat-input').fill('Hello from boundary test');
    await page.getByTestId('llm-chat-send').click();
    const chatBody = (await chatRequest).postDataJSON() as Record<string, unknown>;
    expect(chatBody.provider).toBe('google');
    expect(chatBody).not.toHaveProperty('apiKey');
    await expect(page.locator('.chat-container')).toContainText('Mock AI reply');

    await page.goto('/my-dictionaries');
    await waitForPageLoad(page);
    const analyzeRequest = page.waitForRequest(
      (r) => r.url().includes('/api/my-dictionaries/analyze') && r.method() === 'POST',
    );
    await page.getByRole('button', { name: 'Ask AI' }).click();
    const analyzeBody = (await analyzeRequest).postDataJSON() as Record<string, unknown>;
    expect(analyzeBody.provider).toBe('google');
    expect(analyzeBody).not.toHaveProperty('apiKey');
    await expect(page.getByText('Mock streamed analysis of the sentence.')).toBeVisible();

    // No ordinary recorded payload contains the saved key; only the credential
    // write log (the intentional submission) may reference it.
    const ordinaryPayloads = JSON.stringify({
      profilePuts: apiMock.profilePuts,
      chatBodies: apiMock.chatBodies,
      analyzeBodies: apiMock.analyzeBodies,
      chatHistorySaves: apiMock.chatHistorySaves,
      ttsSettingsPosts: apiMock.ttsSettingsPosts,
    });
    expect(ordinaryPayloads.includes(GOOGLE_KEY)).toBe(false);
    expect(apiMock.llmCredentialPuts.filter((put) => put.apiKey === GOOGLE_KEY)).toHaveLength(1);

    // Profile writes never carry an llm keys subtree.
    for (const put of apiMock.profilePuts) {
      const llm = llmOf(put);
      expect(llm).not.toHaveProperty('keys');
    }
  });

  test('rejects a request-body apiKey without reaching generation', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A);
    apiMock.seedLlmCredentials(SYNTHETIC_USER_A, ['google']);
    await gotoSettings(page);

    const statuses = await page.evaluate(
      async ([auth]) => {
        const post = (path: string) =>
          fetch(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: auth ?? '' },
            body: JSON.stringify({
              provider: 'google',
              messages: [{ role: 'user', content: 'hi' }],
              sentence: '猫',
              apiKey: 'e2e-smuggled-key',
            }),
          });
        const chat = await post('/api/llm-chat');
        const analyze = await post('/api/my-dictionaries/analyze');
        return [chat.status, analyze.status];
      },
      [apiMock.expectedAuthorization] as const,
    );
    expect(statuses).toEqual([400, 400]);
  });

  test('rejects credential endpoints without a valid bearer token', async ({
    authedPage: page,
  }) => {
    await gotoSettings(page);

    const statuses = await page.evaluate(async () => {
      const anonymous = await fetch('/api/credentials/llm');
      const wrongToken = await fetch('/api/credentials/llm', {
        headers: { Authorization: 'Bearer e2e-bogus-token' },
      });
      const anonymousWrite = await fetch('/api/credentials/llm/google', { method: 'PUT' });
      const anonymousTts = await fetch('/api/tts/settings');
      return [anonymous.status, wrongToken.status, anonymousWrite.status, anonymousTts.status];
    });
    expect(statuses).toEqual([401, 401, 401, 401]);
  });
});

test.describe('LLM Settings - Default model pair', () => {
  test('persists a selected default pair and sends it on chat and dictionary without key material', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {
      llm: { thinking: {}, defaultModel: { provider: 'google', model: 'gemini-3.8-flash' } },
    });
    apiMock.seedLlmCredentials(SYNTHETIC_USER_A, ['anthropic']);
    apiMock.dictionaryEntries = [dictionaryEntry(SYNTHETIC_USER_A.userId)];
    await gotoSettings(page);

    // The saved selection remains visible even though Google has no key.
    await expect(page.getByText('Active: Google • gemini-3.8-flash')).toBeVisible();
    await expect(page.getByText('No API key saved for Google')).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Default model' })).toHaveValue(
      'Google — gemini-3.8-flash',
    );
    await page.getByTestId('llm-default-model-select').click();
    await expect(
      page.getByRole('option', { name: 'Google — gemini-3.8-flash', exact: true }),
    ).toHaveAttribute('aria-selected', 'true');
    await expect(
      page.getByRole('option', { name: 'Google — gemini-4-argon', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('option', { name: 'OpenAI — gpt-6.1-sol', exact: true }),
    ).toHaveCount(0);
    await page.getByRole('option', { name: 'Anthropic — claude-opus-5-5', exact: true }).click();
    await expect(page.getByRole('combobox', { name: 'Default model' })).toHaveValue(
      'Anthropic — claude-opus-5-5',
    );
    await expect(page.getByText('Active: Google • gemini-3.8-flash')).toBeVisible();
    expect(apiMock.profilePuts).toHaveLength(0);
    const putResponse = waitForProfilePut(page);
    await page.getByTestId('llm-default-save').click();
    await putResponse;
    expect(llmOf(apiMock.lastPut()).defaultModel).toEqual({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
    });
    await expect(page.getByText('Active: Anthropic • claude-opus-5-5')).toBeVisible();

    await page.reload();
    await waitForPageLoad(page);
    await expect(page.getByText('Active: Anthropic • claude-opus-5-5')).toBeVisible();

    await page.goto('/chat');
    await waitForPageLoad(page);
    const chatRequest = page.waitForRequest(
      (r) => r.url().includes('/api/llm-chat') && r.method() === 'POST',
    );
    await page.getByTestId('llm-chat-input').fill('Hello from default pair test');
    await page.getByTestId('llm-chat-send').click();
    const chatBody = (await chatRequest).postDataJSON() as Record<string, unknown>;
    expect(chatBody.provider).toBe('anthropic');
    expect(chatBody.model).toBe('claude-opus-5-5');
    expect(chatBody).not.toHaveProperty('apiKey');
    expect(chatBody).not.toHaveProperty('thinking');

    await page.goto('/my-dictionaries');
    await waitForPageLoad(page);
    const analyzeRequest = page.waitForRequest(
      (r) => r.url().includes('/api/my-dictionaries/analyze') && r.method() === 'POST',
    );
    await page.getByRole('button', { name: 'Ask AI' }).click();
    const analyzeBody = (await analyzeRequest).postDataJSON() as Record<string, unknown>;
    expect(analyzeBody.provider).toBe('anthropic');
    expect(analyzeBody.model).toBe('claude-opus-5-5');
    expect(analyzeBody).not.toHaveProperty('apiKey');
    await expect(page.getByText('Mock streamed analysis of the sentence.')).toBeVisible();
  });

  test('resolves an OpenRouter custom model ID without provider ambiguity', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {
      llm: { thinking: {}, defaultModel: { provider: 'google', model: 'gemini-3.8-flash' } },
    });
    apiMock.seedLlmCredentials(SYNTHETIC_USER_A, ['openai', 'openrouter']);
    apiMock.dictionaryEntries = [dictionaryEntry(SYNTHETIC_USER_A.userId)];
    await gotoSettings(page);

    await page.getByTestId('llm-default-model-select').click();
    await page.getByRole('option', { name: 'OpenRouter (custom ID)', exact: true }).click();
    await page.getByTestId('llm-default-model-input').fill('gpt-6.1-sol');
    const putResponse = waitForProfilePut(page);
    await page.getByTestId('llm-default-save').click();
    await putResponse;
    expect(llmOf(apiMock.lastPut()).defaultModel).toEqual({
      provider: 'openrouter',
      model: 'gpt-6.1-sol',
    });
    await expect(page.getByText('Active: OpenRouter • gpt-6.1-sol')).toBeVisible();

    await page.reload();
    await waitForPageLoad(page);
    await expect(page.getByText('Active: OpenRouter • gpt-6.1-sol')).toBeVisible();

    await page.goto('/chat');
    await waitForPageLoad(page);
    const chatRequest = page.waitForRequest(
      (r) => r.url().includes('/api/llm-chat') && r.method() === 'POST',
    );
    await page.getByTestId('llm-chat-input').fill('Hello from OpenRouter test');
    await page.getByTestId('llm-chat-send').click();
    const chatBody = (await chatRequest).postDataJSON() as Record<string, unknown>;
    expect(chatBody.provider).toBe('openrouter');
    expect(chatBody.model).toBe('gpt-6.1-sol');
    expect(chatBody).not.toHaveProperty('apiKey');

    await page.goto('/my-dictionaries');
    await waitForPageLoad(page);
    const analyzeRequest = page.waitForRequest(
      (r) => r.url().includes('/api/my-dictionaries/analyze') && r.method() === 'POST',
    );
    await page.getByRole('button', { name: 'Ask AI' }).click();
    const analyzeBody = (await analyzeRequest).postDataJSON() as Record<string, unknown>;
    expect(analyzeBody.provider).toBe('openrouter');
    expect(analyzeBody.model).toBe('gpt-6.1-sol');
    expect(analyzeBody).not.toHaveProperty('apiKey');
    await expect(page.getByText('Mock streamed analysis of the sentence.')).toBeVisible();
  });
});

test.describe('LLM Settings - Thinking overrides', () => {
  test('sends saved thinking on chat and dictionary requests without a key', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {
      llm: {
        thinking: { 'gemini-3.8-flash': 'high' },
        defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
      },
    });
    apiMock.seedLlmCredentials(SYNTHETIC_USER_A, ['google']);
    apiMock.dictionaryEntries = [dictionaryEntry(SYNTHETIC_USER_A.userId)];

    await page.goto('/chat');
    await waitForPageLoad(page);
    const chatRequest = page.waitForRequest(
      (r) => r.url().includes('/api/llm-chat') && r.method() === 'POST',
    );
    await page.getByTestId('llm-chat-input').fill('Hello with thinking');
    await page.getByTestId('llm-chat-send').click();
    const chatBody = (await chatRequest).postDataJSON() as Record<string, unknown>;
    expect(chatBody.thinking).toBe('high');
    expect(chatBody).not.toHaveProperty('apiKey');
    expect(chatBody).not.toHaveProperty('temperature');

    await page.goto('/my-dictionaries');
    await waitForPageLoad(page);
    const analyzeRequest = page.waitForRequest(
      (r) => r.url().includes('/api/my-dictionaries/analyze') && r.method() === 'POST',
    );
    await page.getByRole('button', { name: 'Ask AI' }).click();
    const analyzeBody = (await analyzeRequest).postDataJSON() as Record<string, unknown>;
    expect(analyzeBody.thinking).toBe('high');
    expect(analyzeBody.sentence).toBe('猫が好きです。');
    expect(analyzeBody).not.toHaveProperty('apiKey');
    await expect(page.getByText('Mock streamed analysis of the sentence.')).toBeVisible();
  });

  test('saves and clears a model thinking override through the profile write contract', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {
      llm: { thinking: {}, defaultModel: { provider: 'google', model: 'gemini-3.8-flash' } },
    });
    apiMock.seedLlmCredentials(SYNTHETIC_USER_A, ['openai']);
    await gotoSettings(page);

    await openCard(page, 'openai');
    await page.getByTestId('llm-effort-gpt-6.1-sol').click();
    await page.getByRole('option', { name: 'high', exact: true }).click();
    let putResponse = waitForProfilePut(page);
    await page.getByTestId('llm-save-openai').click();
    await putResponse;
    expect(llmOf(apiMock.lastPut()).thinking).toEqual({ 'gpt-6.1-sol': 'high' });
    // Thinking writes are non-secret preference writes and carry the marker.
    expect(apiMock.lastPut()?.llm_write_contract).toBe('complete-llm-v1');
    expect(apiMock.llmCredentialPuts).toHaveLength(0);

    await page.getByTestId('llm-effort-gpt-6.1-sol').click();
    await page.getByRole('option', { name: 'Default', exact: true }).click();
    putResponse = waitForProfilePut(page);
    await page.getByTestId('llm-save-openai').click();
    await putResponse;
    expect('gpt-6.1-sol' in (llmOf(apiMock.lastPut()).thinking ?? {})).toBe(false);
  });
});

test.describe('LLM Settings - Non-secret two-tab settings', () => {
  test('rebases a stale tab save without losing another tab’s thinking override', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {
      llm: { thinking: {}, defaultModel: { provider: 'google', model: 'gemini-3.8-flash' } },
    });
    apiMock.seedLlmCredentials(SYNTHETIC_USER_A, ['google', 'openai']);
    const secondTab = await page.context().newPage();
    await gotoSettings(page);
    await gotoSettings(secondTab);

    await openCard(page, 'google');
    await page.getByTestId('llm-effort-gemini-3.8-flash').click();
    await page.getByRole('option', { name: 'high', exact: true }).click();
    const firstSave = waitForProfilePut(page);
    await page.getByTestId('llm-save-google').click();
    expect((await firstSave).status()).toBe(200);

    await openCard(secondTab, 'openai');
    await secondTab.getByTestId('llm-effort-gpt-6.1-sol').click();
    await secondTab.getByRole('option', { name: 'medium', exact: true }).click();
    const conflict = secondTab.waitForResponse(
      (response) => response.url().includes('/api/profiles/update') && response.status() === 409,
    );
    const retried = secondTab.waitForResponse(
      (response) => response.url().includes('/api/profiles/update') && response.status() === 200,
    );
    await secondTab.getByTestId('llm-save-openai').click();
    await conflict;
    await retried;
    expect(llmOf(apiMock.lastPut()).thinking).toEqual({
      'gemini-3.8-flash': 'high',
      'gpt-6.1-sol': 'medium',
    });
    expect(apiMock.lastPut()?.llm_write_contract).toBe('complete-llm-v1');
    await secondTab.close();
  });

  test('refuses an automatic replay when both tabs edit the same thinking override, then accepts an explicit resave', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {
      llm: { thinking: {}, defaultModel: { provider: 'google', model: 'gemini-3.8-flash' } },
    });
    apiMock.seedLlmCredentials(SYNTHETIC_USER_A, ['google', 'openai']);
    const secondTab = await page.context().newPage();
    await gotoSettings(page);
    await gotoSettings(secondTab);

    // Tab A saves first; tab B's snapshot (and preferences_version) is stale.
    await openCard(page, 'google');
    await page.getByTestId('llm-effort-gemini-3.8-flash').click();
    await page.getByRole('option', { name: 'high', exact: true }).click();
    const firstSave = waitForProfilePut(page);
    await page.getByTestId('llm-save-google').click();
    expect((await firstSave).status()).toBe(200);

    // Stale tab B edits the SAME override: the frozen intent's original (no
    // override) no longer matches the remote value ('high'), so the replay
    // must refuse instead of silently overwriting A's write.
    await openCard(secondTab, 'google');
    await secondTab.getByTestId('llm-effort-gemini-3.8-flash').click();
    await secondTab.getByRole('option', { name: 'low', exact: true }).click();
    let putsFromSecondTab = 0;
    secondTab.on('request', (request) => {
      if (request.url().includes('/api/profiles/update') && request.method() === 'PUT') {
        putsFromSecondTab += 1;
      }
    });
    const conflict = secondTab.waitForResponse(
      (response) => response.url().includes('/api/profiles/update') && response.status() === 409,
    );
    await secondTab.getByTestId('llm-save-google').click();
    await conflict;

    await secondTab.setViewportSize({ width: 375, height: 812 });
    // Delivery acceptance is scoped to the negative Notify itself, captured
    // AFTER Quasar's slide-in transition settles (opacity 1 and fully in
    // frame at 375px).
    const conflictNotify = secondTab
      // Quasar's negative type applies `bg-negative` (no `negative` class).
      .locator('.q-notification.bg-negative')
      .filter({
        hasText:
          'Settings changed elsewhere. Reload to see the remote settings, or save again to overwrite them.',
      });
    await secondTab.getByTestId('llm-effort-gemini-3.8-flash').scrollIntoViewIfNeeded();
    await expect(conflictNotify).toBeVisible();
    await expect(conflictNotify).toHaveCSS('opacity', '1');
    await expect(conflictNotify).toBeInViewport({ ratio: 1 });
    // The Notify only appears after the replay decision, so exactly one PUT
    // (the refused attempt) left this tab: no automatic second PUT.
    expect(putsFromSecondTab).toBe(1);
    // A's write persists; the conflicted attempt never touched storage.
    const storedLlm = apiMock.profiles.get(SYNTHETIC_USER_A.userId)?.preferences.llm as
      { thinking?: Record<string, string> } | undefined;
    expect(storedLlm?.thinking).toEqual({ 'gemini-3.8-flash': 'high' });
    // The refusal leaves the dirty draft in place: 'low' is still selected.
    await expect(secondTab.getByTestId('llm-effort-gemini-3.8-flash')).toHaveValue('low');
    await secondTab.screenshot({
      path: test.info().outputPath('same-override-conflict-375.png'),
      fullPage: false,
    });

    // An explicit resave intentionally overwrites the remote value.
    const resave = secondTab.waitForResponse(
      (response) => response.url().includes('/api/profiles/update') && response.status() === 200,
    );
    await secondTab.getByTestId('llm-save-google').click();
    expect((await resave).status()).toBe(200);
    expect(llmOf(apiMock.lastPut()).thinking).toEqual({ 'gemini-3.8-flash': 'low' });
    const storedAfterResave = apiMock.profiles.get(SYNTHETIC_USER_A.userId)?.preferences.llm as
      { thinking?: Record<string, string> } | undefined;
    expect(storedAfterResave?.thinking).toEqual({ 'gemini-3.8-flash': 'low' });
    // Exactly two PUTs left tab B in total: the refusal and the explicit resave.
    expect(putsFromSecondTab).toBe(2);
    await secondTab.close();
  });

  test('rejects a client-supplied profile_revision in the synthetic profile API', async ({
    authedPage: page,
    apiMock,
  }) => {
    // Mirrors the real API's reserved-field rejection: profile_revision is
    // server-owned, so POST and PUT carrying one are 400s that never create
    // or mutate the profile. A static fixture page gives the page the app
    // origin without booting the SPA (whose profile GET would auto-create the row).
    await page.goto('/extension-test.html');
    expect(apiMock.profiles.has(SYNTHETIC_USER_A.userId)).toBe(false);

    const absentStatuses = await page.evaluate(
      async ([auth, userId]) => {
        const create = await fetch('/api/profiles/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: auth ?? '' },
          body: JSON.stringify({ user_id: userId, profile_revision: 7 }),
        });
        const update = await fetch('/api/profiles/update', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: auth ?? '' },
          body: JSON.stringify({ user_id: userId, username: 'hijacked', profile_revision: 7 }),
        });
        return [create.status, update.status];
      },
      [apiMock.expectedAuthorization, SYNTHETIC_USER_A.userId] as const,
    );

    expect(absentStatuses).toEqual([400, 400]);
    expect(apiMock.profiles.has(SYNTHETIC_USER_A.userId)).toBe(false);

    apiMock.seedProfile(SYNTHETIC_USER_A);
    const beforeRevision = apiMock.profiles.get(SYNTHETIC_USER_A.userId)?.profile_revision;
    const beforeUsername = apiMock.profiles.get(SYNTHETIC_USER_A.userId)?.username;
    const updateStatus = await page.evaluate(
      async ([auth, userId]) => {
        const update = await fetch('/api/profiles/update', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: auth ?? '' },
          body: JSON.stringify({ user_id: userId, username: 'hijacked', profile_revision: 7 }),
        });
        return update.status;
      },
      [apiMock.expectedAuthorization, SYNTHETIC_USER_A.userId] as const,
    );

    expect(updateStatus).toBe(400);
    // Nothing was mutated, and the rejected PUTs were never logged.
    const after = apiMock.profiles.get(SYNTHETIC_USER_A.userId);
    expect(after?.profile_revision).toBe(beforeRevision);
    expect(after?.username).toBe(beforeUsername);
    expect(apiMock.profilePuts).toHaveLength(0);
  });

  test('mirrors the username claim revision increment in the synthetic profile API', async ({
    authedPage: page,
    apiMock,
  }) => {
    const profile = apiMock.seedProfile(SYNTHETIC_USER_A);
    profile.username = null;
    const revisionBeforeClaim = profile.profile_revision;
    await page.goto('/extension-test.html');

    const post = async (username: string) =>
      page.evaluate(
        async ([auth, userId, name]) => {
          const response = await fetch('/api/profiles/create', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: auth ?? '' },
            body: JSON.stringify({ user_id: userId, username: name }),
          });
          return response.status;
        },
        [apiMock.expectedAuthorization, SYNTHETIC_USER_A.userId, username] as const,
      );

    expect(await post('claimed-name')).toBe(200);
    expect(profile.username).toBe('claimed-name');
    expect(profile.profile_revision).toBe(revisionBeforeClaim + 1);

    expect(await post('other-name')).toBe(200);
    expect(profile.username).toBe('claimed-name');
    expect(profile.profile_revision).toBe(revisionBeforeClaim + 1);
  });

  test('should refuse editable LLM forms when the profile read has no contract', async ({
    authedPage: page,
    apiMock,
  }) => {
    // An API deployed before the contract (or any response that was not
    // verified as complete) must not become a blank editable form.
    apiMock.readContract = null;
    apiMock.seedProfile(SYNTHETIC_USER_A, {
      llm: { thinking: {}, defaultModel: { provider: 'google', model: 'gemini-3.8-flash' } },
    });
    await page.goto('/settings');
    await waitForPageLoad(page);

    await expect(page.getByTestId('settings-page')).toBeVisible();
    await expect(page.getByTestId('llm-reload-required')).toBeVisible();
    await expect(page.getByTestId('llm-card-google')).toHaveCount(1);
    await expect(page.getByTestId('llm-default-model-select')).toHaveCount(0);
    expect(apiMock.profilePuts).toHaveLength(0);
  });

  test('should reject an old-client LLM write without the marker even after a newer save', async ({
    authedPage: page,
    apiMock,
  }) => {
    const seeded = apiMock.seedProfile(SYNTHETIC_USER_A, {
      llm: { thinking: {}, defaultModel: { provider: 'google', model: 'gemini-3.8-flash' } },
    });
    seeded.preferences_version = crypto.randomUUID();
    await gotoSettings(page);

    // The old tab captured the profile (and its non-null version) before deployment.
    const capturedVersion = await page.evaluate(
      async ([auth, userId]) => {
        const response = await fetch(`/api/profiles?user_id=${encodeURIComponent(userId ?? '')}`, {
          headers: { Authorization: auth ?? '' },
        });
        const body = (await response.json()) as {
          profile?: { preferences_version?: string | null };
        };
        return body.profile?.preferences_version ?? null;
      },
      [apiMock.expectedAuthorization, SYNTHETIC_USER_A.userId] as const,
    );

    // A newer marked save advances the stored version.
    await openCard(page, 'google');
    await page.getByTestId('llm-effort-gemini-3.8-flash').click();
    await page.getByRole('option', { name: 'high', exact: true }).click();
    const putResponse = waitForProfilePut(page);
    await page.getByTestId('llm-save-google').click();
    expect((await putResponse).status()).toBe(200);

    const oldClientStatus = await page.evaluate(
      async ([auth, userId, version]) => {
        const response = await fetch('/api/profiles/update', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: auth ?? '' },
          body: JSON.stringify({
            user_id: userId,
            expected_preferences_version: version,
            preferences: {
              llm: {
                thinking: {},
                defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
              },
            },
          }),
        });
        return response.status;
      },
      [apiMock.expectedAuthorization, SYNTHETIC_USER_A.userId, capturedVersion] as const,
    );
    // The read-contract fence runs before the version CAS: the stale captured
    // version is never consulted, so this is 428 rather than 409.
    expect(oldClientStatus).toBe(428);

    const storedLlm = apiMock.profiles.get(SYNTHETIC_USER_A.userId)?.preferences.llm as
      { thinking?: Record<string, string> } | undefined;
    expect(storedLlm?.thinking).toEqual({ 'gemini-3.8-flash': 'high' });
  });

  test('should reject a markerless LLM write without creating mock profile storage', async ({
    authedPage: page,
    apiMock,
  }) => {
    await page.goto('/settings');
    await waitForPageLoad(page);
    // Simulate a user with no stored profile yet at the rejected request.
    apiMock.profiles.delete(SYNTHETIC_USER_A.userId);

    const status = await page.evaluate(
      async ([auth, userId]) => {
        const response = await fetch('/api/profiles/update', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: auth ?? '' },
          body: JSON.stringify({
            user_id: userId,
            expected_preferences_version: null,
            preferences: {
              llm: {
                thinking: { 'gemini-3.8-flash': 'low' },
                defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
              },
            },
          }),
        });
        return response.status;
      },
      [apiMock.expectedAuthorization, SYNTHETIC_USER_A.userId] as const,
    );

    expect(status).toBe(428);
    // The real route performs no storage access before the contract check.
    expect(apiMock.profiles.has(SYNTHETIC_USER_A.userId)).toBe(false);
  });

  test('should allow pre-deploy markerless unrelated save with unchanged llm while blocking changed llm', async ({
    authedPage: page,
    apiMock,
  }) => {
    const seeded = apiMock.seedProfile(SYNTHETIC_USER_A, {
      darkMode: false,
      llm: {
        thinking: { 'gpt-6.1-sol': 'high' },
        defaultModel: { provider: 'retired-provider', model: 'retired-model' },
      },
    });
    seeded.preferences_version = crypto.randomUUID();
    await gotoSettings(page);

    const results = await page.evaluate(
      async ([auth, userId]) => {
        const getRes = await fetch(`/api/profiles?user_id=${encodeURIComponent(userId ?? '')}`, {
          headers: { Authorization: auth ?? '' },
        });
        const profile = (
          (await getRes.json()) as {
            profile: {
              preferences_version: string;
              preferences: { llm: Record<string, unknown> };
            };
          }
        ).profile;
        const unrelated = await fetch('/api/profiles/update', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: auth ?? '' },
          body: JSON.stringify({
            user_id: userId,
            expected_preferences_version: profile.preferences_version,
            preferences: { darkMode: true, llm: { ...profile.preferences.llm, keys: {} } },
          }),
        });
        const changedLlm = await fetch('/api/profiles/update', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: auth ?? '' },
          body: JSON.stringify({
            user_id: userId,
            expected_preferences_version: profile.preferences_version,
            preferences: {
              llm: {
                thinking: {},
                defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
              },
            },
          }),
        });
        return { unrelatedStatus: unrelated.status, changedStatus: changedLlm.status };
      },
      [apiMock.expectedAuthorization, SYNTHETIC_USER_A.userId] as const,
    );

    expect(results).toEqual({ unrelatedStatus: 200, changedStatus: 428 });
    const stored = apiMock.profiles.get(SYNTHETIC_USER_A.userId)?.preferences as {
      darkMode?: boolean;
      llm?: { defaultModel?: { provider?: string }; thinking?: Record<string, string> };
    };
    expect(stored.darkMode).toBe(true);
    // The old client echoes back the normalized read snapshot, but omitting
    // llm from the committed write preserves the stored provider verbatim.
    expect(stored.llm?.defaultModel?.provider).toBe('retired-provider');
    expect(stored.llm?.thinking).toEqual({ 'gpt-6.1-sol': 'high' });
  });

  test('should preserve stored non-secret llm settings when PUT omits profile or returns an unmarked profile', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {
      darkMode: false,
      llm: {
        thinking: { 'gpt-6.1-sol': 'high' },
        defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
      },
    });
    apiMock.seedLlmCredentials(SYNTHETIC_USER_A, ['google', 'openai']);
    await gotoSettings(page);

    // 1. PUT returns an unmarked profile while GET still returns the contract:
    // the post-save GET refresh restores complete-snapshot editing.
    apiMock.putReadContract = null;
    await page.getByTestId('dark-mode-toggle').click();
    const unmarkedPut = waitForProfilePut(page);
    const getAfterUnmarkedPut = page.waitForResponse(
      (r) => r.url().includes('/api/profiles?') && r.request().method() === 'GET',
    );
    await page.getByRole('button', { name: 'Save to profile' }).click();
    expect((await unmarkedPut).status()).toBe(200);
    await getAfterUnmarkedPut;
    await expect(page.getByTestId('llm-card-google')).toBeVisible();

    // 2. PUT omits profile altogether and the subsequent GET refresh fails:
    // the fallback profile must keep stored llm settings intact.
    apiMock.putReadContract = 'inherit';
    apiMock.omitPutProfile = true;
    await page.route('**/api/profiles?*', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Refresh failed' }),
      }),
    );
    await page.getByTestId('dark-mode-toggle').click();
    const omittedPut = waitForProfilePut(page);
    const failedRefresh = page.waitForResponse(
      (r) =>
        r.url().includes('/api/profiles?') && r.request().method() === 'GET' && r.status() === 500,
    );
    await page.getByRole('button', { name: 'Save to profile' }).click();
    expect((await omittedPut).status()).toBe(200);
    // Unroute only after the refresh is observed failing: a successful refresh
    // would restore the server profile and mask a broken fallback.
    await failedRefresh;

    await page.unroute('**/api/profiles?*');
    apiMock.omitPutProfile = false;
    await openCard(page, 'google');
    await page.getByTestId('llm-effort-gemini-3.8-flash').click();
    await page.getByRole('option', { name: 'low', exact: true }).click();
    // The failed refresh leaves a stale preferences_version, so this save
    // conflicts and the client refetches and replays it.
    const conflict = page.waitForResponse(
      (r) => r.url().includes('/api/profiles/update') && r.status() === 409,
    );
    const retried = page.waitForResponse(
      (r) => r.url().includes('/api/profiles/update') && r.status() === 200,
    );
    await page.getByTestId('llm-save-google').click();
    await conflict;
    await retried;

    // The conflicted PUT is built from the local fallback profile before the
    // refetch, so its llm is what the fallback preserved — the replay alone
    // would restore untouched overrides from the server snapshot.
    const conflictedLlm = llmOf(apiMock.profilePuts.at(-2));
    expect(conflictedLlm.thinking).toEqual({
      'gpt-6.1-sol': 'high',
      'gemini-3.8-flash': 'low',
    });

    const storedLlm = apiMock.profiles.get(SYNTHETIC_USER_A.userId)?.preferences.llm as {
      thinking?: Record<string, string>;
    };
    expect(storedLlm.thinking).toEqual({
      'gpt-6.1-sol': 'high',
      'gemini-3.8-flash': 'low',
    });
  });

  test('should refuse a conflicted LLM replay when the refetch has no read contract', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {
      llm: { thinking: {}, defaultModel: { provider: 'google', model: 'gemini-3.8-flash' } },
    });
    apiMock.seedLlmCredentials(SYNTHETIC_USER_A, ['google', 'openai']);
    const secondTab = await page.context().newPage();
    await gotoSettings(page);
    await gotoSettings(secondTab);

    await openCard(page, 'google');
    await page.getByTestId('llm-effort-gemini-3.8-flash').click();
    await page.getByRole('option', { name: 'high', exact: true }).click();
    const firstSave = waitForProfilePut(page);
    await page.getByTestId('llm-save-google').click();
    expect((await firstSave).status()).toBe(200);

    // The refetch after the conflict is served without the contract.
    apiMock.readContract = null;
    await openCard(secondTab, 'openai');
    await secondTab.getByTestId('llm-effort-gpt-6.1-sol').click();
    await secondTab.getByRole('option', { name: 'medium', exact: true }).click();
    const conflict = secondTab.waitForResponse(
      (response) => response.url().includes('/api/profiles/update') && response.status() === 409,
    );
    await secondTab.getByTestId('llm-save-openai').click();
    expect((await conflict).status()).toBe(409);

    await expect(secondTab.getByTestId('llm-reload-required')).toBeVisible();
    // Only the first tab's save and the second tab's conflicted attempt were sent.
    expect(apiMock.profilePuts).toHaveLength(2);
    const storedLlm = apiMock.profiles.get(SYNTHETIC_USER_A.userId)?.preferences.llm as
      { thinking?: Record<string, string> } | undefined;
    expect(storedLlm?.thinking).toEqual({ 'gemini-3.8-flash': 'high' });
    await secondTab.close();
  });
});

test.describe('Credential revocation fence', () => {
  test('tts fence mirrors same-provider blank-key retention rules', async () => {
    const server = await startFenceServer('tts');
    try {
      const post = (body: Record<string, unknown>) =>
        fetch(`${server.url}/api/tts/settings`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-synthetic-subject': SYNTHETIC_USER_A.userId,
          },
          body: JSON.stringify(body),
        });
      const settingsOnly = (provider: string) => post({ provider, expectedGeneration: null });
      const withKey = (provider: string, apiKey: string) =>
        post({ provider, apiKey, expectedGeneration: null });

      const emptyRow = await settingsOnly('elevenlabs');
      expect(emptyRow.status).toBe(400);
      expect(await emptyRow.json()).toMatchObject({ code: 'tts_not_configured' });

      expect((await withKey('elevenlabs', 'eleven-key')).status).toBe(200);
      expect(server.key).toBe('eleven-key');

      const crossProvider = await settingsOnly('openai');
      expect(crossProvider.status).toBe(400);
      expect(await crossProvider.json()).toMatchObject({ code: 'tts_not_configured' });

      expect((await withKey('openai', 'openai-key')).status).toBe(200);
      expect(server.key).toBe('openai-key');
      expect((await settingsOnly('openai')).status).toBe(200);
      expect(server.key).toBe('openai-key');
    } finally {
      await server.close();
    }
  });

  for (const purpose of ['llm', 'tts'] as const) {
    for (const mode of ['second client', 'reload'] as const) {
      test(`${purpose} delayed save cannot commit after remove across ${mode}`, async ({
        authedPage: page,
        context,
        apiMock,
        browser,
      }) => {
        const server = await startFenceServer(purpose);
        const closeServer = await proxyFenceServer(context, purpose, server);
        let independentContext: BrowserContext | undefined;
        let closeIndependent: (() => Promise<void>) | undefined;
        try {
          apiMock.seedProfile(SYNTHETIC_USER_A);
          await gotoSettings(page);
          if (purpose === 'llm') {
            await openCard(page, 'google');
            await expect(
              page.getByTestId('llm-card-google').getByText('No key saved'),
            ).toBeVisible();
            await keyInput(page, 'google').fill('synthetic-delayed-key');
          } else {
            await expect(page.getByText('Not configured', { exact: true })).toBeVisible();
            await page.getByTestId('tts-api-key-input').fill('synthetic-delayed-key');
          }
          server.hold();
          const saveResponse =
            mode === 'second client'
              ? page.waitForResponse(
                  (r) =>
                    r.request().method() === (purpose === 'llm' ? 'PUT' : 'POST') &&
                    r
                      .url()
                      .includes(
                        purpose === 'llm' ? '/api/credentials/llm/google' : '/api/tts/settings',
                      ),
                )
              : null;
          await page.getByTestId(purpose === 'llm' ? 'llm-save-key-google' : 'tts-save').click();
          await server.started;
          const remover = mode === 'reload' ? page : await context.newPage();
          if (mode === 'reload') await remover.reload();
          else await gotoSettings(remover);
          await expect(remover.getByTestId('settings-page')).toBeVisible();
          if (purpose === 'llm') await openCard(remover, 'google');
          if (purpose === 'llm') {
            await openCard(remover, 'openai');
            await keyInput(remover, 'openai').fill('synthetic-independent-key');
            const independentSave = waitForCredentialPut(remover, 'openai');
            await remover.getByTestId('llm-save-key-openai').click();
            expect((await independentSave).status()).toBe(200);
            await expect(
              remover.getByTestId('llm-card-openai').getByText('Key saved'),
            ).toBeVisible();
          } else if (mode === 'second client') {
            apiMock.seedProfile(SYNTHETIC_USER_B);
            independentContext = await browser.newContext();
            await installSyntheticAuth(independentContext, apiMock, SYNTHETIC_USER_B);
            closeIndependent = await proxyFenceServer(independentContext, purpose, server, false);
            const independentPage = await independentContext.newPage();
            await gotoSettings(independentPage);
            await independentPage
              .getByTestId('tts-api-key-input')
              .fill('synthetic-independent-key');
            const independentSave = independentPage.waitForResponse(
              (r) => r.url().includes('/api/tts/settings') && r.request().method() === 'POST',
            );
            await independentPage.getByTestId('tts-save').click();
            expect((await independentSave).status()).toBe(200);
            await expect(independentPage.getByText('Configured', { exact: true })).toBeVisible();
          }
          const deletion = remover.waitForResponse(
            (r) =>
              r.request().method() === 'DELETE' &&
              r
                .url()
                .includes(
                  purpose === 'llm' ? '/api/credentials/llm/google' : '/api/tts/settings/key',
                ),
          );
          await remover
            .getByTestId(purpose === 'llm' ? 'llm-remove-key-google' : 'tts-remove-key')
            .click();
          expect((await deletion).status()).toBe(200);
          server.release();
          expect(await server.finished).toBe(409);
          if (saveResponse) {
            expect((await saveResponse).status()).toBe(409);
            const conflictMessage =
              purpose === 'llm'
                ? 'Credential changed. Refresh and try again.'
                : 'TTS settings changed. Refresh and try again.';
            await expect(page.getByText(conflictMessage)).toBeVisible();
            await expect(
              page.getByTestId(purpose === 'llm' ? 'llm-key-input-google' : 'tts-api-key-input'),
            ).toHaveValue('synthetic-delayed-key');
          }
          await expect(
            remover.getByTestId(purpose === 'llm' ? 'llm-remove-key-google' : 'tts-remove-key'),
          ).toBeEnabled();
          expect(server.key).toBeNull();
          expect(server.generation).toBe(1);
          expect(
            server.requests.filter(
              (r) =>
                r.subject === SYNTHETIC_USER_A.userId &&
                r.provider === 'google' &&
                r.method === (purpose === 'llm' ? 'PUT' : 'POST'),
            ),
          ).toHaveLength(1);
          expect(
            server.requests.filter(
              (r) =>
                r.subject === SYNTHETIC_USER_A.userId &&
                r.provider === 'google' &&
                r.method === 'DELETE',
            ),
          ).toHaveLength(1);
          if (purpose === 'llm') {
            expect(server.slot(SYNTHETIC_USER_A.userId, 'openai')).toEqual({
              key: 'synthetic-independent-key',
              generation: null,
            });
            expect(
              server.requests.filter(
                (r) =>
                  r.subject === SYNTHETIC_USER_A.userId &&
                  r.provider === 'openai' &&
                  r.method === 'PUT',
              ),
            ).toHaveLength(1);
          } else if (mode === 'second client') {
            expect(server.slot(SYNTHETIC_USER_B.userId)).toEqual({
              key: 'synthetic-independent-key',
              generation: null,
            });
            expect(
              server.requests.filter(
                (r) => r.subject === SYNTHETIC_USER_B.userId && r.method === 'POST',
              ),
            ).toHaveLength(1);
          }
        } finally {
          await closeIndependent?.();
          await independentContext?.close();
          await closeServer();
        }
      });
    }
  }

  for (const purpose of ['llm', 'tts'] as const) {
    test(`${purpose} discards metadata read started before a confirmed removal`, async ({
      authedPage: page,
      context,
      apiMock,
    }) => {
      const server = await startFenceServer(purpose, 'synthetic-old-key');
      const closeServer = await proxyFenceServer(context, purpose, server);
      try {
        apiMock.seedProfile(SYNTHETIC_USER_A);
        await gotoSettings(page);
        if (purpose === 'llm') {
          await openCard(page, 'google');
          await expect(page.getByTestId('llm-card-google').getByText('Key saved')).toBeVisible();
        } else {
          await expect(page.getByText('Configured', { exact: true })).toBeVisible();
        }
        server.hold('read');
        const oldRequestPromise = page.waitForRequest(
          (request) =>
            request.method() === 'GET' &&
            request
              .url()
              .includes(purpose === 'llm' ? '/api/credentials/llm' : '/api/tts/settings'),
        );
        await page.evaluate(
          async ({ purpose, userId }) => {
            const modulePath = '/src/boot/query.ts';
            const { queryClient } = (await import(
              /* @vite-ignore */ modulePath
            )) as typeof import('../src/boot/query');
            const queryKey = [purpose, purpose === 'llm' ? 'credentials' : 'settings', userId];
            const query = queryClient.getQueryCache().find({ queryKey, exact: true });
            if (!query || typeof query.options.queryFn !== 'function')
              throw new Error('Missing query');
            const queryFn = query.options.queryFn;
            const witness: FenceReadWitness = {
              client: queryClient,
              settled: Promise.resolve('not started'),
              staleStates: [],
              staleViews: [],
            };
            Object.assign(window, { __fenceReadWitness: witness });
            const pending = query.fetch({
              ...query.options,
              queryFn: (context) => {
                const raw = Promise.resolve(queryFn(context));
                witness.raw ??= raw;
                return raw;
              },
            });
            witness.settled = pending.then(
              () => 'completed',
              () => 'cancelled',
            );
          },
          { purpose, userId: SYNTHETIC_USER_A.userId },
        );
        const oldRequest = await oldRequestPromise;
        await server.started;
        expect(oldRequest.method()).toBe('GET');
        const deletion = page.waitForResponse(
          (r) =>
            r.request().method() === 'DELETE' &&
            r
              .url()
              .includes(
                purpose === 'llm' ? '/api/credentials/llm/google' : '/api/tts/settings/key',
              ),
        );
        await page
          .getByTestId(purpose === 'llm' ? 'llm-remove-key-google' : 'tts-remove-key')
          .click();
        expect((await deletion).status()).toBe(200);
        if (purpose === 'llm') {
          await expect(page.getByTestId('llm-card-google').getByText('No key saved')).toBeVisible();
        } else {
          await expect(page.getByText('Not configured', { exact: true })).toBeVisible();
        }
        const beforeRelease = await page.evaluate(
          async ({ purpose, userId }) => {
            const witness = (window as unknown as { __fenceReadWitness: FenceReadWitness })
              .__fenceReadWitness;
            const key = [purpose, purpose === 'llm' ? 'credentials' : 'settings', userId];
            const state = witness.client.getQueryState(key);
            const target =
              purpose === 'llm'
                ? document.querySelector('[data-testid="llm-card-google"]')
                : document.querySelector('[data-testid="tts-remove-key"]')?.closest('.q-card');
            if (!target) throw new Error('Missing credential view');
            const viewObserver = new MutationObserver(() => {
              for (const badge of target.querySelectorAll('.q-badge')) {
                const text = badge.textContent?.trim();
                if (text === (purpose === 'llm' ? 'Key saved' : 'Configured')) {
                  witness.staleViews.push(text);
                }
              }
            });
            viewObserver.observe(target, { subtree: true, childList: true, characterData: true });
            witness.client.getQueryCache().subscribe((event) => {
              if (JSON.stringify(event.query.queryKey) !== JSON.stringify(key)) return;
              const data = event.query.state.data as
                | {
                    configuredProviders?: string[];
                    hasApiKey?: boolean;
                    revocationGenerations?: { google?: number | null };
                    revocationGeneration?: number | null;
                  }
                | undefined;
              if (
                data &&
                (purpose === 'llm'
                  ? data.configuredProviders?.includes('google') ||
                    data.revocationGenerations?.google !== 1
                  : data.hasApiKey || data.revocationGeneration !== 1)
              ) {
                witness.staleStates.push(data);
              }
            });
            return {
              data: state?.data,
              fetchStatus: state?.fetchStatus,
              settled: await witness.settled,
            };
          },
          { purpose, userId: SYNTHETIC_USER_A.userId },
        );
        expect(beforeRelease.settled).toBe('cancelled');
        expect(beforeRelease.fetchStatus).toBe('idle');
        expect(beforeRelease.data).toMatchObject(
          purpose === 'llm'
            ? { configuredProviders: [], revocationGenerations: { google: 1 } }
            : { hasApiKey: false, revocationGeneration: 1 },
        );
        server.release();
        expect(await server.finished).toBe(200);
        const delivered = await closeServer.heldReadSettled;
        const observation = await page.evaluate(async () => {
          const witness = (window as unknown as { __fenceReadWitness: FenceReadWitness })
            .__fenceReadWitness;
          if (!witness.raw) throw new Error('Held query did not start');
          const raw = await witness.raw.then(
            (data) => ({ outcome: 'completed', data }),
            () => ({ outcome: 'cancelled' }),
          );
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
          return { raw, staleStates: witness.staleStates, staleViews: witness.staleViews };
        });
        expect(['delivered', 'cancelled']).toContain(delivered);
        if (observation.raw.outcome === 'completed') {
          expect(observation.raw.data).toMatchObject(
            purpose === 'llm'
              ? { configuredProviders: ['google'], revocationGenerations: { google: null } }
              : { hasApiKey: true, revocationGeneration: null },
          );
        } else {
          expect(observation.raw.outcome).toBe('cancelled');
        }
        expect(observation.staleStates).toEqual([]);
        expect(observation.staleViews).toEqual([]);
        if (purpose === 'llm') {
          await expect(page.getByTestId('llm-card-google').getByText('No key saved')).toBeVisible();
        } else {
          await expect(page.getByText('Not configured', { exact: true })).toBeVisible();
        }
        expect(server.key).toBeNull();
        expect(server.generation).toBe(1);
      } finally {
        await closeServer();
      }
    });

    test(`${purpose} late save acknowledgement cannot restore status after another client removes`, async ({
      authedPage: page,
      context,
      apiMock,
    }) => {
      const server = await startFenceServer(purpose, 'synthetic-old-key');
      const closeServer = await proxyFenceServer(context, purpose, server);
      try {
        apiMock.seedProfile(SYNTHETIC_USER_A);
        await gotoSettings(page);
        if (purpose === 'llm') {
          await openCard(page, 'google');
          await expect(page.getByTestId('llm-card-google').getByText('Key saved')).toBeVisible();
          await keyInput(page, 'google').fill('synthetic-key');
        } else {
          await expect(page.getByText('Configured', { exact: true })).toBeVisible();
          await page.getByTestId('tts-api-key-input').fill('synthetic-key');
        }
        server.hold('save-after');
        const saveResponse = page.waitForResponse(
          (r) =>
            r.request().method() === (purpose === 'llm' ? 'PUT' : 'POST') &&
            r
              .url()
              .includes(purpose === 'llm' ? '/api/credentials/llm/google' : '/api/tts/settings'),
        );
        await page.getByTestId(purpose === 'llm' ? 'llm-save-key-google' : 'tts-save').click();
        await server.started;
        expect(server.key).toBe('synthetic-key');
        const remover = await context.newPage();
        await gotoSettings(remover);
        if (purpose === 'llm') await openCard(remover, 'google');
        const deletion = remover.waitForResponse(
          (r) =>
            r.request().method() === 'DELETE' &&
            r
              .url()
              .includes(
                purpose === 'llm' ? '/api/credentials/llm/google' : '/api/tts/settings/key',
              ),
        );
        await remover
          .getByTestId(purpose === 'llm' ? 'llm-remove-key-google' : 'tts-remove-key')
          .click();
        expect((await deletion).status()).toBe(200);
        server.release();
        expect(await server.finished).toBe(200);
        expect((await saveResponse).status()).toBe(200);
        await expect(page.getByText(/save was superseded by a later change/i)).toBeVisible();
        if (purpose === 'llm') {
          await expect(page.getByTestId('llm-card-google').getByText('No key saved')).toBeVisible();
        } else {
          await expect(page.getByText('Not configured', { exact: true })).toBeVisible();
        }
        expect(server.key).toBeNull();
        expect(server.generation).toBe(1);
        expect(
          server.requests.filter(
            (r) =>
              r.subject === SYNTHETIC_USER_A.userId &&
              r.method === (purpose === 'llm' ? 'PUT' : 'POST'),
          ),
        ).toHaveLength(1);
        expect(
          server.requests.filter(
            (r) => r.subject === SYNTHETIC_USER_A.userId && r.method === 'DELETE',
          ),
        ).toHaveLength(1);
      } finally {
        await closeServer();
      }
    });
  }
});

test.describe('LLM Settings - Session and profile integrity', () => {
  test('should render defaults when the profile llm subtree is malformed', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, { llm: 'corrupted-non-object' });
    await gotoSettings(page);

    await expect(page.getByText('Active: Google • gemini-3.8-flash')).toBeVisible();
    await openCard(page, 'google');
    await expect(keyInput(page, 'google')).toHaveValue('');
  });

  test('should recover an unknown stored provider and keep explicit clears on save', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {
      llm: {
        thinking: { 'gemini-4-argon': 'high', 'gpt-6.1-sol': 'medium' },
        defaultModel: { provider: 'retired-provider', model: 'retired-model' },
      },
    });
    apiMock.seedLlmCredentials(SYNTHETIC_USER_A, ['google', 'openai']);
    await gotoSettings(page);

    // An unknown stored provider reads back as the Google default without
    // dropping the recoverable thinking overrides.
    await expect(page.getByText('Active: Google • gemini-3.8-flash')).toBeVisible();
    await openCard(page, 'google');
    await expect(page.getByTestId('llm-effort-gemini-4-argon')).toHaveValue('high');

    await page.getByTestId('llm-effort-gemini-4-argon').click();
    await page.getByRole('option', { name: 'Default', exact: true }).click();
    const putResponse = waitForProfilePut(page);
    await page.getByTestId('llm-save-google').click();
    expect((await putResponse).status()).toBe(200);

    // An explicit llm replacement is authoritative: the cleared override is
    // gone and no tombstone entries are written.
    expect(llmOf(apiMock.lastPut())).toEqual({
      thinking: { 'gpt-6.1-sol': 'medium' },
      defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
    });

    await page.reload();
    await waitForPageLoad(page);
    await expect(page.getByText('Active: Google • gemini-3.8-flash')).toBeVisible();

    await openCard(page, 'google');
    await expect(page.getByTestId('llm-effort-gemini-4-argon')).toHaveValue('Default');

    await openCard(page, 'openai');
    await expect(page.getByTestId('llm-effort-gpt-6.1-sol')).toHaveValue('medium');
  });

  test('should reset LLM state for a new user after sign-out', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {
      llm: { thinking: {}, defaultModel: { provider: 'google', model: 'gemini-4-argon' } },
    });
    apiMock.seedLlmCredentials(SYNTHETIC_USER_A, ['google']);
    await gotoSettings(page);
    await openCard(page, 'google');
    await expect(
      page.getByTestId('llm-card-google').getByText('Key saved', { exact: true }),
    ).toBeVisible();

    await page.locator('.avatar-btn').click();
    await page.locator('.account-menu').getByText('Logout', { exact: true }).click();
    await expect(page).toHaveURL(/\/auth\/login/);

    const signedOut = await page.evaluate(() => {
      const app = (
        document.getElementById('q-app') as unknown as {
          __vue_app__?: { _context?: { provides?: Record<symbol, unknown> } };
        }
      ).__vue_app__;
      const provides = app?._context?.provides ?? {};
      const pinia = Object.getOwnPropertySymbols(provides)
        .map((key) => provides[key])
        .find(
          (value): value is { state: { value: Record<string, unknown> } } =>
            !!value && typeof value === 'object' && '_s' in value && 'state' in value,
        );
      const state = pinia?.state.value ?? {};
      return {
        piniaFound: !!pinia,
        user: (state.auth as { user?: unknown } | undefined)?.user ?? null,
        session: (state.auth as { session?: unknown } | undefined)?.session ?? null,
        llm: (state.llmSettings as { llm?: unknown } | undefined)?.llm ?? null,
      };
    });
    expect(signedOut.piniaFound).toBe(true);
    expect(signedOut.user).toBeNull();
    expect(signedOut.session).toBeNull();
    expect(signedOut.llm).toEqual({
      thinking: {},
      defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
    });

    await page.evaluate(() => {
      (window as unknown as { __e2eRuntimeSentinel?: string }).__e2eRuntimeSentinel =
        'same-runtime';
    });

    const tokensB = makeSyntheticTokens(SYNTHETIC_USER_B);
    const transition = await page.evaluate(
      (entries) => {
        for (const [key, value] of entries) {
          window.localStorage.setItem(key, value);
        }
        const app = (
          document.getElementById('q-app') as unknown as {
            __vue_app__?: {
              _context?: {
                provides?: Record<symbol, unknown>;
                config?: { globalProperties?: Record<string, unknown> };
              };
            };
          }
        ).__vue_app__;
        const provides = app?._context?.provides ?? {};
        const pinia = Object.getOwnPropertySymbols(provides)
          .map((key) => provides[key])
          .find(
            (
              value,
            ): value is {
              _s: Map<string, unknown>;
              state: { value: Record<string, unknown> };
            } => !!value && typeof value === 'object' && '_s' in value && 'state' in value,
          );
        if (!pinia) throw new Error('Pinia instance not found on the live app');
        const store = pinia._s.get('auth') as
          | {
              isInitialized: boolean;
              user: { id: string } | null;
              session: unknown;
              initialize: () => Promise<void>;
            }
          | undefined;
        if (!store) throw new Error('Auth store not found on the live app');
        const router = app?._context?.config?.globalProperties?.['$router'] as
          | {
              push: (_location: string) => Promise<unknown>;
              currentRoute: { value: { path: string } };
            }
          | undefined;
        if (!router) throw new Error('Vue Router instance not found on the live app');
        const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
        store.user = { id: 'e2e-watcher-probe' };
        store.session = { e2e: true };
        return flush()
          .then(() => {
            store.user = null;
            store.session = null;
            store.isInitialized = false;
            return store.initialize();
          })
          .then(() => router.push('/settings'))
          .then(
            () => ({
              path: router.currentRoute.value.path,
              userId: store.user?.id ?? null,
              hasSession: !!store.session,
              isInitialized: store.isInitialized,
            }),
            () => 'transition rejected',
          );
      },
      buildSessionEntries(SYNTHETIC_USER_B, tokensB),
    );
    expect(transition).toEqual({
      path: '/settings',
      userId: SYNTHETIC_USER_B.userId,
      hasSession: true,
      isInitialized: true,
    });

    const sentinel = await page.evaluate(
      () => (window as unknown as { __e2eRuntimeSentinel?: string }).__e2eRuntimeSentinel,
    );
    expect(sentinel).toBe('same-runtime');

    await waitForPageLoad(page);
    await expect(page.getByTestId('settings-page')).toBeVisible();
    await expect(page.getByText('Active: Google • gemini-3.8-flash')).toBeVisible();
    // Account B has no credentials: A's configured state must not leak over.
    await openCard(page, 'google');
    await expect(keyInput(page, 'google')).toHaveValue('');
    await expect(page.getByTestId('llm-card-google').getByText('No key saved')).toBeVisible();

    const bAuthCalls = apiMock.authHeaders.filter(
      (h) => h.path === '/api/profiles/create' || h.path === '/api/profiles',
    );
    expect(bAuthCalls.some((h) => h.authorization === `Bearer ${tokensB.idToken}`)).toBe(true);
    expect(apiMock.profiles.get(SYNTHETIC_USER_B.userId)).toBeTruthy();

    // B's credential status is fetched with B's token and reports nothing.
    const bCredentialCalls = apiMock.authHeaders.filter(
      (h) => h.path === '/api/credentials/llm' && h.method === 'GET',
    );
    expect(bCredentialCalls.some((h) => h.authorization === `Bearer ${tokensB.idToken}`)).toBe(
      true,
    );

    const callCountBeforeReload = apiMock.authHeaders.length;
    await stageSessionFor(page, SYNTHETIC_USER_B, tokensB);
    await page.reload();
    await waitForPageLoad(page);
    await expect(page.getByText('Active: Google • gemini-3.8-flash')).toBeVisible();
    await openCard(page, 'google');
    await expect(keyInput(page, 'google')).toHaveValue('');
    await expect(page.getByTestId('llm-card-google').getByText('No key saved')).toBeVisible();

    const reloadedCalls = apiMock.authHeaders.slice(callCountBeforeReload);
    expect(reloadedCalls.length).toBeGreaterThan(0);
    for (const call of reloadedCalls) {
      expect(call.authorization).toBe(`Bearer ${tokensB.idToken}`);
    }
  });

  test('mocked profile save rejects preference versions the API schema rejects', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A);
    await gotoSettings(page);

    const statuses = await page.evaluate(
      async ([auth, userId]) => {
        const put = (version: string | null) =>
          fetch('/api/profiles/update', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Authorization: auth ?? '' },
            body: JSON.stringify({
              user_id: userId,
              preferences: { dailyGoal: 30 },
              expected_preferences_version: version,
            }),
          });
        // UUID-shaped but with invalid RFC 4122 variant bits — the API's Zod
        // schema rejects it even though it looks like a UUID.
        const badVariant = await put('11111111-1111-4111-1111-111111111111');
        // A valid UUID that does not match the stored version must still reach
        // the version check and conflict.
        const mismatch = await put(crypto.randomUUID());
        return [badVariant.status, mismatch.status];
      },
      [apiMock.expectedAuthorization, SYNTHETIC_USER_A.userId] as const,
    );
    expect(statuses).toEqual([400, 409]);
  });
});

test.describe('Settings - Theme and TTS regression', () => {
  test('reload keeps a held TTS retention warning and allows only a different-provider replacement', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {});
    apiMock.seedTtsSettings(SYNTHETIC_USER_A, {
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_v4',
      hasApiKey: true,
    });
    let started!: () => void;
    let release!: () => void;
    let finished!: (_applied: boolean) => void;
    const held = new Promise<void>((resolve) => (started = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const settled = new Promise<boolean>((resolve) => (finished = resolve));
    let first = true;
    await page.route('**/api/tts/settings', async (route) => {
      if (route.request().method() !== 'POST' || !first) return route.fallback();
      first = false;
      started();
      await gate;
      const row = apiMock.ttsSettingsFor(SYNTHETIC_USER_A);
      const applied = row?.provider === 'elevenlabs' && row.hasApiKey;
      if (applied)
        apiMock.seedTtsSettings(SYNTHETIC_USER_A, { ...row, model: 'eleven_multilingual_v2' });
      await route
        .fulfill({ status: applied ? 200 : 409, json: { success: applied } })
        .catch(() => {});
      finished(applied);
    });
    try {
      await gotoSettings(page);
      await expect(page.getByTestId('tts-save')).toBeEnabled();
      await page.getByTestId('tts-model-input').click();
      await page.getByRole('option', { name: 'Eleven Multilingual v2', exact: true }).click();
      await page.getByTestId('tts-save').click();
      await held;
      await page.reload();
      await waitForPageLoad(page);
      await expect(page.getByText(/ElevenLabs settings-only save is pending/)).toBeVisible();
      await page.getByTestId('tts-api-key-input').fill('synthetic-same-provider-key');
      await expect(page.getByTestId('tts-save')).toBeDisabled();
      await page.getByTestId('tts-provider-select').click();
      await page.getByRole('option', { name: 'OpenAI', exact: true }).click();
      await page.getByTestId('tts-api-key-input').fill('synthetic-different-provider-key');
      await expect(page.getByTestId('tts-save')).toBeEnabled();
      const replacement = page.waitForResponse(
        (response) =>
          response.url().includes('/api/tts/settings') && response.request().method() === 'POST',
      );
      await page.getByTestId('tts-save').click();
      expect((await replacement).status()).toBe(200);
      await expect(page.getByText(/ElevenLabs settings-only save is pending/)).toBeVisible();
      await expect(page.getByTestId('tts-api-key-input')).toHaveValue('');
      await page.getByTestId('tts-provider-select').click();
      await page.getByRole('option', { name: 'ElevenLabs', exact: true }).click();
      await page.getByTestId('tts-api-key-input').fill('synthetic-return-key');
      await expect(page.getByTestId('tts-save')).toBeDisabled();
      release();
      expect(await settled).toBe(false);
      expect(apiMock.ttsSettingsFor(SYNTHETIC_USER_A)?.provider).toBe('openai');
    } finally {
      release();
    }
  });

  test('should toggle dark mode and persist it through profile PUT without touching credentials', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {
      llm: { thinking: {}, defaultModel: { provider: 'google', model: 'gemini-3.8-flash' } },
    });
    apiMock.seedLlmCredentials(SYNTHETIC_USER_A, ['google']);
    await gotoSettings(page);

    await page.getByTestId('dark-mode-toggle').click();
    await expect(page.locator('body.body--dark')).toBeAttached();

    const putResponse = waitForProfilePut(page);
    await page.getByRole('button', { name: 'Save to profile' }).click();
    await putResponse;

    const prefs = apiMock.lastPut()?.preferences as Record<string, unknown>;
    expect(prefs.darkMode).toBe(true);
    // Unrelated saves omit llm entirely so the API keeps the stored subtree,
    // and no preference write can carry key material.
    expect(prefs.llm).toBeUndefined();
    expect(JSON.stringify(prefs).includes(GOOGLE_KEY)).toBe(false);
    expect(apiMock.llmCredentialPuts).toHaveLength(0);
    expect(apiMock.llmCredentialDeletes).toHaveLength(0);
    // The stored credential is unaffected by non-secret preference writes.
    expect(apiMock.configuredLlmProviders(SYNTHETIC_USER_A)).toEqual(['google']);
  });

  test('should keep TTS save disabled without a key and accept a saved key', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {});
    const ttsLoaded = waitForTtsSettingsGet(page);
    await gotoSettings(page);
    await ttsLoaded;

    await expect(page.getByTestId('tts-provider-select')).toBeVisible();
    await expect(page.getByTestId('tts-save')).toBeDisabled();
    await expect(page.getByText('Not configured')).toBeVisible();
    await expect(page.getByText('Your ElevenLabs API key')).toBeVisible();

    await page.getByTestId('tts-api-key-input').fill('e2e-tts-key-0001');
    await expect(page.getByTestId('tts-save')).toBeEnabled();

    const ttsPost = page.waitForResponse(
      (r) => r.url().includes('/api/tts/settings') && r.request().method() === 'POST',
    );
    await page.getByTestId('tts-save').click();
    await ttsPost;
    await expect(page.getByText('Configured', { exact: true })).toBeVisible();

    // The saved key belongs to ElevenLabs only: an unsaved provider must not
    // inherit it, and returning restores the retained-key state.
    await page.getByTestId('tts-provider-select').click();
    await page.getByRole('option', { name: 'OpenAI', exact: true }).click();
    await expect(page.getByTestId('tts-save')).toBeDisabled();
    await expect(page.getByText('Not configured')).toBeVisible();
    await expect(page.getByText('Leave blank to keep the saved ElevenLabs key')).toBeHidden();

    await page.getByTestId('tts-provider-select').click();
    await page.getByRole('option', { name: 'ElevenLabs', exact: true }).click();
    await expect(page.getByTestId('tts-save')).toBeEnabled();
    await expect(page.getByText('Leave blank to keep the saved ElevenLabs key')).toBeVisible();
  });

  test('should retain the same-provider key on a model-only save and persist it', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {});
    apiMock.seedTtsSettings(SYNTHETIC_USER_A, {
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_v4',
      hasApiKey: true,
    });
    await gotoSettings(page);

    // Configured: a model-only change needs no key.
    await expect(page.getByTestId('tts-save')).toBeEnabled();
    await expect(page.getByText('Configured', { exact: true })).toBeVisible();
    await expect(page.getByText('Leave blank to keep the saved ElevenLabs key')).toBeVisible();

    await page.getByTestId('tts-model-input').click();
    await page.getByRole('option', { name: 'Eleven Multilingual v2', exact: true }).click();
    await expect(page.getByTestId('tts-model-input')).toHaveValue('Eleven Multilingual v2');

    const ttsPost = page.waitForResponse(
      (r) => r.url().includes('/api/tts/settings') && r.request().method() === 'POST',
    );
    const settingsRefetch = waitForTtsSettingsGet(page);
    await page.getByTestId('tts-save').click();
    const postBody = JSON.parse((await (await ttsPost).request().postData()) ?? '{}') as Record<
      string,
      unknown
    >;
    // A blank key is omitted so the API retains the same-provider key, and the
    // save carries the revocation fence read from GET /tts/settings: null for a
    // never-removed slot.
    expect(postBody).toEqual({
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_multilingual_v2',
      expectedGeneration: null,
    });

    // The save invalidates the settings query; the refetch must return the
    // saved model and the retained key so the form does not fall back.
    const refetched = (await (await settingsRefetch).json()) as Record<string, unknown>;
    expect(refetched).toEqual({
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_multilingual_v2',
      hasApiKey: true,
      revocationGeneration: null,
    });
    await expect(page.getByTestId('tts-model-input')).toHaveValue('Eleven Multilingual v2');
    await expect(page.getByText('Configured', { exact: true })).toBeVisible();
    await expect(page.getByTestId('tts-save')).toBeEnabled();

    // Blank-key retention is same-provider only, mirroring the API route. The
    // fence must still be supplied for the retention check to run at all.
    const crossProvider = await page.evaluate(
      async ([auth]) => {
        const post = (body: Record<string, unknown>) =>
          fetch('/api/tts/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: auth ?? '' },
            body: JSON.stringify(body),
          });
        const unfenced = await post({ provider: 'elevenlabs' });
        const cross = await post({ provider: 'openai', expectedGeneration: null });
        return {
          unfenced: { status: unfenced.status, body: await unfenced.json() },
          cross: { status: cross.status, body: await cross.json() },
        };
      },
      [apiMock.expectedAuthorization] as const,
    );
    expect(crossProvider.unfenced.status).toBe(400);
    expect(crossProvider.unfenced.body).toMatchObject({
      code: 'tts_settings_conflict',
    });
    expect(crossProvider.cross.status).toBe(400);
    expect(crossProvider.cross.body).toMatchObject({ code: 'tts_not_configured' });

    await page.reload();
    await waitForPageLoad(page);
    await expect(page.getByTestId('tts-model-input')).toHaveValue('Eleven Multilingual v2');
    await expect(page.getByText('Configured', { exact: true })).toBeVisible();
    expect(apiMock.ttsSettingsFor(SYNTHETIC_USER_A)).toEqual({
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_multilingual_v2',
      hasApiKey: true,
    });

    // A fence advanced elsewhere (for example a key removal on another device)
    // is picked up on reload and fences the next save with its real value.
    apiMock.ttsGenerations.set(SYNTHETIC_USER_A.userId, 5);
    await page.reload();
    await waitForPageLoad(page);
    await expect(page.getByText('Configured', { exact: true })).toBeVisible();
    await page.getByTestId('tts-model-input').click();
    await page.getByRole('option', { name: 'Eleven v4 (default)', exact: true }).click();
    const fencedPost = page.waitForResponse(
      (r) => r.url().includes('/api/tts/settings') && r.request().method() === 'POST',
    );
    const fencedRefetch = waitForTtsSettingsGet(page);
    await page.getByTestId('tts-save').click();
    const fencedBody = JSON.parse(
      (await (await fencedPost).request().postData()) ?? '{}',
    ) as Record<string, unknown>;
    expect(fencedBody).toEqual({
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_v4',
      expectedGeneration: '5',
    });
    const fencedRefetched = (await (await fencedRefetch).json()) as Record<string, unknown>;
    expect(fencedRefetched).toMatchObject({ model: 'eleven_v4', revocationGeneration: 5 });
    expect(apiMock.ttsSettingsFor(SYNTHETIC_USER_A)?.model).toBe('eleven_v4');
  });

  test('should validate TTS saves before the fence and conflict a stale tombstone save', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {});
    apiMock.seedTtsSettings(SYNTHETIC_USER_A, {
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_v4',
      hasApiKey: true,
    });
    await gotoSettings(page);
    await expect(page.getByText('Configured', { exact: true })).toBeVisible();

    const post = (body: Record<string, unknown>) =>
      page.evaluate(
        async ([auth, payload]) => {
          const response = await fetch('/api/tts/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: auth ?? '' },
            body: JSON.stringify(payload),
          });
          return { status: response.status, body: await response.json() };
        },
        [apiMock.expectedAuthorization, body] as const,
      );

    // Request validation mirrors the real schema and runs before the fence:
    // apiKey:null is rejected outright rather than treated as key retention,
    // and an unsupported model is a 400 even though the fence would pass.
    const nullKey = await post({
      provider: 'elevenlabs',
      apiKey: null,
      expectedGeneration: null,
    });
    expect(nullKey.status).toBe(400);
    expect(nullKey.body).toMatchObject({ code: 'tts_invalid_provider_configuration' });

    const badModel = await post({
      provider: 'elevenlabs',
      model: 'not-a-model',
      expectedGeneration: null,
    });
    expect(badModel.status).toBe(400);
    expect(badModel.body).toMatchObject({ code: 'tts_invalid_provider_configuration' });

    // Remove the key: the row becomes a tombstone and the fence advances.
    const keyDelete = await page.evaluate(
      async ([auth]) => {
        const response = await fetch('/api/tts/settings/key', {
          method: 'DELETE',
          headers: { Authorization: auth ?? '' },
        });
        return response.status;
      },
      [apiMock.expectedAuthorization] as const,
    );
    expect(keyDelete).toBe(200);
    expect(apiMock.ttsGenerations.get(SYNTHETIC_USER_A.userId)).toBe(1);

    // A stale settings-only save carrying the pre-removal generation
    // conflicts before retention classification — 409, not the tombstone's
    // missing-key 400.
    const stale = await post({
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_v4',
      expectedGeneration: null,
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'tts_settings_conflict' });

    // Validation still precedes the fence on the tombstone: a malformed save
    // is a 400 even with a stale generation.
    const staleBadModel = await post({
      provider: 'elevenlabs',
      model: 'not-a-model',
      expectedGeneration: null,
    });
    expect(staleBadModel.status).toBe(400);
    expect(staleBadModel.body).toMatchObject({ code: 'tts_invalid_provider_configuration' });

    // The key-size guard mirrors encryptApiKey: it runs after generation
    // parsing but before the fence, so an oversized key is a 400 even with a
    // stale generation. '€' is 3 UTF-8 bytes, so 1,366 chars exceed the
    // 4,096-byte cap while staying far under it in length.
    const oversized = await post({
      provider: 'elevenlabs',
      apiKey: '€'.repeat(1366),
      expectedGeneration: null,
    });
    expect(oversized.status).toBe(400);
    expect(oversized.body).toMatchObject({ code: 'tts_invalid_provider_configuration' });

    // A well-formed key with the same stale generation still reaches the
    // fence and conflicts — the size guard must not shadow it.
    const staleKey = await post({
      provider: 'elevenlabs',
      apiKey: 'sk-small',
      expectedGeneration: null,
    });
    expect(staleKey.status).toBe(409);
    expect(staleKey.body).toMatchObject({ code: 'tts_settings_conflict' });

    expect(apiMock.ttsSettingsFor(SYNTHETIC_USER_A)).toEqual({
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_v4',
      hasApiKey: false,
    });
  });

  test('should remove the TTS key while retaining provider, model and voice', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {});
    apiMock.seedTtsSettings(SYNTHETIC_USER_A, {
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_v4',
      hasApiKey: true,
    });
    await gotoSettings(page);

    await expect(page.getByText('Configured', { exact: true })).toBeVisible();
    await expect(page.getByTestId('tts-remove-key')).toBeVisible();
    const keyDelete = page.waitForResponse(
      (r) => r.url().includes('/api/tts/settings/key') && r.request().method() === 'DELETE',
    );
    const settingsRefetch = page.waitForResponse(
      (r) =>
        r.url().includes('/api/tts/settings') &&
        r.request().method() === 'GET' &&
        r.request().postData() === null,
      { timeout: 10000 },
    );
    await page.getByTestId('tts-remove-key').click();
    expect((await keyDelete).status()).toBe(200);
    await settingsRefetch;

    await expect(page.getByText('Not configured')).toBeVisible();
    await expect(page.getByTestId('tts-remove-key')).toBeEnabled();
    expect(apiMock.ttsKeyDeletes).toEqual([{ userId: SYNTHETIC_USER_A.userId }]);
    // The non-secret selection survives key removal.
    expect(apiMock.ttsSettingsFor(SYNTHETIC_USER_A)).toEqual({
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_v4',
      hasApiKey: false,
    });

    // The input starts empty after reload; saving a replacement reconfigures.
    await page.reload();
    await waitForPageLoad(page);
    await expect(page.getByTestId('tts-api-key-input')).toHaveValue('');
    await expect(page.getByText('Not configured')).toBeVisible();
  });

  test('should replace a saved TTS key with a nonblank draft', async ({
    authedPage: page,
    apiMock,
  }) => {
    apiMock.seedProfile(SYNTHETIC_USER_A, {});
    apiMock.seedTtsSettings(SYNTHETIC_USER_A, {
      provider: 'elevenlabs',
      voiceId: null,
      model: null,
      hasApiKey: true,
    });
    await gotoSettings(page);

    await expect(page.getByText('Leave blank to keep the saved ElevenLabs key')).toBeVisible();
    await page.getByTestId('tts-api-key-input').fill('e2e-tts-key-replacement');
    const ttsPost = page.waitForResponse(
      (r) => r.url().includes('/api/tts/settings') && r.request().method() === 'POST',
    );
    await page.getByTestId('tts-save').click();
    const postBody = JSON.parse((await (await ttsPost).request().postData()) ?? '{}') as Record<
      string,
      unknown
    >;
    expect(postBody.apiKey).toBe('e2e-tts-key-replacement');
    expect(apiMock.ttsSubmittedKeys.get(SYNTHETIC_USER_A.userId)).toBe('e2e-tts-key-replacement');
    // The input clears after the committed save and the row keeps its key.
    await expect(page.getByTestId('tts-api-key-input')).toHaveValue('');
    await expect(page.getByText('Configured', { exact: true })).toBeVisible();
  });
});
