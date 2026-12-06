import { describe, test, expect, beforeEach, vi } from 'bun:test';
import { Hono } from 'hono';
import { LLM_PROVIDER_REGISTRY, PREFERENCES_READ_CONTRACT } from '@vela/common/contracts/llm';
import type { Env } from '../../src/types';
import { profiles } from '../../src/routes/profiles';
import { COMMITTED_WITHOUT_PROJECTION } from '../../src/dynamodb';
import { PreferencesReadSchema } from '../../src/profile-preferences';

const mockProfilesDb = {
  get: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  claimUsername: vi.fn(),
};

vi.mock('../../src/dynamodb', () => ({
  profiles: mockProfilesDb,
}));

// Mock auth middleware to always pass in tests
vi.mock('../../src/middleware/auth', () => ({
  requireAuth: async (_c: any, next: any) => {
    _c.set('userId', 'test-user');
    _c.set('userEmail', 'user@example.com');
    await next();
  },
  AuthContext: {},
}));

function createTestApp(env: Env = {}) {
  const app = new Hono<{ Bindings: Env }>();

  app.use('*', async (c, next) => {
    c.env = c.env || {};
    Object.assign(c.env, env);
    await next();
  });

  app.route('/', profiles(env));

  return app;
}

const serializeLogArg = (arg: unknown): string => {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  try {
    return (
      JSON.stringify(arg, (_key, value) =>
        value instanceof Error
          ? { name: value.name, message: value.message, stack: value.stack }
          : value,
      ) ?? String(arg)
    );
  } catch {
    return String(arg);
  }
};

test('profile log serializer exposes nested Error messages to secret assertions', () => {
  expect(serializeLogArg({ error: new Error('sk-nested-log-sentinel') })).toContain(
    'sk-nested-log-sentinel',
  );
});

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

describe('Profiles Route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('GET / should not 500 when stored preferences include legacy keys', async () => {
    mockProfilesDb.get.mockResolvedValueOnce({
      user_id: 'test-user',
      email: 'user@example.com',
      username: 'u1',
      avatar_url: null,
      native_language: 'en',
      current_level: 1,
      total_experience: 0,
      learning_streak: 0,
      preferences: {
        dailyLessonGoal: 7,
        lessonDurationMinutes: 10,
        legacyFlag: true,
        someOldSetting: 'x',
      },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    const app = createTestApp({});
    const req = new Request('http://localhost/?user_id=test-user');
    const res = await app.request(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.profile).toBeTruthy();
    expect(json.profile.preferences).toBeTruthy();

    // Unknown keys should be stripped from the response
    expect(json.profile.preferences.legacyFlag).toBeUndefined();
    expect(json.profile.preferences.someOldSetting).toBeUndefined();

    // Known keys should be present
    expect(json.profile.preferences.dailyLessonGoal).toBe(7);
    expect(json.profile.preferences.lessonDurationMinutes).toBe(10);

    // GET should be idempotent and not write
    expect(mockProfilesDb.update).not.toHaveBeenCalled();
  });

  test('GET / returns 403 when user_id does not match authenticated user', async () => {
    const app = createTestApp();
    const res = await app.request('/?user_id=other-user');
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('Forbidden');
  });

  test('GET / creates profile when profile does not exist', async () => {
    mockProfilesDb.get.mockResolvedValueOnce(null);
    mockProfilesDb.create.mockResolvedValueOnce(undefined);
    const app = createTestApp();
    const res = await app.request('/?user_id=test-user');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { profile: { user_id: string } };
    expect(body.profile.user_id).toBe('test-user');
    expect(mockProfilesDb.create).toHaveBeenCalledTimes(1);
  });

  test('GET / returns the existing profile when concurrent creation wins', async () => {
    mockProfilesDb.get.mockResolvedValueOnce(null).mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { darkMode: true },
    });
    mockProfilesDb.create.mockRejectedValueOnce(
      Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' }),
    );
    const res = await createTestApp().request('/?user_id=test-user');
    expect(res.status).toBe(200);
    expect((await res.json()).profile.preferences.darkMode).toBe(true);
  });

  test('GET / returns 500 on DynamoDB error', async () => {
    mockProfilesDb.get.mockRejectedValueOnce(new Error('DDB error'));
    const app = createTestApp();
    const res = await app.request('/?user_id=test-user');
    expect(res.status).toBe(500);
  });

  test('PUT /update updates profile successfully', async () => {
    mockProfilesDb.update.mockResolvedValueOnce({
      user_id: 'test-user',
      username: 'new-name',
      profile_revision: 1,
      updated_at: new Date().toISOString(),
    });
    const app = createTestApp();
    const res = await app.request('/update', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'test-user', username: 'new-name' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      profile?: { username?: string; profile_revision?: number };
    };
    expect(body.success).toBe(true);
    expect(body.profile?.username).toBe('new-name');
    expect(body.profile?.profile_revision).toBe(1);
    // The success response is pre-serialized with an explicit content type.
    expect(res.headers.get('content-type')).toBe('application/json; charset=UTF-8');
  });

  test('PUT /update serializes a committed success response once', async () => {
    mockProfilesDb.update.mockResolvedValueOnce({
      user_id: 'test-user',
      username: 'new-name',
      profile_revision: 1,
      updated_at: new Date().toISOString(),
    });
    const requestBody = JSON.stringify({ user_id: 'test-user', username: 'new-name' });
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    let res: Response;
    let successBodySerializationCount = 0;
    try {
      res = await createTestApp().request('/update', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: requestBody,
      });
      successBodySerializationCount = stringifySpy.mock.calls.filter(
        ([value]) =>
          typeof value === 'object' &&
          value !== null &&
          (value as { success?: unknown }).success === true,
      ).length;
    } finally {
      stringifySpy.mockRestore();
    }
    expect(res.status).toBe(200);
    expect(successBodySerializationCount).toBe(1);
  });

  test('PUT /update returns 403 when user_id does not match', async () => {
    const app = createTestApp();
    const res = await app.request('/update', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'other-user', username: 'hacker' }),
    });
    expect(res.status).toBe(403);
  });

  test('PUT /update rejects unversioned and conflicting preference writes', async () => {
    const app = createTestApp();
    const request = (body: object) =>
      app.request('/update', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await request({ user_id: 'test-user', preferences: {} })).status).toBe(428);
    mockProfilesDb.update.mockRejectedValueOnce(
      Object.assign(new Error('conflict'), { name: 'ConditionalCheckFailedException' }),
    );
    expect(
      (await request({ user_id: 'test-user', preferences: {}, expected_preferences_version: null }))
        .status,
    ).toBe(409);
  });

  test('POST /create creates a new profile', async () => {
    mockProfilesDb.get.mockResolvedValueOnce(null);
    mockProfilesDb.create.mockResolvedValueOnce(undefined);
    const app = createTestApp();
    const res = await app.request('/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'test-user', email: 'test@example.com' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean };
    expect(body.success).toBe(true);
  });

  test('POST /create returns success when profile already exists', async () => {
    mockProfilesDb.get.mockResolvedValueOnce({ user_id: 'test-user', username: 'existing' });
    const app = createTestApp();
    const res = await app.request('/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'test-user' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { message: string };
    expect(body.message).toContain('already exists');
  });

  test('POST /create updates username when profile exists without username', async () => {
    mockProfilesDb.get.mockResolvedValueOnce({ user_id: 'test-user', username: null });
    mockProfilesDb.claimUsername.mockResolvedValueOnce({ user_id: 'test-user' });
    const app = createTestApp();
    const res = await app.request('/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'test-user', username: 'new-username' }),
    });
    expect(res.status).toBe(200);
    expect(mockProfilesDb.claimUsername).toHaveBeenCalledTimes(1);
    expect(mockProfilesDb.claimUsername).toHaveBeenCalledWith('test-user', 'new-username');
  });

  test('POST /create applies the supplied username when a concurrent create wins', async () => {
    mockProfilesDb.get
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ user_id: 'test-user', username: null });
    mockProfilesDb.create.mockRejectedValueOnce(
      Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' }),
    );
    mockProfilesDb.claimUsername.mockResolvedValueOnce({ user_id: 'test-user' });
    const app = createTestApp();
    const res = await app.request('/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'test-user', username: 'oauth-name' }),
    });
    expect(res.status).toBe(200);
    expect(mockProfilesDb.claimUsername).toHaveBeenCalledWith('test-user', 'oauth-name');
  });

  test('POST /create does not overwrite a username after a create conflict', async () => {
    mockProfilesDb.get
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ user_id: 'test-user', username: 'taken-name' });
    mockProfilesDb.create.mockRejectedValueOnce(
      Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' }),
    );
    const app = createTestApp();
    const res = await app.request('/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'test-user', username: 'oauth-name' }),
    });
    expect(res.status).toBe(200);
    expect(mockProfilesDb.claimUsername).not.toHaveBeenCalled();
  });

  test('POST /create still succeeds when a concurrent write wins the username claim', async () => {
    mockProfilesDb.get
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ user_id: 'test-user', username: null });
    mockProfilesDb.create.mockRejectedValueOnce(
      Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' }),
    );
    // The claim loses the interleaving — a username was set after the re-read.
    mockProfilesDb.claimUsername.mockResolvedValueOnce(null);
    const app = createTestApp();
    const res = await app.request('/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'test-user', username: 'oauth-name' }),
    });
    expect(res.status).toBe(200);
  });

  test('POST /create still succeeds when the username claim loses on an existing profile', async () => {
    mockProfilesDb.get.mockResolvedValueOnce({ user_id: 'test-user', username: null });
    mockProfilesDb.claimUsername.mockResolvedValueOnce(null);
    const app = createTestApp();
    const res = await app.request('/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'test-user', username: 'oauth-name' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { message: string };
    expect(body.message).toContain('already exists');
  });

  test('POST /create returns 403 when user_id does not match', async () => {
    const app = createTestApp();
    const res = await app.request('/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'other-user' }),
    });
    expect(res.status).toBe(403);
  });

  test('GET / normalizes out-of-range preference values to fallback', async () => {
    mockProfilesDb.get.mockResolvedValueOnce({
      user_id: 'test-user',
      email: null,
      username: null,
      preferences: {
        dailyGoal: 9999,
        dailyLessonGoal: 0,
        lessonDurationMinutes: 200,
        todayStudyTime: -5,
      },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const app = createTestApp();
    const res = await app.request('/?user_id=test-user');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { profile: { preferences: Record<string, number> } };
    expect(body.profile.preferences.dailyGoal).toBe(30);
    expect(body.profile.preferences.dailyLessonGoal).toBe(5);
    expect(body.profile.preferences.lessonDurationMinutes).toBe(6);
    expect(body.profile.preferences.todayStudyTime).toBe(0);
  });

  test('GET / returns 500 when stored preferences fail validation', async () => {
    mockProfilesDb.get.mockResolvedValueOnce({
      user_id: 'test-user',
      email: null,
      username: null,
      preferences: { difficulty: 123 },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const app = createTestApp();
    const res = await app.request('/?user_id=test-user');
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('Invalid preferences');
  });

  test('PUT /update normalizes and persists valid preferences', async () => {
    mockProfilesDb.update.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { dailyGoal: 30 },
      updated_at: new Date().toISOString(),
    });
    const app = createTestApp();
    const res = await app.request('/update', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: 'test-user',
        expected_preferences_version: null,
        preferences: { dailyGoal: 30 },
      }),
    });
    expect(res.status).toBe(200);
    expect(mockProfilesDb.update).toHaveBeenCalledWith(
      'test-user',
      expect.objectContaining({
        preferences: expect.objectContaining({ dailyGoal: 30 }),
      }),
      null,
      { readCommitted: true },
    );
  });

  test('PUT /update returns the committed update when stored preferences fail sanitization', async () => {
    mockProfilesDb.update.mockResolvedValueOnce({
      user_id: 'test-user',
      username: 'new-name',
      preferences: { difficulty: 123 },
      profile_revision: 1,
      updated_at: new Date().toISOString(),
    });
    const app = createTestApp();
    const res = await app.request('/update', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'test-user', username: 'new-name' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      profile: { username: string };
    };
    expect(body.success).toBe(true);
    expect(body.profile.username).toBe('new-name');
  });

  test('PUT /update returns the committed update when stored preferences cannot be normalized', async () => {
    // Number({ toString: 0 }) throws a TypeError — a committed update must
    // still succeed even when a stored preference cannot be coerced.
    mockProfilesDb.update.mockResolvedValueOnce({
      user_id: 'test-user',
      username: 'new-name',
      preferences: { dailyGoal: { toString: 0 } },
      profile_revision: 1,
      updated_at: new Date().toISOString(),
    });
    const app = createTestApp();
    const res = await app.request('/update', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'test-user', username: 'new-name' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      profile: { username: string; preferences: { dailyGoal: number } };
    };
    expect(body.success).toBe(true);
    expect(body.profile.username).toBe('new-name');
    expect(body.profile.preferences.dailyGoal).toBe(30);
  });

  test('PUT /update returns 500 on DynamoDB update error', async () => {
    mockProfilesDb.update.mockRejectedValueOnce(new Error('DDB update failed'));
    const app = createTestApp();
    const res = await app.request('/update', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'test-user', username: 'new-name' }),
    });
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('Failed to update profile');
  });

  test('POST /create returns 500 on DynamoDB create error', async () => {
    mockProfilesDb.get.mockResolvedValueOnce(null);
    mockProfilesDb.create.mockRejectedValueOnce(new Error('DDB create failed'));
    const app = createTestApp();
    const res = await app.request('/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'test-user' }),
    });
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('Failed to create profile');
  });

  const putUpdate = (body: object) =>
    createTestApp().request('/update', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  const validLlm = {
    thinking: { 'gemini-3.8-flash': 'high' as const },
    defaultModel: { provider: 'google' as const, model: 'gemini-3.8-flash' },
  };

  test('PUT→GET round-trips secret-free llm settings, darkMode, and learning preferences', async () => {
    // Stateful fake mirroring dynamodb.update: top-level SET semantics, a new
    // preferences_version for versioned writes, and ALL_NEW returned. GET reads
    // exactly what PUT persisted, so the round trip fails if persistence — not
    // just the response projection — drops or adds anything.
    const stored: Record<string, unknown> = {
      user_id: 'test-user',
      preferences: {},
      profile_revision: 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    mockProfilesDb.get.mockImplementation(async () => structuredClone(stored));
    mockProfilesDb.update.mockImplementation(
      async (
        _userId: string,
        updates: Record<string, unknown>,
        expectedVersion?: string | null,
      ) => {
        let applied = updates;
        if (expectedVersion !== undefined) {
          if (expectedVersion === null && 'preferences_version' in stored) {
            throw Object.assign(new Error('conflict'), { name: 'ConditionalCheckFailedException' });
          }
          if (expectedVersion !== null && stored.preferences_version !== expectedVersion) {
            throw Object.assign(new Error('conflict'), { name: 'ConditionalCheckFailedException' });
          }
          applied = { ...updates, preferences_version: 'committed-version-1' };
        }
        Object.assign(stored, applied);
        return structuredClone(stored);
      },
    );

    // todayStudyTime 12 is a non-default value that can only reach the GET
    // response by flowing through the persistence fake.
    const put = await putUpdate({
      user_id: 'test-user',
      expected_preferences_version: null,
      llm_write_contract: PREFERENCES_READ_CONTRACT,
      preferences: { dailyGoal: 30, darkMode: true, todayStudyTime: 12, llm: validLlm },
    });
    expect(put.status).toBe(200);
    const putJson = await put.json();
    expect(putJson.profile.preferences.llm).toEqual(validLlm);
    expect(putJson.profile.preferences_read_contract).toBe(PREFERENCES_READ_CONTRACT);
    expect(JSON.stringify(putJson)).not.toContain('apiKey');

    // The write marker is response metadata: persistence must not carry it.
    expect(stored).not.toHaveProperty('preferences_read_contract');
    expect(stored).not.toHaveProperty('llm_write_contract');
    expect(stored.preferences_version).toBe('committed-version-1');

    const get = await createTestApp().request('/?user_id=test-user');
    expect(get.status).toBe(200);
    const getJson = await get.json();
    expect(getJson.profile.preferences).toEqual({
      dailyGoal: 30,
      dailyLessonGoal: 5,
      lessonDurationMinutes: 6,
      todayStudyTime: 12,
      darkMode: true,
      llm: validLlm,
    });
    expect(getJson.profile.preferences_read_contract).toBe(PREFERENCES_READ_CONTRACT);
    expect(JSON.stringify(getJson)).not.toContain('apiKey');
  });

  test.each([
    ['nested keys', { llm: { ...validLlm, keys: { google: 'sk-nested-sentinel' } } }],
    ['retired top-level llm_keys', { llm_keys: { google: 'sk-top-sentinel' } }],
  ])(
    'rejects a retired secret-bearing %s payload before stripping or persistence',
    async (_name, extra) => {
      const sentinel = JSON.stringify(extra);
      const { result: res, logged } = await withConsoleCapture(() =>
        putUpdate({
          user_id: 'test-user',
          expected_preferences_version: null,
          preferences: { dailyGoal: 30, ...extra },
        }),
      );
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body).toEqual({ error: 'Invalid profile update' });
      expect(JSON.stringify(body)).not.toContain('sk-');
      expect(JSON.stringify(body)).not.toContain(sentinel);
      expect(logged).not.toContain('sk-');
      expect(logged).not.toContain('ZodError');
      expect(mockProfilesDb.update).not.toHaveBeenCalled();
    },
  );

  test('rejects an unknown strict llm property without echoing its sentinel name', async () => {
    const sentinelProperty = 'sk_unknown_property_sentinel';
    const { result: res, logged } = await withConsoleCapture(() =>
      putUpdate({
        user_id: 'test-user',
        expected_preferences_version: null,
        preferences: { llm: { ...validLlm, [sentinelProperty]: 'x' } },
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body).toEqual({ error: 'Invalid profile update' });
    expect(JSON.stringify(body)).not.toContain(sentinelProperty);
    expect(logged).not.toContain(sentinelProperty);
    expect(logged).not.toContain('ZodError');
    expect(mockProfilesDb.update).not.toHaveBeenCalled();
  });

  test('GET / normalizes an absent stored revision to 0 without mutating', async () => {
    mockProfilesDb.get.mockResolvedValueOnce({ user_id: 'test-user', username: 'legacy' });
    const res = await createTestApp().request('/?user_id=test-user');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.profile.profile_revision).toBe(0);
    expect(mockProfilesDb.create).not.toHaveBeenCalled();
    expect(mockProfilesDb.update).not.toHaveBeenCalled();
  });

  test('GET / auto-creates a profile with revision 0', async () => {
    mockProfilesDb.get.mockResolvedValueOnce(null);
    mockProfilesDb.create.mockResolvedValueOnce(undefined);
    const res = await createTestApp().request('/?user_id=test-user');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.profile.profile_revision).toBe(0);
    expect(mockProfilesDb.create).toHaveBeenCalledWith(
      expect.objectContaining({ profile_revision: 0 }),
    );
  });

  test('GET / returns a sanitized 500 for an invalid stored revision', async () => {
    const { result: res, logged } = await withConsoleCapture(async () => {
      mockProfilesDb.get.mockResolvedValueOnce({
        user_id: 'test-user',
        profile_revision: 'corrupt-revision-sentinel',
      });
      return createTestApp().request('/?user_id=test-user');
    });
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain('corrupt-revision-sentinel');
    expect(logged).not.toContain('corrupt-revision-sentinel');
  });

  test('POST /create writes revision 0 on the new profile', async () => {
    mockProfilesDb.get.mockResolvedValueOnce(null);
    mockProfilesDb.create.mockResolvedValueOnce(undefined);
    const res = await createTestApp().request('/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'test-user' }),
    });
    expect(res.status).toBe(200);
    expect(mockProfilesDb.create).toHaveBeenCalledWith(
      expect.objectContaining({ profile_revision: 0 }),
    );
  });

  test('PUT /update rejects a client-supplied profile_revision with 400', async () => {
    const res = await putUpdate({
      user_id: 'test-user',
      username: 'new-name',
      profile_revision: 7,
    });
    expect(res.status).toBe(400);
    expect(mockProfilesDb.update).not.toHaveBeenCalled();
  });

  test('PUT /update returns the rotated version and revision on a successful preference save', async () => {
    mockProfilesDb.update.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { darkMode: true },
      preferences_version: 'rotated-uuid',
      profile_revision: 5,
    });
    const res = await putUpdate({
      user_id: 'test-user',
      expected_preferences_version: null,
      preferences: { darkMode: true },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.profile.profile_revision).toBe(5);
    expect(body.profile.preferences_version).toBe('rotated-uuid');
  });

  test('PUT /update bumps the revision on a non-preference save without rotating the version', async () => {
    mockProfilesDb.update.mockResolvedValueOnce({
      user_id: 'test-user',
      username: 'new-name',
      profile_revision: 3,
    });
    const res = await putUpdate({
      user_id: 'test-user',
      username: 'new-name',
      expected_preferences_version: '00000000-0000-7000-8000-000000000000',
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.profile.profile_revision).toBe(3);
    // Undefined CAS token: no preferences_version rotation, even when the
    // scalar-only request carries a stale copy of the CAS field.
    expect(mockProfilesDb.update.mock.calls[0]?.[2]).toBeUndefined();
    expect(mockProfilesDb.update.mock.calls[0]?.[3]).toEqual({ readCommitted: true });
  });

  test('PUT /update returns success without profile when committed revision metadata is invalid', async () => {
    const { result: res, logged } = await withConsoleCapture(async () => {
      mockProfilesDb.update.mockResolvedValueOnce({
        user_id: 'test-user',
        username: 'new-name',
        profile_revision: 'corrupt-revision-sentinel',
      });
      return putUpdate({ user_id: 'test-user', username: 'new-name' });
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body).not.toHaveProperty('profile');
    expect(JSON.stringify(body)).not.toContain('corrupt-revision-sentinel');
    expect(logged).not.toContain('corrupt-revision-sentinel');
  });

  test('POST /create rejects a client-supplied profile_revision with a sanitized 400 and writes nothing', async () => {
    const res = await createTestApp().request('/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'test-user', profile_revision: 7 }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    // Sanitized: a fixed error shape, no echoes of the rejected value.
    expect(body).toEqual({ error: 'Invalid profile creation' });
    expect(JSON.stringify(body)).not.toContain('profile_revision is read-only');
    expect(mockProfilesDb.get).not.toHaveBeenCalled();
    expect(mockProfilesDb.create).not.toHaveBeenCalled();
    expect(mockProfilesDb.claimUsername).not.toHaveBeenCalled();
    expect(mockProfilesDb.update).not.toHaveBeenCalled();
  });

  test('PUT /update reports committed success when the committed projection fails JSON serialization', async () => {
    // Distinct from the undecodable-revision case: here the revision is valid
    // and sanitization passes, but a stored non-JSON value (a large integer
    // the DynamoDB SDK decodes as bigint) makes Hono's JSON serialization
    // throw. The write is committed, so the response must stay a success
    // without a profile instead of a 500 after the fact.
    const errorCalls: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errorCalls.push(args.map(serializeLogArg).join(' '));
    });
    let res: Response;
    try {
      mockProfilesDb.update.mockResolvedValueOnce({
        user_id: 'test-user',
        username: 'new-name',
        total_experience: BigInt(2) ** 70n,
        profile_revision: 4,
      });
      res = await putUpdate({ user_id: 'test-user', username: 'new-name' });
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(200);
    // Exactly { success: true }: the committed save is never reported failed.
    expect(await res.json()).toEqual({ success: true });
    expect(errorCalls).toEqual(['Committed profile response serialization failed']);
  });

  test('PUT /update reports committed success when the stored preferences getter throws', async () => {
    // A committed profile whose preferences accessor throws must not turn the
    // already-durable save into a 500: the post-commit boundary answers with a
    // success without a profile and one fixed, payload-free diagnostic.
    const errorCalls: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errorCalls.push(args.map(serializeLogArg).join(' '));
    });
    let res: Response;
    try {
      const committed: Record<string, unknown> = {
        user_id: 'test-user',
        username: 'new-name',
        profile_revision: 4,
      };
      Object.defineProperty(committed, 'preferences', {
        enumerable: true,
        get() {
          throw new Error('preferences accessor boom');
        },
      });
      mockProfilesDb.update.mockResolvedValueOnce(committed);
      res = await putUpdate({ user_id: 'test-user', username: 'new-name' });
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(errorCalls).toEqual(['Committed profile response construction failed']);
  });

  test('PUT /update reports committed success when the update resolves undefined', async () => {
    // Spy on console.error only: the route factory's own console.log noise is
    // not part of this contract. The captured calls must be exactly one fixed
    // diagnostic — no raw payload, nothing else.
    const errorCalls: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errorCalls.push(args.map(serializeLogArg).join(' '));
    });
    let res: Response;
    try {
      mockProfilesDb.update.mockResolvedValueOnce(undefined);
      res = await putUpdate({ user_id: 'test-user', username: 'new-name' });
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(200);
    // Exact body: a committed write is never reported as failed.
    expect(await res.json()).toEqual({ success: true });
    expect(errorCalls).toEqual(['Committed profile projection is unavailable']);
  });

  test('PUT /update treats a projection without a revision attribute as unusable metadata', async () => {
    const { result: res } = await withConsoleCapture(async () => {
      mockProfilesDb.update.mockResolvedValueOnce({ user_id: 'test-user', username: 'new-name' });
      return putUpdate({ user_id: 'test-user', username: 'new-name' });
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
  });

  test('PUT /update reports committed success on the committed-without-projection sentinel', async () => {
    // Guard against a vacuous pass: the sentinel must be the real module symbol.
    expect(typeof COMMITTED_WITHOUT_PROJECTION).toBe('symbol');
    // console.error only, so the route factory's console.log noise is excluded:
    // the sentinel must produce exactly one fixed diagnostic.
    const errorCalls: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errorCalls.push(args.map(serializeLogArg).join(' '));
    });
    let res: Response;
    try {
      mockProfilesDb.update.mockResolvedValueOnce(COMMITTED_WITHOUT_PROJECTION);
      res = await putUpdate({ user_id: 'test-user', username: 'new-name' });
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(200);
    // Exactly { success: true }: no profile key, no raw projection data.
    expect(await res.json()).toEqual({ success: true });
    expect(errorCalls).toEqual(['Committed profile projection is unavailable']);
  });

  test('PUT /update keeps a valid revision on the omitted-preferences projection', async () => {
    mockProfilesDb.update.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { difficulty: 123 },
      profile_revision: 6,
    });
    const res = await putUpdate({ user_id: 'test-user', username: 'new-name' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.profile).not.toHaveProperty('preferences');
    expect(body.profile.profile_revision).toBe(6);
  });

  test('GET / drops a corrupted non-object llm subtree without failing', async () => {
    mockProfilesDb.get.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { llm: 'corrupt' },
    });
    const res = await createTestApp().request('/?user_id=test-user');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.profile.preferences.llm).toBeUndefined();
    expect(body.profile.preferences_read_contract).toBe(PREFERENCES_READ_CONTRACT);
  });

  test('GET / never returns legacy stored keys but keeps valid non-secret llm settings', async () => {
    const secret = 'sk-stored-profile-sentinel';
    mockProfilesDb.get.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: {
        llm: {
          keys: { google: secret },
          thinking: { 'gemini-3.8-flash': 'high' as const },
          defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
        },
      },
    });
    const res = await createTestApp().request('/?user_id=test-user');
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.profile.preferences.llm).toEqual(validLlm);
    expect(body.profile.preferences_read_contract).toBe(PREFERENCES_READ_CONTRACT);
    expect(JSON.stringify(body)).not.toContain(secret);
    expect(mockProfilesDb.update).not.toHaveBeenCalled();
  });

  test('an unrelated save preserves only the sanitized non-secret stored llm projection', async () => {
    const secret = 'sk-preserve-sentinel';
    const storedLlm = {
      keys: { google: secret },
      thinking: { 'gemini-3.8-flash': 'high' as const },
      defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
    };
    mockProfilesDb.get.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { llm: storedLlm },
    });
    mockProfilesDb.update.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { darkMode: true, llm: validLlm },
    });

    const res = await putUpdate({
      user_id: 'test-user',
      expected_preferences_version: null,
      preferences: { darkMode: true },
    });

    expect(res.status).toBe(200);
    const written = mockProfilesDb.update.mock.calls[0][1].preferences;
    expect(written.llm).toEqual(validLlm);
    expect(JSON.stringify(written)).not.toContain(secret);
    expect(JSON.stringify(written)).not.toContain('keys');
  });

  test('GET / substitutes the Google default pair when stored defaultModel is missing', async () => {
    mockProfilesDb.get.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { llm: { thinking: {} } },
    });
    const res = await createTestApp().request('/?user_id=test-user');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.profile.preferences.llm.defaultModel).toEqual({
      provider: 'google',
      model: LLM_PROVIDER_REGISTRY.google.defaultModel,
    });
  });

  test('explicit llm PUT stores the replacement exactly as sent', async () => {
    mockProfilesDb.get.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { llm: validLlm },
    });
    const replacement = {
      thinking: { 'gpt-6.1-sol': 'low' },
      defaultModel: { provider: 'openai', model: 'gpt-6.1-sol' },
    };
    mockProfilesDb.update.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { llm: replacement },
    });
    const res = await putUpdate({
      user_id: 'test-user',
      expected_preferences_version: null,
      llm_write_contract: PREFERENCES_READ_CONTRACT,
      preferences: { llm: replacement },
    });
    expect(res.status).toBe(200);
    expect(mockProfilesDb.update.mock.calls[0][1].preferences.llm).toEqual(replacement);
  });

  test('GET / advertises the read contract without persisting it', async () => {
    mockProfilesDb.get.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { llm: validLlm },
    });
    const res = await createTestApp().request('/?user_id=test-user');
    const body = await res.json();
    expect(body.profile.preferences_read_contract).toBe(PREFERENCES_READ_CONTRACT);
    expect(mockProfilesDb.update).not.toHaveBeenCalled();
  });

  test('successful commit with failed sanitizer omits preferences and the complete marker', async () => {
    mockProfilesDb.update.mockResolvedValueOnce({
      user_id: 'test-user',
      username: 'new-name',
      preferences: { difficulty: 123 },
      preferences_read_contract: PREFERENCES_READ_CONTRACT,
      profile_revision: 1,
      updated_at: '2030-01-01T00:00:00.000Z',
    });
    const res = await putUpdate({ user_id: 'test-user', username: 'new-name' });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.profile.username).toBe('new-name');
    expect(body.profile).not.toHaveProperty('preferences');
    expect(body.profile).not.toHaveProperty('preferences_read_contract');
    expect(JSON.stringify(body)).not.toContain('123');
  });

  test('PUT /update refuses a changed llm replacement without the write marker', async () => {
    mockProfilesDb.get.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { llm: validLlm },
    });
    const replacement = {
      thinking: {},
      defaultModel: { provider: 'openai', model: 'gpt-6.1-sol' },
    };
    const res = await putUpdate({
      user_id: 'test-user',
      expected_preferences_version: null,
      preferences: { llm: replacement },
    });
    expect(res.status).toBe(428);
    expect(mockProfilesDb.update).not.toHaveBeenCalled();
  });

  test('PUT /update ignores unchanged llm without the write marker and saves other preferences', async () => {
    mockProfilesDb.get.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { llm: validLlm },
    });
    mockProfilesDb.update.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { darkMode: true, llm: validLlm },
    });
    const res = await putUpdate({
      user_id: 'test-user',
      expected_preferences_version: null,
      preferences: { darkMode: true, llm: validLlm },
    });
    expect(res.status).toBe(200);
    expect(mockProfilesDb.update.mock.calls[0][1].preferences.darkMode).toBe(true);
  });

  test('PUT /update accepts an unchanged cached llm with empty legacy keys on an unrelated save', async () => {
    mockProfilesDb.get.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { llm: validLlm },
    });
    mockProfilesDb.update.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { darkMode: true, llm: validLlm },
    });
    const res = await putUpdate({
      user_id: 'test-user',
      expected_preferences_version: null,
      preferences: { darkMode: true, llm: { ...validLlm, keys: {} } },
    });

    expect(res.status).toBe(200);
    const written = mockProfilesDb.update.mock.calls[0][1].preferences;
    expect(written.darkMode).toBe(true);
    expect(written.llm).toEqual(validLlm);
  });

  test('PreferencesReadSchema strips legacy keys without exposing them', () => {
    const secret = 'sk-read-schema-sentinel';
    const parsed = PreferencesReadSchema.parse({
      llm: { ...validLlm, keys: { google: secret } },
    });
    expect(parsed.llm).toEqual(validLlm);
    expect(JSON.stringify(parsed)).not.toContain(secret);
  });

  test('PUT /update rejects a malformed or unsupported write marker with 400', async () => {
    const app = createTestApp();
    const llm = {
      thinking: {},
      defaultModel: { provider: 'google' as const, model: 'gemini-3.8-flash' },
    };
    for (const marker of ['complete-llm-v2', '', 1, null, true]) {
      const res = await app.request('/update', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user_id: 'test-user',
          expected_preferences_version: null,
          llm_write_contract: marker,
          preferences: { llm },
        }),
      });
      expect(res.status).toBe(400);
    }
    expect(mockProfilesDb.update).not.toHaveBeenCalled();
  });

  test('PUT /update without llm keeps the stored subtree except credential fields', async () => {
    const rawLlm = {
      keys: { google: 'kept' },
      thinking: { 'gemini-4-argon': 'high' },
      defaultModel: { provider: 'retired-provider', model: 'retired-model' },
    };
    mockProfilesDb.get.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { llm: structuredClone(rawLlm) },
    });
    mockProfilesDb.update.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { darkMode: true, llm: structuredClone(rawLlm) },
    });
    const res = await createTestApp().request('/update', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: 'test-user',
        expected_preferences_version: null,
        preferences: { darkMode: true },
      }),
    });
    expect(res.status).toBe(200);
    expect(mockProfilesDb.update.mock.calls[0][1].preferences.llm).toEqual({
      thinking: rawLlm.thinking,
      defaultModel: rawLlm.defaultModel,
    });
    expect(JSON.stringify(mockProfilesDb.update.mock.calls[0][1].preferences.llm)).not.toContain(
      'kept',
    );
    expect(mockProfilesDb.update.mock.calls[0][1]).not.toHaveProperty('llm_write_contract');
  });

  test('PUT /update without llm preserves a malformed stored llm subtree', async () => {
    mockProfilesDb.get.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { llm: 'corrupt' },
    });
    mockProfilesDb.update.mockResolvedValueOnce({
      user_id: 'test-user',
      preferences: { darkMode: true, llm: 'corrupt' },
    });
    const res = await createTestApp().request('/update', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: 'test-user',
        expected_preferences_version: null,
        preferences: { darkMode: true },
      }),
    });
    expect(res.status).toBe(200);
    expect(mockProfilesDb.update.mock.calls[0][1].preferences.llm).toBe('corrupt');
  });

  test('GET / drops invalid darkMode values from stored profiles without 500', async () => {
    const app = createTestApp();
    mockProfilesDb.get.mockResolvedValueOnce({
      user_id: 'test-user',
      email: null,
      username: null,
      preferences: { dailyLessonGoal: 7, darkMode: 'invalid-string' },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const res = await app.request('/?user_id=test-user');
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.profile.preferences.darkMode).toBeUndefined();
    expect(json.profile.preferences.dailyLessonGoal).toBe(7);
  });
});
