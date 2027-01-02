import { describe, test, expect, beforeEach, afterAll, vi } from 'bun:test';
import { createHash } from 'crypto';
import { Hono } from 'hono';
import type { Env } from '../../src/types';
import { isRevocationGeneration } from '@vela/common/contracts/llm';
import * as ttsFactory from '../../src/tts/factory';

class MockCredentialValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialValidationError';
  }
}

const mockTtsGet = vi.fn();
const mockTtsGetRevocationGeneration = vi.fn();
const mockTtsSettingsDB = {
  get: mockTtsGet,
  getSettings: vi.fn((userId: string) => mockTtsGet(userId)),
  getRevocationGeneration: mockTtsGetRevocationGeneration,
  put: vi.fn(),
  putRetainingKey: vi.fn(),
  deleteKey: vi.fn(),
};

const mockEncryptApiKey = vi.fn();
const mockDecryptApiKey = vi.fn();

const mockS3Client = {
  send: vi.fn(),
};

const mockGetSignedUrl = vi.fn();

const mockTTSProvider = {
  name: 'elevenlabs',
  generate: vi.fn(),
};

vi.mock('../../src/dynamodb', () => ({
  ttsSettings: mockTtsSettingsDB,
  // Mirrors storedRevocationGeneration for the plain-object rows these tests
  // feed the route; the DynamoDB-wrapped-number branch is covered by
  // dynamodb.test.ts against the real module.
  storedRevocationGeneration: (item: Record<string, unknown> | undefined) => {
    if (!item || !Object.hasOwn(item, 'revocation_generation')) return null;
    const value = item.revocation_generation;
    if (typeof value === 'number' && isRevocationGeneration(value)) return value;
    throw new Error('Invalid credential generation');
  },
}));

vi.mock('../../src/credentials', () => ({
  encryptApiKey: mockEncryptApiKey,
  decryptApiKey: mockDecryptApiKey,
  CredentialValidationError: MockCredentialValidationError,
}));

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: vi.fn().mockImplementation(() => mockS3Client),
  PutObjectCommand: vi.fn().mockImplementation((params) => ({ ...params, _type: 'PutObject' })),
  GetObjectCommand: vi.fn().mockImplementation((params) => ({ ...params, _type: 'GetObject' })),
  HeadObjectCommand: vi.fn().mockImplementation((params) => ({ ...params, _type: 'HeadObject' })),
}));

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: mockGetSignedUrl,
}));

// spyOn instead of vi.mock: module mocks are process-global in bun and leak
// into test/tts/factory.test.ts, which needs the real implementation.
const mockCreateTTSProvider = vi
  .spyOn(ttsFactory, 'createTTSProvider')
  .mockReturnValue(mockTTSProvider as any);
afterAll(() => mockCreateTTSProvider.mockRestore());

const mockAuthConfig = {
  userId: 'test-user-id',
  userEmail: 'test@example.com',
};

vi.mock('../../src/middleware/auth', () => ({
  requireAuth: async (_c: any, next: any) => {
    _c.set('userId', mockAuthConfig.userId);
    _c.set('userEmail', mockAuthConfig.userEmail);
    await next();
  },
  AuthContext: {},
}));

// Import AFTER mocks
const { default: createTTSRoute } = await import('../../src/routes/tts');

const TEST_ENV: Env = {
  TTS_AUDIO_BUCKET_NAME: 'test-bucket',
  AWS_REGION: 'us-east-1',
};

function createTestApp(env: Env = TEST_ENV) {
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    c.env = c.env || {};
    Object.assign(c.env, env);
    await next();
  });
  const ttsRoute = createTTSRoute(env);
  app.route('/', ttsRoute);
  return app;
}

// Mirrors generateCacheKey in src/routes/tts.ts so route tests can prove the
// resolved effective selection is what the S3 cache identity uses.
function expectedCacheKey(provider: string, voiceId: string, model: string): string {
  const settingsHash = createHash('sha256')
    .update(`${provider}:${voiceId}:${model}`)
    .digest('hex')
    .substring(0, 16);
  return `tts/${mockAuthConfig.userId}/vocab-1/${settingsHash}`;
}

function ciphertextFor(apiKey: string): Uint8Array {
  return new TextEncoder().encode(`ciphertext:${apiKey}`);
}

function plaintextFromCiphertext(ciphertext: Uint8Array): string {
  return new TextDecoder().decode(ciphertext).replace(/^ciphertext:/, '');
}

// Mirrors the conditional settings-only write the DynamoDB helper performs,
// including the revocation-generation fence, so interleaving tests can prove
// a blank-key save does not overwrite a newer row.
function installConditionalRetention(state: { current: Record<string, any> }) {
  mockTtsSettingsDB.putRetainingKey.mockImplementation(
    async (settings: {
      provider: string;
      voice_id: string | null;
      model: string | null;
      expectedGeneration: number | null;
    }) => {
      const current = state.current;
      if (
        current.provider !== settings.provider ||
        !current.encrypted_api_key ||
        (current.revocation_generation ?? null) !== settings.expectedGeneration
      ) {
        return 'stale';
      }
      state.current = {
        ...current,
        provider: settings.provider,
        voice_id: settings.voice_id,
        model: settings.model,
      };
      return 'retained';
    },
  );
}

function installFenceTtsStore(initial?: Record<string, unknown>) {
  const state: { current: Record<string, unknown> | undefined } = {
    current: initial ? { ...initial } : undefined,
  };
  mockTtsSettingsDB.get.mockImplementation(async () => state.current);
  mockTtsSettingsDB.put.mockImplementation(async (settings: Record<string, unknown>) => {
    if ((state.current?.revocation_generation ?? null) !== settings.expectedGeneration) {
      throw Object.assign(new Error('stale'), { name: 'CredentialConflictError' });
    }
    const row = { ...settings };
    delete row.expectedGeneration;
    state.current = { ...state.current, ...row };
    delete state.current.api_key;
  });
  mockTtsSettingsDB.deleteKey.mockImplementation(async () => {
    const row: Record<string, unknown> = { ...state.current, user_id: 'test-user-id' };
    row.revocation_generation =
      (typeof row.revocation_generation === 'number' ? row.revocation_generation : 0) + 1;
    delete row.encrypted_api_key;
    delete row.api_key;
    state.current = row;
  });
  // Same conditional write the helper performs: provider, ciphertext, and
  // the revocation fence must all still match the caller's snapshot.
  mockTtsSettingsDB.putRetainingKey.mockImplementation(
    async (settings: {
      provider: string;
      voice_id: string | null;
      model: string | null;
      expectedGeneration: number | null;
    }) => {
      const current = state.current;
      if (
        !current ||
        current.provider !== settings.provider ||
        !current.encrypted_api_key ||
        (current.revocation_generation ?? null) !== settings.expectedGeneration
      ) {
        return 'stale';
      }
      state.current = {
        ...current,
        provider: settings.provider,
        voice_id: settings.voice_id,
        model: settings.model,
      };
      return 'retained';
    },
  );
  return state;
}

// Serialize every argument of a console call to a single string so a test can
// assert that a secret or identity-bearing value does not appear anywhere in
// the logged payload (not just as a top-level property).
//
// Error objects have non-enumerable `name`/`message`/`stack`, so
// JSON.stringify(new Error('secret')) returns '{}' and would hide any secret
// embedded in those properties from the leak assertions. Serialize Error
// arguments via their own properties first, then fall back to JSON.stringify
// for everything else.
//
// The JSON.stringify fallback uses a replacer so a nested Error (e.g.
// `{ provider, userId, error: new Error('secret') }`) is also expanded —
// without the replacer JSON.stringify renders a nested Error as `{}` and the
// secret leaks past the assertion. This guards against a regression that
// restores the raw error object inside a logged payload.
function serializeError(error: Error): string {
  return [error.name, error.message, error.stack].filter(Boolean).join('\n');
}

function serializeLogArgs(args: unknown[]): string {
  return args
    .map((arg) => {
      if (typeof arg === 'string') return arg;
      if (arg instanceof Error) return serializeError(arg);
      return JSON.stringify(arg, (_key, value) =>
        value instanceof Error
          ? { name: value.name, message: value.message, stack: value.stack }
          : value,
      );
    })
    .join('\n');
}

describe('serializeLogArgs', () => {
  // The unsafe logging pattern these tests guard against used objects such as
  // `{ provider, userId, error }`. A nested Error's own properties are
  // non-enumerable, so plain JSON.stringify renders it as `{}` and a secret
  // embedded in the error would slip past the leak assertions. The replacer
  // must expand nested Errors so a regression that restores a raw nested
  // error is caught.
  test('expands a nested Error and exposes its message', () => {
    const SECRET_MARKER = 'sk-leaked-nested-secret-XYZ';
    const serialized = serializeLogArgs([
      'TTS provider error',
      { provider: 'elevenlabs', userId: 'test-user-id', error: new Error(SECRET_MARKER) },
    ]);
    expect(serialized).toContain(SECRET_MARKER);
  });

  test('expands a top-level Error argument', () => {
    const serialized = serializeLogArgs([new Error('top-level secret')]);
    expect(serialized).toContain('top-level secret');
  });
});

describe('TTS Route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // `clearAllMocks` keeps implementations and one-shot queues. POST /settings
    // now reads before writing, so a leaked `...Once` value from a failing test
    // would silently change the next test's stored settings. Reset these mocks
    // to a clean slate per test.
    mockTtsSettingsDB.get.mockReset();
    mockTtsSettingsDB.getSettings.mockReset();
    mockTtsSettingsDB.getSettings.mockImplementation((userId: string) => mockTtsGet(userId));
    mockTtsSettingsDB.getRevocationGeneration.mockReset();
    // Rows without a stored fence read back as null; tests exercising the
    // post-decrypt re-check set this explicitly.
    mockTtsSettingsDB.getRevocationGeneration.mockResolvedValue(null);
    mockTtsSettingsDB.put.mockReset();
    mockTtsSettingsDB.putRetainingKey.mockReset();
    mockTtsSettingsDB.deleteKey.mockReset();
    mockEncryptApiKey.mockReset();
    mockDecryptApiKey.mockReset();
    mockS3Client.send.mockReset();
    mockGetSignedUrl.mockReset();
    mockTTSProvider.generate.mockReset();
    mockEncryptApiKey.mockImplementation(async (_context: unknown, apiKey: string) => {
      const trimmed = apiKey.trim();
      const byteLength = new TextEncoder().encode(trimmed).length;
      if (byteLength < 1 || byteLength > 4096) {
        throw new MockCredentialValidationError('API key must be between 1 and 4,096 bytes');
      }
      return ciphertextFor(trimmed);
    });
    mockDecryptApiKey.mockImplementation(async (_context: unknown, ciphertext: Uint8Array) =>
      plaintextFromCiphertext(ciphertext),
    );
    mockTtsSettingsDB.deleteKey.mockResolvedValue(undefined);
    mockAuthConfig.userId = 'test-user-id';
    mockAuthConfig.userEmail = 'test@example.com';
  });

  describe('GET /settings - Get TTS settings', () => {
    test('selection read is authenticated, private, and never returns stored key data', async () => {
      mockTtsSettingsDB.getSettings.mockResolvedValue({
        provider: 'openai',
        model: 'gpt-realtime-2.1-mini',
        voice_id: 'alloy',
        encrypted_api_key: ciphertextFor('synthetic-key'),
        api_key: 'synthetic-legacy',
      });
      const app = createTestApp();
      const response = await app.request('/settings/selection');
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      expect(await response.json()).toEqual({
        provider: 'openai',
        model: 'gpt-realtime-2.1-mini',
        voiceId: 'alloy',
        hasApiKey: true,
      });
      expect(mockTtsSettingsDB.getSettings).toHaveBeenCalledWith('test-user-id');
      expect(mockTtsSettingsDB.get).not.toHaveBeenCalled();
      expect(mockDecryptApiKey).not.toHaveBeenCalled();
      mockAuthConfig.userId = '';
      expect((await app.request('/settings/selection')).status).toBe(401);
    });

    test('selection read fails safely on storage failure', async () => {
      mockTtsSettingsDB.getSettings.mockRejectedValue(new Error('synthetic-secret'));
      const response = await createTestApp().request('/settings/selection');
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain('synthetic-secret');
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    });

    test('corrupt fence permits cached audio and safe selection while status, retention, and DELETE fail closed', async () => {
      const row = {
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('synthetic-key'),
        voice_id: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        revocation_generation: 'corrupt',
      };
      mockTtsSettingsDB.getSettings.mockResolvedValue(row);
      mockTtsSettingsDB.get.mockRejectedValue(new Error('corrupt generation'));
      mockTtsSettingsDB.deleteKey.mockRejectedValue(new Error('corrupt generation'));
      mockS3Client.send.mockResolvedValue({});
      mockGetSignedUrl.mockResolvedValue('https://s3.example.invalid/cached.mp3');
      const app = createTestApp();
      const generated = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '猫' }),
      });
      expect(generated.status).toBe(200);
      expect(await generated.json()).toMatchObject({ cached: true });
      expect((await app.request('/audio/vocab-1')).status).toBe(200);
      const retained = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          expectedGeneration: null,
          voiceId: 'new-voice',
          model: 'eleven_v4',
        }),
      });
      // A corrupt fence matches no representable generation: the save
      // conflicts before the conditional write, which could never commit.
      expect(retained.status).toBe(409);
      expect(await retained.json()).toMatchObject({ code: 'tts_settings_conflict' });
      expect(mockTtsSettingsDB.putRetainingKey).not.toHaveBeenCalled();
      expect((await app.request('/settings')).status).toBe(503);
      const selection = await app.request('/settings/selection');
      expect(selection.status).toBe(200);
      expect(selection.headers.get('Cache-Control')).toBe('private, no-store');
      expect(await selection.json()).toEqual({
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: true,
      });
      expect(mockTtsSettingsDB.getSettings).toHaveBeenLastCalledWith('test-user-id');
      expect((await app.request('/settings/key', { method: 'DELETE' })).status).toBe(503);
      expect(mockDecryptApiKey).not.toHaveBeenCalled();
      expect(mockCreateTTSProvider).not.toHaveBeenCalled();
    });

    test('logs a sanitized corrupt fence when blank-key retention conflicts before the write', async () => {
      mockTtsSettingsDB.getSettings.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('synthetic-key'),
        voice_id: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        revocation_generation: 'corrupt',
      });
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const res = await createTestApp().request('/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'elevenlabs',
            expectedGeneration: null,
            voiceId: 'new-voice',
            model: 'eleven_v4',
          }),
        });

        expect(res.status).toBe(409);
        expect(errorSpy).toHaveBeenCalledWith('Read TTS credential generation failed', {
          operation: 'credential_store',
          errorName: 'Error',
          category: 'credential_store',
        });
        expect(mockTtsSettingsDB.putRetainingKey).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    });

    test('reports an absent generation with private no-store caching', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce(null);
      const app = createTestApp();
      const res = await app.request('/settings');

      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
      expect(await res.json()).toMatchObject({ hasApiKey: false, revocationGeneration: null });
      expect(mockDecryptApiKey).not.toHaveBeenCalled();
    });

    test.each([null, '1', -1, 0.5, Number.MAX_SAFE_INTEGER + 1, {}])(
      'rejects corrupt stored TTS generation %s without exposing it',
      async (generation) => {
        mockTtsSettingsDB.get.mockResolvedValueOnce({
          user_id: 'test-user-id',
          provider: 'elevenlabs',
          revocation_generation: generation,
        });
        const app = createTestApp();
        const res = await app.request('/settings');
        expect(res.status).toBe(503);
        expect(res.headers.get('Cache-Control')).toBe('private, no-store');
        expect(await res.json()).toEqual({
          error: 'Credential service temporarily unavailable. Please try again.',
          code: 'tts_credential_service_unavailable',
        });
        expect(mockDecryptApiKey).not.toHaveBeenCalled();
      },
    );

    test.each([
      [
        '/generate',
        { method: 'POST', body: JSON.stringify({ vocabularyId: 'vocab-1', text: '猫' }) },
      ],
      ['/audio/vocab-1', { method: 'GET' }],
    ])('a fence-only row follows the absent-settings path for %s', async (path, init) => {
      mockTtsSettingsDB.get
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ user_id: 'test-user-id', revocation_generation: 1 });
      const app = createTestApp();
      const request = { ...init, headers: { 'Content-Type': 'application/json' } };
      const absent = await app.request(path, request);
      const tombstone = await app.request(path, request);

      expect(tombstone.status).toBe(absent.status);
      expect(await tombstone.json()).toEqual(await absent.json());
      expect(mockS3Client.send).not.toHaveBeenCalled();
      expect(mockCreateTTSProvider).not.toHaveBeenCalled();
    });

    test('does not log or return an invalid stored provider value', async () => {
      const sentinel = 'synthetic-invalid-provider-secret';
      mockTtsSettingsDB.get.mockResolvedValueOnce({ provider: sentinel });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const app = createTestApp();
        const res = await app.request('/settings');
        expect(res.status).toBe(200);
        expect(JSON.stringify(await res.json()).includes(sentinel)).toBe(false);
        expect(serializeLogArgs(warn.mock.calls.flat()).includes(sentinel)).toBe(false);
      } finally {
        warn.mockRestore();
      }
    });

    test('returns default settings when no settings found', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce(null);

      const app = createTestApp();
      const res = await app.request('/settings');

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        hasApiKey: boolean;
        provider: string;
        voiceId: string;
        model: string;
      };
      expect(body.hasApiKey).toBe(false);
      expect(body.provider).toBe('elevenlabs');
      // Unconfigured users see the same resolved defaults generation would use.
      expect(body.voiceId).toBe('ErXwobaYiN019PkySvjV');
      expect(body.model).toBe('eleven_v4');
    });

    test('returns settings without exposing api key', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'openai',
        encrypted_api_key: ciphertextFor('secret-key'),
        voice_id: 'alloy',
        model: 'gpt-realtime-2.1-mini',
      });

      const app = createTestApp();
      const res = await app.request('/settings');

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        hasApiKey: boolean;
        provider: string;
        voiceId: string;
        model: string;
      };
      expect(body.hasApiKey).toBe(true);
      expect(body.provider).toBe('openai');
      expect(body.voiceId).toBe('alloy');
      expect(body.model).toBe('gpt-realtime-2.1-mini');
      expect((body as any).api_key).toBeUndefined();
      expect(mockDecryptApiKey).not.toHaveBeenCalled();
    });

    test('resolves legacy stored model and voice to current defaults', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'openai',
        encrypted_api_key: ciphertextFor('secret-key'),
        voice_id: 'nova',
        model: 'tts-1',
      });

      const app = createTestApp();
      const res = await app.request('/settings');

      expect(res.status).toBe(200);
      const body = (await res.json()) as { voiceId: string; model: string };
      expect(body.voiceId).toBe('alloy');
      expect(body.model).toBe('gpt-realtime-2.1-mini');
    });

    test('falls back to elevenlabs for invalid provider value', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'invalid-provider',
        encrypted_api_key: ciphertextFor('key'),
        voice_id: null,
        model: null,
      });

      const app = createTestApp();
      const res = await app.request('/settings');

      expect(res.status).toBe(200);
      const body = (await res.json()) as { provider: string };
      expect(body.provider).toBe('elevenlabs');
    });

    test('invalid provider value warns without the stored value or userId', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'invalid-provider',
        encrypted_api_key: ciphertextFor('key'),
        voice_id: null,
        model: null,
      });

      const app = createTestApp();
      await app.request('/settings');

      expect(warnSpy).toHaveBeenCalled();
      expect(serializeLogArgs(warnSpy.mock.calls[0])).not.toContain('invalid-provider');
      expect(serializeLogArgs(warnSpy.mock.calls[0])).not.toContain('test-user-id');
      warnSpy.mockRestore();
    });

    test('resolves malformed stored model and voice to provider defaults', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'gemini',
        encrypted_api_key: ciphertextFor('gemini-key'),
        voice_id: {},
        model: 42,
      });

      const app = createTestApp();
      const res = await app.request('/settings');

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        hasApiKey: true,
        provider: 'gemini',
        voiceId: 'Kore',
        model: 'gemini-3.8-flash-tts',
        revocationGeneration: null,
      });
    });

    test('reports hasApiKey as false when the stored key is whitespace-only or non-string', async () => {
      for (const api_key of ['   ', '\t\n', 42]) {
        mockTtsSettingsDB.get.mockResolvedValueOnce({
          user_id: 'test-user-id',
          provider: 'elevenlabs',
          api_key,
          voice_id: null,
          model: null,
        });

        const app = createTestApp();
        const res = await app.request('/settings');

        expect(res.status).toBe(200);
        const body = (await res.json()) as { hasApiKey: boolean };
        expect(body.hasApiKey).toBe(false);
      }
    });

    test('returns credential-service 503 on database error without decrypting metadata', async () => {
      mockTtsSettingsDB.get.mockRejectedValueOnce(new Error('DDB error'));

      const app = createTestApp();
      const res = await app.request('/settings');

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: 'Credential service temporarily unavailable. Please try again.',
        code: 'tts_credential_service_unavailable',
      });
      expect(mockDecryptApiKey).not.toHaveBeenCalled();
    });

    test('returns gemini settings correctly', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'gemini',
        encrypted_api_key: ciphertextFor('gemini-key'),
        voice_id: 'Kore',
        model: 'gemini-3.8-flash-tts',
      });

      const app = createTestApp();
      const res = await app.request('/settings');

      expect(res.status).toBe(200);
      const body = (await res.json()) as { provider: string; voiceId: string };
      expect(body.provider).toBe('gemini');
      expect(body.voiceId).toBe('Kore');
    });
  });

  describe('POST /settings - Save TTS settings', () => {
    test('rejects an old unfenced key save before encryption', async () => {
      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'elevenlabs', apiKey: 'synthetic-key' }),
      });

      expect(res.status).toBe(400);
      expect(mockEncryptApiKey).not.toHaveBeenCalled();
      expect(mockTtsSettingsDB.put).not.toHaveBeenCalled();
    });

    test.each([
      -1,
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
      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          apiKey: 'synthetic-key',
          expectedGeneration,
        }),
      });

      expect(res.status).toBe(400);
      expect(mockEncryptApiKey).not.toHaveBeenCalled();
      expect(mockTtsSettingsDB.put).not.toHaveBeenCalled();
    });

    test.each([0, 1])(
      'accepts numeric generation %p from a status response',
      async (expectedGeneration) => {
        installFenceTtsStore({
          user_id: 'test-user-id',
          revocation_generation: expectedGeneration,
        });
        const res = await createTestApp().request('/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'elevenlabs',
            apiKey: 'synthetic-key',
            expectedGeneration,
          }),
        });
        expect(res.status).toBe(200);
        expect(mockTtsSettingsDB.put).toHaveBeenCalledWith(
          expect.objectContaining({ expectedGeneration }),
        );
      },
    );

    test('accepts canonical string generation and passes the exact integer to storage', async () => {
      installFenceTtsStore({ user_id: 'test-user-id', revocation_generation: 1 });
      const res = await createTestApp().request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          apiKey: 'synthetic-key',
          expectedGeneration: '1',
        }),
      });
      expect(res.status).toBe(200);
      expect(mockTtsSettingsDB.put).toHaveBeenCalledWith(
        expect.objectContaining({ expectedGeneration: 1 }),
      );
    });

    test.each(['0', '9007199254740991'])('accepts boundary generation string %s', async (value) => {
      installFenceTtsStore({ user_id: 'test-user-id', revocation_generation: Number(value) });
      const res = await createTestApp().request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          apiKey: 'synthetic-key',
          expectedGeneration: value,
        }),
      });
      expect(res.status).toBe(200);
      expect(mockTtsSettingsDB.put).toHaveBeenCalledWith(
        expect.objectContaining({ expectedGeneration: Number(value) }),
      );
    });

    test.each([false, true])(
      'delayed TTS encryption cannot restore a removed key (configured=%s)',
      async (configured) => {
        let releaseEncryption!: () => void;
        let encryptionStarted!: () => void;
        const started = new Promise<void>((resolve) => (encryptionStarted = resolve));
        const released = new Promise<void>((resolve) => (releaseEncryption = resolve));
        const state = installFenceTtsStore(
          configured
            ? {
                user_id: 'test-user-id',
                provider: 'elevenlabs',
                encrypted_api_key: ciphertextFor('old-key'),
                voice_id: 'old-voice',
                model: 'eleven_v4',
              }
            : undefined,
        );

        mockEncryptApiKey.mockImplementationOnce(async () => {
          encryptionStarted();
          await released;
          return ciphertextFor('synthetic-key');
        });
        const app = createTestApp();
        const pending = app.request('/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'elevenlabs',
            apiKey: 'synthetic-key',
            expectedGeneration: null,
          }),
        });
        await started;
        const removal = await app.request('/settings/key', { method: 'DELETE' });
        expect(removal.status).toBe(200);
        releaseEncryption();
        const save = await pending;

        expect(state.current?.encrypted_api_key).toBeUndefined();
        expect(state.current?.revocation_generation).toBe(1);
        expect(save.status).toBe(409);
        expect(await save.json()).toEqual({
          error: 'TTS settings changed. Refresh and try again.',
          code: 'tts_settings_conflict',
        });
      },
    );

    test.each([false, true])(
      'an old TTS request submitted after removal conflicts (configured=%s)',
      async (configured) => {
        const state = installFenceTtsStore(
          configured
            ? {
                user_id: 'test-user-id',
                provider: 'elevenlabs',
                encrypted_api_key: ciphertextFor('old-key'),
                voice_id: 'old-voice',
                model: 'eleven_v4',
              }
            : undefined,
        );
        const captured = { provider: 'openai', apiKey: 'synthetic-key', expectedGeneration: null };
        const app = createTestApp();
        expect((await app.request('/settings/key', { method: 'DELETE' })).status).toBe(200);
        const save = await app.request('/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(captured),
        });
        expect(save.status).toBe(409);
        expect(state.current?.encrypted_api_key).toBeUndefined();
        if (configured) expect(state.current?.provider).toBe('elevenlabs');
      },
    );

    test('TTS same-generation saves are last-commit-wins and a later removal erases the winner', async () => {
      const state = installFenceTtsStore();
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
      const app = createTestApp();
      const save = (apiKey: string) =>
        app.request('/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider: 'elevenlabs', apiKey, expectedGeneration: null }),
        });
      const first = save('first');
      await firstReady;
      expect((await save('second')).status).toBe(200);
      releaseFirst();
      expect((await first).status).toBe(200);
      expect(plaintextFromCiphertext(state.current?.encrypted_api_key as Uint8Array)).toBe('first');
      expect((await app.request('/settings/key', { method: 'DELETE' })).status).toBe(200);
      expect(state.current?.encrypted_api_key).toBeUndefined();
    });

    test('a committed TTS save with a lost acknowledgement remains unknown after removal', async () => {
      const state = installFenceTtsStore();
      let committed!: () => void;
      let release!: () => void;
      const committedGate = new Promise<void>((resolve) => {
        committed = resolve;
      });
      const acknowledgement = new Promise<void>((resolve) => {
        release = resolve;
      });
      mockTtsSettingsDB.put.mockImplementationOnce(async (settings: Record<string, unknown>) => {
        state.current = { ...settings };
        committed();
        await acknowledgement;
        throw new Error('synthetic lost acknowledgement');
      });
      const app = createTestApp();
      const save = app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          apiKey: 'synthetic-key',
          voiceId: 'alloy',
          model: 'gpt-realtime-2.1-mini',
          expectedGeneration: null,
        }),
      });
      await committedGate;
      expect((await app.request('/settings/key', { method: 'DELETE' })).status).toBe(200);
      release();
      const response = await save;
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: 'Credential service temporarily unavailable. Please try again.',
        code: 'tts_credential_service_unavailable',
        mutationOutcome: 'unknown',
      });
      expect(state.current).toMatchObject({
        provider: 'openai',
        voice_id: 'alloy',
        model: 'gpt-realtime-2.1-mini',
        revocation_generation: 1,
      });
      expect(state.current?.encrypted_api_key).toBeUndefined();
    });

    test('a committed TTS metadata-only write with a lost acknowledgement remains unknown after removal', async () => {
      const state = installFenceTtsStore({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('old-key'),
        voice_id: 'old-voice',
        model: 'eleven_v4',
      });
      let committed!: () => void;
      let release!: () => void;
      const committedGate = new Promise<void>((resolve) => {
        committed = resolve;
      });
      const acknowledgement = new Promise<void>((resolve) => {
        release = resolve;
      });
      mockTtsSettingsDB.putRetainingKey.mockImplementationOnce(
        async (settings: Record<string, unknown>) => {
          state.current = { ...state.current, voice_id: settings.voice_id, model: settings.model };
          committed();
          await acknowledgement;
          throw new Error('synthetic lost acknowledgement');
        },
      );
      const app = createTestApp();
      const save = app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          expectedGeneration: null,
          voiceId: 'new-voice',
          model: 'eleven_multilingual_v2',
        }),
      });
      await committedGate;
      expect((await app.request('/settings/key', { method: 'DELETE' })).status).toBe(200);
      release();
      const response = await save;
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: 'Credential service temporarily unavailable. Please try again.',
        code: 'tts_credential_service_unavailable',
        mutationOutcome: 'unknown',
      });
      expect(mockTtsSettingsDB.putRetainingKey).toHaveBeenCalledTimes(1);
      expect(state.current).toMatchObject({
        provider: 'elevenlabs',
        voice_id: 'new-voice',
        model: 'eleven_multilingual_v2',
        revocation_generation: 1,
      });
      expect(state.current?.encrypted_api_key).toBeUndefined();
    });

    test.each([undefined, 'malformed', -1, 1.5])(
      'blank-key TTS settings update rejects missing or malformed generation %s before storage',
      async (expectedGeneration) => {
        mockTtsSettingsDB.get.mockResolvedValueOnce({
          user_id: 'test-user-id',
          provider: 'elevenlabs',
          encrypted_api_key: ciphertextFor('old-key'),
          voice_id: 'old-voice',
          model: 'eleven_v4',
        });
        const app = createTestApp();
        const res = await app.request('/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'elevenlabs',
            apiKey: ' ',
            expectedGeneration,
            voiceId: 'new-voice',
            model: 'eleven_multilingual_v2',
          }),
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
          error: 'Invalid credential generation. Refresh your settings and try again.',
          code: 'tts_settings_conflict',
        });
        expect(mockTtsSettingsDB.putRetainingKey).not.toHaveBeenCalled();
        expect(mockEncryptApiKey).not.toHaveBeenCalled();
        expect(mockTtsSettingsDB.put).not.toHaveBeenCalled();
      },
    );

    test.each([null, '2'])(
      'blank-key TTS settings update retains ciphertext under generation fence %s',
      async (expectedGeneration) => {
        const stored: Record<string, unknown> = {
          user_id: 'test-user-id',
          provider: 'elevenlabs',
          encrypted_api_key: ciphertextFor('old-key'),
          voice_id: 'old-voice',
          model: 'eleven_v4',
        };
        if (expectedGeneration !== null) stored.revocation_generation = 2;
        mockTtsSettingsDB.get.mockResolvedValueOnce(stored);
        mockTtsSettingsDB.putRetainingKey.mockResolvedValueOnce('retained');
        const app = createTestApp();
        const res = await app.request('/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'elevenlabs',
            apiKey: ' ',
            expectedGeneration,
            voiceId: 'new-voice',
            model: 'eleven_multilingual_v2',
          }),
        });
        expect(res.status).toBe(200);
        expect(mockTtsSettingsDB.putRetainingKey).toHaveBeenCalledWith({
          user_id: 'test-user-id',
          provider: 'elevenlabs',
          voice_id: 'new-voice',
          model: 'eleven_multilingual_v2',
          expectedGeneration: expectedGeneration === null ? null : 2,
        });
        expect(mockEncryptApiKey).not.toHaveBeenCalled();
        expect(mockTtsSettingsDB.put).not.toHaveBeenCalled();
      },
    );

    test('a blank-key save conflicts when the revocation generation advanced after the read', async () => {
      const state = installFenceTtsStore({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('stored-key'),
        voice_id: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        revocation_generation: 2,
      });
      // The route's read still sees generation 1; the fence advances to 2
      // before the conditional write evaluates, so only putRetainingKey's
      // atomic condition can catch the staleness.
      mockTtsGet.mockImplementationOnce(async () => ({
        ...(state.current ?? {}),
        revocation_generation: 1,
      }));
      const app = createTestApp();
      // The client read generation 1; the stored fence is already 2.
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          expectedGeneration: '1',
          voiceId: 'new-voice',
          model: 'eleven_multilingual_v2',
        }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'TTS settings changed while saving. Please reload and try again.',
        code: 'tts_settings_conflict',
      });
      expect(mockTtsSettingsDB.putRetainingKey).toHaveBeenCalledWith(
        expect.objectContaining({ expectedGeneration: 1 }),
      );
      expect(state.current).toMatchObject({
        provider: 'elevenlabs',
        voice_id: 'ErXwobaYiN019PkySvjV',
        revocation_generation: 2,
      });
    });

    test('a blank-key save conflicts on a stale fence even when no key can be retained', async () => {
      // The stored key belongs to another provider, so retention would fail
      // the can-retain check — but the superseded fence must conflict first
      // so the client refreshes rather than reporting a missing key.
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'openai',
        encrypted_api_key: ciphertextFor('openai-key'),
        voice_id: 'alloy',
        model: 'gpt-realtime-2.1-mini',
        revocation_generation: 2,
      });
      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          expectedGeneration: '1',
          voiceId: 'new-voice',
          model: 'eleven_v4',
        }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'TTS settings changed while saving. Please reload and try again.',
        code: 'tts_settings_conflict',
      });
      expect(mockTtsSettingsDB.putRetainingKey).not.toHaveBeenCalled();
    });

    test('saves settings successfully with one ciphertext write and no plaintext key', async () => {
      mockTtsSettingsDB.put.mockResolvedValueOnce(undefined);

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          apiKey: 'test-api-key',
          expectedGeneration: null,
          voiceId: 'ErXwobaYiN019PkySvjV',
          model: 'eleven_multilingual_v2',
        }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean; message: string };
      expect(body.success).toBe(true);
      expect(body.message).toContain('saved');
      expect(mockEncryptApiKey).toHaveBeenCalledWith(
        { userId: 'test-user-id', purpose: 'tts', provider: 'elevenlabs' },
        'test-api-key',
      );
      expect(mockTtsSettingsDB.put).toHaveBeenCalledTimes(1);
      expect(mockTtsSettingsDB.put).toHaveBeenCalledWith({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        expectedGeneration: null,
        voice_id: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_multilingual_v2',
      });
      expect(mockTtsSettingsDB.put.mock.calls[0][0]).not.toHaveProperty('api_key');
      expect(mockTtsSettingsDB.get).not.toHaveBeenCalled();
    });

    test('retains the stored ciphertext when apiKey is omitted for the same provider', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('stored-secret-key'),
        voice_id: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
      });
      mockTtsSettingsDB.putRetainingKey.mockResolvedValueOnce('retained');

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          expectedGeneration: null,
          voiceId: 'ErXwobaYiN019PkySvjV',
          model: 'eleven_multilingual_v2',
        }),
      });

      expect(res.status).toBe(200);
      expect(mockEncryptApiKey).not.toHaveBeenCalled();
      expect(mockDecryptApiKey).not.toHaveBeenCalled();
      expect(mockTtsSettingsDB.put).not.toHaveBeenCalled();
      expect(mockTtsSettingsDB.putRetainingKey).toHaveBeenCalledWith({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        voice_id: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_multilingual_v2',
        expectedGeneration: null,
      });
      expect(mockTtsSettingsDB.putRetainingKey.mock.calls[0][0]).not.toHaveProperty(
        'expected_api_key',
      );
      expect(mockTtsSettingsDB.putRetainingKey.mock.calls[0][0]).not.toHaveProperty(
        'expected_encrypted_api_key',
      );
      expect(JSON.stringify(await res.json())).not.toContain('stored-secret-key');
    });

    test('retains the stored ciphertext when apiKey is blank for the same provider', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'openai',
        encrypted_api_key: ciphertextFor('stored-openai-key'),
        voice_id: 'alloy',
        model: 'gpt-realtime-2.1-mini',
      });
      mockTtsSettingsDB.putRetainingKey.mockResolvedValueOnce('retained');

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          apiKey: '   ',
          expectedGeneration: null,
          voiceId: 'alloy',
          model: 'gpt-realtime-2.1-mini',
        }),
      });

      expect(res.status).toBe(200);
      expect(mockEncryptApiKey).not.toHaveBeenCalled();
      expect(mockTtsSettingsDB.put).not.toHaveBeenCalled();
      expect(mockTtsSettingsDB.putRetainingKey).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'openai' }),
      );
    });

    test('rejects a provider switch without an API key and keeps the old credential', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('stored-secret-key'),
        voice_id: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
      });

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          expectedGeneration: null,
          voiceId: 'alloy',
          model: 'gpt-realtime-2.1-mini',
        }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body).toEqual({
        error: 'TTS API key required. Enter a key for this provider.',
        code: 'tts_not_configured',
      });
      expect(JSON.stringify(body)).not.toContain('stored-secret-key');
      expect(mockTtsSettingsDB.put).not.toHaveBeenCalled();
      expect(mockEncryptApiKey).not.toHaveBeenCalled();
    });

    test('rejects a first-time save without an API key', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce(null);

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          expectedGeneration: null,
          voiceId: 'ErXwobaYiN019PkySvjV',
          model: 'eleven_v4',
        }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'TTS API key required. Enter a key for this provider.',
        code: 'tts_not_configured',
      });
      expect(mockTtsSettingsDB.put).not.toHaveBeenCalled();
    });

    test('rejects a same-provider blank-key save when the stored row has no ciphertext', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        voice_id: null,
        model: null,
      });

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'elevenlabs', expectedGeneration: null }),
      });

      expect(res.status).toBe(400);
      expect(mockTtsSettingsDB.put).not.toHaveBeenCalled();
      expect(mockTtsSettingsDB.putRetainingKey).not.toHaveBeenCalled();
    });

    test('ignores residual plaintext api_key on a same-provider blank-key save', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        api_key: 'legacy-plaintext-key',
        voice_id: null,
        model: null,
      });

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'elevenlabs', expectedGeneration: null }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'TTS API key required. Enter a key for this provider.',
        code: 'tts_not_configured',
      });
      expect(mockTtsSettingsDB.put).not.toHaveBeenCalled();
      expect(mockTtsSettingsDB.putRetainingKey).not.toHaveBeenCalled();
    });

    test('a supplied key replaces the stored ciphertext for the same provider', async () => {
      mockTtsSettingsDB.put.mockResolvedValueOnce(undefined);

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          apiKey: 'new-secret-key',
          expectedGeneration: null,
        }),
      });

      expect(res.status).toBe(200);
      expect(mockEncryptApiKey).toHaveBeenCalledWith(
        { userId: 'test-user-id', purpose: 'tts', provider: 'elevenlabs' },
        'new-secret-key',
      );
      expect(mockTtsSettingsDB.put).toHaveBeenCalledWith(
        expect.objectContaining({ encrypted_api_key: ciphertextFor('new-secret-key') }),
      );
    });

    test('a retained key is decrypted for generation and never exposed by GET /settings', async () => {
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('stored-secret-key'),
        voice_id: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
      });
      mockTtsSettingsDB.putRetainingKey.mockResolvedValueOnce('retained');
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send.mockRejectedValueOnce(notFoundError);
      mockTTSProvider.generate.mockResolvedValueOnce({
        audioBuffer: Buffer.from('audio-data'),
        contentType: 'audio/mpeg',
      });
      mockS3Client.send.mockResolvedValueOnce({});
      mockGetSignedUrl.mockResolvedValueOnce('https://s3.example.com/new-audio.mp3');

      const app = createTestApp();
      const saveRes = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          expectedGeneration: null,
          model: 'eleven_v4',
        }),
      });
      expect(saveRes.status).toBe(200);
      expect(mockTtsSettingsDB.put).not.toHaveBeenCalled();
      expect(mockTtsSettingsDB.putRetainingKey).toHaveBeenCalledWith(
        expect.not.objectContaining({ expected_api_key: expect.anything() }),
      );

      const settingsRes = await app.request('/settings');
      const settingsBody = (await settingsRes.json()) as Record<string, unknown>;
      expect(settingsBody).toEqual({
        hasApiKey: true,
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        revocationGeneration: null,
      });
      expect(JSON.stringify(settingsBody)).not.toContain('stored-secret-key');

      const generateRes = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });
      expect(generateRes.status).toBe(200);
      expect(mockDecryptApiKey).toHaveBeenCalledWith(
        { userId: 'test-user-id', purpose: 'tts', provider: 'elevenlabs' },
        ciphertextFor('stored-secret-key'),
      );
      expect(mockTTSProvider.generate).toHaveBeenCalledWith(
        expect.objectContaining({ apiKey: 'stored-secret-key' }),
      );
    });

    test('a same-provider rotation completed after the read is retained without conflict', async () => {
      const state = {
        current: {
          user_id: 'test-user-id',
          provider: 'elevenlabs',
          encrypted_api_key: ciphertextFor('old-key'),
          voice_id: 'ErXwobaYiN019PkySvjV',
          model: 'eleven_v4',
        } as Record<string, any>,
      };
      installConditionalRetention(state);
      mockTtsSettingsDB.put.mockImplementationOnce(async (settings: Record<string, any>) => {
        state.current = { ...settings };
      });

      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      let readObserved!: () => void;
      const readDone = new Promise<void>((resolve) => {
        readObserved = resolve;
      });
      mockTtsSettingsDB.get.mockImplementationOnce(async () => {
        const observed = { ...state.current };
        readObserved();
        await readGate;
        return observed;
      });

      const app = createTestApp();
      const blankSave = app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          expectedGeneration: null,
          model: 'eleven_multilingual_v2',
        }),
      });
      await readDone;

      const replacement = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          apiKey: 'new-key',
          expectedGeneration: null,
        }),
      });
      expect(replacement.status).toBe(200);

      releaseRead();
      const blankRes = await blankSave;

      expect(blankRes.status).toBe(200);
      expect(plaintextFromCiphertext(state.current.encrypted_api_key)).toBe('new-key');
      expect(state.current.model).toBe('eleven_multilingual_v2');
      expect(mockTtsSettingsDB.put).toHaveBeenCalledTimes(1);
    });

    test('a provider switch completed after the read is not restored without a key', async () => {
      const state = {
        current: {
          user_id: 'test-user-id',
          provider: 'elevenlabs',
          encrypted_api_key: ciphertextFor('old-key'),
          voice_id: 'ErXwobaYiN019PkySvjV',
          model: 'eleven_v4',
        } as Record<string, any>,
      };
      installConditionalRetention(state);
      mockTtsSettingsDB.put.mockImplementationOnce(async (settings: Record<string, any>) => {
        state.current = { ...settings };
      });

      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      let readObserved!: () => void;
      const readDone = new Promise<void>((resolve) => {
        readObserved = resolve;
      });
      mockTtsSettingsDB.get.mockImplementationOnce(async () => {
        const observed = { ...state.current };
        readObserved();
        await readGate;
        return observed;
      });

      const app = createTestApp();
      const blankSave = app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          expectedGeneration: null,
          model: 'eleven_multilingual_v2',
        }),
      });
      await readDone;

      const replacement = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          apiKey: 'openai-key',
          expectedGeneration: null,
          voiceId: 'alloy',
          model: 'gpt-realtime-2.1-mini',
        }),
      });
      expect(replacement.status).toBe(200);

      releaseRead();
      const blankRes = await blankSave;

      expect(blankRes.status).toBe(409);
      expect(state.current.provider).toBe('openai');
      expect(plaintextFromCiphertext(state.current.encrypted_api_key)).toBe('openai-key');
    });

    test('returns 409 when the credential was removed after the initial read', async () => {
      const state = {
        current: {
          user_id: 'test-user-id',
          provider: 'elevenlabs',
          voice_id: 'ErXwobaYiN019PkySvjV',
          model: 'eleven_v4',
        } as Record<string, any>,
      };
      installConditionalRetention(state);
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('observed-key'),
        voice_id: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
      });

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          expectedGeneration: null,
          model: 'eleven_multilingual_v2',
        }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'TTS settings changed while saving. Please reload and try again.',
        code: 'tts_settings_conflict',
      });
      expect(state.current).not.toHaveProperty('encrypted_api_key');
      expect(state.current.model).toBe('eleven_v4');
    });

    test('returns 409 for a stored row missing provider instead of applying a legacy-provider clause', async () => {
      const state = {
        current: {
          user_id: 'test-user-id',
          encrypted_api_key: ciphertextFor('legacy-eleven-key'),
          voice_id: null,
          model: null,
        } as Record<string, any>,
      };
      installConditionalRetention(state);
      mockTtsSettingsDB.get.mockResolvedValueOnce({ ...state.current });

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          expectedGeneration: null,
          voiceId: 'ErXwobaYiN019PkySvjV',
          model: 'eleven_multilingual_v2',
        }),
      });

      expect(res.status).toBe(409);
      expect(mockTtsSettingsDB.put).not.toHaveBeenCalled();
      expect(state.current).not.toHaveProperty('provider');
    });

    test('saves settings with null voiceId and model', async () => {
      mockTtsSettingsDB.put.mockResolvedValueOnce(undefined);

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          apiKey: 'test-api-key',
          expectedGeneration: null,
        }),
      });

      expect(res.status).toBe(200);
      expect(mockTtsSettingsDB.put).toHaveBeenCalledWith(
        expect.objectContaining({
          voice_id: null,
          model: null,
        }),
      );
    });

    test('saves an optional custom ElevenLabs voice ID', async () => {
      mockTtsSettingsDB.put.mockResolvedValueOnce(undefined);

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          apiKey: 'test-api-key',
          expectedGeneration: null,
          voiceId: '21m00Tcm4TlvDq8ikWAM',
          model: 'eleven_v4',
        }),
      });

      expect(res.status).toBe(200);
      expect(mockTtsSettingsDB.put).toHaveBeenCalledWith(
        expect.objectContaining({ voice_id: '21m00Tcm4TlvDq8ikWAM', model: 'eleven_v4' }),
      );
    });

    test('rejects an unsupported model for the provider with a string error and code', async () => {
      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          apiKey: 'test-api-key',
          voiceId: 'alloy',
          model: 'tts-1',
        }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Unsupported TTS model',
        code: 'tts_invalid_provider_configuration',
      });
      expect(mockTtsSettingsDB.put).not.toHaveBeenCalled();
      expect(mockEncryptApiKey).not.toHaveBeenCalled();
    });

    test('rejects an unsupported voice for the provider with a string error and code', async () => {
      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'gemini',
          apiKey: 'test-api-key',
          voiceId: 'Iocaste',
          model: 'gemini-3.8-flash-tts',
        }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Unsupported TTS voice',
        code: 'tts_invalid_provider_configuration',
      });
      expect(mockTtsSettingsDB.put).not.toHaveBeenCalled();
      expect(mockEncryptApiKey).not.toHaveBeenCalled();
    });

    test('trims surrounding whitespace from a supplied API key before encrypting and storing', async () => {
      mockTtsSettingsDB.put.mockResolvedValueOnce(undefined);

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          apiKey: '  trimmed-secret-key  \n',
          expectedGeneration: null,
          voiceId: 'ErXwobaYiN019PkySvjV',
          model: 'eleven_v4',
        }),
      });

      expect(res.status).toBe(200);
      expect(mockEncryptApiKey).toHaveBeenCalledWith(
        { userId: 'test-user-id', purpose: 'tts', provider: 'elevenlabs' },
        '  trimmed-secret-key  \n',
      );
      expect(mockTtsSettingsDB.put).toHaveBeenCalledWith(
        expect.objectContaining({ encrypted_api_key: ciphertextFor('trimmed-secret-key') }),
      );
    });

    test('rejects an oversized replacement key with a fixed safe error before encryption or storage', async () => {
      const SECRET_MARKER = 'sk-oversized-key-secret-XYZ';
      const oversizedKey = `${'a'.repeat(4080)}${SECRET_MARKER}${'b'.repeat(100)}`;

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          apiKey: oversizedKey,
          expectedGeneration: null,
        }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Invalid TTS API key',
        code: 'tts_invalid_provider_configuration',
      });
      expect(mockTtsSettingsDB.put).not.toHaveBeenCalled();
    });

    test('encryption failure during replacement leaves the old row intact and returns a sanitized 503', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const SECRET_MARKER = 'sk-crypto-replacement-secret-XYZ';
      const cryptoError = new Error(`Encryption failure ${SECRET_MARKER}`);
      cryptoError.name = `HostileCryptoError:${SECRET_MARKER}`;
      mockEncryptApiKey.mockRejectedValueOnce(cryptoError);

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          apiKey: 'new-secret-key',
          expectedGeneration: null,
        }),
      });

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: 'Credential service temporarily unavailable. Please try again.',
        code: 'tts_credential_service_unavailable',
        mutationOutcome: 'not_started',
      });
      expect(mockTtsSettingsDB.put).not.toHaveBeenCalled();
      expect(serializeLogArgs(errorSpy.mock.calls[0] ?? [])).not.toContain(SECRET_MARKER);
      errorSpy.mockRestore();
    });

    test('storage failure during replacement returns credential-service 503', async () => {
      let committed = false;
      mockTtsSettingsDB.put.mockImplementationOnce(async () => {
        committed = true;
        throw new Error('DDB error');
      });

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          apiKey: 'test-api-key',
          expectedGeneration: null,
        }),
      });

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: 'Credential service temporarily unavailable. Please try again.',
        code: 'tts_credential_service_unavailable',
        mutationOutcome: 'unknown',
      });
      expect(committed).toBe(true);
    });

    test('storage failure during blank-key retention returns credential-service 503', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('stored-key'),
        voice_id: null,
        model: null,
      });
      mockTtsSettingsDB.putRetainingKey.mockRejectedValueOnce(new Error('DDB error'));

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'elevenlabs', expectedGeneration: null }),
      });

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: 'Credential service temporarily unavailable. Please try again.',
        code: 'tts_credential_service_unavailable',
        mutationOutcome: 'unknown',
      });
    });

    test('storage failure during the retention read returns credential-service 503', async () => {
      mockTtsSettingsDB.get.mockRejectedValueOnce(new Error('DDB error'));

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'elevenlabs', expectedGeneration: null }),
      });

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: 'Credential service temporarily unavailable. Please try again.',
        code: 'tts_credential_service_unavailable',
        mutationOutcome: 'not_started',
      });
      expect(mockTtsSettingsDB.putRetainingKey).not.toHaveBeenCalled();
    });

    test('rejects a model that belongs to another provider', async () => {
      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          apiKey: 'test-api-key',
          expectedGeneration: null,
          voiceId: '21m00Tcm4TlvDq8ikWAM',
          model: 'gpt-realtime-2.1-mini',
        }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Unsupported TTS model',
        code: 'tts_invalid_provider_configuration',
      });
      expect(mockTtsSettingsDB.put).not.toHaveBeenCalled();
    });

    test('returns 400 for invalid provider', async () => {
      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'invalid-provider',
          apiKey: 'test-api-key',
        }),
      });

      expect(res.status).toBe(400);
      expect(mockEncryptApiKey).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /settings/key - Remove TTS credential', () => {
    test('a lost TTS delete acknowledgement remains unknown and explicit retry increments again', async () => {
      const state = installFenceTtsStore();
      const remove = mockTtsSettingsDB.deleteKey.getMockImplementation();
      mockTtsSettingsDB.deleteKey.mockImplementationOnce(async (userId: string) => {
        await remove!(userId);
        throw new Error('synthetic lost acknowledgement');
      });
      const app = createTestApp();
      const first = await app.request('/settings/key', { method: 'DELETE' });
      expect(first.status).toBe(503);
      expect(await first.json()).toEqual({
        error: 'Credential service temporarily unavailable. Please try again.',
        code: 'tts_credential_service_unavailable',
        mutationOutcome: 'unknown',
      });
      expect(state.current?.revocation_generation).toBe(1);
      expect((await app.request('/settings/key', { method: 'DELETE' })).status).toBe(200);
      expect(state.current?.revocation_generation).toBe(2);
    });

    test('removes only the credential for the authenticated user', async () => {
      const app = createTestApp();
      const res = await app.request('/settings/key', { method: 'DELETE' });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true });
      expect(mockTtsSettingsDB.deleteKey).toHaveBeenCalledWith('test-user-id');
      expect(mockEncryptApiKey).not.toHaveBeenCalled();
      expect(mockDecryptApiKey).not.toHaveBeenCalled();
    });

    test('is successful when no credential row exists', async () => {
      mockTtsSettingsDB.deleteKey.mockResolvedValueOnce(undefined);

      const app = createTestApp();
      const res = await app.request('/settings/key', { method: 'DELETE' });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true });
    });

    test('returns credential-service 503 when removal storage fails', async () => {
      mockTtsSettingsDB.deleteKey.mockRejectedValueOnce(new Error('DDB error'));

      const app = createTestApp();
      const res = await app.request('/settings/key', { method: 'DELETE' });

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: 'Credential service temporarily unavailable. Please try again.',
        code: 'tts_credential_service_unavailable',
        mutationOutcome: 'unknown',
      });
    });

    test('returns 401 when userId is missing on key removal', async () => {
      mockAuthConfig.userId = '';

      const app = createTestApp();
      const res = await app.request('/settings/key', { method: 'DELETE' });

      expect(res.status).toBe(401);
      expect(mockTtsSettingsDB.deleteKey).not.toHaveBeenCalled();
    });
  });

  describe('POST /generate - Generate TTS audio', () => {
    test.each([
      {
        scenario: 'the settings disappear',
        fresh: undefined,
        status: 400,
        code: 'tts_not_configured',
      },
      {
        scenario: 'the provider becomes invalid',
        fresh: { provider: 'unsupported' },
        status: 400,
        code: 'tts_invalid_provider_configuration',
      },
      {
        scenario: 'the fresh settings cannot be read',
        fresh: new Error('synthetic storage failure'),
        status: 503,
        code: 'tts_credential_service_unavailable',
      },
      {
        scenario: 'the fresh revocation generation is corrupt',
        fresh: {
          provider: 'elevenlabs',
          encrypted_api_key: ciphertextFor('synthetic-key'),
          revocation_generation: 'corrupt',
        },
        status: 503,
        code: 'tts_credential_service_unavailable',
      },
    ])('stops before decrypt on a cache miss when $scenario', async ({ fresh, status, code }) => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('synthetic-key'),
      });
      if (fresh instanceof Error) {
        mockTtsSettingsDB.get.mockRejectedValueOnce(fresh);
      } else {
        mockTtsSettingsDB.get.mockResolvedValueOnce(fresh);
      }
      mockS3Client.send.mockRejectedValueOnce(Object.assign(new Error(), { name: 'NotFound' }));

      const res = await createTestApp().request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '猫' }),
      });

      expect(res.status).toBe(status);
      expect(await res.json()).toMatchObject({ code });
      expect(mockTtsSettingsDB.getSettings).toHaveBeenCalledTimes(2);
      expect(mockDecryptApiKey).not.toHaveBeenCalled();
      expect(mockCreateTTSProvider).not.toHaveBeenCalled();
      expect(mockS3Client.send).toHaveBeenCalledTimes(1);
    });

    test('discards the decrypted key if the revocation check fails', async () => {
      mockTtsSettingsDB.get.mockResolvedValue({
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('synthetic-key'),
      });
      mockS3Client.send.mockRejectedValueOnce(Object.assign(new Error(), { name: 'NotFound' }));
      mockTtsSettingsDB.getRevocationGeneration.mockRejectedValueOnce(new Error('storage failure'));

      const res = await createTestApp().request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '猫' }),
      });

      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'tts_credential_service_unavailable' });
      expect(mockDecryptApiKey).toHaveBeenCalledTimes(1);
      expect(mockTtsSettingsDB.getRevocationGeneration).toHaveBeenCalledWith('test-user-id');
      expect(mockCreateTTSProvider).not.toHaveBeenCalled();
      expect(mockS3Client.send).toHaveBeenCalledTimes(1);
    });

    test('replays a cold-client cache hit after key removal and rejects a miss without decrypt or provider work', async () => {
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'openai',
        voice_id: 'alloy',
        model: 'gpt-realtime-2.1-mini',
      });
      mockS3Client.send
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(Object.assign(new Error('missing'), { name: 'NotFound' }));
      mockGetSignedUrl.mockResolvedValueOnce('https://s3.example.com/still-cached.mp3');
      const app = createTestApp();
      const request = () =>
        app.request('/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ vocabularyId: 'vocab-1', text: '猫' }),
        });

      const hit = await request();
      expect(hit.status).toBe(200);
      expect(await hit.json()).toMatchObject({ cached: true });
      const miss = await request();
      expect(miss.status).toBe(400);
      expect(await miss.json()).toMatchObject({ code: 'tts_not_configured' });
      expect(mockS3Client.send).toHaveBeenCalledTimes(2);
      expect(mockDecryptApiKey).not.toHaveBeenCalled();
      expect(mockCreateTTSProvider).not.toHaveBeenCalled();
      expect(mockTTSProvider.generate).not.toHaveBeenCalled();
    });
    test('rejects a smuggled apiKey in the generate body before any storage or provider work', async () => {
      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          vocabularyId: 'vocab-1',
          text: '猫',
          apiKey: 'smuggled-key',
        }),
      });

      expect(res.status).toBe(400);
      const bodyText = await res.text();
      expect(bodyText).toContain('API keys must be configured in Settings');
      expect(bodyText).not.toContain('smuggled-key');
      expect(mockTtsSettingsDB.getSettings).not.toHaveBeenCalled();
      expect(mockS3Client.send).not.toHaveBeenCalled();
      expect(mockDecryptApiKey).not.toHaveBeenCalled();
      expect(mockCreateTTSProvider).not.toHaveBeenCalled();
      expect(mockTTSProvider.generate).not.toHaveBeenCalled();
    });

    test('discards decrypted audio key material when removal advances the fence mid-request', async () => {
      // The settings snapshot carries generation 1; a confirmed removal lands
      // while decrypt runs, so the fence re-check reads 2 and the plaintext
      // must not reach the provider.
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('revoked-key'),
        voice_id: null,
        model: null,
        revocation_generation: 1,
      });
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send.mockRejectedValueOnce(notFoundError);
      mockTtsSettingsDB.getRevocationGeneration.mockResolvedValueOnce(2);

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'tts_not_configured' });
      expect(mockDecryptApiKey).toHaveBeenCalledTimes(1);
      expect(mockTtsSettingsDB.getRevocationGeneration).toHaveBeenCalledWith('test-user-id');
      expect(mockCreateTTSProvider).not.toHaveBeenCalled();
      expect(mockTTSProvider.generate).not.toHaveBeenCalled();
      // Only the cache-miss HeadObject ran; nothing was uploaded.
      expect(mockS3Client.send).toHaveBeenCalledTimes(1);
    });

    test('returns cached audio URL when already cached in S3', async () => {
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: null,
      });
      mockS3Client.send.mockResolvedValueOnce({}); // HeadObject succeeds (cache hit)
      mockGetSignedUrl.mockResolvedValueOnce('https://s3.example.com/audio.mp3');

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        audioUrl: string;
        cached: boolean;
        effectiveSettings?: { provider: string; voiceId: string | null; model: string | null };
      };
      expect(body.audioUrl).toBe('https://s3.example.com/audio.mp3');
      expect(body.cached).toBe(true);
      // The cache-hit response echoes the effective settings used to derive the
      // S3 key so clients can detect a GET/POST settings race. Legacy nulls are
      // resolved to the current provider defaults.
      expect(body.effectiveSettings).toEqual({
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
      });
      expect(mockTTSProvider.generate).not.toHaveBeenCalled();
      expect(mockDecryptApiKey).not.toHaveBeenCalled();
      // A cache hit serves from S3 alone: the fresh credential re-read is
      // miss-only, so the row is fetched exactly once and decrypt is never called.
      expect(mockTtsSettingsDB.getSettings).toHaveBeenCalledTimes(1);
    });

    test('generates new audio when not cached', async () => {
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: null,
      });
      // HeadObject throws NotFound (cache miss)
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send.mockRejectedValueOnce(notFoundError);
      // TTS generation succeeds
      mockTTSProvider.generate.mockResolvedValueOnce({
        audioBuffer: Buffer.from('audio-data'),
        contentType: 'audio/mpeg',
      });
      // S3 upload succeeds
      mockS3Client.send.mockResolvedValueOnce({});
      // Get signed URL after upload
      mockGetSignedUrl.mockResolvedValueOnce('https://s3.example.com/new-audio.mp3');

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        audioUrl: string;
        cached: boolean;
        effectiveSettings?: { provider: string; voiceId: string | null; model: string | null };
      };
      expect(body.audioUrl).toBe('https://s3.example.com/new-audio.mp3');
      expect(body.cached).toBe(false);
      // The generation response reports the effective settings the backend
      // used, so the mobile client can skip caching on a GET/POST race.
      expect(body.effectiveSettings).toEqual({
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
      });
      expect(mockDecryptApiKey).toHaveBeenCalledWith(
        { userId: 'test-user-id', purpose: 'tts', provider: 'elevenlabs' },
        ciphertextFor('test-api-key'),
      );
      // Adapters receive resolved, non-null values and never choose defaults.
      expect(mockTTSProvider.generate).toHaveBeenCalledWith({
        text: '日本語',
        apiKey: 'test-api-key',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
      });
      expect(mockTTSProvider.generate).toHaveBeenCalledTimes(1);
    });

    test('resolves malformed stored model and voice and uses one effective selection', async () => {
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'gemini',
        encrypted_api_key: ciphertextFor('gemini-key'),
        voice_id: {},
        model: 42,
      });
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send.mockRejectedValueOnce(notFoundError);
      mockTTSProvider.generate.mockResolvedValueOnce({
        audioBuffer: Buffer.from('audio-data'),
        contentType: 'audio/wav',
      });
      mockS3Client.send.mockResolvedValueOnce({});
      mockGetSignedUrl.mockResolvedValueOnce('https://s3.example.com/new-audio.wav');

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        effectiveSettings?: { provider: string; voiceId: string; model: string };
      };
      expect(body.effectiveSettings).toEqual({
        provider: 'gemini',
        voiceId: 'Kore',
        model: 'gemini-3.8-flash-tts',
      });
      expect(mockTTSProvider.generate).toHaveBeenCalledWith({
        text: '日本語',
        apiKey: 'gemini-key',
        voiceId: 'Kore',
        model: 'gemini-3.8-flash-tts',
      });
      const headCommand = mockS3Client.send.mock.calls[0][0] as { Key: string };
      expect(headCommand.Key).toBe(expectedCacheKey('gemini', 'Kore', 'gemini-3.8-flash-tts'));
    });

    test('a cache miss decrypts the fresh snapshot, not the cache-key read', async () => {
      // A same-provider key rotation lands between the cache-key read and the
      // credential read: the fence does not advance, so only the fresh
      // snapshot's ciphertext may be decrypted and reach the provider.
      mockTtsSettingsDB.get
        .mockResolvedValueOnce({
          user_id: 'test-user-id',
          provider: 'elevenlabs',
          encrypted_api_key: ciphertextFor('stale-key'),
          voice_id: null,
          model: null,
        })
        .mockResolvedValueOnce({
          user_id: 'test-user-id',
          provider: 'elevenlabs',
          encrypted_api_key: ciphertextFor('rotated-key'),
          voice_id: null,
          model: null,
        });
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send.mockRejectedValueOnce(notFoundError);
      mockTTSProvider.generate.mockResolvedValueOnce({
        audioBuffer: Buffer.from('audio-data'),
        contentType: 'audio/mpeg',
      });
      mockS3Client.send.mockResolvedValueOnce({});
      mockGetSignedUrl.mockResolvedValueOnce('https://s3.example.com/new-audio.mp3');

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(200);
      expect(mockDecryptApiKey).toHaveBeenCalledWith(
        { userId: 'test-user-id', purpose: 'tts', provider: 'elevenlabs' },
        ciphertextFor('rotated-key'),
      );
      expect(mockTTSProvider.generate).toHaveBeenCalledWith(
        expect.objectContaining({ apiKey: 'rotated-key' }),
      );
    });

    test('a cache miss conflicts when the fresh snapshot changed cache identity', async () => {
      // A provider switch between the cache-key read and the credential read
      // changes the S3 identity; generating under the stale key would write
      // audio the current settings cannot address, so the request conflicts.
      mockTtsSettingsDB.get
        .mockResolvedValueOnce({
          user_id: 'test-user-id',
          provider: 'elevenlabs',
          encrypted_api_key: ciphertextFor('eleven-key'),
          voice_id: null,
          model: null,
        })
        .mockResolvedValueOnce({
          user_id: 'test-user-id',
          provider: 'openai',
          encrypted_api_key: ciphertextFor('openai-key'),
          voice_id: 'alloy',
          model: 'gpt-realtime-2.1-mini',
        });
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send.mockRejectedValueOnce(notFoundError);

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'tts_settings_conflict' });
      expect(mockDecryptApiKey).not.toHaveBeenCalled();
      expect(mockCreateTTSProvider).not.toHaveBeenCalled();
      expect(mockTTSProvider.generate).not.toHaveBeenCalled();
      // Only the cache-miss HeadObject ran; nothing was uploaded.
      expect(mockS3Client.send).toHaveBeenCalledTimes(1);
    });

    test('a cache miss rejects when the fresh snapshot lost its key', async () => {
      // A confirmed removal between the two reads leaves settings but no
      // ciphertext; the fresh row must fail closed before decrypt or provider work.
      mockTtsSettingsDB.get
        .mockResolvedValueOnce({
          user_id: 'test-user-id',
          provider: 'elevenlabs',
          encrypted_api_key: ciphertextFor('removed-key'),
          voice_id: null,
          model: null,
        })
        .mockResolvedValueOnce({
          user_id: 'test-user-id',
          provider: 'elevenlabs',
          voice_id: null,
          model: null,
          revocation_generation: 1,
        });
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send.mockRejectedValueOnce(notFoundError);

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'tts_not_configured' });
      expect(mockDecryptApiKey).not.toHaveBeenCalled();
      expect(mockCreateTTSProvider).not.toHaveBeenCalled();
      expect(mockTTSProvider.generate).not.toHaveBeenCalled();
    });

    test('reuses the same cache key for the same resolved model and reports the hit', async () => {
      const settings = {
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: 'eleven_v4',
      };
      mockTtsSettingsDB.get.mockResolvedValue(settings);
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send
        .mockRejectedValueOnce(notFoundError) // first request: cache miss
        .mockResolvedValueOnce({}) // first request: upload
        .mockResolvedValueOnce({}); // second request: cache hit
      mockTTSProvider.generate.mockResolvedValueOnce({
        audioBuffer: Buffer.from('audio-data'),
        contentType: 'audio/mpeg',
      });
      mockGetSignedUrl
        .mockResolvedValueOnce('https://s3.example.com/generated.mp3')
        .mockResolvedValueOnce('https://s3.example.com/cached.mp3');

      const app = createTestApp();
      const generate = () =>
        app.request('/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
        });

      const firstRes = await generate();
      expect(firstRes.status).toBe(200);
      expect(((await firstRes.json()) as { cached: boolean }).cached).toBe(false);

      const secondRes = await generate();
      expect(secondRes.status).toBe(200);
      const secondBody = (await secondRes.json()) as { cached: boolean };
      expect(secondBody.cached).toBe(true);
      expect(mockTTSProvider.generate).toHaveBeenCalledTimes(1);

      const commands = mockS3Client.send.mock.calls.map(
        ([command]) => command as { _type: string; Key: string },
      );
      expect(commands.map(({ _type }) => _type)).toEqual(['HeadObject', 'PutObject', 'HeadObject']);
      const expectedKey = expectedCacheKey('elevenlabs', 'ErXwobaYiN019PkySvjV', 'eleven_v4');
      expect(commands[0].Key).toBe(expectedKey);
      expect(commands[1].Key).toBe(expectedKey);
      expect(commands[2].Key).toBe(expectedKey);
    });

    test('a changed model uses a distinct cache key and misses the old cached object', async () => {
      const v4Settings = {
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: 'eleven_v4',
      };
      const multilingualSettings = {
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: 'eleven_multilingual_v2',
      };
      // Each generate reads the row twice — once for the cache key and once
      // for the fresh credential snapshot — so each settings state is queued
      // for both reads of its request.
      mockTtsSettingsDB.get
        .mockResolvedValueOnce(v4Settings)
        .mockResolvedValueOnce(v4Settings)
        .mockResolvedValueOnce(multilingualSettings)
        .mockResolvedValueOnce(multilingualSettings);
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      // The changed model is a different S3 object, so it also misses.
      mockS3Client.send
        .mockRejectedValueOnce(notFoundError)
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(notFoundError)
        .mockResolvedValueOnce({});
      mockTTSProvider.generate.mockResolvedValue({
        audioBuffer: Buffer.from('audio-data'),
        contentType: 'audio/mpeg',
      });
      mockGetSignedUrl
        .mockResolvedValueOnce('https://s3.example.com/v4.mp3')
        .mockResolvedValueOnce('https://s3.example.com/multilingual.mp3');

      const app = createTestApp();
      const generate = () =>
        app.request('/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
        });

      const firstBody = (await (await generate()).json()) as {
        cached: boolean;
        effectiveSettings: { model: string };
      };
      const secondBody = (await (await generate()).json()) as {
        cached: boolean;
        effectiveSettings: { model: string };
      };
      expect(firstBody.cached).toBe(false);
      expect(firstBody.effectiveSettings.model).toBe('eleven_v4');
      expect(secondBody.cached).toBe(false);
      expect(secondBody.effectiveSettings.model).toBe('eleven_multilingual_v2');

      const headKeys = mockS3Client.send.mock.calls
        .map(([command]) => command as { _type: string; Key: string })
        .filter(({ _type }) => _type === 'HeadObject')
        .map(({ Key }) => Key);
      expect(headKeys).toHaveLength(2);
      expect(headKeys[0]).toBe(expectedCacheKey('elevenlabs', 'ErXwobaYiN019PkySvjV', 'eleven_v4'));
      expect(headKeys[1]).toBe(
        expectedCacheKey('elevenlabs', 'ErXwobaYiN019PkySvjV', 'eleven_multilingual_v2'),
      );
      expect(headKeys[0]).not.toBe(headKeys[1]);
    });

    test('generation then lookup share the cache key and report matching effectiveSettings', async () => {
      const settings = {
        user_id: 'test-user-id',
        provider: 'gemini',
        encrypted_api_key: ciphertextFor('gemini-key'),
        voice_id: null,
        model: null,
      };
      mockTtsSettingsDB.get.mockResolvedValue(settings);
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send
        .mockRejectedValueOnce(notFoundError) // generate: cache miss
        .mockResolvedValueOnce({}) // generate: upload
        .mockResolvedValueOnce({}); // lookup: cache hit
      mockTTSProvider.generate.mockResolvedValueOnce({
        audioBuffer: Buffer.from('audio-data'),
        contentType: 'audio/wav',
      });
      mockGetSignedUrl
        .mockResolvedValueOnce('https://s3.example.com/generated.wav')
        .mockResolvedValueOnce('https://s3.example.com/looked-up.wav');

      const app = createTestApp();
      const generateRes = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });
      const generateBody = (await generateRes.json()) as {
        cached: boolean;
        effectiveSettings: { provider: string; voiceId: string; model: string };
      };
      expect(generateBody.cached).toBe(false);
      expect(generateBody.effectiveSettings).toEqual({
        provider: 'gemini',
        voiceId: 'Kore',
        model: 'gemini-3.8-flash-tts',
      });

      const lookupRes = await app.request('/audio/vocab-1');
      expect(lookupRes.status).toBe(200);
      const lookupBody = (await lookupRes.json()) as {
        effectiveSettings: { provider: string; voiceId: string; model: string };
      };
      expect(lookupBody.effectiveSettings).toEqual(generateBody.effectiveSettings);

      const headKeys = mockS3Client.send.mock.calls
        .map(([command]) => command as { _type: string; Key: string })
        .filter(({ _type }) => _type === 'HeadObject')
        .map(({ Key }) => Key);
      expect(headKeys).toEqual([
        expectedCacheKey('gemini', 'Kore', 'gemini-3.8-flash-tts'),
        expectedCacheKey('gemini', 'Kore', 'gemini-3.8-flash-tts'),
      ]);
    });

    test('concurrent generations under different settings keep separate cache identities', async () => {
      const openAiSettings = {
        user_id: 'test-user-id',
        provider: 'openai',
        encrypted_api_key: ciphertextFor('openai-key'),
        voice_id: 'alloy',
        model: 'gpt-realtime-2.1-mini',
      };
      const geminiSettings = {
        user_id: 'test-user-id',
        provider: 'gemini',
        encrypted_api_key: ciphertextFor('gemini-key'),
        voice_id: 'Puck',
        model: 'gemini-3.8-flash-lite-tts',
      };
      // Each request reads the row twice — cache key, then fresh credential
      // snapshot. The FIFO mock queue pairs calls 1&3 with the first request
      // and 2&4 with the second, so each sees one consistent settings state.
      mockTtsSettingsDB.get
        .mockResolvedValueOnce(openAiSettings)
        .mockResolvedValueOnce(geminiSettings)
        .mockResolvedValueOnce(openAiSettings)
        .mockResolvedValueOnce(geminiSettings);
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      // Concurrent requests interleave, so key each response by command type
      // instead of relying on a fixed call order.
      mockS3Client.send.mockImplementation(async (command: { _type: string }) => {
        if (command._type === 'HeadObject') throw notFoundError;
        return {};
      });
      mockTTSProvider.generate.mockResolvedValue({
        audioBuffer: Buffer.from('audio-data'),
        contentType: 'audio/wav',
      });
      mockGetSignedUrl.mockResolvedValue('https://s3.example.com/audio.wav');

      const app = createTestApp();
      const generate = () =>
        app.request('/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
        });

      const [openAiRes, geminiRes] = await Promise.all([generate(), generate()]);
      const openAiBody = (await openAiRes.json()) as {
        cached: boolean;
        effectiveSettings: { provider: string; voiceId: string; model: string };
      };
      const geminiBody = (await geminiRes.json()) as {
        cached: boolean;
        effectiveSettings: { provider: string; voiceId: string; model: string };
      };
      expect(openAiBody.cached).toBe(false);
      expect(geminiBody.cached).toBe(false);
      expect(openAiBody.effectiveSettings).toEqual({
        provider: 'openai',
        voiceId: 'alloy',
        model: 'gpt-realtime-2.1-mini',
      });
      expect(geminiBody.effectiveSettings).toEqual({
        provider: 'gemini',
        voiceId: 'Puck',
        model: 'gemini-3.8-flash-lite-tts',
      });

      const headKeys = new Set(
        mockS3Client.send.mock.calls
          .map(([command]) => command as { _type: string; Key: string })
          .filter(({ _type }) => _type === 'HeadObject')
          .map(({ Key }) => Key),
      );
      expect(headKeys.size).toBe(2);
    });

    test('a rejected transcript fails without uploading audio and without leaking the body', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'openai',
        encrypted_api_key: ciphertextFor('openai-key'),
        voice_id: 'alloy',
        model: 'gpt-realtime-2.1-mini',
      });
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send.mockRejectedValueOnce(notFoundError);
      mockTTSProvider.generate.mockRejectedValueOnce(
        new Error('OpenAI Realtime TTS transcript was missing or implausible'),
      );

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: 'Failed to generate TTS audio',
        code: 'tts_generation_failed',
      });
      expect(mockS3Client.send).toHaveBeenCalledTimes(1);
      expect((mockS3Client.send.mock.calls[0][0] as { _type: string })._type).toBe('HeadObject');
      expect(mockGetSignedUrl).not.toHaveBeenCalled();
      expect(serializeLogArgs(errorSpy.mock.calls[0])).not.toContain('transcript was missing');
      errorSpy.mockRestore();
    });

    test('returns a stable code when TTS is not configured', async () => {
      mockTtsSettingsDB.get.mockResolvedValue(null);

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'TTS API key not configured. Please configure in Settings.',
        code: 'tts_not_configured',
      });
    });

    test('legacy plaintext without ciphertext is not used for generation', async () => {
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        api_key: 'legacy-plaintext-key',
        voice_id: null,
        model: null,
      });
      mockS3Client.send.mockRejectedValueOnce(
        Object.assign(new Error('missing'), { name: 'NotFound' }),
      );

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'TTS API key not configured. Please configure in Settings.',
        code: 'tts_not_configured',
      });
      expect(mockDecryptApiKey).not.toHaveBeenCalled();
      expect(mockTTSProvider.generate).not.toHaveBeenCalled();
      expect(mockS3Client.send).toHaveBeenCalledTimes(1);
    });

    test('decrypt failure returns credential-service 503 and makes no upstream request', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const SECRET_MARKER = 'sk-decrypt-failure-secret-XYZ';
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: null,
      });
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send.mockRejectedValueOnce(notFoundError);
      const cryptoError = new Error(`Decrypt plaintext was ${SECRET_MARKER}`);
      cryptoError.name = `HostileCryptoError:${SECRET_MARKER}`;
      mockDecryptApiKey.mockRejectedValueOnce(cryptoError);

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: 'Credential service temporarily unavailable. Please try again.',
        code: 'tts_credential_service_unavailable',
      });
      expect(mockTTSProvider.generate).not.toHaveBeenCalled();
      expect(mockS3Client.send).toHaveBeenCalledTimes(1);
      expect(serializeLogArgs(errorSpy.mock.calls[0] ?? [])).not.toContain(SECRET_MARKER);
      errorSpy.mockRestore();
    });

    test('a same-provider ciphertext rotation is what generation decrypts and uses', async () => {
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('rotated-api-key'),
        voice_id: null,
        model: null,
      });
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send.mockRejectedValueOnce(notFoundError);
      mockTTSProvider.generate.mockResolvedValueOnce({
        audioBuffer: Buffer.from('audio-data'),
        contentType: 'audio/mpeg',
      });
      mockS3Client.send.mockResolvedValueOnce({});
      mockGetSignedUrl.mockResolvedValueOnce('https://s3.example.com/rotated.mp3');

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(200);
      expect(mockDecryptApiKey).toHaveBeenCalledWith(
        { userId: 'test-user-id', purpose: 'tts', provider: 'elevenlabs' },
        ciphertextFor('rotated-api-key'),
      );
      expect(mockTTSProvider.generate).toHaveBeenCalledWith(
        expect.objectContaining({ apiKey: 'rotated-api-key' }),
      );
    });

    test('a request whose row already observes credential removal makes no upstream request', async () => {
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        voice_id: null,
        model: null,
      });
      mockS3Client.send.mockRejectedValueOnce(
        Object.assign(new Error('missing'), { name: 'NotFound' }),
      );

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(400);
      expect(mockDecryptApiKey).not.toHaveBeenCalled();
      expect(mockTTSProvider.generate).not.toHaveBeenCalled();
      expect(mockS3Client.send).toHaveBeenCalledTimes(1);
    });

    test('returns 500 when TTS_AUDIO_BUCKET_NAME is not configured', async () => {
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: null,
      });

      const app = createTestApp({ AWS_REGION: 'us-east-1' }); // No bucket name
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: 'TTS audio bucket not configured',
        code: 'tts_audio_bucket_not_configured',
      });
    });

    test('returns 400 for invalid provider in settings', async () => {
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'invalid-provider',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: null,
      });

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Invalid TTS provider configuration',
        code: 'tts_invalid_provider_configuration',
      });
    });

    test('returns 400 when vocabularyId is missing', async () => {
      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '日本語' }),
      });

      expect(res.status).toBe(400);
    });

    test('returns 400 when text is missing', async () => {
      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1' }),
      });

      expect(res.status).toBe(400);
    });

    test('leaves request-validator failures uncoded', async () => {
      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: '', text: '' }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as { success: boolean; code?: string };
      expect(body).toMatchObject({ success: false });
      expect(body).not.toHaveProperty('code');
    });

    test('returns 503 when S3 cache check fails with unexpected error', async () => {
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: null,
      });
      const serviceError = new Error('Service unavailable');
      (serviceError as any).name = 'ServiceUnavailable';
      mockS3Client.send.mockRejectedValueOnce(serviceError);

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: 'Audio service temporarily unavailable. Please try again.',
        code: 'tts_audio_service_unavailable',
      });
    });

    test('returns 504 when TTS provider times out', async () => {
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: null,
      });
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send.mockRejectedValueOnce(notFoundError);
      const timeoutError = new Error('The operation was aborted');
      timeoutError.name = 'TimeoutError';
      mockTTSProvider.generate.mockRejectedValueOnce(timeoutError);

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(504);
      expect(await res.json()).toEqual({
        error: 'TTS generation timed out',
        code: 'tts_generation_timeout',
      });
    });

    test('returns 500 when a provider error only mentions timeout in its message', async () => {
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: null,
      });
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send.mockRejectedValueOnce(notFoundError);
      mockTTSProvider.generate.mockRejectedValueOnce(new Error('upstream said timeout'));

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: 'Failed to generate TTS audio',
        code: 'tts_generation_failed',
      });
    });

    test('returns 500 when TTS provider fails', async () => {
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: null,
      });
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send.mockRejectedValueOnce(notFoundError);
      mockTTSProvider.generate.mockRejectedValueOnce(new Error('API error'));

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: 'Failed to generate TTS audio',
        code: 'tts_generation_failed',
      });
    });

    test('returns 500 when S3 upload fails', async () => {
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: null,
      });
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send.mockRejectedValueOnce(notFoundError);
      mockTTSProvider.generate.mockResolvedValueOnce({
        audioBuffer: Buffer.from('audio-data'),
        contentType: 'audio/mpeg',
      });
      mockS3Client.send.mockRejectedValueOnce(new Error('S3 upload failed'));

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: 'Audio was generated but could not be saved. Please try again.',
        code: 'tts_audio_storage_failed',
      });
    });

    test('S3 cache check failure logs sanitized error without s3Key, userId, bucket, or error message', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: null,
      });
      mockS3Client.send.mockRejectedValueOnce(new Error('S3 connection reset'));

      const app = createTestApp();
      await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      const loggedArg = errorSpy.mock.calls[0][1] as Record<string, unknown>;
      expect(loggedArg).not.toHaveProperty('s3Key');
      expect(loggedArg).not.toHaveProperty('userId');
      expect(loggedArg).not.toHaveProperty('bucket');
      expect(loggedArg).not.toHaveProperty('error');
      expect(loggedArg).not.toHaveProperty('errorMessage');
      expect(loggedArg).toHaveProperty('errorName', 'Error');
      expect(loggedArg).toHaveProperty('category', 's3_cache_lookup');
      // The raw error message must not leak into any serialized log argument.
      expect(serializeLogArgs(errorSpy.mock.calls[0])).not.toContain('S3 connection reset');
      expect(serializeLogArgs(errorSpy.mock.calls[0])).not.toContain('test-user-id');
      expect(serializeLogArgs(errorSpy.mock.calls[0])).not.toContain('test-bucket');
      errorSpy.mockRestore();
    });

    test('provider error logs no upstream body, userId, bucket, or s3 key', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: null,
      });
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send.mockRejectedValueOnce(notFoundError);
      // Mirrors OpenAIProvider/ElevenLabsProvider/GeminiProvider, which embed the
      // full upstream response body in error.message. The secret and user id
      // embedded here must not reach application logs.
      const SECRET_MARKER = 'sk-leaked-upstream-secret-XYZ';
      mockTTSProvider.generate.mockRejectedValueOnce(
        new Error(`OpenAI TTS API error 401: {"secret":"${SECRET_MARKER}","user":"test-user-id"}`),
      );

      const app = createTestApp();
      await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      const loggedArg = errorSpy.mock.calls[0][1] as Record<string, unknown>;
      expect(loggedArg).not.toHaveProperty('userId');
      expect(loggedArg).not.toHaveProperty('bucket');
      expect(loggedArg).not.toHaveProperty('s3Key');
      expect(loggedArg).not.toHaveProperty('error');
      expect(loggedArg).not.toHaveProperty('errorMessage');
      expect(loggedArg).toHaveProperty('errorName', 'Error');
      expect(loggedArg).toHaveProperty('category', 'provider_generate');
      const serialized = serializeLogArgs(errorSpy.mock.calls[0]);
      expect(serialized).not.toContain(SECRET_MARKER);
      expect(serialized).not.toContain('test-user-id');
      expect(serialized).not.toContain('test-bucket');
      errorSpy.mockRestore();
    });

    test('settings storage failure logs sanitized error and returns credential-service 503', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      mockTtsSettingsDB.get.mockRejectedValueOnce(new Error('DynamoDB connection lost'));

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: 'Credential service temporarily unavailable. Please try again.',
        code: 'tts_credential_service_unavailable',
      });
      const loggedArg = errorSpy.mock.calls[0][1] as Record<string, unknown>;
      expect(loggedArg).toHaveProperty('errorName', 'Error');
      expect(loggedArg).toHaveProperty('category', 'credential_store');
      expect(loggedArg).not.toHaveProperty('errorMessage');
      expect(serializeLogArgs(errorSpy.mock.calls[0])).not.toContain('DynamoDB connection lost');
      errorSpy.mockRestore();
    });

    test('sanitizeError maps an unknown error name to UnknownError and does not leak the raw name', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const SECRET_MARKER = 'sk-leaked-name-secret-XYZ';
      // error.name is writable; a hostile or third-party error can place
      // arbitrary content (secrets, response bodies, object keys) in it.
      // The sanitizer must normalize it through the allowlist and never emit
      // the raw value.
      const hostileError = new Error('upstream body');
      hostileError.name = `HostileError:${SECRET_MARKER}`;
      mockTtsSettingsDB.get.mockRejectedValueOnce(hostileError);

      const app = createTestApp();
      await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      const loggedArg = errorSpy.mock.calls[0][1] as Record<string, unknown>;
      expect(loggedArg).toHaveProperty('errorName', 'UnknownError');
      expect(loggedArg).not.toHaveProperty('errorMessage');
      expect(serializeLogArgs(errorSpy.mock.calls[0])).not.toContain(SECRET_MARKER);
      errorSpy.mockRestore();
    });
  });

  describe('GET /audio/:vocabularyId - Get cached audio URL', () => {
    test('returns presigned URL when audio is cached', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: null,
      });
      mockS3Client.send.mockResolvedValueOnce({}); // HeadObject succeeds
      mockGetSignedUrl.mockResolvedValueOnce('https://s3.example.com/cached-audio.mp3');

      const app = createTestApp();
      const res = await app.request('/audio/vocab-1');

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        audioUrl: string;
        effectiveSettings?: { provider: string; voiceId: string | null; model: string | null };
      };
      expect(body.audioUrl).toBe('https://s3.example.com/cached-audio.mp3');
      // The audio lookup response echoes the effective settings used to derive
      // the S3 key so clients can detect a GET settings / GET audio race.
      expect(body.effectiveSettings).toEqual({
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
      });
    });

    test('echoes effective settings with non-null voice and model', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'openai',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: 'alloy',
        model: 'gpt-realtime-2.1-mini',
      });
      mockS3Client.send.mockResolvedValueOnce({}); // HeadObject succeeds
      mockGetSignedUrl.mockResolvedValueOnce('https://s3.example.com/cached-audio.mp3');

      const app = createTestApp();
      const res = await app.request('/audio/vocab-1');

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        audioUrl: string;
        effectiveSettings?: { provider: string; voiceId: string | null; model: string | null };
      };
      expect(body.effectiveSettings).toEqual({
        provider: 'openai',
        voiceId: 'alloy',
        model: 'gpt-realtime-2.1-mini',
      });
    });

    test('resolves legacy stored audio settings to current defaults', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'gemini',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: 'Iocaste',
        model: 'gemini-2.5-flash-preview-tts',
      });
      mockS3Client.send.mockResolvedValueOnce({}); // HeadObject succeeds
      mockGetSignedUrl.mockResolvedValueOnce('https://s3.example.com/cached-audio.mp3');

      const app = createTestApp();
      const res = await app.request('/audio/vocab-1');

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        effectiveSettings?: { provider: string; voiceId: string; model: string };
      };
      expect(body.effectiveSettings).toEqual({
        provider: 'gemini',
        voiceId: 'Kore',
        model: 'gemini-3.8-flash-tts',
      });
    });

    test('resolves malformed stored settings on audio lookup to the same effective selection', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'gemini',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: 99,
        model: true,
      });
      mockS3Client.send.mockResolvedValueOnce({}); // HeadObject succeeds
      mockGetSignedUrl.mockResolvedValueOnce('https://s3.example.com/cached-audio.wav');

      const app = createTestApp();
      const res = await app.request('/audio/vocab-1');

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        effectiveSettings?: { provider: string; voiceId: string; model: string };
      };
      expect(body.effectiveSettings).toEqual({
        provider: 'gemini',
        voiceId: 'Kore',
        model: 'gemini-3.8-flash-tts',
      });
      const headCommand = mockS3Client.send.mock.calls[0][0] as { Key: string };
      expect(headCommand.Key).toBe(expectedCacheKey('gemini', 'Kore', 'gemini-3.8-flash-tts'));
    });

    test('cached audio remains readable after credential removal without decrypting', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        voice_id: null,
        model: null,
      });
      mockS3Client.send.mockResolvedValueOnce({});
      mockGetSignedUrl.mockResolvedValueOnce('https://s3.example.com/still-cached.mp3');

      const app = createTestApp();
      const res = await app.request('/audio/vocab-1');

      expect(res.status).toBe(200);
      expect((await res.json()) as { audioUrl: string }).toMatchObject({
        audioUrl: 'https://s3.example.com/still-cached.mp3',
      });
      expect(mockDecryptApiKey).not.toHaveBeenCalled();
      expect(mockTTSProvider.generate).not.toHaveBeenCalled();
    });

    test('returns 404 when audio is not cached', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: null,
      });
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send.mockRejectedValueOnce(notFoundError);

      const app = createTestApp();
      const res = await app.request('/audio/vocab-1');

      expect(res.status).toBe(404);
    });

    test('returns 400 when TTS settings not found', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce(null);

      const app = createTestApp();
      const res = await app.request('/audio/vocab-1');

      expect(res.status).toBe(400);
    });

    test('returns 500 on S3 error', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: null,
      });
      mockS3Client.send.mockRejectedValueOnce(new Error('S3 error'));

      const app = createTestApp();
      const res = await app.request('/audio/vocab-1');

      expect(res.status).toBe(500);
    });

    test('returns 500 when presigned URL generation fails after upload', async () => {
      mockTtsSettingsDB.get.mockResolvedValue({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: null,
      });
      const notFoundError = new Error('Not found');
      (notFoundError as any).name = 'NotFound';
      mockS3Client.send.mockRejectedValueOnce(notFoundError);
      mockTTSProvider.generate.mockResolvedValueOnce({
        audioBuffer: Buffer.from('audio-data'),
        contentType: 'audio/mpeg',
      });
      mockS3Client.send.mockResolvedValueOnce({});
      mockGetSignedUrl.mockRejectedValueOnce(new Error('Signing service unavailable'));

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: 'Audio was saved but could not be accessed. Please try again.',
        code: 'tts_audio_access_failed',
      });
    });

    test('returns credential-service 503 when settings lookup fails during generate', async () => {
      mockTtsSettingsDB.get.mockRejectedValueOnce(new Error('Settings DB error'));

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: 'Credential service temporarily unavailable. Please try again.',
        code: 'tts_credential_service_unavailable',
      });
      expect(mockDecryptApiKey).not.toHaveBeenCalled();
    });

    test('returns 401 when userId is missing on generate', async () => {
      mockAuthConfig.userId = '';

      const app = createTestApp();
      const res = await app.request('/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vocabularyId: 'vocab-1', text: '日本語' }),
      });

      expect(res.status).toBe(401);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Unauthorized');
    });

    test('returns 401 when userId is missing on get audio', async () => {
      mockAuthConfig.userId = '';

      const app = createTestApp();
      const res = await app.request('/audio/vocab-1');

      expect(res.status).toBe(401);
    });

    test('returns 500 when TTS audio bucket not configured on get audio', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'elevenlabs',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: null,
      });

      const app = createTestApp({ AWS_REGION: 'us-east-1' });
      const res = await app.request('/audio/vocab-1');

      expect(res.status).toBe(500);
    });

    test('returns 400 when invalid provider in get audio settings', async () => {
      mockTtsSettingsDB.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'invalid-provider',
        encrypted_api_key: ciphertextFor('test-api-key'),
        voice_id: null,
        model: null,
      });

      const app = createTestApp();
      const res = await app.request('/audio/vocab-1');

      expect(res.status).toBe(400);
    });

    test('returns credential-service 503 when settings lookup fails on get audio', async () => {
      mockTtsSettingsDB.get.mockRejectedValueOnce(new Error('Settings DB error'));

      const app = createTestApp();
      const res = await app.request('/audio/vocab-1');

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: 'Credential service temporarily unavailable. Please try again.',
        code: 'tts_credential_service_unavailable',
      });
      expect(mockDecryptApiKey).not.toHaveBeenCalled();
    });

    test('returns 401 when userId is missing on save settings', async () => {
      mockAuthConfig.userId = '';

      const app = createTestApp();
      const res = await app.request('/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'elevenlabs',
          apiKey: 'test-api-key',
        }),
      });

      expect(res.status).toBe(401);
    });
  });
});
