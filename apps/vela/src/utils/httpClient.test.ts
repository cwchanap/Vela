import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

vi.mock('aws-amplify/auth', () => ({
  fetchAuthSession: vi.fn(),
}));

import { fetchAuthSession } from 'aws-amplify/auth';
import {
  CredentialMutationOutcomeUnknown,
  CredentialMutationRejected,
  DEFAULT_HTTP_TIMEOUT_MS,
  getAuthHeaders,
  httpJson,
  httpJsonAuth,
} from './httpClient';

const mockFetchAuthSession = vi.mocked(fetchAuthSession);

describe('httpJson', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('makes a fetch request with Content-Type application/json', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: 'test' }) }),
    );

    const result = await httpJson('/api/test');
    expect(result).toEqual({ data: 'test' });
    expect(global.fetch).toHaveBeenCalledWith(
      '/api/test',
      expect.objectContaining({
        headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
      }),
    );
  });

  it('throws error with statusText on non-ok response without body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        statusText: 'Not Found',
        json: async () => {
          throw new Error('parse error');
        },
      }),
    );

    await expect(httpJson('/api/missing')).rejects.toThrow('Not Found');
  });

  it('throws error with error field from response body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        statusText: 'Bad Request',
        json: async () => ({ error: 'Invalid input' }),
      }),
    );

    await expect(httpJson('/api/bad')).rejects.toThrow('Invalid input');
  });

  it('throws error with stringified non-string error field', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        statusText: 'Bad Request',
        json: async () => ({ error: { code: 400 } }),
      }),
    );

    await expect(httpJson('/api/bad')).rejects.toThrow('{"code":400}');
  });

  it('merges caller headers with Content-Type header', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));

    await httpJson('/api/test', { headers: { 'X-Custom': 'value' } });

    expect(global.fetch).toHaveBeenCalledWith(
      '/api/test',
      expect.objectContaining({
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          'X-Custom': 'value',
        }),
      }),
    );
  });

  it('handles Headers instance as init headers', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));

    const headers = new Headers({ 'X-Token': 'abc' });
    await httpJson('/api/test', { headers });

    expect(global.fetch).toHaveBeenCalledWith(
      '/api/test',
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-token': 'abc' }),
      }),
    );
  });

  it('handles array of header pairs as init headers', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));

    await httpJson('/api/test', { headers: [['X-Pair', 'yes']] });

    expect(global.fetch).toHaveBeenCalledWith(
      '/api/test',
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-Pair': 'yes' }),
      }),
    );
  });

  it('throws a controlled error when a successful response is HTML', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'text/html; charset=utf-8' }),
        text: async () => '<!doctype html>',
        json: async () => {
          throw new SyntaxError('Unexpected token <');
        },
      }),
    );

    await expect(httpJson('/api/test')).rejects.toMatchObject({
      message: expect.stringContaining('Expected JSON response'),
      status: 200,
    });
  });

  describe('caller cancellation', () => {
    // The test environment's Request (injected from the host runtime) may
    // reject an AbortSignal from the jsdom realm, so attach the caller's
    // signal as an own property instead of via RequestInit.
    const requestWithSignal = (signal: AbortSignal): Request => {
      const request = new Request('http://localhost/api/test');
      Object.defineProperty(request, 'signal', { value: signal });
      return request;
    };

    it('rejects when the signal stored on a Request input aborts', async () => {
      const caller = new AbortController();
      const request = requestWithSignal(caller.signal);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(() => new Promise(() => {})),
      );

      const pending = httpJson(request);
      const assertion = expect(pending).rejects.toThrow(/abort/i);
      caller.abort();
      await assertion;
    });

    it('ignores the Request input signal when init.signal is explicitly null', async () => {
      const caller = new AbortController();
      const request = requestWithSignal(caller.signal);
      let capturedSignal: AbortSignal | undefined;
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation((_input: RequestInfo, init?: RequestInit) => {
          capturedSignal = init?.signal as AbortSignal | undefined;
          return Promise.resolve({ ok: true, json: async () => ({}) });
        }),
      );

      await httpJson(request, { signal: null });
      caller.abort();
      expect(capturedSignal?.aborted).toBe(false);
    });
  });
});

describe('httpJsonAuth', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ['PUT', '/api/credentials/llm/google'],
    ['DELETE', '/api/credentials/llm/google'],
    ['POST', '/api/tts/settings'],
    ['DELETE', '/api/tts/settings/key'],
  ])('refuses redirects for credential %s %s and keeps failures unknown', async (method, url) => {
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'token', payload: { sub: 'user-a' } } },
    } as any);
    const sentinel = 'synthetic-secret';
    const redirected = vi.fn();
    const fetchMock = vi.fn((_url: RequestInfo, init?: RequestInit) => {
      if (init?.redirect === 'error') return Promise.reject(new Error(sentinel));
      redirected();
      return Promise.resolve({ ok: false, status: 400 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const error = await httpJsonAuth(
      url,
      { method, body: method === 'DELETE' ? undefined : sentinel, redirect: 'follow' },
      'user-a',
      true,
    ).catch((value) => value);
    expect(error).toBeInstanceOf(CredentialMutationOutcomeUnknown);
    expect(error.message).not.toContain(sentinel);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe('error');
    expect(redirected).not.toHaveBeenCalled();
  });

  it.each([307, 308])('does not follow an actual loopback HTTP %i redirect', async (status) => {
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'token', payload: { sub: 'user-a' } } },
    } as any);
    let sourceCalls = 0;
    let targetCalls = 0;
    const server = createServer((req, res) => {
      if (req.url === '/target') {
        targetCalls++;
        res.writeHead(400).end();
      } else {
        sourceCalls++;
        res.writeHead(status, { Location: '/target' }).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      for (const method of ['PUT', 'POST', 'DELETE']) {
        const error = await httpJsonAuth(
          `${origin}/source`,
          { method, ...(method === 'DELETE' ? {} : { body: 'synthetic-secret' }) },
          'user-a',
          true,
        ).catch((value) => value);
        expect(error).toBeInstanceOf(CredentialMutationOutcomeUnknown);
        expect(error.message).not.toContain('synthetic-secret');
      }
      expect(sourceCalls).toBe(3);
      expect(targetCalls).toBe(0);
      await fetch(`${origin}/source`, { method: 'POST', body: 'synthetic-control' });
      expect(targetCalls).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it('requires HTTP 200 for credential mutations without changing other JSON requests', async () => {
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'token', payload: { sub: 'user-a' } } },
    } as any);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    for (const status of [201, 202, 203, 204, 205, 206, 207, 208, 226]) {
      fetchMock.mockResolvedValueOnce({ ok: true, status, json: async () => ({ success: true }) });
      await expect(
        httpJsonAuth('/api/tts/settings', { method: 'POST' }, 'user-a', true),
      ).rejects.toBeInstanceOf(CredentialMutationOutcomeUnknown);
    }
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: true }),
    });
    await expect(
      httpJsonAuth('/api/tts/settings', { method: 'POST' }, 'user-a', true),
    ).resolves.toEqual({ success: true });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 202,
      json: async () => ({ success: true }),
    });
    await expect(httpJsonAuth('/api/other')).resolves.toEqual({ success: true });
  });

  it('distinguishes a timed-out dispatched credential mutation from a rejected validation and pre-dispatch auth failure', async () => {
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'token', payload: { sub: 'user-a' } } },
    } as any);
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockImplementation(() => new Promise(() => {}));
    vi.stubGlobal('fetch', fetchMock);
    const pending = httpJsonAuth('/api/credentials/llm/google', { method: 'PUT' }, 'user-a', true);
    const assertion = expect(pending).rejects.toBeInstanceOf(CredentialMutationOutcomeUnknown);
    await vi.advanceTimersByTimeAsync(DEFAULT_HTTP_TIMEOUT_MS);
    await assertion;

    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      json: async () => ({ error: 'Invalid API key' }),
    });
    await expect(
      httpJsonAuth('/api/credentials/llm/google', { method: 'PUT' }, 'user-a', true),
    ).rejects.toMatchObject({ status: 400 });
    const before = fetchMock.mock.calls.length;
    await expect(
      httpJsonAuth('/api/credentials/llm/google', { method: 'PUT' }, 'user-b', true),
    ).rejects.toThrow(/account changed/i);
    expect(fetchMock).toHaveBeenCalledTimes(before);
  });

  it('does not log an untrusted auth error name before a credential dispatch', async () => {
    const sentinel = 'synthetic-secret-in-error-name';
    mockFetchAuthSession.mockRejectedValueOnce(
      Object.assign(new Error('hidden'), { name: sentinel }),
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      const error = await httpJsonAuth(
        '/api/credentials/llm/google',
        { method: 'PUT' },
        'user-a',
        true,
      ).catch((value) => value);
      expect(error.message).toBe('Authentication required. Please sign in.');
      expect(JSON.stringify(log.mock.calls)).not.toContain(sentinel);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('treats a credential 503 as an unknown commit outcome', async () => {
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'token', payload: { sub: 'user-a' } } },
    } as any);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        statusText: 'Unavailable',
        json: async () => ({ error: 'Unavailable' }),
      }),
    );
    await expect(
      httpJsonAuth('/api/credentials/llm/google', { method: 'PUT' }, 'user-a', true),
    ).rejects.toBeInstanceOf(CredentialMutationOutcomeUnknown);
  });

  it('releases a proven pre-write 503 without reflecting untrusted response content', async () => {
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'token', payload: { sub: 'user-a' } } },
    } as any);
    const sentinel = 'submitted-key-sentinel';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        statusText: sentinel,
        json: async () => ({ error: sentinel, mutationOutcome: 'not_started' }),
      }),
    );
    const error = await httpJsonAuth(
      '/api/credentials/llm/google',
      { method: 'PUT' },
      'user-a',
      true,
    ).catch((value) => value);
    expect(error).not.toBeInstanceOf(CredentialMutationOutcomeUnknown);
    expect(error).toMatchObject({ status: 503 });
    expect(error.message).toContain('no changes');
    expect(error.message).not.toContain(sentinel);
  });

  it.each([400, 401, 403, 409, 418, 422])(
    'never reflects a submitted-key sentinel from credential HTTP %i',
    async (status) => {
      mockFetchAuthSession.mockResolvedValue({
        tokens: { idToken: { toString: () => 'token', payload: { sub: 'user-a' } } },
      } as any);
      const sentinel = 'submitted-key-sentinel';
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status,
          statusText: sentinel,
          json: async () => ({ error: sentinel }),
        }),
      );
      const error = await httpJsonAuth(
        '/api/credentials/llm/google',
        { method: 'PUT' },
        'user-a',
        true,
      ).catch((value) => value);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).not.toContain(sentinel);
      expect(error).not.toBeInstanceOf(CredentialMutationOutcomeUnknown);
    },
  );

  it.each([404, 413, 429])(
    'treats credential HTTP %i as rejected rather than unknown',
    async (status) => {
      mockFetchAuthSession.mockResolvedValue({
        tokens: { idToken: { toString: () => 'token', payload: { sub: 'user-a' } } },
      } as any);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status,
          statusText: 'Rejected',
          json: async () => ({ error: 'Credential change rejected by validation' }),
        }),
      );
      const error = await httpJsonAuth(
        '/api/credentials/llm/google',
        { method: 'PUT' },
        'user-a',
        true,
      ).catch((value) => value);
      expect(error).toBeInstanceOf(CredentialMutationRejected);
      expect(error).not.toBeInstanceOf(CredentialMutationOutcomeUnknown);
      expect(error).toMatchObject({ status });
    },
  );

  it('treats credential HTTP 408 as an unknown outcome', async () => {
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'token', payload: { sub: 'user-a' } } },
    } as any);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 408,
        statusText: 'Request Timeout',
        json: async () => ({ error: 'Request timeout' }),
      }),
    );
    await expect(
      httpJsonAuth('/api/credentials/llm/google', { method: 'PUT' }, 'user-a', true),
    ).rejects.toBeInstanceOf(CredentialMutationOutcomeUnknown);
  });

  it('preserves server validation text for rejected credential mutations', async () => {
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'token', payload: { sub: 'user-a' } } },
    } as any);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        json: async () => ({ error: 'Invalid TTS API key' }),
      }),
    );
    const error = await httpJsonAuth('/api/tts/settings', { method: 'POST' }, 'user-a', true).catch(
      (value) => value,
    );
    expect(error).toBeInstanceOf(CredentialMutationRejected);
    expect(error.message).toBe('Invalid TTS API key');
  });

  it('redacts a submitted key echoed inside server validation text', async () => {
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'token', payload: { sub: 'user-a' } } },
    } as any);
    const sentinel = 'submitted-key-sentinel';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        json: async () => ({ error: `Invalid TTS API key: ${sentinel}` }),
      }),
    );
    const error = await httpJsonAuth(
      '/api/tts/settings',
      { method: 'POST', body: JSON.stringify({ apiKey: sentinel }) },
      'user-a',
      true,
    ).catch((value) => value);
    expect(error.message).toContain('Invalid TTS API key');
    expect(error.message).not.toContain(sentinel);
  });

  it('includes Authorization Bearer token in request headers', async () => {
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'test-token-123' } },
    } as any);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true }) }),
    );

    await httpJsonAuth('/api/protected');

    expect(global.fetch).toHaveBeenCalledWith(
      '/api/protected',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-token-123' }),
      }),
    );
  });

  it('throws when no id token available', async () => {
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: undefined },
    } as any);

    await expect(httpJsonAuth('/api/protected')).rejects.toThrow('Authentication required');
  });

  it('throws when fetchAuthSession rejects', async () => {
    mockFetchAuthSession.mockRejectedValue(new Error('Network error'));

    await expect(httpJsonAuth('/api/protected')).rejects.toThrow('Authentication required');
  });

  it('throws on non-ok response with error body', async () => {
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'token' } },
    } as any);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        statusText: 'Forbidden',
        json: async () => ({ error: 'Access denied' }),
      }),
    );

    await expect(httpJsonAuth('/api/protected')).rejects.toThrow('Access denied');
  });

  it('includes the response status on authenticated request errors', async () => {
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'token' } },
    } as any);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        json: async () => ({ error: 'Missing word' }),
      }),
    );

    await expect(httpJsonAuth('/api/protected')).rejects.toMatchObject({
      message: 'Missing word',
      status: 404,
    });
  });

  it('stringifies non-string error payloads for authenticated requests', async () => {
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'token' } },
    } as any);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        statusText: 'Forbidden',
        json: async () => ({ error: { code: 403 } }),
      }),
    );

    await expect(httpJsonAuth('/api/protected')).rejects.toThrow('{"code":403}');
  });

  it('caller headers override auth headers', async () => {
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'original-token' } },
    } as any);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));

    await httpJsonAuth('/api/protected', {
      headers: { Authorization: 'Bearer override-token' },
    });

    expect(global.fetch).toHaveBeenCalledWith(
      '/api/protected',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer override-token' }),
      }),
    );
  });

  it('throws a controlled error when an authenticated response is HTML', async () => {
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'token' } },
    } as any);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'text/html' }),
        text: async () => '<!doctype html>',
        json: async () => {
          throw new SyntaxError('Unexpected token <');
        },
      }),
    );

    await expect(httpJsonAuth('/api/protected')).rejects.toMatchObject({
      message: expect.stringContaining('Expected JSON response'),
      status: 200,
    });
  });

  describe('expectedUserId binding', () => {
    const sessionFor = (sub: string | undefined) => ({
      tokens: {
        idToken: {
          toString: () => `token-${sub}`,
          ...(sub === undefined ? {} : { payload: { sub } }),
        },
      },
    });

    it('sends the request when the token sub matches expectedUserId', async () => {
      mockFetchAuthSession.mockResolvedValue(sessionFor('user-a') as any);
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
      vi.stubGlobal('fetch', fetchMock);

      await httpJsonAuth('/api/protected', undefined, 'user-a');

      expect(fetchMock).toHaveBeenCalledWith(
        '/api/protected',
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: 'Bearer token-user-a' }),
        }),
      );
    });

    it('rejects without fetching when the token sub differs from expectedUserId', async () => {
      mockFetchAuthSession.mockResolvedValue(sessionFor('user-b') as any);
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
      vi.stubGlobal('fetch', fetchMock);

      await expect(httpJsonAuth('/api/protected', undefined, 'user-a')).rejects.toThrow(
        /account changed/i,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects without fetching when the token carries no sub', async () => {
      mockFetchAuthSession.mockResolvedValue(sessionFor(undefined) as any);
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
      vi.stubGlobal('fetch', fetchMock);

      await expect(httpJsonAuth('/api/protected', undefined, 'user-a')).rejects.toThrow(
        /account changed/i,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('applies the same expected-user guard to shared raw auth headers', async () => {
      mockFetchAuthSession.mockResolvedValue(sessionFor('user-b') as any);

      await expect(getAuthHeaders('user-a')).rejects.toThrow(/account changed/i);
      await expect(getAuthHeaders('user-b')).resolves.toMatchObject({
        Authorization: 'Bearer token-user-b',
      });
    });
  });

  describe('timeout handling', () => {
    it('aborts and rejects stalled httpJson requests after DEFAULT_HTTP_TIMEOUT_MS', async () => {
      vi.useFakeTimers();
      let capturedSignal: AbortSignal | undefined;
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
          capturedSignal = init?.signal as AbortSignal | undefined;
          return new Promise(() => {});
        }),
      );

      const pending = httpJson('/api/stalled');
      const assertion = expect(pending).rejects.toThrow('Request timed out');
      await vi.advanceTimersByTimeAsync(DEFAULT_HTTP_TIMEOUT_MS);
      await assertion;
      expect(capturedSignal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('aborts and rejects stalled httpJsonAuth requests and clears timers on success', async () => {
      vi.useFakeTimers();
      mockFetchAuthSession.mockResolvedValue({
        tokens: { idToken: { toString: () => 'token' } },
      } as any);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true }) }),
      );

      await expect(httpJsonAuth('/api/fast')).resolves.toEqual({ ok: true });
      expect(vi.getTimerCount()).toBe(0);

      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(() => new Promise(() => {})),
      );
      const stalled = httpJsonAuth('/api/stalled-auth');
      const assertion = expect(stalled).rejects.toThrow('Request timed out');
      await vi.advanceTimersByTimeAsync(DEFAULT_HTTP_TIMEOUT_MS);
      await assertion;
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
