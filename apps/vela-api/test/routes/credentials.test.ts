import { describe, test, expect, beforeEach, vi } from 'bun:test';
import { Hono } from 'hono';

class MockCredentialValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialValidationError';
  }
}

const mockLlmCredentials = {
  get: vi.fn(),
  listMetadata: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
};

const mockEncryptApiKey = vi.fn();
const mockDecryptApiKey = vi.fn();
const mockResolveLlmApiKey = vi.fn();

const mockAuthConfig = {
  userId: 'user-a',
  userEmail: 'a@example.com',
};

vi.mock('../../src/dynamodb', () => ({
  llmCredentials: mockLlmCredentials,
}));

vi.mock('../../src/credentials', () => ({
  encryptApiKey: mockEncryptApiKey,
  decryptApiKey: mockDecryptApiKey,
  resolveLlmApiKey: mockResolveLlmApiKey,
  CredentialValidationError: MockCredentialValidationError,
}));

vi.mock('../../src/middleware/auth', () => ({
  requireAuth: async (c: any, next: any) => {
    if (!c.req.header('Authorization')) {
      return c.json({ error: 'Unauthorized: Missing or invalid Authorization header' }, 401);
    }
    c.set('userId', mockAuthConfig.userId);
    c.set('userEmail', mockAuthConfig.userEmail);
    await next();
  },
  AuthContext: {},
}));

const { credentials } = await import('../../src/routes/credentials');

const encoder = new TextEncoder();

function ciphertextFor(value: string): Uint8Array {
  return encoder.encode(`ciphertext:${value}`);
}

function plaintextFromCiphertext(value: Uint8Array): string {
  return new TextDecoder().decode(value).replace(/^ciphertext:/, '');
}

type StoredCredential = {
  encrypted_api_key?: Uint8Array;
  revocation_generation?: number;
  created_at: number;
  updated_at: number;
};

function key(userId: string, provider: string) {
  return `${userId}:${provider}`;
}

function installStatefulCredentialStore(store: Map<string, StoredCredential>) {
  mockLlmCredentials.listMetadata.mockImplementation(async (userId: string) =>
    [...store.entries()]
      .filter(([entryKey]) => entryKey.startsWith(`${userId}:`))
      .map(([entryKey, item]) => ({
        provider: entryKey.slice(`${userId}:`.length),
        generation: item.revocation_generation ?? null,
        configured: !!item.encrypted_api_key,
      })),
  );
  mockLlmCredentials.get.mockImplementation(async (userId: string, provider: string) => {
    const item = store.get(key(userId, provider));
    return item ? { user_id: userId, provider, ...item } : undefined;
  });
  mockLlmCredentials.put.mockImplementation(
    async (credential: {
      user_id: string;
      provider: string;
      encrypted_api_key: Uint8Array;
      expectedGeneration: number | null;
    }) => {
      const entryKey = key(credential.user_id, credential.provider);
      const existing = store.get(entryKey);
      if ((existing?.revocation_generation ?? null) !== credential.expectedGeneration) {
        throw Object.assign(new Error('stale'), { name: 'CredentialConflictError' });
      }
      const now = Date.now();
      store.set(entryKey, {
        encrypted_api_key: credential.encrypted_api_key,
        created_at: existing?.created_at ?? now,
        updated_at: now,
        ...(existing?.revocation_generation !== undefined
          ? { revocation_generation: existing.revocation_generation }
          : {}),
      });
    },
  );
  mockLlmCredentials.delete.mockImplementation(async (userId: string, provider: string) => {
    const entryKey = key(userId, provider);
    const existing = store.get(entryKey);
    store.set(entryKey, {
      revocation_generation: (existing?.revocation_generation ?? 0) + 1,
      created_at: existing?.created_at ?? 0,
      updated_at: existing?.updated_at ?? 0,
    });
  });
}

function createTestApp() {
  const app = new Hono();
  app.route('/api/credentials', credentials);
  return app;
}

type AuthedRequestInit = {
  headers?: Record<string, string>;
  method?: string;
  body?: string;
};

function authed(path: string, init: AuthedRequestInit = {}) {
  return {
    ...init,
    headers: {
      Authorization: 'Bearer synthetic-token',
      ...(init.headers || {}),
    },
  };
}

describe('LLM credential routes', () => {
  let store: Map<string, StoredCredential>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockLlmCredentials.get.mockReset();
    mockLlmCredentials.listMetadata.mockReset();
    mockLlmCredentials.put.mockReset();
    mockLlmCredentials.delete.mockReset();
    mockEncryptApiKey.mockReset();
    mockDecryptApiKey.mockReset();
    mockResolveLlmApiKey.mockReset();
    mockAuthConfig.userId = 'user-a';
    mockAuthConfig.userEmail = 'a@example.com';
    store = new Map();
    installStatefulCredentialStore(store);
    mockEncryptApiKey.mockImplementation(async (_context: unknown, apiKey: string) => {
      const trimmed = apiKey.trim();
      const byteLength = encoder.encode(trimmed).length;
      if (byteLength < 1 || byteLength > 4096) {
        throw new MockCredentialValidationError('API key must be between 1 and 4,096 bytes');
      }
      return ciphertextFor(trimmed);
    });
  });

  async function putCredential(path: string, body: unknown, userId = 'user-a', fenced = true) {
    mockAuthConfig.userId = userId;
    const app = createTestApp();
    return app.request(
      path,
      authed(path, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          fenced && body && typeof body === 'object' ? { expectedGeneration: null, ...body } : body,
        ),
      }),
    );
  }

  test('rejects an old unfenced key save before encryption', async () => {
    const res = await putCredential(
      '/api/credentials/llm/openai',
      { apiKey: 'synthetic-key' },
      'user-a',
      false,
    );

    expect(res.status).toBe(400);
    expect(mockEncryptApiKey).not.toHaveBeenCalled();
    expect(mockLlmCredentials.put).not.toHaveBeenCalled();
  });

  test.each([
    -1,
    0,
    1,
    0.5,
    Number.MAX_SAFE_INTEGER + 1,
    '01',
    '1.0',
    '1e0',
    '9007199254740992',
    '',
    {},
    true,
  ])('rejects malformed expectedGeneration %p before encryption', async (expectedGeneration) => {
    const res = await putCredential('/api/credentials/llm/openai', {
      apiKey: 'synthetic-key',
      expectedGeneration,
    });

    expect(res.status).toBe(400);
    expect(mockEncryptApiKey).not.toHaveBeenCalled();
    expect(mockLlmCredentials.put).not.toHaveBeenCalled();
  });

  test.each(['1.00000000000000001', '1e0'])(
    'rejects raw numeric generation %s before KMS and storage',
    async (numericToken) => {
      store.set(key('user-a', 'openai'), {
        revocation_generation: 1,
        created_at: 0,
        updated_at: 0,
      });
      const app = createTestApp();
      const res = await app.request(
        '/api/credentials/llm/openai',
        authed('', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: `{"apiKey":"synthetic-key","expectedGeneration":${numericToken}}`,
        }),
      );
      expect(res.status).toBe(400);
      expect(mockEncryptApiKey).not.toHaveBeenCalled();
      expect(mockLlmCredentials.put).not.toHaveBeenCalled();
    },
  );

  test('accepts canonical string generation and passes the exact integer to storage', async () => {
    store.set(key('user-a', 'openai'), { revocation_generation: 1, created_at: 0, updated_at: 0 });
    const res = await putCredential('/api/credentials/llm/openai', {
      apiKey: 'synthetic-key',
      expectedGeneration: '1',
    });
    expect(res.status).toBe(200);
    expect(mockLlmCredentials.put).toHaveBeenCalledWith(
      expect.objectContaining({ expectedGeneration: 1 }),
    );
  });

  test.each(['0', '9007199254740991'])('accepts boundary generation string %s', async (value) => {
    store.set(key('user-a', 'openai'), {
      revocation_generation: Number(value),
      created_at: 0,
      updated_at: 0,
    });
    const res = await putCredential('/api/credentials/llm/openai', {
      apiKey: 'synthetic-key',
      expectedGeneration: value,
    });
    expect(res.status).toBe(200);
    expect(mockLlmCredentials.put).toHaveBeenCalledWith(
      expect.objectContaining({ expectedGeneration: Number(value) }),
    );
  });

  test('LLM metadata exposes all absent generations with private no-store caching', async () => {
    const app = createTestApp();
    const res = await app.request('/api/credentials/llm', authed('/api/credentials/llm'));

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.json()).toEqual({
      configuredProviders: [],
      revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
    });
    expect(mockDecryptApiKey).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    'delayed LLM encryption cannot restore a removed key (configured=%s)',
    async (configured) => {
      let releaseEncryption!: () => void;
      let encryptionStarted!: () => void;
      const started = new Promise<void>((resolve) => (encryptionStarted = resolve));
      const released = new Promise<void>((resolve) => (releaseEncryption = resolve));
      if (configured) {
        store.set(key('user-a', 'openai'), {
          encrypted_api_key: ciphertextFor('old-key'),
          created_at: 1,
          updated_at: 1,
        });
      }

      mockEncryptApiKey.mockImplementationOnce(async () => {
        encryptionStarted();
        await released;
        return ciphertextFor('synthetic-key');
      });
      const pending = putCredential('/api/credentials/llm/openai', {
        apiKey: 'synthetic-key',
        expectedGeneration: null,
      });
      await started;
      const app = createTestApp();
      const removal = await app.request(
        '/api/credentials/llm/openai',
        authed('/api/credentials/llm/openai', { method: 'DELETE' }),
      );
      expect(removal.status).toBe(200);
      releaseEncryption();
      const save = await pending;

      expect(store.get(key('user-a', 'openai'))?.encrypted_api_key).toBeUndefined();
      expect(store.get(key('user-a', 'openai'))?.revocation_generation).toBe(1);
      expect(save.status).toBe(409);
      expect(await save.json()).toEqual({ error: 'Credential changed. Refresh and try again.' });
    },
  );

  test.each([false, true])(
    'an old LLM request submitted after removal conflicts (configured=%s)',
    async (configured) => {
      if (configured) {
        store.set(key('user-a', 'openai'), {
          encrypted_api_key: ciphertextFor('old-key'),
          created_at: 1,
          updated_at: 1,
        });
      }
      const captured = { apiKey: 'synthetic-key', expectedGeneration: null };
      const app = createTestApp();
      expect(
        (
          await app.request(
            '/api/credentials/llm/openai',
            authed('/api/credentials/llm/openai', { method: 'DELETE' }),
          )
        ).status,
      ).toBe(200);
      const save = await putCredential('/api/credentials/llm/openai', captured);
      expect(save.status).toBe(409);
      expect(await save.json()).toEqual({ error: 'Credential changed. Refresh and try again.' });
      expect(store.get(key('user-a', 'openai'))?.encrypted_api_key).toBeUndefined();
    },
  );

  test('LLM same-generation saves commit in arrival order and a later removal erases the winner', async () => {
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstReady = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    mockEncryptApiKey.mockImplementationOnce(async () => {
      firstStarted();
      await firstGate;
      return ciphertextFor('first');
    });
    const first = putCredential('/api/credentials/llm/openai', {
      apiKey: 'first',
      expectedGeneration: null,
    });
    await firstReady;
    const second = await putCredential('/api/credentials/llm/openai', {
      apiKey: 'second',
      expectedGeneration: null,
    });
    expect(second.status).toBe(200);
    releaseFirst();
    expect((await first).status).toBe(200);
    expect(plaintextFromCiphertext(store.get(key('user-a', 'openai'))!.encrypted_api_key!)).toBe(
      'first',
    );
    const app = createTestApp();
    expect(
      (
        await app.request(
          '/api/credentials/llm/openai',
          authed('/api/credentials/llm/openai', { method: 'DELETE' }),
        )
      ).status,
    ).toBe(200);
    expect(store.get(key('user-a', 'openai'))?.encrypted_api_key).toBeUndefined();
  });

  test('a committed LLM save with a lost acknowledgement stays unknown after removal', async () => {
    let committed!: () => void;
    let release!: () => void;
    const committedGate = new Promise<void>((resolve) => {
      committed = resolve;
    });
    const acknowledgement = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockLlmCredentials.put.mockImplementationOnce(
      async (row: { encrypted_api_key: Uint8Array }) => {
        store.set(key('user-a', 'openai'), {
          encrypted_api_key: row.encrypted_api_key,
          created_at: 1,
          updated_at: 1,
        });
        committed();
        await acknowledgement;
        throw new Error('synthetic lost acknowledgement');
      },
    );
    const save = putCredential('/api/credentials/llm/openai', {
      apiKey: 'synthetic-key',
      expectedGeneration: null,
    });
    await committedGate;
    const app = createTestApp();
    expect(
      (
        await app.request(
          '/api/credentials/llm/openai',
          authed('/api/credentials/llm/openai', { method: 'DELETE' }),
        )
      ).status,
    ).toBe(200);
    release();
    const response = await save;
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'Credential service unavailable',
      mutationOutcome: 'unknown',
    });
    expect(store.get(key('user-a', 'openai'))?.encrypted_api_key).toBeUndefined();
  });

  test('a lost LLM delete acknowledgement remains unknown and explicit retry increments again', async () => {
    const remove = mockLlmCredentials.delete.getMockImplementation();
    mockLlmCredentials.delete.mockImplementationOnce(async (userId: string, provider: string) => {
      await remove!(userId, provider);
      throw new Error('synthetic lost acknowledgement');
    });
    const app = createTestApp();
    const request = () =>
      app.request(
        '/api/credentials/llm/openai',
        authed('/api/credentials/llm/openai', { method: 'DELETE' }),
      );
    const first = await request();
    expect(first.status).toBe(503);
    expect(await first.json()).toEqual({
      error: 'Credential service unavailable',
      mutationOutcome: 'unknown',
    });
    expect(store.get(key('user-a', 'openai'))?.revocation_generation).toBe(1);
    expect((await request()).status).toBe(200);
    expect(store.get(key('user-a', 'openai'))?.revocation_generation).toBe(2);
  });

  test('metadata includes a tombstone generation without treating it as configured', async () => {
    store.set(key('user-a', 'google'), { revocation_generation: 3, created_at: 0, updated_at: 0 });
    store.set(key('user-a', 'openai'), {
      encrypted_api_key: ciphertextFor('synthetic-secret'),
      created_at: 0,
      updated_at: 0,
    });
    const app = createTestApp();
    const res = await app.request('/api/credentials/llm', authed('/api/credentials/llm'));
    const body = await res.text();
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(JSON.parse(body)).toEqual({
      configuredProviders: ['openai'],
      revocationGenerations: { google: 3, openai: null, anthropic: null, openrouter: null },
    });
    expect(body).not.toContain('synthetic-secret');
    expect(body).not.toContain('ciphertext');
    expect(mockDecryptApiKey).not.toHaveBeenCalled();
  });

  test('GET /llm returns metadata-only configured providers in canonical order', async () => {
    mockLlmCredentials.listMetadata.mockResolvedValueOnce([
      { provider: 'openrouter', generation: 2, configured: true },
      { provider: 'openai', generation: null, configured: true },
      { provider: 'google', generation: null, configured: true },
    ]);

    const app = createTestApp();
    const res = await app.request('/api/credentials/llm', authed('/api/credentials/llm'));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      configuredProviders: ['google', 'openai', 'openrouter'],
      revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: 2 },
    });
    expect(mockLlmCredentials.listMetadata).toHaveBeenCalledWith('user-a');
    expect(mockEncryptApiKey).not.toHaveBeenCalled();
    expect(mockDecryptApiKey).not.toHaveBeenCalled();
  });

  test('PUT /llm/:provider encrypts first and stores only ciphertext for the authenticated subject', async () => {
    const res = await putCredential('/api/credentials/llm/openai', {
      apiKey: '  openai-secret  ',
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ provider: 'openai', configured: true });
    expect(mockEncryptApiKey).toHaveBeenCalledWith(
      { userId: 'user-a', purpose: 'llm', provider: 'openai' },
      '  openai-secret  ',
    );
    expect(mockLlmCredentials.put).toHaveBeenCalledWith({
      user_id: 'user-a',
      provider: 'openai',
      encrypted_api_key: ciphertextFor('openai-secret'),
      expectedGeneration: null,
    });
    const stored = store.get(key('user-a', 'openai'));
    expect(stored).toBeDefined();
    expect(plaintextFromCiphertext(stored?.encrypted_api_key ?? new Uint8Array())).toBe(
      'openai-secret',
    );
  });

  test('PUT ignores any caller-supplied identity and uses only authenticated userId', async () => {
    mockAuthConfig.userId = 'user-b';
    const res = await putCredential(
      '/api/credentials/llm/google',
      { apiKey: 'google-secret', userId: 'user-a', user_id: 'user-a' },
      'user-b',
    );

    expect(res.status).toBe(200);
    expect(mockEncryptApiKey).toHaveBeenCalledWith(
      { userId: 'user-b', purpose: 'llm', provider: 'google' },
      'google-secret',
    );
    expect(store.has(key('user-a', 'google'))).toBe(false);
    expect(store.has(key('user-b', 'google'))).toBe(true);
  });

  test('rejects unsupported providers with a fixed safe error before encryption', async () => {
    const res = await putCredential('/api/credentials/llm/not-a-provider', {
      apiKey: 'secret-that-must-not-be-echoed',
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Unsupported LLM provider' });
    expect(mockEncryptApiKey).not.toHaveBeenCalled();
    expect(mockLlmCredentials.put).not.toHaveBeenCalled();
  });

  test.each([['   '], ['a'.repeat(4097)]])(
    'rejects invalid API keys with a fixed safe error and no ciphertext write',
    async (apiKey) => {
      const res = await putCredential('/api/credentials/llm/openai', { apiKey });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid API key' });
      expect(mockLlmCredentials.put).not.toHaveBeenCalled();
    },
  );

  test('rejects malformed JSON and non-string API keys without echoing input', async () => {
    const app = createTestApp();
    const malformed = await app.request(
      '/api/credentials/llm/openai',
      authed('/api/credentials/llm/openai', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: '{"apiKey":"broken"',
      }),
    );
    expect(malformed.status).toBe(400);

    const wrongType = await putCredential('/api/credentials/llm/openai', { apiKey: 42 });
    expect(wrongType.status).toBe(400);
    expect(await wrongType.json()).toEqual({ error: 'Invalid API key' });
    expect(JSON.stringify(await malformed.clone().json())).not.toContain('broken');
  });

  test('a failed Encrypt leaves the old credential intact and returns sanitized 503', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const oldCiphertext = ciphertextFor('old-secret');
    store.set(key('user-a', 'openai'), {
      encrypted_api_key: oldCiphertext,
      created_at: 1,
      updated_at: 1,
    });
    const SECRET_MARKER = 'sk-encrypt-failure-secret-XYZ';
    const kmsError = new Error(`KMS rejected plaintext ${SECRET_MARKER}`);
    kmsError.name = `HostileKmsError:${SECRET_MARKER}`;
    mockEncryptApiKey.mockRejectedValueOnce(kmsError);

    const res = await putCredential('/api/credentials/llm/openai', { apiKey: 'new-secret' });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'Credential service unavailable',
      mutationOutcome: 'not_started',
    });
    expect(store.get(key('user-a', 'openai'))?.encrypted_api_key).toBe(oldCiphertext);
    expect(mockLlmCredentials.put).not.toHaveBeenCalled();
    const serializedLogs = errorSpy.mock.calls
      .flat()
      .map((entry) => (typeof entry === 'string' ? entry : JSON.stringify(entry)))
      .join('\n');
    expect(serializedLogs).not.toContain(SECRET_MARKER);
    errorSpy.mockRestore();
  });

  test('storage failure during PUT returns 503 and does not expose SDK details', async () => {
    mockLlmCredentials.put.mockImplementationOnce(async (row: any) => {
      store.set(key(row.user_id, row.provider), {
        encrypted_api_key: row.encrypted_api_key,
        created_at: 1,
        updated_at: 1,
      });
      throw new Error('DynamoDB secret-bearing details');
    });

    const res = await putCredential('/api/credentials/llm/openai', { apiKey: 'new-secret' });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'Credential service unavailable',
      mutationOutcome: 'unknown',
    });
    expect(store.has(key('user-a', 'openai'))).toBe(true);
  });

  test('storage failure during GET returns 503', async () => {
    mockLlmCredentials.listMetadata.mockRejectedValueOnce(new Error('store unavailable'));

    const app = createTestApp();
    const res = await app.request('/api/credentials/llm', authed('/api/credentials/llm'));

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Credential service unavailable' });
    expect(mockDecryptApiKey).not.toHaveBeenCalled();
  });

  test('DELETE is idempotent for an absent credential and never decrypts', async () => {
    const app = createTestApp();
    const res = await app.request(
      '/api/credentials/llm/openai',
      authed('/api/credentials/llm/openai', { method: 'DELETE' }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ provider: 'openai', configured: false });
    expect(mockLlmCredentials.delete).toHaveBeenCalledWith('user-a', 'openai');
    expect(mockEncryptApiKey).not.toHaveBeenCalled();
    expect(mockDecryptApiKey).not.toHaveBeenCalled();
  });

  test('storage failure during DELETE returns 503', async () => {
    mockLlmCredentials.delete.mockRejectedValueOnce(new Error('store unavailable'));

    const app = createTestApp();
    const res = await app.request(
      '/api/credentials/llm/openai',
      authed('/api/credentials/llm/openai', { method: 'DELETE' }),
    );

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'Credential service unavailable',
      mutationOutcome: 'unknown',
    });
  });

  test("two subjects cannot list, replace, or remove each other's credentials", async () => {
    const first = await putCredential(
      '/api/credentials/llm/openai',
      { apiKey: 'secret-a' },
      'user-a',
    );
    expect(first.status).toBe(200);
    const ciphertextA = store.get(key('user-a', 'openai'))?.encrypted_api_key;
    expect(ciphertextA).toBeDefined();

    mockAuthConfig.userId = 'user-b';
    let app = createTestApp();
    const bInitialList = await app.request('/api/credentials/llm', authed('/api/credentials/llm'));
    expect(await bInitialList.json()).toMatchObject({ configuredProviders: [] });

    const bReplacement = await putCredential(
      '/api/credentials/llm/openai',
      { apiKey: 'secret-b' },
      'user-b',
    );
    expect(bReplacement.status).toBe(200);
    expect(plaintextFromCiphertext(store.get(key('user-a', 'openai'))!.encrypted_api_key!)).toBe(
      'secret-a',
    );
    expect(plaintextFromCiphertext(store.get(key('user-b', 'openai'))!.encrypted_api_key!)).toBe(
      'secret-b',
    );

    mockAuthConfig.userId = 'user-b';
    app = createTestApp();
    const bDelete = await app.request(
      '/api/credentials/llm/openai',
      authed('/api/credentials/llm/openai', { method: 'DELETE' }),
    );
    expect(bDelete.status).toBe(200);
    expect(store.get(key('user-b', 'openai'))?.encrypted_api_key).toBeUndefined();
    expect(store.has(key('user-a', 'openai'))).toBe(true);

    mockAuthConfig.userId = 'user-a';
    app = createTestApp();
    const aList = await app.request('/api/credentials/llm', authed('/api/credentials/llm'));
    expect(await aList.json()).toMatchObject({ configuredProviders: ['openai'] });
  });

  test('signed-out GET, PUT, and DELETE are denied before storage or encryption', async () => {
    const app = createTestApp();
    const getRes = await app.request('/api/credentials/llm');
    const putRes = await app.request('/api/credentials/llm/openai', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'secret' }),
    });
    const deleteRes = await app.request('/api/credentials/llm/openai', { method: 'DELETE' });

    expect(getRes.status).toBe(401);
    expect(putRes.status).toBe(401);
    expect(deleteRes.status).toBe(401);
    expect(mockLlmCredentials.listMetadata).not.toHaveBeenCalled();
    expect(mockLlmCredentials.put).not.toHaveBeenCalled();
    expect(mockLlmCredentials.delete).not.toHaveBeenCalled();
    expect(mockEncryptApiKey).not.toHaveBeenCalled();
  });
});
