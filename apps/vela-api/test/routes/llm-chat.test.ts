import { describe, test, expect, beforeEach, afterAll, vi } from 'bun:test';
import { Hono } from 'hono';
import { corsMiddleware } from '../../src/middleware/cors';
import { sseBody } from '../llm/helpers';
import type { Env } from '../../src/types';

// Mock fetch globally (Bun's fetch type includes preconnect, so cast to keep TS happy)
const originalFetch = global.fetch;
global.fetch = vi.fn() as unknown as typeof fetch;

const mockResolveLlmApiKey = vi.fn();
vi.mock('../../src/credentials', () => ({
  resolveLlmApiKey: (...args: unknown[]) => mockResolveLlmApiKey(...args),
}));

const mockAuthConfig = { validToken: true, userId: 'test-user-id' };

// Mock requireAuth with the real middleware's contract: 401 for anonymous or
// invalid tokens, claims set for valid ones. Flipping validToken simulates an
// expired token; omitting the Authorization header simulates anonymous.
vi.mock('../../src/middleware/auth', () => ({
  requireAuth: async (_c: any, next: any) => {
    const header = _c.req.header('Authorization');
    if (!header?.startsWith('Bearer ') || !mockAuthConfig.validToken) {
      return _c.json({ error: 'Unauthorized: Missing or invalid Authorization header' }, 401);
    }
    _c.set('userId', mockAuthConfig.userId);
    _c.set('userEmail', 'test@example.com');
    await next();
  },
  AuthContext: {},
}));

// Import AFTER mocks are declared
const { llmChat } = await import('../../src/routes/llm-chat');

// Create a test app mirroring index.ts middleware order: env → CORS → route.
function createTestApp(env: Env = {}) {
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    c.env = c.env || {};
    Object.assign(c.env, env);
    await next();
  });
  app.use('*', corsMiddleware);
  app.route('/', llmChat);
  return app;
}

function chatRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request('http://localhost/', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer valid-token',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function sseResponse(lines: Array<string | Uint8Array>, status = 200) {
  return new Response(sseBody(lines), { status });
}

const serializeLogArg = (arg: unknown): string => {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  try {
    return JSON.stringify(arg) ?? String(arg);
  } catch {
    return String(arg);
  }
};

// Install spies before the request runs and restore them afterwards, so the
// captured output proves what validation emitted during the request itself.
async function withConsoleCapture<T>(
  run: () => T | Promise<T>,
): Promise<{ result: T; logged: string }> {
  const spies = [
    vi.spyOn(console, 'error').mockImplementation(() => {}),
    vi.spyOn(console, 'warn').mockImplementation(() => {}),
    vi.spyOn(console, 'log').mockImplementation(() => {}),
    vi.spyOn(console, 'debug').mockImplementation(() => {}),
  ];
  try {
    const result = await run();
    const logged = spies
      .flatMap((spy) => spy.mock.calls)
      .map((args) => args.map(serializeLogArg).join(' '))
      .join(' ');
    return { result, logged };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

const GEMINI_OK = [
  'data: {"candidates":[{"content":{"parts":[{"text":"Hello"},{"text":"hidden reasoning","thought":true}]}}]}\n\n',
  'data: {"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":6,"thoughtsTokenCount":4,"cachedContentTokenCount":3}}\n\n',
];

const GEMINI_OK_NO_USAGE = [
  'data: {"candidates":[{"content":{"parts":[{"text":"Plain answer"}]}}]}\n\n',
  'data: {"candidates":[{"finishReason":"STOP"}]}\n\n',
];

const OPENROUTER_OK = [
  'data: {"choices":[{"delta":{"content":"Hi","reasoning":"secret chain of thought"}}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":3,"prompt_tokens_details":{"cached_tokens":2}}}\n\n',
  'data: [DONE]\n\n',
];

describe('LLM Chat Route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthConfig.validToken = true;
    mockAuthConfig.userId = 'test-user-id';
    mockResolveLlmApiKey.mockResolvedValue('k');
  });

  afterAll(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe('Authentication', () => {
    test('matches the mounted /api/llm-chat path exactly and not with a trailing slash', async () => {
      const app = new Hono<{ Bindings: Env }>();
      app.route('/api/llm-chat', llmChat);
      const init = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-token',
        },
        body: JSON.stringify({}),
      };

      const exact = await app.request(new Request('http://localhost/api/llm-chat', init));
      const trailing = await app.request(new Request('http://localhost/api/llm-chat/', init));

      expect(exact.status).toBe(400);
      expect(trailing.status).toBe(404);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    test('rejects anonymous requests with 401 before any upstream call', async () => {
      const app = createTestApp({});
      const res = await app.request(
        chatRequest({ provider: 'google', prompt: 'Hello' }, { Authorization: '' }),
      );
      const json = await res.json();

      expect(res.status).toBe(401);
      expect(json.error).toContain('Unauthorized');
      expect(global.fetch).not.toHaveBeenCalled();
    });

    test('rejects invalid or expired tokens with 401 before any upstream call', async () => {
      mockAuthConfig.validToken = false;
      const app = createTestApp({});
      const res = await app.request(chatRequest({ provider: 'google', prompt: 'Hello' }));
      const json = await res.json();

      expect(res.status).toBe(401);
      expect(json.error).toContain('Unauthorized');
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe('Input validation', () => {
    test('returns 400 for invalid JSON', async () => {
      const app = createTestApp();
      const res = await app.request(chatRequest('invalid json'));
      const json = await res.json();

      expect(res.status).toBe(400);
      expect(json.error).toContain('Invalid JSON');
    });

    test('returns 400 for missing provider', async () => {
      const app = createTestApp();
      const res = await app.request(chatRequest({ prompt: 'Hello' }));
      const json = await res.json();

      expect(res.status).toBe(400);
      expect(json.error).toContain('provider');
    });

    test('rejects the removed Chutes provider with 400', async () => {
      const app = createTestApp();
      const res = await app.request(chatRequest({ provider: 'chutes', prompt: 'Hello' }));
      const json = await res.json();

      expect(res.status).toBe(400);
      expect(json.error).toContain('provider');
    });

    test('returns 400 for missing prompt and messages', async () => {
      const app = createTestApp();
      const res = await app.request(chatRequest({ provider: 'google' }));
      const json = await res.json();

      expect(res.status).toBe(400);
      expect(json.error).toContain('prompt or messages');
    });

    test('returns 400 for an empty messages array with no prompt', async () => {
      const app = createTestApp();
      const res = await app.request(chatRequest({ provider: 'google', messages: [] }));
      const json = await res.json();

      expect(res.status).toBe(400);
      expect(json.error).toContain('prompt or messages');
    });

    test('rejects unsupported model IDs without reflecting rejected input', async () => {
      const app = createTestApp();
      const { result: res, logged } = await withConsoleCapture(() =>
        app.request(
          chatRequest({
            provider: 'google',
            model: 'sk-chat-model-sentinel',
            prompt: 'Hello',
          }),
        ),
      );
      const json = await res.json();

      expect(res.status).toBe(400);
      expect(json.error).toContain('Unsupported model');
      expect(json.error).toContain('gemini-3.8-flash');
      expect(JSON.stringify(json)).not.toContain('sk-chat-model-sentinel');
      expect(logged).not.toContain('sk-chat-model-sentinel');
      expect(logged).not.toContain('ZodError');
      expect(global.fetch).not.toHaveBeenCalled();
    });

    test('rejects unsupported thinking values without reflecting rejected input', async () => {
      const app = createTestApp();
      const { result: res, logged } = await withConsoleCapture(() =>
        app.request(
          chatRequest({
            provider: 'google',
            model: 'gemini-3.8-flash',
            thinking: 'sk-chat-thinking-sentinel',
            prompt: 'Hello',
          }),
        ),
      );
      const json = await res.json();

      expect(res.status).toBe(400);
      expect(json.error).toContain('Unsupported thinking');
      expect(json.error).toContain('gemini-3.8-flash');
      expect(json.error).toContain('low');
      expect(JSON.stringify(json)).not.toContain('sk-chat-thinking-sentinel');
      expect(logged).not.toContain('sk-chat-thinking-sentinel');
      expect(logged).not.toContain('ZodError');
    });
  });

  describe('Credential policy', () => {
    test.each(['google', 'anthropic'] as const)(
      'returns llm_not_configured for %s with no upstream call when no saved key exists',
      async (provider) => {
        mockResolveLlmApiKey.mockResolvedValueOnce(null);
        const app = createTestApp();
        const res = await app.request(chatRequest({ provider, prompt: 'Hello' }));
        const json = await res.json();

        expect(res.status).toBe(400);
        expect(json).toEqual({
          error: 'LLM API key not configured. Add a key in Settings.',
          code: 'llm_not_configured',
        });
        expect(mockResolveLlmApiKey).toHaveBeenCalledWith('test-user-id', provider);
        expect(global.fetch).not.toHaveBeenCalled();
      },
    );

    test('resolves the verified Cognito subject, never the email claim', async () => {
      (global.fetch as any).mockResolvedValueOnce(sseResponse(GEMINI_OK));
      const app = createTestApp();
      const res = await app.request(chatRequest({ provider: 'google', prompt: 'Hello' }));

      expect(res.status).toBe(200);
      expect(mockResolveLlmApiKey).toHaveBeenCalledWith('test-user-id', 'google');
      expect(mockResolveLlmApiKey).not.toHaveBeenCalledWith('test@example.com', 'google');
    });

    test('two authenticated subjects use their distinct credentials at the adapter boundary', async () => {
      (global.fetch as any).mockImplementation(async () => sseResponse(OPENROUTER_OK));
      mockResolveLlmApiKey.mockImplementation(async (userId: string) =>
        userId === 'user-a' ? 'credential-a' : 'credential-b',
      );
      const app = createTestApp();
      mockAuthConfig.userId = 'user-a';
      const first = await app.request(chatRequest({ provider: 'openrouter', prompt: 'Hello' }));
      mockAuthConfig.userId = 'user-b';
      const second = await app.request(chatRequest({ provider: 'openrouter', prompt: 'Hello' }));

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(mockResolveLlmApiKey).toHaveBeenNthCalledWith(1, 'user-a', 'openrouter');
      expect(mockResolveLlmApiKey).toHaveBeenNthCalledWith(2, 'user-b', 'openrouter');
      expect((global.fetch as any).mock.calls).toHaveLength(2);
      expect((global.fetch as any).mock.calls[0][1].headers.Authorization).toBe(
        'Bearer credential-a',
      );
      expect((global.fetch as any).mock.calls[1][1].headers.Authorization).toBe(
        'Bearer credential-b',
      );
    });

    test('returns 503 with no upstream call when credential storage or KMS fails', async () => {
      mockResolveLlmApiKey.mockRejectedValueOnce(new Error('KMS failed'));
      const app = createTestApp();
      const res = await app.request(chatRequest({ provider: 'google', prompt: 'Hello' }));
      const json = await res.json();

      expect(res.status).toBe(503);
      expect(json).toEqual({ error: 'Credential service unavailable' });
      expect(global.fetch).not.toHaveBeenCalled();
    });

    test('rejects retired client apiKey before normalization or credential resolution', async () => {
      const sentinel = 'sk-retired-client-key';
      const app = createTestApp();
      const { result: res, logged } = await withConsoleCapture(() =>
        app.request(chatRequest({ provider: 'google', prompt: 'Hello', apiKey: sentinel })),
      );
      const json = await res.json();

      expect(res.status).toBe(400);
      expect(json.error).toBe('apiKey: API keys must be configured in Settings');
      expect(JSON.stringify(json)).not.toContain(sentinel);
      expect(logged).not.toContain(sentinel);
      expect(logged).not.toContain('ZodError');
      expect(mockResolveLlmApiKey).not.toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe('Successful generation', () => {
    test('returns {text, usage} with normalized usage and no raw payload', async () => {
      (global.fetch as any).mockResolvedValueOnce(sseResponse(GEMINI_OK));

      const app = createTestApp();
      const res = await app.request(
        chatRequest({
          provider: 'google',
          prompt: 'Hello',
          temperature: 0.7,
        }),
      );
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.text).toBe('Hello'); // thought part excluded
      expect(json.usage).toEqual({
        inputTokens: 10,
        outputTokens: 10,
        cachedInputTokens: 3,
        cacheWriteTokens: 0,
      });
      expect(json.raw).toBeUndefined();
      expect(Object.keys(json).sort()).toEqual(['text', 'usage']);
    });

    test('defaults to all-zero usage when upstream reports none', async () => {
      (global.fetch as any).mockResolvedValueOnce(sseResponse(GEMINI_OK_NO_USAGE));

      const app = createTestApp();
      const res = await app.request(chatRequest({ provider: 'google', prompt: 'Hello' }));
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.usage).toEqual({
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
      });
    });

    test('caps caller maxTokens at the chat budget and defaults to it', async () => {
      (global.fetch as any).mockResolvedValueOnce(sseResponse(GEMINI_OK));

      const app = createTestApp();
      const res = await app.request(
        chatRequest({
          provider: 'google',
          prompt: 'Hello',
          maxTokens: 999999,
        }),
      );

      expect(res.status).toBe(200);
      const [, init] = (global.fetch as any).mock.calls[0];
      const body = JSON.parse(init.body);
      // 4096 chat budget + 2048 medium-effort reasoning headroom.
      expect(body.generationConfig.maxOutputTokens).toBe(6144);
      // The removed temperature field must never reach the adapter.
      expect(body.generationConfig).not.toHaveProperty('temperature');
    });

    test('forwards smaller caller maxTokens plus effort headroom', async () => {
      (global.fetch as any).mockResolvedValueOnce(sseResponse(GEMINI_OK));

      const app = createTestApp();
      await app.request(chatRequest({ provider: 'google', prompt: 'Hello', maxTokens: 512 }));

      const [, init] = (global.fetch as any).mock.calls[0];
      // 512 caller budget + 2048 medium-effort reasoning headroom.
      expect(JSON.parse(init.body).generationConfig.maxOutputTokens).toBe(2560);
    });

    test('normalizes history: combines system once, strips leading greeting turn', async () => {
      (global.fetch as any).mockResolvedValueOnce(sseResponse(GEMINI_OK));

      const app = createTestApp();
      const res = await app.request(
        chatRequest({
          provider: 'google',
          system: 'Be concise',
          prompt: 'This is ignored when messages exist',
          messages: [
            { role: 'assistant', content: 'greeting!' },
            { role: 'system', content: 'You are a Japanese tutor' },
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Hi!' },
            { role: 'user', content: 'How are you?' },
          ],
        }),
      );

      expect(res.status).toBe(200);
      const [, init] = (global.fetch as any).mock.calls[0];
      const body = JSON.parse(init.body);
      expect(body.systemInstruction.parts[0].text).toBe('Be concise\n\nYou are a Japanese tutor');
      expect(body.contents).toEqual([
        { role: 'user', parts: [{ text: 'Hello' }] },
        { role: 'model', parts: [{ text: 'Hi!' }] },
        { role: 'user', parts: [{ text: 'How are you?' }] },
      ]);
    });

    test('maps OpenRouter usage and preserves referer/appName attribution', async () => {
      (global.fetch as any).mockResolvedValueOnce(sseResponse(OPENROUTER_OK));

      const app = createTestApp();
      const res = await app.request(
        chatRequest({
          provider: 'openrouter',
          model: 'openai/gpt-oss-20b:free',
          prompt: 'Hello',
          referer: 'https://test.com',
          appName: 'Test App',
        }),
      );
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.text).toBe('Hi');
      expect(json.usage).toEqual({
        inputTokens: 7,
        outputTokens: 3,
        cachedInputTokens: 2,
        cacheWriteTokens: 0,
      });
      expect(global.fetch).toHaveBeenCalledWith(
        'https://openrouter.ai/api/v1/chat/completions',
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer k',
            'HTTP-Referer': 'https://test.com',
            'X-Title': 'Test App',
          }),
        }),
      );
    });

    test('preserves previous referer/appName defaults when the caller omits them', async () => {
      // The pre-HPA-754 route fell back to the request URL and the deployed
      // APP_NAME before the adapter's built-in title default.
      (global.fetch as any).mockResolvedValueOnce(sseResponse(OPENROUTER_OK));

      const app = createTestApp({ APP_NAME: 'Deployed Vela' });
      const res = await app.request(chatRequest({ provider: 'openrouter', prompt: 'Hello' }));
      expect(res.status).toBe(200);
      expect(global.fetch).toHaveBeenCalledWith(
        'https://openrouter.ai/api/v1/chat/completions',
        expect.objectContaining({
          headers: expect.objectContaining({
            'HTTP-Referer': 'http://localhost/',
            'X-Title': 'Deployed Vela',
          }),
        }),
      );

      // Without APP_NAME configured, the adapter's fixed title default applies.
      (global.fetch as any).mockResolvedValueOnce(sseResponse(OPENROUTER_OK));
      const app2 = createTestApp();
      const res2 = await app2.request(chatRequest({ provider: 'openrouter', prompt: 'Hello' }));
      expect(res2.status).toBe(200);
      expect(global.fetch).toHaveBeenCalledWith(
        'https://openrouter.ai/api/v1/chat/completions',
        expect.objectContaining({
          headers: expect.objectContaining({
            'X-Title': 'Vela Japanese Learning App',
          }),
        }),
      );
    });
  });

  describe('Upstream errors', () => {
    test('returns 502 with the timeout-specific message for a non-504 provider deadline', async () => {
      // The 25 s provider deadline fires well before the gateway's ~29 s 504,
      // so the browser sees a 502 (chat) or SSE error frame — the fixed
      // timeout marker in the message is what lets the UI show its deadline
      // hint without a gateway 504.
      const deadlineError = Object.assign(new Error('The operation was aborted due to timeout'), {
        name: 'TimeoutError',
      });
      (global.fetch as any).mockRejectedValueOnce(deadlineError);

      const app = createTestApp();
      const res = await app.request(chatRequest({ provider: 'google', prompt: 'Hello' }));
      const json = await res.json();

      expect(res.status).toBe(502);
      expect(json.error).toBe('Google request timed out');
    });

    test('returns 502 with a sanitized message and no vendor data on HTTP failure', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response('{"error":{"message":"invalid key sk-SECRET-VALUE"}}', { status: 401 }),
      );

      const app = createTestApp();
      const res = await app.request(chatRequest({ provider: 'google', prompt: 'Hello' }));
      const json = await res.json();

      expect(res.status).toBe(502);
      expect(json.error).toBe('Google request failed (401)');
      expect(JSON.stringify(json)).not.toContain('sk-SECRET-VALUE');
      expect(JSON.stringify(json)).not.toContain('invalid key');
    });

    test('returns 502 for an in-stream refusal terminal (SAFETY)', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        sseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"partial"}]},"finishReason":"SAFETY"}]}\n\n',
        ]),
      );

      const app = createTestApp();
      const res = await app.request(chatRequest({ provider: 'google', prompt: 'Hello' }));
      const json = await res.json();

      expect(res.status).toBe(502);
      expect(json.error).toContain('SAFETY');
    });

    test('returns 502 for OpenRouter error chunks without leaking vendor messages', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        sseResponse(['data: {"error":{"code":429,"message":"Rate limited sk-or-SECRET"}}\n\n']),
      );

      const app = createTestApp();
      const res = await app.request(chatRequest({ provider: 'openrouter', prompt: 'Hello' }));
      const json = await res.json();

      expect(res.status).toBe(502);
      expect(json.error).toBe('OpenRouter stream error (429)');
      expect(JSON.stringify(json)).not.toContain('sk-or-SECRET');
    });

    test('returns 502 without echoing attacker-controlled error codes or finish reasons', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        sseResponse([
          'data: {"error":{"code":"sk-or-v1-ATTACKERSECRET","message":"key sk-or-v1-ATTACKERSECRET rejected"}}\n\n',
        ]),
      );
      const app = createTestApp();
      const res = await app.request(chatRequest({ provider: 'openrouter', prompt: 'Hello' }));
      const json = await res.json();

      expect(res.status).toBe(502);
      expect(json.error).toBe('OpenRouter stream error (unknown)');
      expect(JSON.stringify(json)).not.toContain('ATTACKERSECRET');

      (global.fetch as any).mockResolvedValueOnce(
        sseResponse(['data: {"candidates":[{"finishReason":"ATTACKERSECRET-CODE"}]}\n\n']),
      );
      const res2 = await app.request(chatRequest({ provider: 'google', prompt: 'Hello' }));
      const json2 = await res2.json();

      expect(res2.status).toBe(502);
      expect(json2.error).toBe('Google stream finished early (unknown)');
      expect(JSON.stringify(json2)).not.toContain('ATTACKERSECRET');
    });
  });

  describe('legacy capabilities compatibility', () => {
    test('returns an empty server-key list for pre-cutover clients', async () => {
      const res = await createTestApp().request('/capabilities', {
        headers: { Authorization: 'Bearer valid-token' },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ serverKeyProviders: [] });
    });

    test('still requires authentication', async () => {
      const res = await createTestApp().request('/capabilities');
      expect(res.status).toBe(401);
    });
  });

  describe('CORS handling (unchanged, centralized)', () => {
    test('handles OPTIONS request without Origin by not setting Access-Control-Allow-Origin', async () => {
      const app = createTestApp({
        CORS_ALLOWED_ORIGINS: 'http://localhost:9000',
      });
      const req = new Request('http://localhost/', { method: 'OPTIONS' });
      const res = await app.request(req);

      expect(res.status).toBe(204);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
      expect(res.headers.get('Access-Control-Allow-Methods')).toBe(
        'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      );
    });

    test('sets Access-Control-Allow-Origin when Origin is allowed', async () => {
      const app = createTestApp({
        CORS_ALLOWED_ORIGINS: 'http://localhost:9000',
      });
      const req = new Request('http://localhost/', {
        method: 'OPTIONS',
        headers: { Origin: 'http://localhost:9000' },
      });
      const res = await app.request(req);

      expect(res.status).toBe(204);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:9000');
      expect(res.headers.get('Access-Control-Allow-Methods')).toBe(
        'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      );
    });

    test('rejects disallowed Origin with 403 and does not set wildcard', async () => {
      const app = createTestApp({
        CORS_ALLOWED_ORIGINS: 'http://localhost:9000',
      });
      const req = new Request('http://localhost/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://malicious.example.com',
        },
        body: JSON.stringify({ provider: 'google', prompt: 'Hello' }),
      });
      const res = await app.request(req);
      const json = await res.json();

      expect(res.status).toBe(403);
      expect(json.error).toContain('CORS policy violation: Origin not allowed');
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    });
  });
});
