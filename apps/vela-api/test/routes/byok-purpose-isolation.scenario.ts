import { afterAll, expect, test, vi } from 'bun:test';
import { Hono } from 'hono';
import { STSClient } from '@aws-sdk/client-sts';
import { fromTemporaryCredentials } from '@aws-sdk/credential-providers';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { cleanupLegacyApiKeys } from '../../scripts/remove-legacy-api-keys';
import { isRevocationGeneration } from '@vela/common/contracts/llm';
import type { Env } from '../../src/types';

const llmRows = new Map<
  string,
  { encrypted_api_key?: Uint8Array; revocation_generation?: number }
>();
const ttsRows = new Map<string, Record<string, unknown>>();
const encoder = new TextEncoder();

function containsBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.byteLength === 0 || needle.byteLength > haystack.byteLength) return false;
  for (let i = 0; i <= haystack.byteLength - needle.byteLength; i++) {
    let matched = true;
    for (let j = 0; j < needle.byteLength; j++) {
      if (haystack[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

// Mirrors storedRevocationGeneration for the plain-object rows these tests
// seed; the DynamoDB-wrapped-number branch is covered by dynamodb.test.ts.
const normalizeGeneration = (item: { revocation_generation?: unknown } | undefined) => {
  if (!item || !Object.hasOwn(item, 'revocation_generation')) return null;
  const value = item.revocation_generation;
  if (typeof value === 'number' && isRevocationGeneration(value)) return value;
  throw new Error('Invalid credential generation');
};

vi.mock('../../src/dynamodb', () => ({
  storedRevocationGeneration: normalizeGeneration,
  llmCredentials: {
    get: async (userId: string, provider: string) => llmRows.get(`${userId}:${provider}`),
    getRevocationGeneration: async (userId: string, provider: string) =>
      normalizeGeneration(llmRows.get(`${userId}:${provider}`)),
    listMetadata: async (userId: string) =>
      [...llmRows.entries()]
        .filter(([key]) => key.startsWith(`${userId}:`))
        .map(([key, row]) => ({
          provider: key.slice(userId.length + 1),
          configured: !!row.encrypted_api_key,
          generation: row.revocation_generation ?? null,
        })),
    put: async (row: {
      user_id: string;
      provider: string;
      encrypted_api_key: Uint8Array;
      expectedGeneration: number | null;
    }) => {
      const key = `${row.user_id}:${row.provider}`;
      const existing = llmRows.get(key);
      if ((existing?.revocation_generation ?? null) !== row.expectedGeneration) {
        throw Object.assign(new Error('stale'), { name: 'CredentialConflictError' });
      }
      llmRows.set(key, { ...existing, encrypted_api_key: row.encrypted_api_key });
    },
    delete: async (userId: string, provider: string) => {
      const key = `${userId}:${provider}`;
      llmRows.set(key, {
        revocation_generation: (llmRows.get(key)?.revocation_generation ?? 0) + 1,
      });
    },
  },
  ttsSettings: {
    get: async (userId: string) => ttsRows.get(userId),
    getSettings: async (userId: string) => ttsRows.get(userId),
    getRevocationGeneration: async (userId: string) => normalizeGeneration(ttsRows.get(userId)),
    put: async (row: { user_id: string; expectedGeneration: number | null }) => {
      const existing = ttsRows.get(row.user_id);
      if ((existing?.revocation_generation ?? null) !== row.expectedGeneration) {
        throw Object.assign(new Error('stale'), { name: 'CredentialConflictError' });
      }
      const settings: Record<string, unknown> = { ...row };
      delete settings.expectedGeneration;
      ttsRows.set(row.user_id, { ...existing, ...settings });
    },
    deleteKey: async (userId: string) => {
      const row = ttsRows.get(userId) ?? {};
      delete row.encrypted_api_key;
      delete row.api_key;
      row.revocation_generation =
        (typeof row.revocation_generation === 'number' ? row.revocation_generation : 0) + 1;
      ttsRows.set(userId, row);
    },
  },
}));

vi.mock('../../src/middleware/auth', () => ({
  requireAuth: async (c: any, next: any) => {
    const subject = c.req.header('Authorization')?.replace(/^Bearer /, '');
    if (subject !== 'user-a' && subject !== 'user-b') return c.json({ error: 'Unauthorized' }, 401);
    c.set('userId', subject);
    c.set('userEmail', 'synthetic@example.test');
    await next();
  },
}));

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    async send(command: { type: string }) {
      if (command.type === 'head') throw Object.assign(new Error('missing'), { name: 'NotFound' });
      return {};
    }
  },
  HeadObjectCommand: class {
    type = 'head';
  },
  PutObjectCommand: class {
    type = 'put';
  },
  GetObjectCommand: class {},
}));
vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: async () => 'https://audio.example.test/synthetic.mp3',
}));

const llmFactory = await import('../../src/llm/factory');
const ttsFactory = await import('../../src/tts/factory');
const llmStream = vi.fn(async function* (_input: unknown) {
  void _input;
  yield { type: 'text' as const, text: 'ok' };
});
const ttsGenerate = vi.fn(async (_input: unknown) => {
  void _input;
  return { audioBuffer: Buffer.from('synthetic-audio'), contentType: 'audio/mpeg' };
});
const llmSpy = vi.spyOn(llmFactory, 'createLlmProvider').mockReturnValue({ stream: llmStream });
const ttsSpy = vi.spyOn(ttsFactory, 'createTTSProvider').mockReturnValue({
  name: 'openai',
  generate: ttsGenerate,
});

const { credentials } = await import('../../src/routes/credentials');
const { llmChat } = await import('../../src/routes/llm-chat');
const { default: createTTSRoute } = await import('../../src/routes/tts');

const SYNTHETIC_MASTER_KEY = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const originalMasterKey = process.env.CREDENTIALS_MASTER_KEY;

afterAll(() => {
  llmSpy.mockRestore();
  ttsSpy.mockRestore();
  if (originalMasterKey === undefined) {
    delete process.env.CREDENTIALS_MASTER_KEY;
  } else {
    process.env.CREDENTIALS_MASTER_KEY = originalMasterKey;
  }
});

test('same-provider LLM and TTS keys remain independent across two subjects and removals', async () => {
  process.env.CREDENTIALS_MASTER_KEY = SYNTHETIC_MASTER_KEY;
  const env: Env = { TTS_AUDIO_BUCKET_NAME: 'synthetic-bucket', AWS_REGION: 'us-east-1' };
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    c.env = env;
    await next();
  });
  app.route('/credentials', credentials);
  app.route('/chat', llmChat);
  app.route('/tts', createTTSRoute(env));

  const request = (subject: string, path: string, method = 'GET', body?: unknown) =>
    app.request(path, {
      method,
      headers: { Authorization: `Bearer ${subject}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const saveLlm = (subject: string, apiKey: string, provider = 'openai') =>
    request(subject, `/credentials/llm/${provider}`, 'PUT', {
      apiKey,
      expectedGeneration:
        llmRows.get(`${subject}:${provider}`)?.revocation_generation == null
          ? null
          : String(llmRows.get(`${subject}:${provider}`)?.revocation_generation),
    });
  const saveTts = (subject: string, apiKey: string) =>
    request(subject, '/tts/settings', 'POST', {
      provider: 'openai',
      apiKey,
      expectedGeneration:
        ttsRows.get(subject)?.revocation_generation == null
          ? null
          : String(ttsRows.get(subject)?.revocation_generation),
    });
  const chat = (subject: string) =>
    request(subject, '/chat', 'POST', { provider: 'openai', prompt: 'hello' });
  const audio = (subject: string) =>
    request(subject, '/tts/generate', 'POST', { vocabularyId: 'vocab', text: '猫' });

  expect((await saveLlm('user-a', 'a-llm-synthetic')).status).toBe(200);
  expect((await saveTts('user-a', 'a-tts-synthetic')).status).toBe(200);
  expect((await saveTts('user-b', 'b-tts-synthetic')).status).toBe(200);
  expect((await request('user-a', '/tts/settings/key', 'DELETE')).status).toBe(200);
  const aSelection = await (await request('user-a', '/tts/settings/selection')).json();
  const bSelection = await (await request('user-b', '/tts/settings/selection')).json();
  expect(aSelection).toMatchObject({ hasApiKey: false, provider: 'openai' });
  expect(bSelection).toMatchObject({ hasApiKey: true, provider: 'openai' });
  expect(aSelection).not.toHaveProperty('revocationGeneration');
  expect(bSelection).not.toHaveProperty('revocationGeneration');
  expect((await request('invalid', '/tts/settings/selection')).status).toBe(401);
  expect((await saveTts('user-a', 'a-tts-synthetic')).status).toBe(200);
  expect((await chat('user-a')).status).toBe(200);
  expect((await chat('user-b')).status).toBe(400);
  expect((await saveLlm('user-a', 'a-google-synthetic', 'google')).status).toBe(200);
  expect((await saveLlm('user-b', 'b-llm-synthetic')).status).toBe(200);
  expect((await audio('user-a')).status).toBe(200);
  expect((await audio('user-b')).status).toBe(200);
  expect(llmStream.mock.calls[0][0]).toMatchObject({ apiKey: 'a-llm-synthetic' });
  expect(ttsGenerate.mock.calls[0][0]).toMatchObject({ apiKey: 'a-tts-synthetic' });
  expect(ttsGenerate.mock.calls[1][0]).toMatchObject({ apiKey: 'b-tts-synthetic' });

  expect((await request('user-a', '/tts/settings/key', 'DELETE')).status).toBe(200);
  expect((await audio('user-a')).status).toBe(400);
  expect((await chat('user-a')).status).toBe(200);
  expect((await audio('user-b')).status).toBe(200);
  expect((await saveTts('user-a', 'a-tts-synthetic')).status).toBe(200);

  const aOpenAiCipher = llmRows.get('user-a:openai')?.encrypted_api_key;
  expect((await request('user-a', '/credentials/llm/openai', 'DELETE')).status).toBe(200);
  expect((await chat('user-a')).status).toBe(400);
  expect((await chat('user-b')).status).toBe(200);
  expect((await audio('user-a')).status).toBe(200);
  const aStatus = await (await request('user-a', '/credentials/llm')).json();
  const bStatus = await (await request('user-b', '/credentials/llm')).json();
  expect(aStatus).toEqual({
    configuredProviders: ['google'],
    revocationGenerations: { google: null, openai: 1, anthropic: null, openrouter: null },
  });
  expect(bStatus).toEqual({
    configuredProviders: ['openai'],
    revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
  });
  expect((await saveLlm('user-a', 'a-google-new', 'google')).status).toBe(200);
  expect((await request('user-b', '/tts/settings/key', 'DELETE')).status).toBe(200);
  expect((await audio('user-b')).status).toBe(400);
  expect((await audio('user-a')).status).toBe(200);
  expect(ttsGenerate.mock.calls.at(-1)?.[0]).toMatchObject({ apiKey: 'a-tts-synthetic' });

  const aGoogleCipher = llmRows.get('user-a:google')?.encrypted_api_key;
  const bOpenAiCipher = llmRows.get('user-b:openai')?.encrypted_api_key;
  const aTtsCipher = ttsRows.get('user-a')?.encrypted_api_key as Uint8Array | undefined;
  expect(aOpenAiCipher).toBeInstanceOf(Uint8Array);
  expect(aGoogleCipher).toBeInstanceOf(Uint8Array);
  expect(bOpenAiCipher).toBeInstanceOf(Uint8Array);
  expect(aTtsCipher).toBeInstanceOf(Uint8Array);
  expect(aOpenAiCipher!.byteLength).toBeGreaterThanOrEqual(29);
  expect(aGoogleCipher!.byteLength).toBeGreaterThanOrEqual(29);
  expect(bOpenAiCipher!.byteLength).toBeGreaterThanOrEqual(29);
  expect(aTtsCipher!.byteLength).toBeGreaterThanOrEqual(29);
  expect(containsBytes(aOpenAiCipher!, encoder.encode('a-llm-synthetic'))).toBe(false);
  expect(containsBytes(aGoogleCipher!, encoder.encode('a-google-new'))).toBe(false);
  expect(containsBytes(bOpenAiCipher!, encoder.encode('b-llm-synthetic'))).toBe(false);
  expect(containsBytes(aTtsCipher!, encoder.encode('a-tts-synthetic'))).toBe(false);

  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const llmCallsBefore = llmStream.mock.calls.length;
    const ttsCallsBefore = ttsGenerate.mock.calls.length;

    // Cross-user copy: only userId differs (both llm/openai).
    llmRows.set('user-b:openai', { encrypted_api_key: aOpenAiCipher });
    expect((await chat('user-b')).status).toBe(503);
    expect(llmStream.mock.calls.length).toBe(llmCallsBefore);

    // Cross-purpose copy (tts -> llm): only purpose differs (both user-a/openai).
    llmRows.set('user-a:openai', {
      ...llmRows.get('user-a:openai'),
      encrypted_api_key: aTtsCipher,
    });
    expect((await chat('user-a')).status).toBe(503);
    expect(llmStream.mock.calls.length).toBe(llmCallsBefore);

    // Cross-purpose copy (llm -> tts): only purpose differs (both user-a/openai).
    ttsRows.set('user-a', {
      ...ttsRows.get('user-a'),
      encrypted_api_key: aOpenAiCipher,
    });
    expect((await audio('user-a')).status).toBe(503);
    expect(ttsGenerate.mock.calls.length).toBe(ttsCallsBefore);

    expect(errorSpy).toHaveBeenCalledTimes(3);
    const serializedLogs = JSON.stringify(errorSpy.mock.calls);
    for (const secret of [
      'a-llm-synthetic',
      'b-llm-synthetic',
      'a-tts-synthetic',
      'a-google-new',
      SYNTHETIC_MASTER_KEY,
    ]) {
      expect(serializedLogs).not.toContain(secret);
    }
  } finally {
    errorSpy.mockRestore();
  }
});

test('pins the same synthetic identity for STS and each production scan', async () => {
  const credentials = { accessKeyId: 'synthetic-access', secretAccessKey: 'synthetic-secret' };
  const identities: unknown[] = [];
  const sts = vi.spyOn(STSClient.prototype, 'send').mockImplementation(async function (
    // eslint-disable-next-line no-unused-vars
    this: STSClient,
  ) {
    identities.push(await this.config.credentials());
    return { Account: '123456789012', $metadata: {} } as any;
  });
  const scan = vi
    .spyOn(DynamoDBDocumentClient.prototype, 'send')
    // eslint-disable-next-line no-unused-vars
    .mockImplementation(async function (this: DynamoDBDocumentClient) {
      identities.push(await this.config.credentials());
      return { Items: [], ScannedCount: 0, $metadata: {} } as any;
    });
  try {
    await cleanupLegacyApiKeys(
      {
        region: 'us-east-1',
        profilesTable: 'vela-profiles',
        ttsTable: 'vela-tts-settings',
        expectedAccount: '123456789012',
        apply: false,
      },
      { credentials, logger: () => {} },
    );
    expect(identities).toHaveLength(3);
    expect(identities[0]).toEqual(expect.objectContaining(credentials));
    expect(identities[1]).toEqual(identities[0]);
    expect(identities[2]).toEqual(identities[0]);
  } finally {
    sts.mockRestore();
    scan.mockRestore();
  }
});

test('nested STS role assumption ignores configured endpoint overrides before identity resolution', async () => {
  process.env.AWS_ENDPOINT_URL_STS = 'https://synthetic.invalid';
  process.env.AWS_ENDPOINT_URL = 'https://generic.synthetic.invalid';
  process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS = 'false';
  process.env.AWS_REGION = 'us-east-1';
  process.env.AWS_PROFILE = '';
  const credentials = { accessKeyId: 'synthetic-access', secretAccessKey: 'synthetic-secret' };
  const offlineStop = new Error('offline request intercepted');
  let nestedHost = '';
  const sts = vi.spyOn(STSClient.prototype, 'send').mockImplementation(async () => {
    return { Account: '123456789012', $metadata: {} } as any;
  });
  const scan = vi.spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(
    async () =>
      ({
        Items: [],
        ScannedCount: 0,
        $metadata: {},
      }) as any,
  );
  try {
    await cleanupLegacyApiKeys(
      {
        region: 'us-east-1',
        profilesTable: 'vela-profiles',
        ttsTable: 'vela-tts-settings',
        expectedAccount: '123456789012',
        apply: false,
      },
      {
        credentials: async () => {
          const nested = fromTemporaryCredentials({
            masterCredentials: credentials,
            params: {
              RoleArn: 'arn:aws:iam::123456789012:role/synthetic',
              RoleSessionName: 'synthetic-session',
            },
            clientConfig: {
              region: 'us-east-1',
              maxAttempts: 1,
              requestHandler: {
                handle: async (request: any) => {
                  nestedHost = request.hostname;
                  throw offlineStop;
                },
                destroy: () => {},
              },
            },
          });
          try {
            await nested();
          } catch (error) {
            if (error !== offlineStop) throw error;
          }
          return credentials;
        },
        logger: () => {},
      },
    );
    expect(nestedHost).toBe('sts.us-east-1.amazonaws.com');
    expect(scan).toHaveBeenCalledTimes(2);
  } finally {
    sts.mockRestore();
    scan.mockRestore();
    delete process.env.AWS_ENDPOINT_URL_STS;
    delete process.env.AWS_ENDPOINT_URL;
    delete process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS;
    delete process.env.AWS_REGION;
    delete process.env.AWS_PROFILE;
  }
});
