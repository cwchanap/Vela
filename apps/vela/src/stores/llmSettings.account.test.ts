import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
import { LLM_PROVIDER_REGISTRY } from '@vela/common';
import type { LlmPreferences, Profile, UserPreferences } from '../types/shared';
import type { User } from './auth';
import type { AppSession, AuthResponse, ProfileData } from '../services/authService';

const GOOGLE_DEFAULT = LLM_PROVIDER_REGISTRY.google.defaultModel;

const pendingWrites: {
  userId: string;
  data: ProfileData;
  resolve: (_v: AuthResponse) => void;
  reject: (_e: unknown) => void;
}[] = [];

const serverProfiles = new Map<string, Profile>();

const mockAuthService = {
  getCurrentSession: vi.fn(),
  onAuthStateChange: vi.fn(),
  getUserProfile: vi.fn((userId: string) => Promise.resolve(serverProfiles.get(userId) ?? null)),
  signInWithGoogle: vi.fn(),
  signOut: vi.fn(),
  updateUserProfile: vi.fn((userId: string, profileData: ProfileData) => {
    let resolve!: (_v: AuthResponse) => void;
    let reject!: (_e: unknown) => void;
    const promise = new Promise<AuthResponse>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    pendingWrites.push({ userId, data: profileData, resolve, reject });
    return promise;
  }),
};

vi.mock('../services/authService', () => ({
  authService: mockAuthService,
}));

const queryCache = new Map<
  string,
  { data: unknown; dataUpdatedAt: number; isInvalidated: boolean }
>();

const cacheKey = (key: unknown) => JSON.stringify(key);

const mockQueryClient = {
  getQueryState: vi.fn((key: unknown) => queryCache.get(cacheKey(key)) ?? null),
  getQueryData: vi.fn((key: unknown) => queryCache.get(cacheKey(key))?.data),
  setQueryData: vi.fn((key: unknown, data: unknown) => {
    queryCache.set(cacheKey(key), { data, dataUpdatedAt: Date.now(), isInvalidated: false });
  }),
  invalidateQueries: vi.fn(({ queryKey }: { queryKey: unknown }) => {
    const entry = queryCache.get(cacheKey(queryKey));
    if (entry) entry.isInvalidated = true;
  }),
  clear: vi.fn(() => {
    queryCache.clear();
  }),
};

vi.mock('../boot/query', () => ({
  queryClient: mockQueryClient,
  QUERY_STALE_TIME: 300000,
}));

vi.mock('../services/ttsService', () => ({
  clearAudioUrlCache: vi.fn(),
}));

vi.mock('quasar', () => ({
  Dark: { set: vi.fn() },
  LocalStorage: { set: vi.fn(), has: vi.fn(() => false), get: vi.fn(() => null) },
}));

const makeLlm = (overrides: Partial<LlmPreferences> = {}): LlmPreferences => ({
  thinking: {},
  defaultModel: { provider: 'google', model: GOOGLE_DEFAULT },
  ...overrides,
});

const makeUser = (id: string, llm?: LlmPreferences): User => ({
  id,
  email: `${id}@example.com`,
  username: id,
  current_level: 1,
  total_experience: 0,
  learning_streak: 0,
  native_language: 'en',
  preferences: (llm ? { llm } : {}) as UserPreferences,
  preferences_read_contract: 'complete-llm-v1',
  created_at: '2024-01-01T00:00:00.000Z',
  updated_at: '2024-01-01T00:00:00.000Z',
});

const makeSession = (id: string): AppSession => ({
  user: { id, email: `${id}@example.com` },
  provider: 'cognito',
});

const makeProfile = (user: User): Profile => ({
  id: user.id,
  username: user.username ?? null,
  email: user.email ?? null,
  avatar_url: null,
  native_language: user.native_language,
  current_level: user.current_level,
  total_experience: user.total_experience,
  learning_streak: user.learning_streak,
  last_activity: null,
  preferences: user.preferences,
  preferences_read_contract: user.preferences_read_contract ?? null,
  created_at: user.created_at,
  updated_at: user.updated_at,
});

let writeStamp = 0;

const nextWriteStamp = () => {
  writeStamp += 1;
  return new Date(Date.UTC(2030, 0, 1, 0, 0, writeStamp)).toISOString();
};

const applyWrite = (index: number, response?: AuthResponse) => {
  const write = pendingWrites[index]!;
  const existing = serverProfiles.get(write.userId);
  if (existing) {
    const nextPrefs = write.data.preferences as Record<string, unknown> | undefined;
    const storedLlm = (existing.preferences as Record<string, unknown> | undefined)?.llm;
    Object.assign(existing, write.data);
    // preserveStoredLlm: a write that omits llm keeps the raw stored subtree.
    if (nextPrefs && nextPrefs.llm === undefined && storedLlm !== undefined) {
      (existing.preferences as Record<string, unknown>).llm = storedLlm;
    }
    existing.updated_at = nextWriteStamp();
  }
  write.resolve(
    (response ?? {
      success: true,
      profile: serverProfiles.get(write.userId),
    }) as AuthResponse,
  );
};

const resolveWrite = (index: number, response: AuthResponse) => {
  pendingWrites[index]!.resolve(response);
};

const _staleRead = (id: string): Profile => {
  const user = makeUser(id, makeLlm());
  (user.preferences as Record<string, unknown>).dailyGoal = 30;
  return { ...makeProfile(user), updated_at: '2024-01-01T00:00:00.000Z' };
};

const _drainWrites = async () => {
  while (pendingWrites.length) {
    applyWrite(0);
    pendingWrites.splice(0, 1);
    await flushPromises();
  }
};

const _writeHas = (write: (typeof pendingWrites)[number], key: string) =>
  Object.prototype.hasOwnProperty.call(
    (write.data.preferences as Record<string, unknown> | undefined) ?? {},
    key,
  );

describe('llmSettings + auth account transitions (real stores)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    pendingWrites.length = 0;
    serverProfiles.clear();
    queryCache.clear();
  });

  const stores = async () => {
    const { useAuthStore } = await import('./auth');
    const { useLLMSettingsStore } = await import('./llmSettings');
    return { authStore: useAuthStore(), llmStore: useLLMSettingsStore() };
  };

  const signIn = async (
    authStore: ReturnType<(typeof import('./auth'))['useAuthStore']>,
    id: string,
    llm?: LlmPreferences,
  ) => {
    const user = makeUser(id, llm);
    serverProfiles.set(id, makeProfile(user));
    authStore.setSession(makeSession(id));
    authStore.setUser(user);
    await flushPromises();
  };

  const saveGoogleHigh = (
    llmStore: ReturnType<(typeof import('./llmSettings'))['useLLMSettingsStore']>,
  ) => llmStore.saveThinking('google', { 'gemini-3.8-flash': 'high' });

  it('does not commit an in-flight thinking save to a different account after A→B', async () => {
    const { authStore, llmStore } = await stores();
    await signIn(authStore, 'user-a');

    const pending = saveGoogleHigh(llmStore);
    await flushPromises();
    expect(pendingWrites).toHaveLength(1);
    expect(pendingWrites[0]!.userId).toBe('user-a');
    expect(JSON.stringify(pendingWrites[0]!.data)).not.toContain('apiKey');

    await signIn(authStore, 'user-b', makeLlm());
    applyWrite(0);

    expect(await pending).toBe(false);
    await flushPromises();
    expect(authStore.user?.id).toBe('user-b');
    expect((authStore.user?.preferences.llm as LlmPreferences | undefined)?.thinking).toEqual({});
    expect(llmStore.llm.thinking).toEqual({});
  });

  it('does not commit an in-flight thinking save after sign-out', async () => {
    const { authStore, llmStore } = await stores();
    await signIn(authStore, 'user-a');

    const pending = saveGoogleHigh(llmStore);
    await flushPromises();
    authStore.clearAuth();
    applyWrite(0);

    expect(await pending).toBe(false);
    expect(authStore.user).toBeNull();
    expect(llmStore.llm.thinking).toEqual({});
  });

  it('serializes overlapping non-secret thinking and default saves without losing either', async () => {
    const { authStore, llmStore } = await stores();
    await signIn(authStore, 'user-a');

    const first = saveGoogleHigh(llmStore);
    const second = llmStore.saveDefault({ provider: 'openai', model: 'gpt-6.1-sol' });
    await flushPromises();
    expect(pendingWrites).toHaveLength(1);

    applyWrite(0);
    pendingWrites.splice(0, 1);
    await flushPromises();
    expect(pendingWrites).toHaveLength(1);
    applyWrite(0);
    pendingWrites.splice(0, 1);

    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(llmStore.llm.thinking).toEqual({ 'gemini-3.8-flash': 'high' });
    expect(llmStore.llm.defaultModel).toEqual({ provider: 'openai', model: 'gpt-6.1-sol' });
    for (const write of pendingWrites) {
      expect(JSON.stringify(write.data)).not.toContain('apiKey');
    }
  });

  it('sends the write-contract marker with a save from a complete snapshot', async () => {
    const { authStore, llmStore } = await stores();
    await signIn(authStore, 'user-a');

    const pending = saveGoogleHigh(llmStore);
    await flushPromises();
    expect(pendingWrites[0]!.data.llm_write_contract).toBe('complete-llm-v1');
    expect(JSON.stringify(pendingWrites[0]!.data)).not.toContain('keys');
    applyWrite(0);
    expect(await pending).toBe(true);
  });

  it('marks an omitted-preferences PUT display-only, blocks dependent saves, then recovers on equal-time GET', async () => {
    const { authStore, llmStore } = await stores();
    await signIn(authStore, 'user-a', makeLlm({ thinking: { 'gemini-3.8-flash': 'low' } }));

    const pending = saveGoogleHigh(llmStore);
    await flushPromises();
    const committed = serverProfiles.get('user-a')!;
    committed.updated_at = '2030-01-01T00:00:01.000Z';
    committed.preferences_version = 'committed-v1';
    mockAuthService.getUserProfile.mockResolvedValueOnce(null);
    const omittedProfile = { ...committed } as Partial<Profile>;
    delete omittedProfile.preferences;
    delete omittedProfile.preferences_read_contract;
    resolveWrite(0, {
      success: true,
      profile: omittedProfile as Profile,
      preferencesOmitted: true,
    });
    pendingWrites.splice(0, 1);

    expect(await pending).toBe(true);
    await flushPromises();
    expect(authStore.user?.preferences.llm).toEqual(
      expect.objectContaining({ thinking: { 'gemini-3.8-flash': 'low' } }),
    );
    expect(authStore.user?.preferences_read_contract).toBeNull();

    expect(await llmStore.saveThinking('google', { 'gemini-4-argon': 'high' })).toBe(false);
    expect(authStore.error).toContain('Reload');

    mockAuthService.getUserProfile.mockImplementation((userId: string) =>
      Promise.resolve(serverProfiles.get(userId) ?? null),
    );
    const authoritative: Profile = {
      ...committed,
      preferences: { llm: makeLlm({ thinking: { 'gemini-3.8-flash': 'high' } }) } as never,
      preferences_read_contract: 'complete-llm-v1',
    };
    serverProfiles.set('user-a', authoritative);
    await authStore.loadUserProfile('user-a');
    await flushPromises();

    expect(authStore.user?.preferences_read_contract).toBe('complete-llm-v1');
    expect((authStore.user?.preferences.llm as LlmPreferences).thinking).toEqual({
      'gemini-3.8-flash': 'high',
    });
    const recoveredSave = llmStore.saveThinking('google', { 'gemini-4-argon': 'high' });
    await flushPromises();
    applyWrite(0);
    expect(await recoveredSave).toBe(true);
  });
});
