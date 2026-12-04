import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('aws-amplify/auth', () => ({
  fetchAuthSession: vi.fn(),
}));

vi.mock('../../config', () => ({
  config: { api: { url: 'http://localhost:9005/api/' } },
}));

import { fetchAuthSession } from 'aws-amplify/auth';
import { llmClient, describeLlmError, type AnalysisFrame } from './index';
import { CredentialMutationOutcomeUnknown } from '../../utils/httpClient';

const mockFetchAuthSession = vi.mocked(fetchAuthSession);

/** Build a mocked SSE Response whose body delivers `chunks` as separate reads. */
function sseResponse(chunks: string[], ok = true, status = 200) {
  const encoder = new TextEncoder();
  let index = 0;
  return {
    ok,
    status,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: {
      getReader: () => ({
        read: async () =>
          index < chunks.length
            ? { done: false, value: encoder.encode(chunks[index++]) }
            : { done: true, value: undefined },
        cancel: async () => {},
      }),
    },
  };
}

describe('llmClient.generate', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
    fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof global.fetch;
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'mock-id-token' } },
    } as Awaited<ReturnType<typeof fetchAuthSession>>);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.resetAllMocks();
  });

  it('sends an authenticated JSON POST to the chat endpoint and returns the response', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        text: 'こんにちは',
        usage: { inputTokens: 3, outputTokens: 4, cachedInputTokens: 0, cacheWriteTokens: 0 },
      }),
    });

    const result = await llmClient.generate({
      provider: 'google',
      model: 'gemini-3.8-flash',
      system: 'You are helpful',
      messages: [{ role: 'user', content: 'Hello' }],
    });

    expect(result.text).toBe('こんにちは');
    expect(result.usage.outputTokens).toBe(4);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://localhost:9005/api/llm-chat');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer mock-id-token',
      'Content-Type': 'application/json',
    });
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({
      provider: 'google',
      model: 'gemini-3.8-flash',
      system: 'You are helpful',
      messages: [{ role: 'user', content: 'Hello' }],
    });
    expect(body).not.toHaveProperty('apiKey');
  });

  it('forwards the optional thinking field when provided', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        text: 'ok',
        usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0 },
      }),
    });

    await llmClient.generate({
      provider: 'anthropic',
      messages: [{ role: 'user', content: 'hi' }],
      thinking: 'low',
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body)).thinking).toBe('low');
  });

  it('rejects with the server error message and status on a non-ok response', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ error: 'Unsupported model' }),
    });

    const error = await llmClient
      .generate({ provider: 'openai', messages: [{ role: 'user', content: 'hi' }] })
      .catch((e) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('Unsupported model');
    expect(error.status).toBe(400);
  });

  const sessionFor = (sub: string | undefined) =>
    ({
      tokens: {
        idToken: {
          toString: () => `token-${sub}`,
          ...(sub === undefined ? {} : { payload: { sub } }),
        },
      },
    }) as Awaited<ReturnType<typeof fetchAuthSession>>;

  it('sends the request when the session token matches the expected user', async () => {
    mockFetchAuthSession.mockResolvedValue(sessionFor('user-a'));
    fetchMock.mockResolvedValueOnce({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ text: 'ok' }),
    });

    await llmClient.generate(
      { provider: 'google', messages: [{ role: 'user', content: 'hi' }] },
      'user-a',
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toMatchObject({ Authorization: 'Bearer token-user-a' });
  });

  it('rejects without fetching when the session token belongs to a different user', async () => {
    mockFetchAuthSession.mockResolvedValue(sessionFor('user-b'));

    await expect(
      llmClient.generate(
        {
          provider: 'google',
          messages: [{ role: 'user', content: 'A transcript' }],
        },
        'user-a',
      ),
    ).rejects.toThrow(/account changed/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not include the expected user in the provider payload', async () => {
    mockFetchAuthSession.mockResolvedValue(sessionFor('user-a'));
    fetchMock.mockResolvedValueOnce({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ text: 'ok' }),
    });

    await llmClient.generate(
      { provider: 'google', messages: [{ role: 'user', content: 'hi' }] },
      'user-a',
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty('expectedUserId');
    expect(body).not.toHaveProperty('userId');
    expect(body).toEqual({
      provider: 'google',
      messages: [{ role: 'user', content: 'hi' }],
    });
  });
});

describe('llmClient.credentialStatus', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
    fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof global.fetch;
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'mock-id-token' } },
    } as Awaited<ReturnType<typeof fetchAuthSession>>);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.resetAllMocks();
  });

  it('sends an authenticated GET to the credential-status endpoint and returns the payload', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        configuredProviders: ['google', 'openrouter'],
        revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
      }),
    });

    const result = await llmClient.credentialStatus();

    expect(result.configuredProviders).toEqual(['google', 'openrouter']);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://localhost:9005/api/credentials/llm');
    expect(init.method ?? 'GET').toBe('GET');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer mock-id-token' });
  });

  it('rejects with the server error message on a non-ok response', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 401,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ error: 'Unauthorized' }),
    });

    const error = await llmClient.credentialStatus().catch((e) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('Unauthorized');
    expect(error.status).toBe(401);
  });

  it('rejects a malformed 200 credential-status payload', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ configuredProviders: ['google'] }),
    });

    await expect(llmClient.credentialStatus()).rejects.toThrow(
      'invalid_llm_credential_status:revocationGenerations',
    );
  });
});

describe('llm credential mutation acknowledgements', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let originalFetch: typeof global.fetch;
  beforeEach(() => {
    originalFetch = global.fetch;
    fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof global.fetch;
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'mock-id-token' } },
    } as Awaited<ReturnType<typeof fetchAuthSession>>);
  });
  afterEach(() => {
    global.fetch = originalFetch;
    vi.resetAllMocks();
  });

  it.each(['save', 'remove'] as const)('refuses redirects for LLM %s', async (operation) => {
    fetchMock.mockRejectedValueOnce(new Error('synthetic-key'));
    const result =
      operation === 'save'
        ? llmClient.saveCredential('google', 'synthetic-key', null)
        : llmClient.removeCredential('google');
    const error = await result.catch((value) => value);
    expect(error).toBeInstanceOf(CredentialMutationOutcomeUnknown);
    expect(error.message).not.toContain('synthetic-key');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' });
  });

  it.each([
    ['save', true],
    ['remove', false],
  ])(
    'treats a matching 202 %s acknowledgement as an unknown outcome',
    async (operation, configured) => {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ provider: 'google', configured }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        }),
      );
      const result =
        operation === 'save'
          ? llmClient.saveCredential('google', 'synthetic-key', null)
          : llmClient.removeCredential('google');
      await expect(result).rejects.toBeInstanceOf(CredentialMutationOutcomeUnknown);
    },
  );

  it('accepts only the expected provider and configured state for save and remove', async () => {
    for (const body of [
      null,
      {},
      { provider: 'openai', configured: true },
      { provider: 'google', configured: false },
    ]) {
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => body });
      await expect(
        llmClient.saveCredential('google', 'submitted-key-sentinel', null),
      ).rejects.toBeInstanceOf(CredentialMutationOutcomeUnknown);
    }
    for (const body of [
      {},
      { provider: 'google', configured: true },
      { provider: 'openai', configured: false },
    ]) {
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => body });
      await expect(llmClient.removeCredential('google')).rejects.toBeInstanceOf(
        CredentialMutationOutcomeUnknown,
      );
    }
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ provider: 'google', configured: true }),
    });
    await expect(llmClient.saveCredential('google', 'synthetic', null)).resolves.toEqual({
      provider: 'google',
      configured: true,
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ provider: 'google', configured: false }),
    });
    await expect(llmClient.removeCredential('google')).resolves.toEqual({
      provider: 'google',
      configured: false,
    });
  });
});

describe('llmClient.analyzeSentenceStream', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
    fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof global.fetch;
    mockFetchAuthSession.mockResolvedValue({
      tokens: { idToken: { toString: () => 'mock-id-token' } },
    } as Awaited<ReturnType<typeof fetchAuthSession>>);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.resetAllMocks();
  });

  const startStream = async (response: unknown) => {
    fetchMock.mockResolvedValueOnce(response);
    const events: AnalysisFrame[] = [];
    await llmClient.analyzeSentenceStream(
      {
        sentence: '日本語を勉強しています',
        provider: 'google',
        model: 'gemini-3.8-flash',
      },
      (frame) => events.push(frame),
    );
    return events;
  };

  it('sends an authenticated POST with the provider snapshot', async () => {
    await startStream(sseResponse(['data: {"type":"done"}\n\n']));

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://localhost:9005/api/my-dictionaries/analyze');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer mock-id-token',
      'Content-Type': 'application/json',
    });
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({
      sentence: '日本語を勉強しています',
      provider: 'google',
      model: 'gemini-3.8-flash',
    });
    expect(body).not.toHaveProperty('apiKey');
  });

  it('binds deferred token acquisition to the initiating subject before any analysis request', async () => {
    let resolveSession!: (_value: Awaited<ReturnType<typeof fetchAuthSession>>) => void;
    mockFetchAuthSession.mockImplementation(
      () => new Promise((resolve) => (resolveSession = resolve)),
    );
    fetchMock.mockResolvedValueOnce(sseResponse(['data: {"type":"done"}\n\n']));

    const streamPromise = llmClient.analyzeSentenceStream(
      { sentence: '日本語', provider: 'google' },
      () => {},
      'user-a',
    );
    resolveSession({
      tokens: {
        idToken: { toString: () => 'user-b-token', payload: { sub: 'user-b' } },
      },
    } as Awaited<ReturnType<typeof fetchAuthSession>>);

    await expect(streamPromise).rejects.toThrow('Account changed during request');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards an explicit thinking override in the request body', async () => {
    fetchMock.mockResolvedValueOnce(sseResponse(['data: {"type":"done"}\n\n']));

    await llmClient.analyzeSentenceStream(
      {
        sentence: '日本語',
        provider: 'google',
        model: 'gemini-3.8-flash',
        thinking: 'high',
      },
      () => {},
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body)).thinking).toBe('high');
  });

  it('delivers frames in order and resolves on done (buffered single-chunk body)', async () => {
    // Deployed API Gateway/CloudFront buffer the whole response into one body
    // chunk; the same line-splitting logic must parse it.
    const events = await startStream(
      sseResponse([
        'data: {"type":"metadata","sentence":"日本語を勉強しています","provider":"google","model":"gemini-3.8-flash"}\n\n' +
          'data: {"type":"chunk","text":"This means "}\n\n' +
          'data: {"type":"chunk","text":"studying Japanese."}\n\n' +
          'data: {"type":"done"}\n\n',
      ]),
    );

    expect(events).toEqual([
      {
        type: 'metadata',
        sentence: '日本語を勉強しています',
        provider: 'google',
        model: 'gemini-3.8-flash',
      },
      { type: 'chunk', text: 'This means ' },
      { type: 'chunk', text: 'studying Japanese.' },
    ]);
  });

  it('reassembles frames split across reads, including a UTF-8 character split mid-stream', async () => {
    const whole = 'data: {"type":"chunk","text":"日本語"}\n\n' + 'data: {"type":"done"}\n\n';
    // Split at byte offsets that cut mid-frame and inside a multi-byte char
    // (日 at bytes 27..29 of the encoded whole).
    const bytes = new TextEncoder().encode(whole);
    const reads = [bytes.slice(0, 24), bytes.slice(24, 28), bytes.slice(28)];

    const events: AnalysisFrame[] = [];
    let index = 0;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: {
        getReader: () => ({
          read: async () =>
            index < reads.length
              ? { done: false, value: reads[index++] }
              : { done: true, value: undefined },
          cancel: async () => {},
        }),
      },
    });
    await llmClient.analyzeSentenceStream({ sentence: '日本語', provider: 'google' }, (frame) =>
      events.push(frame),
    );

    expect(events).toEqual([{ type: 'chunk', text: '日本語' }]);
  });

  it('flushes a trailing data: line that has no final newline', async () => {
    const events: AnalysisFrame[] = [];
    fetchMock.mockResolvedValueOnce(sseResponse(['data: {"type":"chunk","text":"tail text"}']));
    // Direct call without provider snapshot fields to keep the test focused.
    await llmClient
      .analyzeSentenceStream({ sentence: 's', provider: 'google' }, (f) => events.push(f))
      .catch(() => events.push({ type: 'chunk', text: '__rejected__' }));

    // No done frame follows the flushed chunk, so the stream must reject —
    // but only AFTER the trailing frame was delivered.
    expect(events[0]).toEqual({ type: 'chunk', text: 'tail text' });
    expect(events[events.length - 1]).toEqual({ type: 'chunk', text: '__rejected__' });
  });

  it('rejects when the body ends without a done frame', async () => {
    fetchMock.mockResolvedValueOnce(
      sseResponse(['data: {"type":"metadata","sentence":"s","provider":"google","model":"m"}\n\n']),
    );

    await expect(
      llmClient.analyzeSentenceStream({ sentence: 's', provider: 'google' }, () => {}),
    ).rejects.toThrow(/ended without completion/i);
  });

  it('rejects with the error frame message', async () => {
    fetchMock.mockResolvedValueOnce(
      sseResponse(['data: {"type":"error","error":"Google request failed (401)"}\n\n']),
    );

    await expect(
      llmClient.analyzeSentenceStream({ sentence: 's', provider: 'google' }, () => {}),
    ).rejects.toThrow('Google request failed (401)');
  });

  it('skips malformed lines without swallowing later valid frames', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const events = await startStream(
      sseResponse([
        'data: {"type":"metadata","sentence":"s","provider":"google","model":"m"}\n\n',
        'data: {invalid-json}\n\n',
        'data: {"type":"chunk","text":"still valid"}\n\n',
        'data: {"type":"done"}\n\n',
      ]),
    );

    expect(consoleErrorSpy).toHaveBeenCalled();
    expect(events).toEqual([
      { type: 'metadata', sentence: 's', provider: 'google', model: 'm' },
      { type: 'chunk', text: 'still valid' },
    ]);
    consoleErrorSpy.mockRestore();
  });

  it('rejects with the JSON error message on a non-ok response', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ error: 'LLM API key not configured. Add a key in Settings.' }),
    });

    await expect(
      llmClient.analyzeSentenceStream({ sentence: 's', provider: 'anthropic' }, () => {}),
    ).rejects.toThrow('LLM API key not configured. Add a key in Settings.');
  });

  it('rejects when there is no response body', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: null,
    });

    await expect(
      llmClient.analyzeSentenceStream({ sentence: 's', provider: 'google' }, () => {}),
    ).rejects.toThrow('No response body');
  });

  it('rejects when no auth token is available', async () => {
    mockFetchAuthSession.mockResolvedValue({
      tokens: {},
    } as Awaited<ReturnType<typeof fetchAuthSession>>);

    await expect(
      llmClient.analyzeSentenceStream({ sentence: 's', provider: 'google' }, () => {}),
    ).rejects.toThrow('Authentication required');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('describeLlmError', () => {
  it('maps a 504 gateway timeout to a helpful message', () => {
    const error = Object.assign(new Error('Gateway Timeout'), { status: 504 });
    expect(describeLlmError(error)).toBe(
      'The AI provider timed out before responding. Try a shorter request or a lighter model.',
    );
  });

  it('maps a provider timeout carried in an SSE error frame to the hint', () => {
    // Provider deadline failures surface as sanitized '<provider> request
    // timed out' errors (HTTP 502 or SSE error frames), never a gateway 504.
    expect(describeLlmError(new Error('Google request timed out'))).toBe(
      'The AI provider timed out before responding. Try a shorter request or a lighter model.',
    );
  });

  it('does not mistake an ordinary provider failure for a timeout', () => {
    expect(describeLlmError(new Error('OpenAI request failed (502)'))).toBe(
      'OpenAI request failed (502)',
    );
  });

  it('passes through ordinary error messages', () => {
    expect(describeLlmError(new Error('Unsupported model'))).toBe('Unsupported model');
  });

  it('falls back for non-Error values', () => {
    expect(describeLlmError(undefined, 'Failed to get AI response')).toBe(
      'Failed to get AI response',
    );
  });
});
