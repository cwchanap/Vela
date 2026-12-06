import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
import { LLM_PROVIDER_REGISTRY, authKeys } from '@vela/common';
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

const cloneProfile = (profile: Profile): Profile => structuredClone(profile);

const mockAuthService = {
  getCurrentSession: vi.fn(),
  onAuthStateChange: vi.fn(),
  getUserProfile: vi.fn((userId: string) => {
    const profile = serverProfiles.get(userId);
    return Promise.resolve(profile ? cloneProfile(profile) : null);
  }),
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
  preferences_version: user.preferences_version ?? null,
  profile_revision: 1,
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
    const next = cloneProfile(existing);
    const nextPrefs = write.data.preferences as Record<string, unknown> | undefined;
    const storedLlm = (next.preferences as Record<string, unknown> | undefined)?.llm;
    Object.assign(next, structuredClone(write.data));
    // preserveStoredLlm: a write that omits llm keeps the raw stored subtree.
    if (nextPrefs && nextPrefs.llm === undefined && storedLlm !== undefined) {
      (next.preferences as Record<string, unknown>).llm = storedLlm;
    }
    // Every committed profile write increments the server revision.
    next.profile_revision = (next.profile_revision ?? 0) + 1;
    next.updated_at = nextWriteStamp();
    serverProfiles.set(write.userId, next);
  }
  write.resolve(
    (response ?? {
      success: true,
      // The API returns a fresh JSON projection per response, never the stored
      // row by reference — clone so revision comparisons see distinct objects.
      profile: serverProfiles.get(write.userId)
        ? cloneProfile(serverProfiles.get(write.userId)!)
        : undefined,
    }) as AuthResponse,
  );
};

const resolveWrite = (index: number, response: AuthResponse) => {
  pendingWrites[index]!.resolve(response);
};

// The freshest possible stale read: the exact pre-save profile snapshot, still
// carrying the pre-write thinking overrides but none of the in-flight patches.
const staleRead = (id: string): Profile => {
  const user = makeUser(id, makeLlm({ thinking: { 'gemini-3.8-flash': 'low' } }));
  (user.preferences as Record<string, unknown>).dailyGoal = 30;
  return { ...makeProfile(user), updated_at: '2024-01-01T00:00:00.000Z' };
};

const drainWrites = async () => {
  while (pendingWrites.length) {
    applyWrite(0);
    pendingWrites.splice(0, 1);
    await flushPromises();
  }
};

const writeHas = (write: (typeof pendingWrites)[number], key: string) =>
  Object.prototype.hasOwnProperty.call(
    (write.data.preferences as Record<string, unknown> | undefined) ?? {},
    key,
  );

describe('llmSettings + auth account transitions (real stores)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    mockAuthService.getUserProfile.mockImplementation((userId: string) => {
      const profile = serverProfiles.get(userId);
      return Promise.resolve(profile ? cloneProfile(profile) : null);
    });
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

  const invalidateProfileCache = (userId = 'user-a') => {
    const entry = queryCache.get(cacheKey(authKeys.profile(userId)));
    if (entry) entry.isInvalidated = true;
  };

  const acknowledgeGoogleHighSave = async () => {
    const { authStore, llmStore } = await stores();
    await signIn(authStore, 'user-a', makeLlm());
    const save = saveGoogleHigh(llmStore);
    await flushPromises();
    await drainWrites();
    expect(await save).toBe(true);
    await flushPromises();
    return { authStore, llmStore };
  };

  const signInWithBasePrefs = async (
    authStore: ReturnType<(typeof import('./auth'))['useAuthStore']>,
  ) => {
    const user = makeUser('user-a', makeLlm({ thinking: { 'gemini-3.8-flash': 'low' } }));
    (user.preferences as Record<string, unknown>).dailyGoal = 30;
    serverProfiles.set('user-a', makeProfile(user));
    authStore.setSession(makeSession('user-a'));
    authStore.setUser(user);
    await flushPromises();
  };

  const expectMergedPreferences = (
    authStore: ReturnType<(typeof import('./auth'))['useAuthStore']>,
    llmStore: ReturnType<(typeof import('./llmSettings'))['useLLMSettingsStore']>,
  ) => {
    const serverPrefs = serverProfiles.get('user-a')?.preferences as Record<string, unknown>;
    expect(serverPrefs.darkMode).toBe(true);
    expect((serverPrefs.llm as LlmPreferences).thinking).toEqual({ 'gemini-3.8-flash': 'high' });
    expect(serverPrefs.dailyGoal).toBe(30);
    const localPrefs = authStore.user?.preferences as Record<string, unknown>;
    expect(localPrefs.darkMode).toBe(true);
    expect((localPrefs.llm as LlmPreferences).thinking).toEqual({ 'gemini-3.8-flash': 'high' });
    expect(localPrefs.dailyGoal).toBe(30);
    expect(llmStore.llm.thinking).toEqual({ 'gemini-3.8-flash': 'high' });
  };

  const llmThenTheme = async () => {
    const { authStore, llmStore } = await stores();
    const { useThemeStore } = await import('./theme');
    const themeStore = useThemeStore();
    await signInWithBasePrefs(authStore);

    const llmSave = saveGoogleHigh(llmStore);
    await flushPromises();
    expect(pendingWrites).toHaveLength(1);
    expect(writeHas(pendingWrites[0]!, 'darkMode')).toBe(false);

    themeStore.setDarkMode(true);
    const themeSave = themeStore.saveToUserPreferences();
    await flushPromises();
    expect(pendingWrites).toHaveLength(1);

    return { authStore, llmStore, llmSave, themeSave };
  };

  const themeThenLlm = async () => {
    const { authStore, llmStore } = await stores();
    const { useThemeStore } = await import('./theme');
    const themeStore = useThemeStore();
    await signInWithBasePrefs(authStore);

    themeStore.setDarkMode(true);
    const themeSave = themeStore.saveToUserPreferences();
    await flushPromises();
    expect(pendingWrites).toHaveLength(1);
    expect(writeHas(pendingWrites[0]!, 'darkMode')).toBe(true);

    const llmSave = saveGoogleHigh(llmStore);
    await flushPromises();
    expect(pendingWrites).toHaveLength(1);

    return { authStore, llmStore, llmSave, themeSave };
  };

  const freshThen = (impl: Profile | null) => {
    mockAuthService.getUserProfile.mockImplementationOnce((userId: string) =>
      Promise.resolve(serverProfiles.get(userId) ?? null),
    );
    mockAuthService.getUserProfile.mockResolvedValue(impl);
  };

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

  it('captures a refused LLM save error before the next queued save clears it', async () => {
    const { authStore, llmStore } = await stores();
    await signInWithBasePrefs(authStore);

    let mutationError: string | null = null;
    let mutationErrorCaptured = false;
    const llmSave = llmStore.saveThinking(
      'google',
      { 'gemini-3.8-flash': 'high' },
      {
        captureError: (message: string | null) => {
          mutationError = message;
          mutationErrorCaptured = true;
        },
      },
    );
    const queuedSave = authStore.updatePreferences({ dailyGoal: 60 });
    await flushPromises();
    expect(pendingWrites).toHaveLength(1);

    const remoteConflict = serverProfiles.get('user-a')!;
    mockAuthService.getUserProfile.mockResolvedValueOnce({
      ...remoteConflict,
      preferences: {
        ...remoteConflict.preferences,
        llm: makeLlm({ thinking: { 'gemini-3.8-flash': 'medium' } }),
      },
      preferences_version: 'v6',
      profile_revision: 2,
    });
    resolveWrite(0, { success: false, status: 409 });
    pendingWrites.splice(0, 1);
    await flushPromises();
    expect(pendingWrites).toHaveLength(1);

    applyWrite(0);
    pendingWrites.splice(0, 1);
    await flushPromises();

    expect(await llmSave).toBe(false);
    expect(await queuedSave).toBe(true);
    expect(mutationErrorCaptured).toBe(true);
    expect(mutationError).toBe(
      'Settings changed elsewhere. Reload to see the remote settings, or save again to overwrite them.',
    );
    expect(authStore.error).toBeNull();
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

  it('stale GET → retry → non-LLM save writes nothing until a complete network GET succeeds', async () => {
    const { authStore } = await stores();
    await signIn(authStore, 'user-a', makeLlm({ thinking: { 'gemini-3.8-flash': 'low' } }));

    const first = authStore.updatePreferences({ dailyGoal: 40 });
    await flushPromises();
    expect(pendingWrites).toHaveLength(1);

    const write = pendingWrites[0]!;
    const existing = serverProfiles.get('user-a')!;
    Object.assign(existing, write.data);
    existing.updated_at = '2030-01-01T00:00:01.000Z';
    existing.preferences_version = 'committed-v1';
    existing.profile_revision = (existing.profile_revision ?? 0) + 1;
    const omittedProfile = { ...existing } as Partial<Profile>;
    delete omittedProfile.preferences;
    delete omittedProfile.preferences_read_contract;
    const staleProfile: Profile = {
      ...existing,
      preferences: makeProfile(makeUser('user-a', makeLlm())).preferences,
      preferences_version: null,
      // A torn replica read of the pre-save row: lower revision despite its
      // newer timestamp.
      profile_revision: (existing.profile_revision ?? 1) - 1,
    };
    mockAuthService.getUserProfile.mockResolvedValueOnce(staleProfile);
    mockAuthService.getUserProfile.mockResolvedValueOnce(staleProfile);
    write.resolve({ success: true, profile: omittedProfile as Profile, preferencesOmitted: true });
    pendingWrites.splice(0, 1);

    expect(await first).toBe(true);
    await flushPromises();
    expect(authStore.user?.preferences_read_contract).toBeNull();

    // The retry must bypass the display-only acknowledgement even when the
    // query cache entry looks fresh; a second stale network read is not proof.
    await authStore.loadUserProfile('user-a');
    await flushPromises();
    expect(mockAuthService.getUserProfile).toHaveBeenCalledTimes(2);
    expect(authStore.user?.preferences_read_contract).toBeNull();
    expect(authStore.error).toContain('Reload');

    const blockedSave = authStore.updatePreferences({ dailyGoal: 45 });
    expect(await blockedSave).toBe(false);
    expect(pendingWrites).toHaveLength(0);

    mockAuthService.getUserProfile.mockImplementation((userId: string) =>
      Promise.resolve(serverProfiles.get(userId) ?? null),
    );
    await authStore.loadUserProfile('user-a');
    await flushPromises();
    expect(authStore.user?.preferences_read_contract).toBe('complete-llm-v1');

    const recoveredSave = authStore.updatePreferences({ dailyGoal: 45 });
    await flushPromises();
    expect(pendingWrites).toHaveLength(1);
    applyWrite(0);
    expect(await recoveredSave).toBe(true);
  });

  it('keeps a newer complete snapshot usable when an older omitted acknowledgement arrives', async () => {
    const { authStore } = await stores();
    await signIn(authStore, 'user-a', makeLlm());

    const first = authStore.updatePreferences({ dailyGoal: 30 });
    await flushPromises();
    applyWrite(0);
    pendingWrites.splice(0, 1);
    serverProfiles.get('user-a')!.preferences_version = 'complete-v1';
    expect(await first).toBe(true);
    await flushPromises();
    const completeSnapshot = serverProfiles.get('user-a')!;
    expect(authStore.user?.preferences_read_contract).toBe('complete-llm-v1');

    const second = authStore.updatePreferences({ darkMode: true });
    await flushPromises();
    expect(pendingWrites).toHaveLength(1);
    const omittedBase = {
      ...completeSnapshot,
      updated_at: '2029-01-01T00:00:00.000Z',
    } as Partial<Profile>;
    delete omittedBase.preferences;
    delete omittedBase.preferences_read_contract;
    // Keep the post-save refresh from immediately healing the state. The
    // omitted acknowledgement is older than the complete snapshot that already
    // won reconciliation, so it must not create recovery state at all.
    mockAuthService.getUserProfile.mockResolvedValueOnce({
      ...completeSnapshot,
      preferences_version: null,
    });
    resolveWrite(0, {
      success: true,
      profile: omittedBase as Profile,
      preferencesOmitted: true,
    });
    pendingWrites.splice(0, 1);
    expect(await second).toBe(true);
    await flushPromises();

    expect(authStore.user?.preferences_read_contract).toBe('complete-llm-v1');
    const third = authStore.updatePreferences({ dailyGoal: 50 });
    await flushPromises();
    expect(pendingWrites).toHaveLength(1);
    applyWrite(0);
    expect(await third).toBe(true);
  });

  it('does not let a save queued under a previous session issue a write after same-account re-authentication', async () => {
    const { authStore, llmStore } = await stores();
    await signIn(authStore, 'user-a');

    // The first save dispatches immediately; the second is queued behind it and
    // must never reach the network once its capturing session is gone.
    const first = saveGoogleHigh(llmStore);
    const second = llmStore.saveDefault({ provider: 'openai', model: 'gpt-6.1-sol' });
    await flushPromises();
    expect(pendingWrites).toHaveLength(1);
    expect(pendingWrites[0]!.userId).toBe('user-a');
    expect(JSON.stringify(pendingWrites[0]!.data)).not.toContain('apiKey');

    authStore.clearAuth();
    await flushPromises();
    await signIn(authStore, 'user-a', makeLlm({ thinking: { 'gemini-4-argon': 'low' } }));

    applyWrite(0);
    await flushPromises();
    // Unblock the second save if the queue guard ever fails, so the assertion
    // below records the leaked write instead of hanging the test.
    if (pendingWrites[1]) {
      applyWrite(1);
      await flushPromises();
    }

    expect(await first).toBe(false);
    expect(await second).toBe(false);
    expect(pendingWrites).toHaveLength(1);

    expect(authStore.user?.id).toBe('user-a');
    expect((authStore.user?.preferences.llm as LlmPreferences).thinking).toEqual({
      'gemini-4-argon': 'low',
    });
    expect(llmStore.llm.thinking).toEqual({ 'gemini-4-argon': 'low' });
    expect(llmStore.llm.defaultModel).toEqual({ provider: 'google', model: GOOGLE_DEFAULT });
  });

  it('serializes overlapping theme and non-secret LLM writes without losing either patch', async () => {
    const { authStore, llmStore } = await stores();
    const { useThemeStore } = await import('./theme');
    const themeStore = useThemeStore();
    const user = makeUser('user-a', makeLlm({ thinking: { 'gemini-3.8-flash': 'low' } }));
    (user.preferences as Record<string, unknown>).dailyGoal = 30;
    serverProfiles.set('user-a', makeProfile(user));
    authStore.setSession(makeSession('user-a'));
    authStore.setUser(user);
    await flushPromises();

    const llmSave = saveGoogleHigh(llmStore);
    await flushPromises();
    expect(pendingWrites).toHaveLength(1);
    expect(
      ((pendingWrites[0]!.data.preferences as Record<string, unknown>).llm as LlmPreferences)
        .thinking,
    ).toEqual({ 'gemini-3.8-flash': 'high' });

    themeStore.setDarkMode(true);
    const themeSave = themeStore.saveToUserPreferences();
    await flushPromises();
    expect(pendingWrites).toHaveLength(1);

    applyWrite(0);
    pendingWrites.splice(0, 1);
    await flushPromises();
    expect(pendingWrites).toHaveLength(1);
    const themePrefs = pendingWrites[0]!.data.preferences as Record<string, unknown>;
    expect(themePrefs.darkMode).toBe(true);
    expect(themePrefs.llm).toBeUndefined();
    applyWrite(0);
    pendingWrites.splice(0, 1);

    expect(await llmSave).toBe(true);
    expect(await themeSave).toBe(true);
    const serverPrefs = serverProfiles.get('user-a')!.preferences as Record<string, unknown>;
    expect(serverPrefs.darkMode).toBe(true);
    expect((serverPrefs.llm as LlmPreferences).thinking).toEqual({
      'gemini-3.8-flash': 'high',
    });
    expect(serverPrefs.dailyGoal).toBe(30);
  });

  it.each([
    ['llm -> theme', llmThenTheme],
    ['theme -> llm', themeThenLlm],
  ])('keeps both patches when the first follow-up read returns null (%s)', async (_name, start) => {
    mockAuthService.getUserProfile.mockResolvedValue(null);
    const { authStore, llmStore, llmSave, themeSave } = await start();

    await drainWrites();
    expect(await llmSave).toBe(true);
    expect(await themeSave).toBe(true);
    await flushPromises();

    expectMergedPreferences(authStore, llmStore);
  });

  it.each([
    ['llm -> theme', llmThenTheme],
    ['theme -> llm', themeThenLlm],
  ])(
    'keeps both patches when the first follow-up read returns stale preferences (%s)',
    async (_name, start) => {
      mockAuthService.getUserProfile.mockResolvedValue(staleRead('user-a'));
      const { authStore, llmStore, llmSave, themeSave } = await start();

      await drainWrites();
      expect(await llmSave).toBe(true);
      expect(await themeSave).toBe(true);
      await flushPromises();

      expectMergedPreferences(authStore, llmStore);
    },
  );

  it.each([
    ['llm -> theme', llmThenTheme],
    ['theme -> llm', themeThenLlm],
  ])('keeps both patches when the last follow-up read returns null (%s)', async (_name, start) => {
    freshThen(null);
    const { authStore, llmStore, llmSave, themeSave } = await start();

    await drainWrites();
    expect(await llmSave).toBe(true);
    expect(await themeSave).toBe(true);
    await flushPromises();

    expectMergedPreferences(authStore, llmStore);
  });

  it.each([
    ['llm -> theme', llmThenTheme],
    ['theme -> llm', themeThenLlm],
  ])(
    'keeps both patches when the last follow-up read returns stale preferences (%s)',
    async (_name, start) => {
      freshThen(staleRead('user-a'));
      const { authStore, llmStore, llmSave, themeSave } = await start();

      await drainWrites();
      expect(await llmSave).toBe(true);
      expect(await themeSave).toBe(true);
      await flushPromises();

      expectMergedPreferences(authStore, llmStore);
    },
  );

  it('does not let an omitted-preferences recovery on account A block or corrupt a generic save on account B', async () => {
    const { authStore } = await stores();
    await signIn(authStore, 'user-a', makeLlm());

    const first = authStore.updatePreferences({ dailyGoal: 40 });
    await flushPromises();
    const write = pendingWrites[0]!;
    const existing = serverProfiles.get('user-a')!;
    Object.assign(existing, write.data);
    existing.updated_at = '2030-01-01T00:00:01.000Z';
    existing.preferences_version = 'committed-a';
    const omittedProfile = { ...existing } as Partial<Profile>;
    delete omittedProfile.preferences;
    delete omittedProfile.preferences_read_contract;
    // Keep recovery pending instead of letting the post-write refresh heal it.
    mockAuthService.getUserProfile.mockResolvedValue(null);
    write.resolve({ success: true, profile: omittedProfile as Profile, preferencesOmitted: true });
    pendingWrites.splice(0, 1);
    expect(await first).toBe(true);
    await flushPromises();
    expect(authStore.user?.preferences_read_contract).toBeNull();

    await signIn(authStore, 'user-b', makeLlm());
    (serverProfiles.get('user-b')!.preferences as Record<string, unknown>).dailyGoal = 20;
    const bSave = authStore.updatePreferences({ darkMode: true });
    await flushPromises();

    expect(pendingWrites).toHaveLength(1);
    expect(pendingWrites[0]!.userId).toBe('user-b');
    expect(pendingWrites[0]!.data.preferences).toEqual({ dailyGoal: 20, darkMode: true });
    applyWrite(0);
    expect(await bSave).toBe(true);
    expect((serverProfiles.get('user-b')!.preferences as Record<string, unknown>).darkMode).toBe(
      true,
    );
    expect((serverProfiles.get('user-b')!.preferences as Record<string, unknown>).dailyGoal).toBe(
      20,
    );
  });

  it('installs a progressed profile change that keeps acknowledged non-secret preferences', async () => {
    const { authStore, llmStore } = await acknowledgeGoogleHighSave();
    const acknowledged = serverProfiles.get('user-a')!;
    const progressed: Profile = {
      ...acknowledged,
      total_experience: 500,
      last_activity: '2030-02-01T00:00:00.000Z',
      // A progress write commits after the acknowledged save.
      profile_revision: (acknowledged.profile_revision ?? 0) + 1,
    };
    serverProfiles.set('user-a', progressed);
    invalidateProfileCache();

    await authStore.loadUserProfile('user-a');
    await flushPromises();

    expect(authStore.user?.total_experience).toBe(500);
    expect(authStore.user?.last_activity).toBe('2030-02-01T00:00:00.000Z');
    expect((authStore.user?.preferences.llm as LlmPreferences).thinking).toEqual({
      'gemini-3.8-flash': 'high',
    });
    expect(llmStore.llm.thinking).toEqual({ 'gemini-3.8-flash': 'high' });
  });

  it('does not install an equal-stamp read that drops acknowledged thinking preferences', async () => {
    const { authStore, llmStore } = await acknowledgeGoogleHighSave();
    const acknowledged = serverProfiles.get('user-a')!;
    const regressed: Profile = {
      ...acknowledged,
      preferences: {
        ...(acknowledged.preferences as Record<string, unknown>),
        llm: makeLlm(),
      } as UserPreferences,
    };
    serverProfiles.set('user-a', regressed);
    invalidateProfileCache();

    await authStore.loadUserProfile('user-a');
    await flushPromises();

    expect((authStore.user?.preferences.llm as LlmPreferences).thinking).toEqual({
      'gemini-3.8-flash': 'high',
    });
    expect(llmStore.llm.thinking).toEqual({ 'gemini-3.8-flash': 'high' });
  });

  it('treats a default provider and model as one acknowledged selection when the save beats a racing read', async () => {
    const { authStore, llmStore } = await stores();
    await signIn(authStore, 'user-a', makeLlm());
    const save = llmStore.saveDefault({ provider: 'openrouter', model: GOOGLE_DEFAULT });
    await flushPromises();
    expect(pendingWrites).toHaveLength(1);

    const base = serverProfiles.get('user-a')!;
    const stamp = '2030-01-01T00:00:00.000Z';
    const read: Profile = {
      ...base,
      updated_at: stamp,
      preferences: {
        ...(base.preferences as Record<string, unknown>),
        llm: makeLlm({ defaultModel: { provider: 'openrouter', model: 'different-model' } }),
      } as UserPreferences,
    };
    mockAuthService.getUserProfile.mockResolvedValue(read);
    await authStore.loadUserProfile('user-a');

    resolveWrite(0, {
      success: true,
      profile: {
        ...base,
        updated_at: stamp,
        // The committed save carries a higher revision than the racing read.
        profile_revision: (base.profile_revision ?? 0) + 1,
        preferences: {
          ...(base.preferences as Record<string, unknown>),
          llm: makeLlm({ defaultModel: { provider: 'openrouter', model: GOOGLE_DEFAULT } }),
        } as UserPreferences,
      } as Profile,
    });
    pendingWrites.splice(0, 1);

    expect(await save).toBe(true);
    await flushPromises();
    expect(llmStore.llm.defaultModel).toEqual({ provider: 'openrouter', model: GOOGLE_DEFAULT });
    expect((authStore.user?.preferences.llm as LlmPreferences).defaultModel).toEqual({
      provider: 'openrouter',
      model: GOOGLE_DEFAULT,
    });
  });
});
