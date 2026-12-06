import { test as base, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import {
  ExpectedPreferencesVersionSchema,
  isPlainObject,
  llmMatchesReadSnapshot,
  normalizePreferences,
  PREFERENCES_READ_CONTRACT,
  PreferencesSchema,
  preserveStoredLlm,
  replacesLlm,
  sanitizePreferencesForRead,
} from '../../../vela-api/src/profile-preferences';
import type { BrowserContext, Page, Route } from '@playwright/test';
import { parseCredentialGeneration } from '../../../vela-api/src/validation';
import {
  resolveTtsSelection,
  TTS_PROVIDER_REGISTRY,
  TTS_PROVIDERS,
} from '@vela/common/contracts/tts';
import {
  SYNTHETIC_COGNITO_ENV,
  SYNTHETIC_USER_A,
  SYNTHETIC_USER_B,
  type SyntheticUser,
} from './syntheticEnv';

const AUTH_KEY_PREFIX = 'CognitoIdentityServiceProvider';
const SESSION_BOOTSTRAP_KEY = 'e2e.syntheticSessionEntries';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
// Mirrors MAX_API_KEY_BYTES in vela-api/src/credentials.ts.
const MAX_API_KEY_BYTES = 4096;

const base64url = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

const makeSyntheticJwt = (payload: Record<string, unknown>): string =>
  `${base64url({ alg: 'none', typ: 'JWT' })}.${base64url(payload)}.e2esyntheticsig`;

const clientIdCandidates = (): string[] => {
  const ids = [
    SYNTHETIC_COGNITO_ENV.VITE_COGNITO_USER_POOL_CLIENT_ID,
    process.env.VITE_COGNITO_USER_POOL_CLIENT_ID,
    process.env.VITE_COGNITO_TEST_CLIENT_ID,
  ];
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0))];
};

export interface SyntheticTokens {
  accessToken: string;
  idToken: string;
}

export const makeSyntheticTokens = (user: SyntheticUser): SyntheticTokens => {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + 60 * 60;
  const idToken = makeSyntheticJwt({
    sub: user.userId,
    'cognito:username': user.username,
    email: user.email,
    preferred_username: user.username,
    token_use: 'id',
    iat: now,
    exp,
  });
  const accessToken = makeSyntheticJwt({
    sub: user.userId,
    'cognito:username': user.username,
    token_use: 'access',
    scope: 'email openid profile',
    iat: now,
    exp,
  });
  return { accessToken, idToken };
};

export const buildSessionEntries = (
  user: SyntheticUser,
  tokens: SyntheticTokens = makeSyntheticTokens(user),
): Array<[string, string]> => {
  const entries: Array<[string, string]> = [];
  for (const clientId of clientIdCandidates()) {
    const keyPrefix = `${AUTH_KEY_PREFIX}.${clientId}`;
    entries.push(
      [`${keyPrefix}.${user.username}.accessToken`, tokens.accessToken],
      [`${keyPrefix}.${user.username}.idToken`, tokens.idToken],
      [`${keyPrefix}.${user.username}.clockDrift`, '0'],
      [`${keyPrefix}.LastAuthUser`, user.username],
    );
  }
  return entries;
};

export const stageSessionFor = async (
  page: Page,
  user: SyntheticUser,
  tokens: SyntheticTokens = makeSyntheticTokens(user),
): Promise<void> => {
  const entries = buildSessionEntries(user, tokens);
  await page.evaluate(
    ({ key, items }) => {
      window.localStorage.setItem(key, JSON.stringify(items));
    },
    { key: SESSION_BOOTSTRAP_KEY, items: entries },
  );
};

export interface MockProfile {
  user_id: string;
  email: string | null;
  username: string | null;
  avatar_url: string | null;
  native_language: string;
  current_level: number;
  total_experience: number;
  learning_streak: number;
  preferences: Record<string, unknown>;
  preferences_version?: string;
  /** Server-owned snapshot counter; incremented on every successful PUT. */
  profile_revision: number;
  // Response-only metadata. Mock storage never holds it.
  preferences_read_contract?: string;
  created_at: string;
  updated_at: string;
}

export interface MockDictionaryEntry {
  user_id: string;
  sentence_id: string;
  sentence: string;
  source_url?: string;
  context?: string;
  created_at: number;
  updated_at: number;
}

export interface MockLlmPreferences {
  thinking?: Record<string, string>;
  defaultModel?: { provider: string; model: string };
}

export interface MockTtsSettingsRow {
  provider: string;
  voiceId: string | null;
  model: string | null;
  hasApiKey: boolean;
}

export interface MockChatThread {
  ThreadId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  model?: { provider: string; model: string };
  lastLlmAt?: number;
  // Server-internal request-order watermark; never returned to clients.
  lastLlmReqAt?: number;
}

export interface MockChatMessage {
  ThreadId: string;
  Timestamp: number;
  UserId: string;
  message: string;
  is_user: boolean;
}

export interface MockApi {
  profiles: Map<string, MockProfile>;
  expectedAuthorization: string | null;
  authHeaders: Array<{ method: string; path: string; authorization: string | null }>;
  profilePuts: Array<Record<string, unknown>>;
  chatBodies: Array<Record<string, unknown>>;
  analyzeBodies: Array<Record<string, unknown>>;
  chatHistorySaves: Array<Record<string, unknown>>;
  chatThreads: Map<string, Map<string, MockChatThread>>;
  chatMessages: Map<string, Map<string, MockChatMessage[]>>;
  patchThreadBodies: Array<Record<string, unknown>>;
  deletedThreadIds: Array<{ userId: string; threadId: string }>;
  dictionaryEntries: MockDictionaryEntry[];
  chatReply: string;
  chatUsage: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
  };
  /**
   * Per-user LLM credential store mirroring the server table: the mapped value
   * stands in for ciphertext and is never returned by any route. Seeds use a
   * sentinel; submitted drafts are kept only for write assertions.
   */
  llmCredentials: Map<string, Map<string, string>>;
  llmGenerations: Map<string, Map<string, number>>;
  llmCredentialPuts: Array<{ userId: string; provider: string; apiKey: string }>;
  llmCredentialDeletes: Array<{ userId: string; provider: string }>;
  /** When set, GET /api/credentials/llm fails with this status. */
  credentialStatusError: number | null;
  /** When set, PUT/DELETE /api/credentials/llm/* fail with this status. */
  credentialWriteError: number | null;
  /** Per-user TTS settings rows mirroring the server table. */
  ttsRows: Map<string, MockTtsSettingsRow>;
  ttsGenerations: Map<string, number>;
  /** Last TTS key submitted per user, for write assertions only. Never returned. */
  ttsSubmittedKeys: Map<string, string>;
  ttsSettingsPosts: Array<{ userId: string; body: Record<string, unknown> }>;
  ttsKeyDeletes: Array<{ userId: string }>;
  /** When set, GET /api/tts/settings fails with this status. */
  ttsSettingsGetError: number | null;
  /**
   * Read contract advertised on profile responses. Set to null to simulate an
   * API deployed before the contract or an unsafe refetch.
   */
  readContract: string | null;
  /**
   * Contract advertised on PUT /profiles/update responses. Defaults to 'inherit'
   * (uses readContract); set to null to simulate an unmarked PUT response.
   */
  putReadContract: string | null | 'inherit';
  /** When true, PUT /profiles/update omits `profile` from the response body. */
  omitPutProfile: boolean;
  seedProfile(_user: SyntheticUser, _preferences?: Record<string, unknown>): MockProfile;
  /** Mark LLM providers as configured without a plaintext value (ciphertext stand-in). */
  seedLlmCredentials(_user: SyntheticUser, _providers: string[]): void;
  seedTtsSettings(_user: SyntheticUser, _settings: Partial<MockTtsSettingsRow>): MockTtsSettingsRow;
  ttsSettingsFor(_user: SyntheticUser): MockTtsSettingsRow | undefined;
  configuredLlmProviders(_user: SyntheticUser): string[];
  seedThread(
    _user: SyntheticUser,
    _thread: Partial<MockChatThread> & { ThreadId: string },
  ): MockChatThread;
  seedMessage(
    _user: SyntheticUser,
    _threadId: string,
    _message: string,
    _isUser: boolean,
    _timestamp?: number,
  ): MockChatMessage;
  threadsFor(_user: SyntheticUser): MockChatThread[];
  lastPut(): Record<string, unknown> | undefined;
}

const defaultPreferences = (): Record<string, unknown> => ({
  dailyGoal: 30,
  dailyLessonGoal: 5,
  lessonDurationMinutes: 6,
  todayStudyTime: 0,
});

const makeProfile = (user: SyntheticUser, preferences?: Record<string, unknown>): MockProfile => ({
  user_id: user.userId,
  email: user.email,
  username: user.username,
  avatar_url: null,
  native_language: 'en',
  current_level: 1,
  total_experience: 0,
  learning_streak: 0,
  preferences: { ...defaultPreferences(), ...(preferences ?? {}) },
  profile_revision: 0,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
});

// Value stored for seeded credentials: a ciphertext stand-in, never a key a
// test submitted, so assertions can distinguish seeded state from writes.
const SEEDED_CREDENTIAL = 'mock-seeded-ciphertext';

const createMockApi = (): MockApi => {
  const state: MockApi = {
    profiles: new Map(),
    expectedAuthorization: null,
    authHeaders: [],
    profilePuts: [],
    chatBodies: [],
    analyzeBodies: [],
    chatHistorySaves: [],
    chatThreads: new Map(),
    chatMessages: new Map(),
    patchThreadBodies: [],
    deletedThreadIds: [],
    dictionaryEntries: [],
    chatReply: 'Mock AI reply (synthetic)',
    chatUsage: { inputTokens: 5, outputTokens: 7, cachedInputTokens: 0, cacheWriteTokens: 0 },
    llmCredentials: new Map(),
    llmGenerations: new Map(),
    llmCredentialPuts: [],
    llmCredentialDeletes: [],
    credentialStatusError: null,
    credentialWriteError: null,
    ttsRows: new Map(),
    ttsGenerations: new Map(),
    ttsSubmittedKeys: new Map(),
    ttsSettingsPosts: [],
    ttsKeyDeletes: [],
    ttsSettingsGetError: null,
    readContract: PREFERENCES_READ_CONTRACT,
    putReadContract: 'inherit',
    omitPutProfile: false,
    seedProfile(user, preferences) {
      const profile = makeProfile(user, preferences);
      state.profiles.set(user.userId, profile);
      return profile;
    },
    seedLlmCredentials(user, providers) {
      let userCredentials = state.llmCredentials.get(user.userId);
      if (!userCredentials) {
        userCredentials = new Map();
        state.llmCredentials.set(user.userId, userCredentials);
      }
      for (const provider of providers) {
        userCredentials.set(provider, SEEDED_CREDENTIAL);
      }
    },
    seedTtsSettings(user, settings) {
      const row: MockTtsSettingsRow = {
        provider: 'elevenlabs',
        voiceId: null,
        model: null,
        hasApiKey: false,
        ...settings,
      };
      state.ttsRows.set(user.userId, row);
      if (row.hasApiKey && !state.ttsSubmittedKeys.has(user.userId)) {
        state.ttsSubmittedKeys.set(user.userId, SEEDED_CREDENTIAL);
      }
      return row;
    },
    ttsSettingsFor(user) {
      return state.ttsRows.get(user.userId);
    },
    configuredLlmProviders(user) {
      return [...(state.llmCredentials.get(user.userId)?.keys() ?? [])];
    },
    seedThread(user, thread) {
      const now = Date.now();
      const row: MockChatThread = {
        title: 'Mock conversation',
        createdAt: now,
        updatedAt: now,
        ...thread,
      };
      let userThreads = state.chatThreads.get(user.userId);
      if (!userThreads) {
        userThreads = new Map();
        state.chatThreads.set(user.userId, userThreads);
      }
      userThreads.set(row.ThreadId, row);
      return row;
    },
    seedMessage(user, threadId, message, isUser, timestamp = Date.now()) {
      const row: MockChatMessage = {
        ThreadId: threadId,
        Timestamp: timestamp,
        UserId: user.userId,
        message,
        is_user: isUser,
      };
      let userMessages = state.chatMessages.get(user.userId);
      if (!userMessages) {
        userMessages = new Map();
        state.chatMessages.set(user.userId, userMessages);
      }
      const list = userMessages.get(threadId) ?? [];
      list.push(row);
      userMessages.set(threadId, list);
      return row;
    },
    threadsFor(user) {
      return [...(state.chatThreads.get(user.userId)?.values() ?? [])].sort(
        (a, b) => b.updatedAt - a.updatedAt || a.ThreadId.localeCompare(b.ThreadId),
      );
    },
    lastPut() {
      return state.profilePuts[state.profilePuts.length - 1];
    },
  };
  return state;
};

const profileResponse = (
  state: MockApi,
  profile: MockProfile,
  contractOverride?: string | null,
) => {
  const { preferences_read_contract: _stored, ...stored } = profile;
  const contract = contractOverride !== undefined ? contractOverride : state.readContract;
  const sanitized = sanitizePreferencesForRead(profile.preferences);
  if (!sanitized) return stored;
  const payload = {
    ...stored,
    preferences: sanitized.preferences,
  };
  return contract && sanitized.isCompleteLlmSnapshot
    ? { ...payload, preferences_read_contract: contract }
    : payload;
};

const jsonResponse = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const readJsonBody = (route: Route): Record<string, unknown> => {
  try {
    const parsed = JSON.parse(route.request().postData() ?? 'null');
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const analyzeSseBody = (body: Record<string, unknown>): string => {
  const frames = [
    {
      type: 'metadata',
      provider: typeof body.provider === 'string' ? body.provider : 'google',
      model: typeof body.model === 'string' ? body.model : 'gemini-3.8-flash',
      sentence: typeof body.sentence === 'string' ? body.sentence : '',
    },
    { type: 'chunk', text: 'Mock streamed analysis of the sentence.' },
    { type: 'done' },
  ];
  return frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('');
};

const KNOWN_USERS = [SYNTHETIC_USER_A, SYNTHETIC_USER_B];

export const authenticateRequest = (authorization: string | null): SyntheticUser | null => {
  const token = /^Bearer (.+)$/.exec(authorization ?? '')?.[1];
  if (!token) return null;
  const segments = token.split('.');
  if (segments.length !== 3) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(segments[1] ?? '', 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    if (payload.token_use !== 'id' || typeof payload.sub !== 'string') return null;
    return (
      KNOWN_USERS.find(
        (user) => user.userId === payload.sub && user.username === payload['cognito:username'],
      ) ?? null
    );
  } catch {
    return null;
  }
};

const handleApiRoute = async (state: MockApi, route: Route): Promise<void> => {
  const request = route.request();
  const url = new URL(request.url());
  const path = url.pathname;
  const method = request.method();
  const authorization = request.headers()['authorization'] ?? null;
  state.authHeaders.push({ method, path, authorization });
  const authUser = authenticateRequest(authorization);
  if (!authUser) {
    return jsonResponse(route, { error: 'Unauthorized' }, 401);
  }

  const getOrCreateProfile = (userId: string): MockProfile => {
    let profile = state.profiles.get(userId);
    if (!profile) {
      profile = makeProfile({ userId, username: userId, email: `${userId}@example.invalid` });
      state.profiles.set(userId, profile);
    }
    return profile;
  };

  if (path === '/api/profiles/create' && method === 'POST') {
    const body = readJsonBody(route);
    // Mirror the create schema: profile_revision is server-owned and a
    // supplied one is rejected before anything is created or mutated.
    if (body.profile_revision !== undefined) {
      return jsonResponse(route, { error: 'Invalid profile creation' }, 400);
    }
    const userId = typeof body.user_id === 'string' ? body.user_id : '';
    if (!userId) return jsonResponse(route, { error: 'user_id is required' }, 400);
    if (userId !== authUser.userId) {
      return jsonResponse(
        route,
        { error: 'Forbidden: Cannot create profile for another user' },
        403,
      );
    }
    const existing = state.profiles.get(userId);
    if (existing) {
      // Mirror the real POST: an existing row with a null username claims the
      // supplied username through a profile write, so its revision advances.
      if (typeof body.username === 'string' && body.username && !existing.username) {
        existing.username = body.username;
        existing.profile_revision += 1;
        existing.updated_at = new Date().toISOString();
      }
    } else {
      state.profiles.set(userId, makeProfile({ userId, username: userId, email: null }));
    }
    return jsonResponse(
      route,
      existing ? { success: true, message: 'Profile already exists' } : { success: true },
    );
  }

  if (path === '/api/profiles' && method === 'GET') {
    const userId = url.searchParams.get('user_id') ?? '';
    if (!userId) return jsonResponse(route, { error: 'user_id is required' }, 400);
    if (userId !== authUser.userId) {
      return jsonResponse(route, { error: "Forbidden: Cannot access another user's profile" }, 403);
    }
    const profile = getOrCreateProfile(userId);
    return jsonResponse(route, { profile: profileResponse(state, profile) });
  }

  if (path === '/api/profiles/update' && method === 'PUT') {
    const body = readJsonBody(route);
    // Mirror UpdateProfileSchema: profile_revision is server-owned and a
    // supplied one is a 400 before the request is logged or storage is
    // touched.
    if (body.profile_revision !== undefined) {
      return jsonResponse(route, { error: 'Invalid profile update' }, 400);
    }
    state.profilePuts.push(body);
    const userId = typeof body.user_id === 'string' ? body.user_id : '';
    if (!userId) return jsonResponse(route, { error: 'user_id is required' }, 400);
    if (userId !== authUser.userId) {
      return jsonResponse(route, { error: "Forbidden: Cannot update another user's profile" }, 403);
    }
    // Mirror UpdateProfileSchema: an invalid version or marker is rejected
    // before the handler touches storage, regardless of whether preferences
    // are being updated.
    if (!ExpectedPreferencesVersionSchema.safeParse(body.expected_preferences_version).success) {
      return jsonResponse(route, { error: 'Invalid preferences data' }, 400);
    }
    // Mirror LlmWriteContractSchema: only the exact marker is accepted.
    if (
      body.llm_write_contract !== undefined &&
      body.llm_write_contract !== PREFERENCES_READ_CONTRACT
    ) {
      return jsonResponse(route, { error: 'Invalid preferences data' }, 400);
    }
    let parsedPreferences: Record<string, unknown> | undefined;
    if (body.preferences !== undefined) {
      if (body.expected_preferences_version === undefined)
        return jsonResponse(route, { error: 'Reload your profile' }, 428);
      let preferencesInput = body.preferences;
      if (
        body.llm_write_contract === undefined &&
        isPlainObject(preferencesInput) &&
        isPlainObject(preferencesInput.llm)
      ) {
        const keys = preferencesInput.llm.keys;
        if (isPlainObject(keys) && Object.keys(keys).length === 0) {
          const llm = { ...preferencesInput.llm };
          delete llm.keys;
          preferencesInput = { ...preferencesInput, llm };
        }
      }
      const parsed = PreferencesSchema.safeParse(preferencesInput);
      if (!parsed.success) return jsonResponse(route, { error: 'Invalid preferences' }, 400);
      parsedPreferences = parsed.data as Record<string, unknown>;
      // A tab that read an older API cannot prove its LLM snapshot is
      // complete; refuse changed llm before touching storage, while letting
      // old tabs sending unchanged cached llm save unrelated preferences.
      if (replacesLlm(parsedPreferences) && body.llm_write_contract === undefined) {
        const existing = state.profiles.get(userId);
        if (
          parsedPreferences.llm !== undefined &&
          !llmMatchesReadSnapshot(parsedPreferences.llm, existing?.preferences)
        ) {
          return jsonResponse(route, { error: 'Reload the app before saving LLM settings' }, 428);
        }
        delete parsedPreferences.llm;
      }
    }
    // Storage access happens only after the request contract is satisfied.
    const profile = getOrCreateProfile(userId);
    if (parsedPreferences !== undefined) {
      if (body.expected_preferences_version !== (profile.preferences_version ?? null))
        return jsonResponse(route, { error: 'Preferences changed elsewhere' }, 409);
      const next: Record<string, unknown> = normalizePreferences(parsedPreferences);
      preserveStoredLlm(next, profile.preferences);
      profile.preferences = next;
      profile.preferences_version = randomUUID();
    }
    if (body.username !== undefined) profile.username = body.username as string | null;
    if (body.avatar_url !== undefined) profile.avatar_url = body.avatar_url as string | null;
    if (body.native_language !== undefined) profile.native_language = String(body.native_language);
    // Every committed profile write increments the revision; rejected writes
    // (400/409/428 above) return before this line.
    profile.profile_revision += 1;
    profile.updated_at = new Date().toISOString();
    if (state.omitPutProfile) {
      return jsonResponse(route, { success: true });
    }
    const putContract =
      state.putReadContract === 'inherit' ? state.readContract : state.putReadContract;
    return jsonResponse(route, {
      success: true,
      profile: profileResponse(state, profile, putContract),
    });
  }

  const credentialsLlmMatch = /^\/api\/credentials\/llm(?:\/([^/]+))?$/.exec(path);
  if (credentialsLlmMatch) {
    const provider = decodeURIComponent(credentialsLlmMatch[1] ?? '');
    if (!credentialsLlmMatch[1] && method === 'GET') {
      // Mirror the route: status is metadata only, ordered by the provider registry.
      if (state.credentialStatusError !== null) {
        return jsonResponse(
          route,
          { error: 'Credential service unavailable' },
          state.credentialStatusError,
        );
      }
      const configured = new Set(state.llmCredentials.get(authUser.userId)?.keys() ?? []);
      const ordered = ['google', 'openai', 'anthropic', 'openrouter'].filter((p) =>
        configured.has(p),
      );
      const generations = state.llmGenerations.get(authUser.userId);
      return jsonResponse(route, {
        configuredProviders: ordered,
        revocationGenerations: Object.fromEntries(
          ['google', 'openai', 'anthropic', 'openrouter'].map((p) => [
            p,
            generations?.get(p) ?? null,
          ]),
        ),
      });
    }
    if (credentialsLlmMatch[1] && method === 'PUT') {
      if (!['google', 'openai', 'anthropic', 'openrouter'].includes(provider)) {
        return jsonResponse(route, { error: 'Unsupported LLM provider' }, 400);
      }
      const body = readJsonBody(route);
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
      if (!apiKey.trim()) {
        return jsonResponse(route, { error: 'Invalid API key' }, 400);
      }
      const expectedGeneration = parseCredentialGeneration(body.expectedGeneration);
      if (expectedGeneration === undefined) {
        return jsonResponse(route, { error: 'Invalid credential generation' }, 400);
      }
      if (state.credentialWriteError !== null) {
        return jsonResponse(
          route,
          { error: 'Credential service unavailable' },
          state.credentialWriteError,
        );
      }
      if (
        expectedGeneration !== (state.llmGenerations.get(authUser.userId)?.get(provider) ?? null)
      ) {
        return jsonResponse(route, { error: 'Credential changed. Refresh and try again.' }, 409);
      }
      let userCredentials = state.llmCredentials.get(authUser.userId);
      if (!userCredentials) {
        userCredentials = new Map();
        state.llmCredentials.set(authUser.userId, userCredentials);
      }
      userCredentials.set(provider, apiKey);
      state.llmCredentialPuts.push({ userId: authUser.userId, provider, apiKey });
      return jsonResponse(route, { provider, configured: true });
    }
    if (credentialsLlmMatch[1] && method === 'DELETE') {
      if (!['google', 'openai', 'anthropic', 'openrouter'].includes(provider)) {
        return jsonResponse(route, { error: 'Unsupported LLM provider' }, 400);
      }
      if (state.credentialWriteError !== null) {
        return jsonResponse(
          route,
          { error: 'Credential service unavailable' },
          state.credentialWriteError,
        );
      }
      state.llmCredentials.get(authUser.userId)?.delete(provider);
      let generations = state.llmGenerations.get(authUser.userId);
      if (!generations) {
        generations = new Map();
        state.llmGenerations.set(authUser.userId, generations);
      }
      generations.set(provider, (generations.get(provider) ?? 0) + 1);
      state.llmCredentialDeletes.push({ userId: authUser.userId, provider });
      return jsonResponse(route, { provider, configured: false });
    }
  }

  if (path === '/api/llm-chat' && method === 'POST') {
    const body = readJsonBody(route);
    state.chatBodies.push(body);
    // Mirror the server contract: request-body keys are rejected outright and
    // inference resolves only the caller's stored credential.
    if ('apiKey' in body) {
      return jsonResponse(route, { error: 'apiKey: API keys must be configured in Settings' }, 400);
    }
    const provider = typeof body.provider === 'string' ? body.provider : '';
    if (!state.llmCredentials.get(authUser.userId)?.has(provider)) {
      return jsonResponse(
        route,
        { error: 'LLM API key not configured. Add a key in Settings.', code: 'llm_not_configured' },
        400,
      );
    }
    return jsonResponse(route, {
      text: state.chatReply,
      usage: { ...state.chatUsage },
    });
  }

  if (path === '/api/chat-history/save' && method === 'POST') {
    const body = readJsonBody(route);
    state.chatHistorySaves.push(body);
    const threadId = typeof body.ThreadId === 'string' ? body.ThreadId : '';
    const message = typeof body.message === 'string' ? body.message : '';
    if (!threadId) return jsonResponse(route, { error: 'ThreadId is required' }, 400);
    if (!message) return jsonResponse(route, { error: 'Message is required' }, 400);
    if (typeof body.is_user !== 'boolean') {
      return jsonResponse(route, { error: 'is_user is required' }, 400);
    }
    const now = Date.now();
    if (body.is_user) {
      let userThreads = state.chatThreads.get(authUser.userId);
      if (!userThreads) {
        userThreads = new Map();
        state.chatThreads.set(authUser.userId, userThreads);
      }
      const existing = userThreads.get(threadId);
      const initialTitle = message.trim().slice(0, 60) || 'New conversation';
      // Mirror the server's if_not_exists(model, suppliedModel) metadata update.
      const bodyModel = body.model as { provider?: unknown; model?: unknown } | undefined;
      const pinnedModel =
        existing?.model ??
        (typeof bodyModel?.provider === 'string' &&
        bodyModel.provider.length > 0 &&
        typeof bodyModel?.model === 'string' &&
        bodyModel.model.length > 0
          ? { provider: bodyModel.provider, model: bodyModel.model }
          : undefined);
      userThreads.set(threadId, {
        ThreadId: threadId,
        title: existing?.title ?? initialTitle,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        ...(pinnedModel ? { model: pinnedModel } : {}),
        ...(existing?.lastLlmAt !== undefined ? { lastLlmAt: existing.lastLlmAt } : {}),
        ...(existing?.lastLlmReqAt !== undefined ? { lastLlmReqAt: existing.lastLlmReqAt } : {}),
      });
    } else {
      // Mirror the server's conditioned metadata update: positive integer
      // lastLlmAt is SET on the thread row, its absence REMOVEs it. Both
      // branches are fenced by the lastLlmReqAt request-order watermark so
      // a delayed save cannot undo a newer clear. The response echoes the
      // row's authoritative evidence — a skipped write reports the stored
      // value, not the supplied one.
      const threadRow = state.chatThreads.get(authUser.userId)?.get(threadId);
      if (threadRow) {
        const reqAt =
          typeof body.requestStartedAt === 'number'
            ? body.requestStartedAt
            : typeof body.lastLlmAt === 'number'
              ? body.lastLlmAt
              : undefined;
        const superseded =
          reqAt !== undefined &&
          threadRow.lastLlmReqAt !== undefined &&
          threadRow.lastLlmReqAt > reqAt;
        if (
          typeof body.lastLlmAt === 'number' &&
          Number.isInteger(body.lastLlmAt) &&
          body.lastLlmAt > 0
        ) {
          if (
            !superseded &&
            (threadRow.lastLlmAt === undefined || threadRow.lastLlmAt <= body.lastLlmAt)
          ) {
            threadRow.lastLlmAt = body.lastLlmAt;
            threadRow.lastLlmReqAt = reqAt ?? body.lastLlmAt;
          }
        } else if (typeof body.requestStartedAt === 'number') {
          if (
            !superseded &&
            (threadRow.lastLlmAt === undefined || threadRow.lastLlmAt <= body.requestStartedAt)
          ) {
            delete threadRow.lastLlmAt;
            threadRow.lastLlmReqAt = body.requestStartedAt;
          }
        } else {
          delete threadRow.lastLlmAt;
        }
      }
    }
    let userMessages = state.chatMessages.get(authUser.userId);
    if (!userMessages) {
      userMessages = new Map();
      state.chatMessages.set(authUser.userId, userMessages);
    }
    const list = userMessages.get(threadId) ?? [];
    list.push({
      ThreadId: threadId,
      Timestamp: now,
      UserId: authUser.userId,
      message,
      is_user: body.is_user,
    });
    userMessages.set(threadId, list);
    const committedLastLlmAt =
      body.is_user === true
        ? undefined
        : (state.chatThreads.get(authUser.userId)?.get(threadId)?.lastLlmAt ?? null);
    return jsonResponse(route, {
      ok: true,
      ...(committedLastLlmAt !== undefined ? { lastLlmAt: committedLastLlmAt } : {}),
    });
  }

  if (path === '/api/chat-history/threads' && method === 'GET') {
    // The server DTO maps explicit fields; the internal watermark never leaks.
    const threads = state.threadsFor(authUser).map(({ lastLlmReqAt: _wm, ...t }) => t);
    return jsonResponse(route, { threads });
  }

  if (path === '/api/chat-history/messages' && method === 'GET') {
    const threadId = url.searchParams.get('thread_id') ?? '';
    if (!threadId) return jsonResponse(route, { error: 'thread_id is required' }, 400);
    const thread = state.chatThreads.get(authUser.userId)?.get(threadId);
    if (!thread) return jsonResponse(route, { error: 'Thread not found' }, 404);
    const items = [...(state.chatMessages.get(authUser.userId)?.get(threadId) ?? [])].sort(
      (a, b) => a.Timestamp - b.Timestamp,
    );
    return jsonResponse(route, { items });
  }

  const threadPathMatch = /^\/api\/chat-history\/thread\/([^/]+)$/.exec(path);
  if (threadPathMatch && method === 'PATCH') {
    const threadId = decodeURIComponent(threadPathMatch[1] ?? '');
    const body = readJsonBody(route);
    state.patchThreadBodies.push(body);
    const patch: { title?: string; model?: { provider: string; model: string } } = {};
    if (body.title !== undefined) {
      if (typeof body.title !== 'string' || body.title.trim().length === 0) {
        return jsonResponse(route, { error: 'title is required' }, 400);
      }
      const trimmed = body.title.trim();
      if (trimmed.length > 60) {
        return jsonResponse(route, { error: 'title must be 60 characters or fewer' }, 400);
      }
      patch.title = trimmed;
    }
    if (body.model !== undefined) {
      const model = body.model as { provider?: unknown; model?: unknown };
      if (
        typeof model?.provider !== 'string' ||
        model.provider.length === 0 ||
        typeof model?.model !== 'string' ||
        model.model.length === 0
      ) {
        return jsonResponse(route, { error: 'Invalid model' }, 400);
      }
      patch.model = { provider: model.provider, model: model.model };
    }
    if (patch.title === undefined && patch.model === undefined) {
      return jsonResponse(route, { error: 'At least one of title or model is required' }, 400);
    }
    const existing = state.chatThreads.get(authUser.userId)?.get(threadId);
    if (!existing) return jsonResponse(route, { error: 'Thread not found' }, 404);
    const updated: MockChatThread = {
      ...existing,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      updatedAt: Date.now(),
    };
    // A model PATCH always removes stored cache evidence; title patches keep
    // it. The clear also advances the request-order watermark so a delayed
    // save predating the patch stays fenced after an A→B→A change.
    if (patch.model !== undefined) {
      delete updated.lastLlmAt;
      updated.lastLlmReqAt = Date.now();
    }
    state.chatThreads.get(authUser.userId)?.set(threadId, updated);
    return jsonResponse(route, { thread: updated });
  }

  if (threadPathMatch && method === 'DELETE') {
    const threadId = decodeURIComponent(threadPathMatch[1] ?? '');
    const userThreads = state.chatThreads.get(authUser.userId);
    const existing = userThreads?.get(threadId);
    if (!existing) return jsonResponse(route, { error: 'Thread not found' }, 404);
    userThreads?.delete(threadId);
    state.chatMessages.get(authUser.userId)?.delete(threadId);
    state.deletedThreadIds.push({ userId: authUser.userId, threadId });
    return jsonResponse(route, { ok: true });
  }

  if (path === '/api/my-dictionaries' && method === 'GET') {
    return jsonResponse(route, { success: true, data: state.dictionaryEntries });
  }

  if (path === '/api/my-dictionaries/analyze' && method === 'POST') {
    const body = readJsonBody(route);
    state.analyzeBodies.push(body);
    // Mirror the server contract: request-body keys are rejected outright and
    // analysis resolves only the caller's stored credential.
    if ('apiKey' in body) {
      return jsonResponse(route, { error: 'API keys must be configured in Settings' }, 400);
    }
    const provider = typeof body.provider === 'string' ? body.provider : '';
    if (!state.llmCredentials.get(authUser.userId)?.has(provider)) {
      return jsonResponse(
        route,
        { error: 'LLM API key not configured. Add a key in Settings.', code: 'llm_not_configured' },
        400,
      );
    }
    return route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
      body: analyzeSseBody(body),
    });
  }

  if (
    (path === '/api/tts/settings' || path === '/api/tts/settings/selection') &&
    method === 'GET'
  ) {
    if (path === '/api/tts/settings' && state.ttsSettingsGetError !== null) {
      return jsonResponse(
        route,
        { error: 'Credential service temporarily unavailable. Please try again.' },
        state.ttsSettingsGetError,
      );
    }
    // Mirror the route: status derives only from ciphertext presence, and
    // absent rows resolve to the ElevenLabs defaults. Never returns key material.
    const row = state.ttsRows.get(authUser.userId);
    const providerValue = row?.provider || 'elevenlabs';
    const provider = (TTS_PROVIDERS as readonly string[]).includes(providerValue)
      ? (providerValue as (typeof TTS_PROVIDERS)[number])
      : 'elevenlabs';
    return jsonResponse(route, {
      hasApiKey: row?.hasApiKey === true,
      ...(path === '/api/tts/settings'
        ? { revocationGeneration: state.ttsGenerations.get(authUser.userId) ?? null }
        : {}),
      ...resolveTtsSelection(provider, row?.model ?? null, row?.voiceId ?? null),
    });
  }

  if (path === '/api/tts/settings' && method === 'POST') {
    const body = readJsonBody(route);
    state.ttsSettingsPosts.push({ userId: authUser.userId, body });
    const invalidConfiguration = (error: string) =>
      jsonResponse(route, { error, code: 'tts_invalid_provider_configuration' }, 400);
    const provider = typeof body.provider === 'string' ? body.provider : '';
    if (!(TTS_PROVIDERS as readonly string[]).includes(provider)) {
      return invalidConfiguration('Invalid enum value');
    }
    // Mirror SaveTTSSettingsSchema: request validation runs before the
    // handler's fence, so a malformed save is a 400 even against a stale
    // generation — apiKey must be a string when present (null is rejected,
    // not treated as retention), voiceId/model are string|null, and new
    // writes must name a supported model and voice for the provider.
    if (body.apiKey !== undefined && typeof body.apiKey !== 'string') {
      return invalidConfiguration('Invalid input: expected string for apiKey');
    }
    if (body.voiceId !== undefined && body.voiceId !== null && typeof body.voiceId !== 'string') {
      return invalidConfiguration('Invalid input: expected string for voiceId');
    }
    if (body.model !== undefined && body.model !== null && typeof body.model !== 'string') {
      return invalidConfiguration('Invalid input: expected string for model');
    }
    const providerInfo = TTS_PROVIDER_REGISTRY[provider as (typeof TTS_PROVIDERS)[number]];
    const voiceId = typeof body.voiceId === 'string' ? body.voiceId : null;
    const model = typeof body.model === 'string' ? body.model : null;
    if (model !== null && !providerInfo.models.some(({ id }) => id === model)) {
      return invalidConfiguration('Unsupported TTS model');
    }
    if (
      voiceId !== null &&
      providerInfo.voices !== null &&
      !providerInfo.voices.includes(voiceId)
    ) {
      return invalidConfiguration('Unsupported TTS voice');
    }
    // Mirror the API route: every save — key-bearing or settings-only — must
    // carry a parseable revocation fence before any retention or conflict check.
    const providedKey = typeof body.apiKey === 'string' && body.apiKey.trim().length > 0;
    const expectedGeneration = parseCredentialGeneration(body.expectedGeneration);
    if (expectedGeneration === undefined) {
      return jsonResponse(
        route,
        { error: 'Invalid credential generation', code: 'tts_settings_conflict' },
        400,
      );
    }
    // Mirror encryptApiKey's size guard on the key-bearing path: it runs
    // after generation parsing and before the conditional write's fence, so
    // an oversized key is a 400 even against a stale generation.
    if (
      providedKey &&
      Buffer.byteLength((body.apiKey as string).trim(), 'utf8') > MAX_API_KEY_BYTES
    ) {
      return invalidConfiguration('Invalid TTS API key');
    }
    const existing = state.ttsRows.get(authUser.userId);
    // Mirror the route's ordering: the revocation fence is checked before
    // retention classification, so a stale save conflicts even when the row
    // no longer offers a retainable key.
    if (expectedGeneration !== (state.ttsGenerations.get(authUser.userId) ?? null)) {
      return jsonResponse(
        route,
        {
          error: providedKey
            ? 'TTS settings changed. Refresh and try again.'
            : 'TTS settings changed while saving. Please reload and try again.',
          code: 'tts_settings_conflict',
        },
        409,
      );
    }
    // A blank/omitted key retains the stored key only for the provider that
    // owns it; any other provider needs a new key.
    if (!providedKey && !(existing?.provider === provider && existing.hasApiKey)) {
      return jsonResponse(
        route,
        {
          error: 'TTS API key required. Enter a key for this provider.',
          code: 'tts_not_configured',
        },
        400,
      );
    }
    state.ttsRows.set(authUser.userId, { provider, voiceId, model, hasApiKey: true });
    if (providedKey) {
      state.ttsSubmittedKeys.set(authUser.userId, (body.apiKey as string).trim());
    }
    return jsonResponse(route, { success: true, message: 'TTS settings saved successfully' });
  }

  if (path === '/api/tts/settings/key' && method === 'DELETE') {
    // Removal advances the independent TTS fence, including for absent rows.
    state.ttsKeyDeletes.push({ userId: authUser.userId });
    const existing = state.ttsRows.get(authUser.userId);
    if (existing) {
      state.ttsRows.set(authUser.userId, { ...existing, hasApiKey: false });
    }
    state.ttsSubmittedKeys.delete(authUser.userId);
    state.ttsGenerations.set(authUser.userId, (state.ttsGenerations.get(authUser.userId) ?? 0) + 1);
    return jsonResponse(route, { success: true });
  }

  if (path === '/api/dictionary/lookup' && method === 'GET') {
    return jsonResponse(route, { error: 'Not found' }, 404);
  }

  return jsonResponse(route, { error: `unmocked API request: ${method} ${path}` }, 500);
};

const installNetworkGuard = async (context: BrowserContext): Promise<void> => {
  await context.route('**/*', async (route) => {
    const url = route.request().url();
    const scheme = url.split(':', 1)[0];
    if (scheme === 'data' || scheme === 'blob' || scheme === 'about') {
      return route.continue();
    }
    try {
      if (LOOPBACK_HOSTS.has(new URL(url).hostname)) {
        return route.continue();
      }
    } catch {
      return route.abort('blockedbyclient');
    }
    return route.abort('blockedbyclient');
  });
};

const installMocks = async (context: BrowserContext, state: MockApi): Promise<void> => {
  await installNetworkGuard(context);
  await context.route('**/api/**', (route) => handleApiRoute(state, route));
};

export const installSyntheticAuth = async (
  context: BrowserContext,
  state: MockApi,
  user: SyntheticUser,
  tokens = makeSyntheticTokens(user),
): Promise<void> => {
  await context.addInitScript(
    ({ bootstrapKey, authKeyPrefix, entries }) => {
      try {
        const staged = window.localStorage.getItem(bootstrapKey);
        const sessionEntries = staged ? (JSON.parse(staged) as Array<[string, string]>) : entries;
        const staleKeys: string[] = [];
        for (let i = 0; i < window.localStorage.length; i += 1) {
          const key = window.localStorage.key(i);
          if (key && key.startsWith(authKeyPrefix)) staleKeys.push(key);
        }
        for (const key of staleKeys) window.localStorage.removeItem(key);
        for (const [key, value] of sessionEntries) window.localStorage.setItem(key, value);
      } catch {
        return;
      }
    },
    {
      bootstrapKey: SESSION_BOOTSTRAP_KEY,
      authKeyPrefix: AUTH_KEY_PREFIX,
      entries: buildSessionEntries(user, tokens),
    },
  );
  await installMocks(context, state);
};

export interface SyntheticAuthFixtures {
  apiMock: MockApi;
  authedPage: Page;
}

export const test = base.extend<SyntheticAuthFixtures>({
  apiMock: async ({ playwright: _playwright }, use) => {
    await use(createMockApi());
  },
  authedPage: async ({ context, page, apiMock }, use) => {
    const tokens = makeSyntheticTokens(SYNTHETIC_USER_A);
    apiMock.expectedAuthorization = `Bearer ${tokens.idToken}`;
    await installSyntheticAuth(context, apiMock, SYNTHETIC_USER_A, tokens);
    await use(page);
  },
});

export { expect, SYNTHETIC_USER_A };
