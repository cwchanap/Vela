import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

const mockAuthService = {
  getCurrentSession: vi.fn(),
  onAuthStateChange: vi.fn(),
  getUserProfile: vi.fn(),
  signInWithGoogle: vi.fn(),
  signOut: vi.fn(),
  updateUserProfile: vi.fn(),
};

vi.mock('../services/authService', () => ({
  authService: mockAuthService,
}));

const mockClearAudioUrlCache = vi.fn();
vi.mock('../services/ttsService', () => ({
  clearAudioUrlCache: mockClearAudioUrlCache,
}));

// Only the theme store touches Quasar in this file's import graph.
vi.mock('quasar', () => ({
  Dark: { set: vi.fn() },
  LocalStorage: { set: vi.fn(), has: vi.fn(() => false), getItem: vi.fn(() => null) },
}));

const mockQueryClient = {
  getQueryState: vi.fn(() => null),
  getQueryData: vi.fn(() => null),
  setQueryData: vi.fn(),
  invalidateQueries: vi.fn(),
  clear: vi.fn(),
};

vi.mock('../boot/query', () => ({
  queryClient: mockQueryClient,
  QUERY_STALE_TIME: 300000,
}));

vi.mock('@vela/common', () => ({
  PREFERENCES_READ_CONTRACT: 'complete-llm-v1',
  MAX_LLM_THINKING_OVERRIDES: 128,
  LLM_PROVIDERS: ['google', 'openai'],
  LLM_PROVIDER_REGISTRY: {
    google: { defaultModel: 'gemini-3.8-flash', models: [] },
    openai: { defaultModel: 'gpt-5.2', models: [] },
  },
  authKeys: {
    session: () => ['auth', 'session'],
    user: () => ['auth', 'user'],
    profile: (id: string) => ['auth', 'profile', id],
  },
  llmKeys: {
    credentials: (id: string) => ['llm', 'credentials', id],
  },
  ttsKeys: {
    settings: (id: string) => ['tts', 'settings', id],
  },
}));

const mockSession = {
  user: { id: 'user-123', email: 'test@example.com' },
  accessToken: 'access-token',
  idToken: 'id-token',
};

const mockProfile = {
  id: 'user-123',
  email: 'test@example.com',
  username: 'testuser',
  avatar_url: null,
  current_level: 1,
  total_experience: 0,
  learning_streak: 0,
  native_language: 'en',
  preferences: {},
  preferences_version: null,
  profile_revision: 0,
  preferences_read_contract: 'complete-llm-v1',
  last_activity: null,
  created_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z',
};

const makeUser = (overrides = {}) => ({
  id: 'user-123',
  email: 'test@example.com',
  current_level: 1,
  total_experience: 0,
  learning_streak: 0,
  native_language: 'en',
  preferences: {},
  preferences_version: null,
  profile_revision: 0,
  preferences_read_contract: 'complete-llm-v1',
  created_at: '',
  updated_at: '',
  ...overrides,
});

const AUTH_REDIRECT_STORAGE_KEY = 'vela.auth.redirectTo';

describe('useAuthStore', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    // clearAllMocks leaves queued mockReturnValueOnce values in place, so a
    // queued getQueryData entry an earlier test never consumed (the lock
    // bypass must not read cache data) would leak into a later cache test.
    // Reset the queue and restore the default null read explicitly.
    mockQueryClient.getQueryData.mockReset().mockReturnValue(null);
    vi.resetModules();
    window.sessionStorage.clear();
  });

  it('has correct initial state', async () => {
    const { useAuthStore } = await import('./auth');
    const store = useAuthStore();
    expect(store.user).toBeNull();
    expect(store.session).toBeNull();
    expect(store.isLoading).toBe(false);
    expect(store.error).toBeNull();
    expect(store.isInitialized).toBe(false);
    expect(store.isAuthenticated).toBe(false);
  });

  describe('computed getters', () => {
    it('isAuthenticated is true when user and session are both set', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setUser(makeUser());
      store.setSession(mockSession);
      expect(store.isAuthenticated).toBe(true);
    });

    it('isAuthenticated is false when only user is set', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setUser(makeUser());
      expect(store.isAuthenticated).toBe(false);
    });

    it('userName falls back to email prefix when no username', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setUser(makeUser({ email: 'hello@example.com', username: undefined }));
      expect(store.userName).toBe('hello');
    });

    it('userName uses username when set', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setUser(makeUser({ username: 'myname' }));
      expect(store.userName).toBe('myname');
    });

    it('userLevel defaults to 1 when no user', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      expect(store.userLevel).toBe(1);
    });
  });

  describe('clearAuth', () => {
    it('resets all auth state', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setUser(makeUser());
      store.setSession(mockSession);
      store.setError('some error');
      store.setLoading(true);
      store.clearAuth();
      expect(store.user).toBeNull();
      expect(store.session).toBeNull();
      expect(store.error).toBeNull();
      expect(store.isLoading).toBe(false);
    });

    it('invalidates credential metadata and clears cached audio URLs', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);

      store.clearAuth();

      expect(mockQueryClient.invalidateQueries).toHaveBeenCalledWith({
        queryKey: ['auth', 'profile', 'user-123'],
      });
      expect(mockQueryClient.invalidateQueries).toHaveBeenCalledWith({
        queryKey: ['llm', 'credentials', 'user-123'],
      });
      expect(mockQueryClient.invalidateQueries).toHaveBeenCalledWith({
        queryKey: ['tts', 'settings', 'user-123'],
      });
      expect(mockClearAudioUrlCache).toHaveBeenCalledTimes(1);
    });
  });

  describe('signInWithGoogle', () => {
    it('returns true after starting Google Hosted UI sign in', async () => {
      mockAuthService.signInWithGoogle.mockResolvedValueOnce(undefined);
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      const result = await store.signInWithGoogle();
      expect(result).toBe(true);
      expect(mockAuthService.signInWithGoogle).toHaveBeenCalledTimes(1);
    });

    it('sets isLoading to false after completion', async () => {
      mockAuthService.signInWithGoogle.mockResolvedValueOnce(undefined);
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      await store.signInWithGoogle();
      expect(store.isLoading).toBe(false);
    });

    it('stores the internal redirect before starting Hosted UI sign in', async () => {
      mockAuthService.signInWithGoogle.mockResolvedValueOnce(undefined);
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();

      await store.signInWithGoogle('/progress?tab=weekly');

      expect(window.sessionStorage.getItem(AUTH_REDIRECT_STORAGE_KEY)).toBe('/progress?tab=weekly');
    });

    it('sanitizes external redirects before storing Hosted UI state', async () => {
      mockAuthService.signInWithGoogle.mockResolvedValueOnce(undefined);
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();

      await store.signInWithGoogle('https://example.com/phishing');

      expect(window.sessionStorage.getItem(AUTH_REDIRECT_STORAGE_KEY)).toBe('/');
    });

    it('clears the pending redirect when Hosted UI start fails', async () => {
      mockAuthService.signInWithGoogle.mockRejectedValueOnce(new Error('network'));
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();

      await store.signInWithGoogle('/progress');

      expect(window.sessionStorage.getItem(AUTH_REDIRECT_STORAGE_KEY)).toBeNull();
    });

    it('consumes and clears the pending Hosted UI redirect', async () => {
      window.sessionStorage.setItem(AUTH_REDIRECT_STORAGE_KEY, '/progress');
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();

      expect(store.consumePendingAuthRedirect('/settings')).toBe('/progress');
      expect(window.sessionStorage.getItem(AUTH_REDIRECT_STORAGE_KEY)).toBeNull();
    });

    it('returns false and sets generic error on exception', async () => {
      mockAuthService.signInWithGoogle.mockRejectedValueOnce(new Error('network'));
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      const result = await store.signInWithGoogle();
      expect(result).toBe(false);
      expect(store.error).toBe('network');
    });
  });

  describe('signOut', () => {
    it('clears auth state and query cache on success', async () => {
      mockAuthService.signOut.mockResolvedValueOnce({ success: true });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setUser(makeUser());
      store.setSession(mockSession);
      const result = await store.signOut();
      expect(result).toBe(true);
      expect(store.user).toBeNull();
      expect(store.session).toBeNull();
      expect(mockQueryClient.clear).toHaveBeenCalledTimes(1);
    });

    it('returns false and sets error on failure', async () => {
      mockAuthService.signOut.mockResolvedValueOnce({ success: false, error: 'Sign out failed' });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      const result = await store.signOut();
      expect(result).toBe(false);
      expect(store.error).toBe('Sign out failed');
    });

    it('returns false and sets generic error on exception', async () => {
      mockAuthService.signOut.mockRejectedValueOnce(new Error('network'));
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      const result = await store.signOut();
      expect(result).toBe(false);
      expect(store.error).toContain('unexpected error');
    });
  });

  describe('initialize', () => {
    it('does not reinitialize if already initialized', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setInitialized(true);
      await store.initialize();
      expect(mockAuthService.getCurrentSession).not.toHaveBeenCalled();
    });

    it('sets isInitialized to true when session does not exist', async () => {
      mockAuthService.getCurrentSession.mockResolvedValueOnce(null);
      mockAuthService.onAuthStateChange.mockImplementation(() => {});
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      await store.initialize();
      expect(store.isInitialized).toBe(true);
      expect(store.user).toBeNull();
    });

    it('loads user profile when session exists', async () => {
      mockAuthService.getCurrentSession.mockResolvedValueOnce(mockSession);
      mockAuthService.onAuthStateChange.mockImplementation(() => {});
      mockAuthService.getUserProfile.mockResolvedValueOnce(mockProfile);
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      await store.initialize();
      expect(store.isInitialized).toBe(true);
      expect(store.user?.id).toBe('user-123');
    });

    it('sets error and does not set isInitialized when getCurrentSession rejects', async () => {
      mockAuthService.getCurrentSession.mockRejectedValueOnce(new Error('network error'));
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      await store.initialize();
      expect(store.error).toBe('Failed to initialize authentication');
      expect(store.isInitialized).toBe(false);
      expect(store.isLoading).toBe(false);
    });

    it('onAuthStateChange callback with session sets session and loads profile', async () => {
      let capturedCallback: ((_event: string, _session: unknown) => void) | null = null;
      mockAuthService.getCurrentSession.mockResolvedValueOnce(null);
      mockAuthService.onAuthStateChange.mockImplementation(
        (cb: (_event: string, _session: unknown) => void) => {
          capturedCallback = cb;
        },
      );
      mockAuthService.getUserProfile.mockResolvedValueOnce(mockProfile);
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      await store.initialize();

      expect(capturedCallback).not.toBeNull();
      capturedCallback!('SIGNED_IN', mockSession);

      await vi.waitFor(() => {
        expect(store.user?.id).toBe('user-123');
      });
      expect(store.session).toEqual(mockSession);
    });

    it('onAuthStateChange callback with null session clears auth', async () => {
      let capturedCallback: ((_event: string, _session: unknown) => void) | null = null;
      mockAuthService.getCurrentSession.mockResolvedValueOnce(null);
      mockAuthService.onAuthStateChange.mockImplementation(
        (cb: (_event: string, _session: unknown) => void) => {
          capturedCallback = cb;
        },
      );
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      await store.initialize();
      store.setUser(makeUser());
      store.setSession(mockSession);

      capturedCallback!('SIGNED_OUT', null);

      await vi.waitFor(() => {
        expect(store.user).toBeNull();
      });
      expect(store.session).toBeNull();
    });

    it('onAuthStateChange callback with OAUTH_FAILURE sets error', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      let capturedCallback: ((_event: string, _session: unknown) => void) | null = null;
      mockAuthService.getCurrentSession.mockResolvedValueOnce(null);
      mockAuthService.onAuthStateChange.mockImplementation(
        (cb: (_event: string, _session: unknown) => void) => {
          capturedCallback = cb;
        },
      );
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      await store.initialize();

      capturedCallback!('OAUTH_FAILURE', null);

      await vi.waitFor(() => {
        expect(store.error).toBe('Sign-in failed. Please try again.');
      });
      expect(consoleSpy).toHaveBeenCalledWith('OAuth sign-in failed');
      expect(store.user).toBeNull();
      expect(store.session).toBeNull();
    });

    it('onAuthStateChange callback with TOKEN_REFRESH_FAILURE logs error without changing state', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      let capturedCallback: ((_event: string, _session: unknown) => void) | null = null;
      mockAuthService.getCurrentSession.mockResolvedValueOnce(null);
      mockAuthService.onAuthStateChange.mockImplementation(
        (cb: (_event: string, _session: unknown) => void) => {
          capturedCallback = cb;
        },
      );
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      await store.initialize();
      store.setUser(makeUser());
      store.setSession(mockSession);

      capturedCallback!('TOKEN_REFRESH_FAILURE', null);

      await vi.waitFor(() => {
        expect(consoleSpy).toHaveBeenCalledWith('Token refresh failed');
      });
      // State should remain unchanged
      expect(store.user).not.toBeNull();
      expect(store.session).not.toBeNull();
      expect(store.error).toBeNull();
    });
  });

  describe('loadUserProfile', () => {
    it('sets error when getUserProfile rejects', async () => {
      mockAuthService.getUserProfile.mockRejectedValueOnce(new Error('network'));
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      await store.loadUserProfile('user-123');
      expect(store.error).toBe('Failed to load user profile');
    });

    it('keeps the user unchanged when a GET is rejected for unusable preferences (R20)', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { dailyGoal: 30 },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      // R20: a value-less GET projection rejects in the service before the
      // store ever sees it.
      mockAuthService.getUserProfile.mockRejectedValueOnce(
        new Error('Profile preferences unavailable'),
      );

      await store.loadUserProfile('user-123');

      expect(store.error).toBe('Failed to load user profile');
      expect(store.user?.profile_revision).toBe(5);
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 30 });
    });
  });

  describe('fresh cache reads pass through the comparator (HPA-824)', () => {
    const MARKER = 'complete-llm-v1';
    const freshCacheState = () => ({
      isInvalidated: false,
      dataUpdatedAt: Date.now(),
      data: true,
    });

    it('installs a cached first snapshot as the baseline when nothing is tracked', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      mockQueryClient.getQueryState.mockReturnValueOnce(freshCacheState());
      mockQueryClient.getQueryData.mockReturnValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v5',
        profile_revision: 5,
        preferences_read_contract: MARKER,
      });

      await store.loadUserProfile('user-123');

      // The cache answered the read and the snapshot is now displayed.
      expect(mockAuthService.getUserProfile).not.toHaveBeenCalled();
      expect(store.user?.profile_revision).toBe(5);
      expect(store.user?.preferences).toEqual({ dailyGoal: 30 });
      // Cache hits never write back to the cache.
      expect(mockQueryClient.setQueryData).not.toHaveBeenCalled();

      // The baseline is tracked: a LOWER network read must now be ignored
      // instead of being accepted as a first snapshot.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 10 },
        preferences_version: 'v4',
        profile_revision: 4,
        preferences_read_contract: MARKER,
      });
      await store.loadUserProfile('user-123');
      expect(store.user?.profile_revision).toBe(5);
      expect(store.user?.preferences).toEqual({ dailyGoal: 30 });
    });

    it('installs a cached higher revision and never writes it back to the cache', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      // Seed the tracked snapshot at revision 5 over the network.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v5',
        profile_revision: 5,
        preferences_read_contract: MARKER,
      });
      await store.loadUserProfile('user-123');
      const cacheWritesAfterSeed = mockQueryClient.setQueryData.mock.calls.length;

      mockQueryClient.getQueryState.mockReturnValueOnce(freshCacheState());
      mockQueryClient.getQueryData.mockReturnValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 45 },
        preferences_version: 'v6',
        profile_revision: 6,
        preferences_read_contract: MARKER,
      });
      await store.loadUserProfile('user-123');

      expect(mockAuthService.getUserProfile).toHaveBeenCalledTimes(1);
      expect(store.user?.profile_revision).toBe(6);
      expect(store.user?.preferences).toEqual({ dailyGoal: 45 });
      // No cache write-back for the cache hit.
      expect(mockQueryClient.setQueryData.mock.calls.length).toBe(cacheWritesAfterSeed);
    });

    it('ignores a cached lower revision and keeps the tracked snapshot displayed', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v5',
        profile_revision: 5,
        preferences_read_contract: MARKER,
      });
      await store.loadUserProfile('user-123');

      mockQueryClient.getQueryState.mockReturnValueOnce(freshCacheState());
      mockQueryClient.getQueryData.mockReturnValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 10 },
        preferences_version: 'v4',
        profile_revision: 4,
        preferences_read_contract: MARKER,
      });
      await store.loadUserProfile('user-123');

      expect(store.user?.profile_revision).toBe(5);
      expect(store.user?.preferences).toEqual({ dailyGoal: 30 });
      expect(store.error).toBeNull();
    });

    it('installs a cached equal revision only when it completes an incomplete tracked snapshot', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      // Tracked snapshot: revision 5, unmarked/incomplete.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v5',
        profile_revision: 5,
        preferences_read_contract: null,
      });
      await store.loadUserProfile('user-123');
      expect(store.user?.preferences_read_contract).toBeNull();

      // Fresh cache echoes the same revision WITH the read-contract marker.
      mockQueryClient.getQueryState.mockReturnValueOnce(freshCacheState());
      mockQueryClient.getQueryData.mockReturnValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v5',
        profile_revision: 5,
        preferences_read_contract: MARKER,
      });
      await store.loadUserProfile('user-123');

      expect(store.user?.preferences_read_contract).toBe(MARKER);
    });

    it('keeps bypassing the cache while the omitted lock is pending', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v5',
        profile_revision: 5,
        preferences_read_contract: MARKER,
      });
      await store.loadUserProfile('user-123');

      const { preferences: _omitted, ...omittedProjection } = mockProfile;
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...omittedProjection,
          username: 'locked-name',
          preferences_version: 'v6',
          profile_revision: 6,
        },
        preferencesOmitted: true,
      });
      mockAuthService.getUserProfile.mockRejectedValueOnce(new Error('offline'));
      expect(await store.updateProfile({ username: 'locked-name' })).toBe(true);

      // Even a FRESH cache entry is bypassed while the lock is pending: the
      // stale marked cache must never release it, so the read hits the
      // network (which fails offline here).
      mockQueryClient.getQueryState.mockReturnValueOnce(freshCacheState());
      mockQueryClient.getQueryData.mockReturnValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v5',
        profile_revision: 5,
        preferences_read_contract: MARKER,
      });
      mockAuthService.getUserProfile.mockRejectedValueOnce(new Error('offline'));
      await store.loadUserProfile('user-123');
      expect(store.error).toBe('Reload the page before saving preferences.');
      expect(store.user?.profile_revision).toBe(6);
      expect(store.user?.preferences_read_contract).toBeNull();
      // The bypass never reads cache data: the queued getQueryData value above
      // must remain unconsumed, so no leftover can silently leak into a later
      // test (the beforeEach reset is the second line of defense).
      expect(mockQueryClient.getQueryData).not.toHaveBeenCalled();
    });
  });

  describe('updateProfile', () => {
    it('does not report a committed save as failed when local bookkeeping throws', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(makeUser());
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: mockProfile,
      });
      mockQueryClient.invalidateQueries.mockImplementationOnce(() => {
        throw new Error('cache unavailable');
      });
      expect(await store.updatePreferences({ darkMode: true })).toBe(true);
    });
    it('replays a preference conflict from frozen intent against the newer profile', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(makeUser({ preferences: { darkMode: false }, preferences_version: 'old' }));
      const remote = {
        ...mockProfile,
        preferences: { darkMode: false, dailyGoal: 90 },
        preferences_version: 'new',
        profile_revision: 1,
      };
      mockAuthService.getUserProfile.mockResolvedValue(remote);
      let updaterCalls = 0;
      mockAuthService.updateUserProfile
        .mockResolvedValueOnce({ success: false, status: 409 })
        .mockResolvedValueOnce({
          success: true,
          profile: {
            ...remote,
            preferences: { darkMode: true, dailyGoal: 90 },
            preferences_version: 'next',
            profile_revision: 2,
          },
        });

      expect(
        await store.updatePreferences(() => {
          updaterCalls += 1;
          return { darkMode: true };
        }),
      ).toBe(true);
      // The updater is evaluated exactly once per updateProfile call.
      expect(updaterCalls).toBe(1);
      expect(mockAuthService.updateUserProfile.mock.calls[1][1]).toMatchObject({
        preferences: { darkMode: true, dailyGoal: 90 },
        expected_preferences_version: 'new',
      });
      expect(store.user?.preferences).toMatchObject({ darkMode: true, dailyGoal: 90 });
    });
    it('sends the write-contract marker on an LLM save from a complete snapshot', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { llm: { keys: { google: 'old-key' } } },
          preferences_version: 'v0',
        }),
      );
      const llm = {
        keys: { google: 'new-key' },
        thinking: {},
        defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
      };
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...mockProfile,
          preferences: { llm },
          preferences_version: 'v1',
        },
      });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { llm },
        preferences_version: 'v1',
      });

      expect(await store.updatePreferences({ llm })).toBe(true);
      expect(mockAuthService.updateUserProfile.mock.calls[0][1]).toMatchObject({
        llm_write_contract: 'complete-llm-v1',
        preferences: { llm },
        expected_preferences_version: 'v0',
      });
    });

    it('refuses an LLM save without sending when the snapshot lacks the read contract', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { llm: { keys: { google: 'old-key' } } },
          preferences_read_contract: null,
        }),
      );

      expect(
        await store.updatePreferences({
          llm: {
            keys: { google: 'new-key' },
            thinking: {},
            defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
          },
        }),
      ).toBe(false);
      expect(mockAuthService.updateUserProfile).not.toHaveBeenCalled();
      expect(store.error).toContain('Reload');
    });

    it('omits llm from an unrelated preference save on an unsafe snapshot', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      const llm = {
        keys: { google: 'old-key' },
        thinking: {},
        defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
      };
      store.setUser(
        makeUser({
          preferences: { darkMode: false, llm },
          preferences_read_contract: null,
          preferences_version: 'v0',
        }),
      );
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: true });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { darkMode: true, llm },
        preferences_version: 'v1',
      });

      expect(await store.updatePreferences({ darkMode: true })).toBe(true);
      const body = mockAuthService.updateUserProfile.mock.calls[0][1];
      expect(body.preferences).toEqual({ darkMode: true });
      expect(body).not.toHaveProperty('llm_write_contract');
      expect(body.expected_preferences_version).toBe('v0');
    });

    it('omits llm from an unrelated preference save on a complete snapshot', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      // A marked profile whose llm view carries a sanitized fallback: sending it
      // with the write marker would make the API replace the raw stored subtree.
      const llm = {
        keys: { 'retired-provider': 'saved-key' },
        thinking: {},
        defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
      };
      store.setUser(
        makeUser({
          preferences: { darkMode: false, llm },
          preferences_version: 'v0',
        }),
      );
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: true });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { darkMode: true, llm },
        preferences_version: 'v1',
      });

      expect(await store.updatePreferences({ darkMode: true })).toBe(true);
      const body = mockAuthService.updateUserProfile.mock.calls[0][1];
      expect(body.preferences).toEqual({ darkMode: true });
      expect(body).not.toHaveProperty('llm_write_contract');
      expect(body.expected_preferences_version).toBe('v0');
    });

    it('preserves stored llm when an unrelated save lacks response.profile and refresh fails', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      const llm = {
        keys: { google: 'google-key', openai: 'openai-key' },
        thinking: { 'gpt-6.1-sol': 'high' },
        defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
      };
      store.setUser(
        makeUser({
          preferences: { darkMode: false, llm },
          preferences_version: 'v0',
        }),
      );
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: true });
      mockAuthService.getUserProfile.mockRejectedValueOnce(new Error('Refresh failed'));

      expect(await store.updatePreferences({ darkMode: true })).toBe(true);
      expect(store.user?.preferences.darkMode).toBe(true);
      expect(store.user?.preferences.llm).toEqual(llm);
      expect(store.hasCompleteLlmSnapshot).toBe(true);
    });

    it('uses the values sent on the wire when a no-profile fallback follows caller mutation', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      const baselineLlm = {
        thinking: {},
        defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
      };
      store.setUser(
        makeUser({
          preferences: { llm: baselineLlm },
          preferences_version: 'v0',
        }),
      );
      let resolvePut!: (_v: unknown) => void;
      mockAuthService.updateUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolvePut = res;
          }),
      );
      mockAuthService.getUserProfile.mockRejectedValueOnce(new Error('Refresh failed'));
      const patch = {
        llm: {
          thinking: { 'gemini-3.8-flash': 'high' },
          defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
        },
      };

      const pending = store.updatePreferences(patch);
      patch.llm.thinking['gemini-3.8-flash'] = 'low';
      resolvePut({ success: true });

      expect(await pending).toBe(true);
      expect(store.user?.preferences.llm?.thinking).toEqual({ 'gemini-3.8-flash': 'high' });
    });

    it('uses the preference reload message on 428 for non-LLM saves and the LLM message for LLM saves', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(makeUser({ preferences: { darkMode: false }, preferences_version: 'v0' }));

      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 428 });
      expect(await store.updatePreferences({ darkMode: true })).toBe(false);
      expect(store.error).toBe('Reload the page before saving preferences.');

      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 428 });
      expect(
        await store.updatePreferences({
          llm: {
            keys: { google: 'k' },
            thinking: {},
            defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
          },
        }),
      ).toBe(false);
      expect(store.error).toBe('Reload the page before saving LLM settings.');
    });

    it('refuses to replay a conflicted LLM save when the refetched snapshot is incomplete', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      const llm = {
        keys: { google: 'old-key' },
        thinking: {},
        defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
      };
      store.setUser(makeUser({ preferences: { llm }, preferences_version: 'old' }));
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { llm },
        preferences_version: 'new',
        preferences_read_contract: null,
      });

      // A real LLM change: add a thinking override to the stored subtree.
      expect(
        await store.updatePreferences((current) => ({
          llm: {
            ...current.llm,
            thinking: { ...(current.llm?.thinking ?? {}), 'gpt-6.1-sol': 'high' },
          },
        })),
      ).toBe(false);
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
      expect(store.error).toContain('Reload');
      expect(store.user?.preferences_read_contract).toBeNull();
    });

    it('replays a conflicted LLM save with the marker when the refetched snapshot is complete', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      const llm = {
        keys: { google: 'old-key' },
        thinking: {},
        defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
      };
      store.setUser(makeUser({ preferences: { llm }, preferences_version: 'old' }));
      let updaterCalls = 0;
      mockAuthService.updateUserProfile
        .mockResolvedValueOnce({ success: false, status: 409 })
        .mockResolvedValueOnce({
          success: true,
          profile: {
            ...mockProfile,
            preferences: {
              llm: {
                thinking: { 'gpt-6.1-sol': 'high' },
                defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
              },
            },
            preferences_version: 'next',
          },
        });
      mockAuthService.getUserProfile
        .mockResolvedValueOnce({
          ...mockProfile,
          preferences: { llm },
          preferences_version: 'new',
        })
        .mockResolvedValueOnce({
          ...mockProfile,
          preferences: {
            llm: {
              thinking: { 'gpt-6.1-sol': 'high' },
              defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
            },
          },
          preferences_version: 'next',
        });

      expect(
        await store.updatePreferences((current) => {
          updaterCalls += 1;
          return {
            llm: {
              ...current.llm,
              thinking: { ...(current.llm?.thinking ?? {}), 'gpt-6.1-sol': 'high' },
            },
          };
        }),
      ).toBe(true);
      // The replay applies the frozen intent; the updater runs exactly once.
      expect(updaterCalls).toBe(1);
      const replay = mockAuthService.updateUserProfile.mock.calls[1]?.[1];
      expect(replay).toMatchObject({
        llm_write_contract: 'complete-llm-v1',
        expected_preferences_version: 'new',
      });
      // The replayed llm subtree is complete and keeps the remote thinking.
      expect(replay?.preferences?.llm).toEqual({
        thinking: { 'gpt-6.1-sol': 'high' },
        defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
      });
    });

    it('ignores a late equal-revision omitted acknowledgment after a racing read already accepted the committed save', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);

      // A complete marked read is tracked.
      const completeRead = {
        ...mockProfile,
        preferences: {
          llm: {
            keys: { openai: 'saved-openai' },
            thinking: { 'gpt-6.1-sol': 'high' },
            defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
          },
        },
        preferences_version: 'v6',
        profile_revision: 6,
        updated_at: '2024-01-01T00:00:10Z',
      };
      mockAuthService.getUserProfile.mockResolvedValueOnce(completeRead);
      await store.loadUserProfile('user-123');
      expect(store.hasCompleteLlmSnapshot).toBe(true);

      // A scalar save races a read that already observed its commit (same
      // revision, complete projection). The save's own omitted projection
      // resolves afterwards and must not degrade the complete snapshot or set
      // the omitted-preferences write lock.
      let resolvePut!: (_v: unknown) => void;
      mockAuthService.updateUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolvePut = res;
          }),
      );
      let resolveGet!: (_v: unknown) => void;
      mockAuthService.getUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveGet = res;
          }),
      );
      const pending = store.updateProfile({ username: 'new-name' });
      // A racing read observes the save's commit while the PUT is still in
      // flight (same revision, complete projection) and is accepted.
      const racingRead = {
        ...completeRead,
        username: 'new-name',
        preferences_version: 'v7',
        profile_revision: 7,
        updated_at: '2024-01-01T00:00:15Z',
      };
      const race = store.loadUserProfile('user-123');
      resolveGet(racingRead);
      await race;
      // The save's own omitted projection of that same revision resolves
      // afterwards and must not degrade the complete snapshot or set the
      // omitted-preferences write lock.
      resolvePut({
        success: true,
        profile: {
          ...mockProfile,
          username: 'new-name',
          preferences_version: 'v7',
          profile_revision: 7,
          updated_at: '2024-01-01T00:00:15Z',
        },
        preferencesOmitted: true,
      });
      expect(await pending).toBe(true);

      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
      expect(store.user?.preferences).toMatchObject({
        llm: { keys: { openai: 'saved-openai' } },
      });
      expect(store.user?.preferences_read_contract).toBe('complete-llm-v1');
      expect(store.hasCompleteLlmSnapshot).toBe(true);

      // No omitted lock: preference writes still go through.
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: true });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...racingRead,
        preferences: { ...racingRead.preferences, dailyGoal: 60 },
        preferences_version: 'v8',
        profile_revision: 8,
      });
      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(true);
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(2);
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 60 });
    });

    it('completes an unmarked tracked snapshot with an equal-revision marked acknowledgment', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);

      // An unmarked read is tracked as the snapshot.
      const unmarkedRead = {
        ...mockProfile,
        preferences: {
          llm: {
            keys: { openai: 'saved-openai' },
            thinking: { 'gpt-6.1-sol': 'high' },
            defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
          },
        },
        preferences_version: 'v4',
        profile_revision: 4,
        preferences_read_contract: null,
        updated_at: '2024-01-01T00:00:10Z',
      };
      mockAuthService.getUserProfile.mockResolvedValueOnce(unmarkedRead);
      await store.loadUserProfile('user-123');
      expect(store.user?.preferences_read_contract).toBeNull();

      // An equal-revision marked acknowledgment is the same row seen through a
      // complete projection: it completes the tracked snapshot.
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: { ...unmarkedRead, preferences_read_contract: 'complete-llm-v1' },
      });
      // The post-save refresh serves a stale lower revision, so it cannot be
      // what upgrades the marker — only the acknowledgment is under test.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...unmarkedRead,
        profile_revision: 3,
      });

      expect(await store.updateProfile({ username: 'testuser' })).toBe(true);
      expect(store.user?.preferences_read_contract).toBe('complete-llm-v1');
      expect(store.hasCompleteLlmSnapshot).toBe(true);
      expect(
        (store.user?.preferences.llm as { keys?: Record<string, string> } | undefined)?.keys
          ?.openai,
      ).toBe('saved-openai');
    });

    it('keeps a committed preference save when a higher-revision read advanced the tracked profile', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { llm: { keys: { google: 'old-key' } } },
          preferences_version: 'v0',
          profile_revision: 1,
          updated_at: '2024-01-01T00:00:10Z',
        }),
      );
      // A non-preference write (e.g. a game-session update) commits with a
      // later timestamp while the preference save is still in flight; a reload
      // observes it as a higher revision.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { llm: { keys: { google: 'old-key' } } },
        preferences_version: 'v0',
        profile_revision: 2,
        updated_at: '2024-01-01T00:00:20Z',
      });
      await store.loadUserProfile('user-123');
      // The preference write commits at an even higher revision, carrying the
      // earlier timestamp it was assigned when the request started.
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...mockProfile,
          preferences: { llm: { keys: { google: 'new-key' } } },
          preferences_version: 'v1',
          profile_revision: 3,
          updated_at: '2024-01-01T00:00:15Z',
        },
      });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { llm: { keys: { google: 'new-key' } } },
        preferences_version: 'v1',
        profile_revision: 3,
        updated_at: '2024-01-01T00:00:15Z',
      });

      expect(await store.updatePreferences({ llm: { keys: { google: 'new-key' } } })).toBe(true);
      expect(store.user?.preferences).toMatchObject({ llm: { keys: { google: 'new-key' } } });
      expect(store.user?.preferences_version).toBe('v1');
      expect(store.user?.profile_revision).toBe(3);
    });
    it('ignores a delayed lower-revision read that resolves after the acknowledged save', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { llm: { keys: { google: 'old-key' } } },
          preferences_version: 'v0',
          profile_revision: 1,
          updated_at: '2024-01-01T00:00:10Z',
        }),
      );
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...mockProfile,
          preferences: { llm: { keys: { google: 'new-key' } } },
          preferences_version: 'v1',
          profile_revision: 2,
          updated_at: '2024-01-01T00:00:15Z',
        },
      });
      // A read issued before the save resolves after it with a torn replica
      // state: a progress write is visible (newer updated_at) but the
      // preference commit is not — it still serves the pre-save revision.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { llm: { keys: { google: 'old-key' } } },
        preferences_version: 'v0',
        profile_revision: 1,
        updated_at: '2024-01-01T00:00:20Z',
      });

      expect(await store.updatePreferences({ llm: { keys: { google: 'new-key' } } })).toBe(true);
      expect(store.user?.preferences).toMatchObject({ llm: { keys: { google: 'new-key' } } });
      expect(store.user?.preferences_version).toBe('v1');
    });
    it('still accepts a read carrying a newer preferences_version from another writer', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { llm: { keys: { google: 'old-key' } } },
          preferences_version: 'v0',
          profile_revision: 1,
          updated_at: '2024-01-01T00:00:10Z',
        }),
      );
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...mockProfile,
          preferences: { llm: { keys: { google: 'new-key' } } },
          preferences_version: 'v1',
          profile_revision: 2,
          updated_at: '2024-01-01T00:00:15Z',
        },
      });
      // Another writer saved preferences after ours — a higher revision is
      // accepted as a whole snapshot even though it differs from our save.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { llm: { keys: { google: 'other-key' } }, dailyGoal: 60 },
        preferences_version: 'v2',
        profile_revision: 3,
        updated_at: '2024-01-01T00:00:20Z',
      });

      expect(await store.updatePreferences({ llm: { keys: { google: 'new-key' } } })).toBe(true);
      expect(store.user?.preferences).toMatchObject({
        llm: { keys: { google: 'other-key' } },
        dailyGoal: 60,
      });
      expect(store.user?.preferences_version).toBe('v2');
    });
    it('returns false and sets error when no user is logged in', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      const result = await store.updateProfile({ username: 'new' });
      expect(result).toBe(false);
      expect(store.error).toBe('No user logged in');
    });

    it('returns true and invalidates profile query on success', async () => {
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: true });
      mockAuthService.getUserProfile.mockResolvedValueOnce({ ...mockProfile, username: 'updated' });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setUser(makeUser());
      const result = await store.updateProfile({ username: 'updated' });
      expect(result).toBe(true);
      expect(mockQueryClient.invalidateQueries).toHaveBeenCalledTimes(1);
    });

    it('returns false and sets error when service returns failure response', async () => {
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: false,
        error: 'Update rejected',
      });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setUser(makeUser());
      const result = await store.updateProfile({ username: 'new' });
      expect(result).toBe(false);
      expect(store.error).toBe('Update rejected');
    });

    it('returns false and sets generic error when service throws', async () => {
      mockAuthService.updateUserProfile.mockRejectedValueOnce(new Error('Network failure'));
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setUser(makeUser());
      const result = await store.updateProfile({ username: 'new' });
      expect(result).toBe(false);
      expect(store.error).toBe('An unexpected error occurred during profile update');
    });
  });

  describe('409 replay from frozen intent (HPA-824)', () => {
    const GOOGLE_PAIR = { provider: 'google', model: 'gemini-3.8-flash' };
    const OPENAI_PAIR = { provider: 'openai', model: 'gpt-5.2' };
    const PREFERENCES_CONFLICT_MESSAGE =
      'Settings changed elsewhere. Reload to see the remote settings, or save again to overwrite them.';
    const SAVE_CONFLICT_MESSAGE = 'Settings changed elsewhere. Please try saving again.';

    // Mirrors llmSettings.saveThinking: materialize the effective default for
    // an absent stored llm and apply the thinking patch on top.
    const thinkingPatch =
      (thinking: Record<string, string>) =>
      (current: { llm?: unknown }): { llm: Record<string, unknown> } => {
        const stored = current.llm as
          { thinking?: Record<string, string>; defaultModel?: Record<string, string> } | undefined;
        const valid =
          !!stored &&
          typeof stored === 'object' &&
          !!stored.thinking &&
          typeof stored.thinking === 'object' &&
          !!stored.defaultModel;
        return {
          llm: {
            thinking: { ...(valid ? stored.thinking : {}), ...thinking },
            defaultModel: { ...(valid ? stored.defaultModel : GOOGLE_PAIR) },
          },
        };
      };

    it('refuses the replay when the remote edited the same field to a third value', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { dailyGoal: 30 },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      let updaterCalls = 0;
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 90 },
        preferences_version: 'v6',
        profile_revision: 6,
      });

      expect(
        await store.updatePreferences(() => {
          updaterCalls += 1;
          return { dailyGoal: 60 };
        }),
      ).toBe(false);

      // Overlap refusal: no second PUT, no updater re-run, remote settings
      // displayed, reload-or-overwrite wording.
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
      expect(updaterCalls).toBe(1);
      expect(store.error).toBe(PREFERENCES_CONFLICT_MESSAGE);
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 90 });
    });

    it('refuses a false-success skip when an explicit object patch matches the stale baseline but differs remotely', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { darkMode: false },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      const fresh = {
        ...mockProfile,
        preferences: { darkMode: true },
        preferences_version: 'v6',
        profile_revision: 6,
      };
      mockAuthService.getUserProfile.mockResolvedValueOnce(fresh);

      expect(
        await store.updatePreferences({ darkMode: false }, { unchangedScalarKeysAreIntent: true }),
      ).toBe(false);

      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
      expect(store.error).toBe(PREFERENCES_CONFLICT_MESSAGE);
      expect(store.user?.preferences).toMatchObject({ darkMode: true });
    });

    it('refuses the replay when the remote kept a leaf the patch deletes', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { dailyGoal: 30 },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 45 },
        preferences_version: 'v6',
        profile_revision: 6,
      });

      expect(await store.updatePreferences({ dailyGoal: undefined })).toBe(false);

      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
      expect(store.error).toBe(PREFERENCES_CONFLICT_MESSAGE);
    });

    it('skips the retry when the remote already applied the desired values', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { dailyGoal: 30 },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      let updaterCalls = 0;
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      const fresh = {
        ...mockProfile,
        preferences: { dailyGoal: 60 },
        preferences_version: 'v6',
        profile_revision: 6,
      };
      // The conflict refetch already installed the remote state that contains
      // the desired value; acknowledging that same snapshot must not force
      // another invalidation and network read.
      mockAuthService.getUserProfile.mockResolvedValueOnce(fresh);
      const invalidationsBeforeSave = mockQueryClient.invalidateQueries.mock.calls.length;

      expect(
        await store.updatePreferences(() => {
          updaterCalls += 1;
          return { dailyGoal: 60 };
        }),
      ).toBe(true);

      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
      expect(mockAuthService.getUserProfile).toHaveBeenCalledTimes(1);
      expect(mockQueryClient.invalidateQueries).toHaveBeenCalledTimes(invalidationsBeforeSave);
      expect(updaterCalls).toBe(1);
      expect(store.error).toBeNull();
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 60 });
      expect(store.user?.preferences_version).toBe('v6');
    });

    it('sends nothing when only an undefined scalar remained after a satisfied replay (R22)', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { dailyGoal: 30 },
          preferences_version: 'v5',
          profile_revision: 5,
          username: 'kept-name',
        }),
      );
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      // The remote already carries the desired dailyGoal, and the submitted
      // form scalar is `username: undefined` (empty input) — nothing to
      // replay, so no second PUT may bump the revision.
      const fresh = {
        ...mockProfile,
        preferences: { dailyGoal: 60 },
        preferences_version: 'v6',
        profile_revision: 6,
      };
      mockAuthService.getUserProfile.mockResolvedValueOnce(fresh);

      expect(
        await store.updateProfile({ username: undefined, preferences: { dailyGoal: 60 } }),
      ).toBe(true);

      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
      // The FIRST PUT is unchanged: profileFields ship as submitted, and
      // JSON drops the undefined username on the wire.
      expect(mockAuthService.updateUserProfile.mock.calls[0][1]).toMatchObject({
        preferences: { dailyGoal: 60 },
        expected_preferences_version: 'v5',
      });
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 60 });
    });

    it.each([
      ['a model-only remote change', { provider: 'google', model: 'gemini-3.9-pro' }],
      ['a provider-only remote change', { provider: 'openai', model: 'gemini-3.8-flash' }],
    ])(
      'refuses the replay when the remote moved %s of the default pair',
      async (_name, freshPair) => {
        const { useAuthStore } = await import('./auth');
        const store = useAuthStore();
        store.setSession(mockSession);
        const baselineLlm = { thinking: {}, defaultModel: { ...GOOGLE_PAIR } };
        store.setUser(
          makeUser({
            preferences: { llm: baselineLlm },
            preferences_version: 'v5',
            profile_revision: 5,
          }),
        );
        mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
        mockAuthService.getUserProfile.mockResolvedValueOnce({
          ...mockProfile,
          preferences: { llm: { thinking: {}, defaultModel: freshPair } },
          preferences_version: 'v6',
          profile_revision: 6,
        });

        let updaterCalls = 0;
        expect(
          await store.updatePreferences((current) => {
            updaterCalls += 1;
            const next = {
              thinking: { ...(current.llm?.thinking ?? {}) },
              defaultModel: { ...OPENAI_PAIR },
            };
            return { llm: next };
          }),
        ).toBe(false);

        // The pair is one atomic leaf: a half-moved remote pair is overlap.
        expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
        expect(updaterCalls).toBe(1);
        // The sole PUT (the refused first attempt) ships the complete merged
        // llm subtree, the stale baseline token and the contract marker.
        expect(mockAuthService.updateUserProfile.mock.calls[0][1]).toEqual({
          preferences: { llm: { thinking: {}, defaultModel: { ...OPENAI_PAIR } } },
          expected_preferences_version: 'v5',
          llm_write_contract: 'complete-llm-v1',
        });
        expect(store.error).toBe(PREFERENCES_CONFLICT_MESSAGE);
        expect(store.user?.preferences.llm).toMatchObject({ defaultModel: freshPair });
      },
    );

    it('does not invent pair intent for a no-op Default save when a remote write changed thinking only', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      // New-profile shape: the stored llm subtree is absent; the UI shows the
      // effective Google default.
      store.setUser(
        makeUser({
          preferences: { dailyGoal: 30 },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      const fresh = {
        ...mockProfile,
        preferences: {
          dailyGoal: 30,
          llm: { thinking: { 'gemini-3.8-flash': 'high' }, defaultModel: { ...GOOGLE_PAIR } },
        },
        preferences_version: 'v6',
        profile_revision: 6,
      };
      mockAuthService.getUserProfile.mockResolvedValueOnce(fresh);

      // "Default" for an override that is already absent in our baseline:
      // null ≡ absent at the thinking boundary, so it is not intent even
      // though a remote write added an override for the same model.
      expect(
        await store.updatePreferences({
          llm: { thinking: { 'gemini-3.8-flash': null }, defaultModel: { ...GOOGLE_PAIR } },
        }),
      ).toBe(true);

      // No leaf, no false conflict: the remote thinking override survives and
      // no replay PUT is sent.
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
      expect(store.error).toBeNull();
      expect(store.user?.preferences.llm).toMatchObject({
        thinking: { 'gemini-3.8-flash': 'high' },
        defaultModel: GOOGLE_PAIR,
      });
    });

    it('applies a frozen thinking leaf when a default-only remote write won the race (absent stored llm)', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: {},
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      let updaterCalls = 0;
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { llm: { thinking: {}, defaultModel: { ...OPENAI_PAIR } } },
        preferences_version: 'v6',
        profile_revision: 6,
      });
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...mockProfile,
          preferences: {
            llm: { thinking: { 'gemini-3.8-flash': 'high' }, defaultModel: { ...OPENAI_PAIR } },
          },
          preferences_version: 'v7',
          profile_revision: 7,
        },
      });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: {
          llm: { thinking: { 'gemini-3.8-flash': 'high' }, defaultModel: { ...OPENAI_PAIR } },
        },
        preferences_version: 'v7',
        profile_revision: 7,
      });

      expect(
        await store.updatePreferences((current) => {
          updaterCalls += 1;
          return thinkingPatch({ 'gemini-3.8-flash': 'high' })(current);
        }),
      ).toBe(true);

      expect(updaterCalls).toBe(1);
      expect(mockAuthService.updateUserProfile.mock.calls[0]?.[1]).toEqual({
        preferences: {
          llm: { thinking: { 'gemini-3.8-flash': 'high' }, defaultModel: GOOGLE_PAIR },
        },
        expected_preferences_version: 'v5',
        llm_write_contract: 'complete-llm-v1',
      });
      // The replayed llm subtree is a COMPLETE valid object, keeping the
      // remote default pair.
      expect(mockAuthService.updateUserProfile.mock.calls[1]?.[1]).toEqual({
        preferences: {
          llm: { thinking: { 'gemini-3.8-flash': 'high' }, defaultModel: OPENAI_PAIR },
        },
        expected_preferences_version: 'v6',
        llm_write_contract: 'complete-llm-v1',
      });
      expect(store.user?.preferences.llm).toMatchObject({ defaultModel: OPENAI_PAIR });
    });

    it('applies a frozen default pair when a thinking-only remote write won the race (absent stored llm)', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: {},
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      let updaterCalls = 0;
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: {
          llm: { thinking: { 'gemini-3.8-flash': 'high' }, defaultModel: { ...GOOGLE_PAIR } },
        },
        preferences_version: 'v6',
        profile_revision: 6,
      });
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...mockProfile,
          preferences: {
            llm: { thinking: { 'gemini-3.8-flash': 'high' }, defaultModel: { ...OPENAI_PAIR } },
          },
          preferences_version: 'v7',
          profile_revision: 7,
        },
      });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: {
          llm: { thinking: { 'gemini-3.8-flash': 'high' }, defaultModel: { ...OPENAI_PAIR } },
        },
        preferences_version: 'v7',
        profile_revision: 7,
      });

      expect(
        await store.updatePreferences((_current) => {
          updaterCalls += 1;
          return { llm: { thinking: {}, defaultModel: { ...OPENAI_PAIR } } };
        }),
      ).toBe(true);

      expect(updaterCalls).toBe(1);
      expect(mockAuthService.updateUserProfile.mock.calls[0]?.[1]).toEqual({
        preferences: {
          llm: { thinking: {}, defaultModel: OPENAI_PAIR },
        },
        expected_preferences_version: 'v5',
        llm_write_contract: 'complete-llm-v1',
      });
      expect(mockAuthService.updateUserProfile.mock.calls[1]?.[1]).toEqual({
        preferences: {
          llm: { thinking: { 'gemini-3.8-flash': 'high' }, defaultModel: OPENAI_PAIR },
        },
        expected_preferences_version: 'v6',
        llm_write_contract: 'complete-llm-v1',
      });
    });

    it('seeds a complete llm subtree when the fresh snapshot still lacks llm after an unrelated conflict', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { darkMode: true },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      // The LLM save itself conflicts; the refetch shows a REMOTE dark-mode
      // change and still no stored llm subtree.
      const fresh = {
        ...mockProfile,
        preferences: { darkMode: false },
        preferences_version: 'v6',
        profile_revision: 6,
      };
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      mockAuthService.getUserProfile.mockResolvedValueOnce(fresh);
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...mockProfile,
          preferences: {
            darkMode: false,
            llm: { thinking: { 'gemini-3.8-flash': 'high' }, defaultModel: { ...GOOGLE_PAIR } },
          },
          preferences_version: 'v7',
          profile_revision: 7,
        },
      });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: {
          darkMode: false,
          llm: { thinking: { 'gemini-3.8-flash': 'high' }, defaultModel: { ...GOOGLE_PAIR } },
        },
        preferences_version: 'v7',
        profile_revision: 7,
      });

      expect(
        await store.updatePreferences((current) =>
          thinkingPatch({ 'gemini-3.8-flash': 'high' })(current),
        ),
      ).toBe(true);

      // Exact first payload: the LLM save from a complete snapshot carries
      // the marker and the CAS token.
      expect(mockAuthService.updateUserProfile.mock.calls[0]?.[1]).toEqual({
        preferences: {
          darkMode: true,
          llm: { thinking: { 'gemini-3.8-flash': 'high' }, defaultModel: GOOGLE_PAIR },
        },
        expected_preferences_version: 'v5',
        llm_write_contract: 'complete-llm-v1',
      });
      // Exact replay payload: the seeded llm is COMPLETE and VALID while the
      // concurrent remote dark-mode change survives untouched.
      expect(mockAuthService.updateUserProfile.mock.calls[1]?.[1]).toEqual({
        preferences: {
          darkMode: false,
          llm: { thinking: { 'gemini-3.8-flash': 'high' }, defaultModel: GOOGLE_PAIR },
        },
        expected_preferences_version: 'v6',
        llm_write_contract: 'complete-llm-v1',
      });
      expect(store.user?.preferences.llm).toEqual({
        thinking: { 'gemini-3.8-flash': 'high' },
        defaultModel: GOOGLE_PAIR,
      });
      expect(store.user?.preferences.darkMode).toBe(false);
    });

    it('keeps a remote sibling change when replaying a stale snapshot leaf', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { dailyGoal: 30, darkMode: false },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30, darkMode: true },
        preferences_version: 'v6',
        profile_revision: 6,
      });
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...mockProfile,
          preferences: { dailyGoal: 60, darkMode: true },
          preferences_version: 'v7',
          profile_revision: 7,
        },
      });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 60, darkMode: true },
        preferences_version: 'v7',
        profile_revision: 7,
      });

      expect(await store.updatePreferences({ dailyGoal: 60, darkMode: false })).toBe(true);

      // First PUT ships the whole stale snapshot view unchanged...
      expect(mockAuthService.updateUserProfile.mock.calls[0]?.[1]).toEqual({
        preferences: { dailyGoal: 60, darkMode: false },
        expected_preferences_version: 'v5',
      });
      // ...the replay carries the submitted stale sibling's REMOTE value: the
      // unchanged darkMode: false submission is not intent, so the remote
      // darkMode: true survives.
      expect(mockAuthService.updateUserProfile.mock.calls[1]?.[1]).toEqual({
        preferences: { dailyGoal: 60, darkMode: true },
        expected_preferences_version: 'v6',
      });
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 60, darkMode: true });
    });

    it('retries a mixed form submission with scalar fields only when the preference leaves are satisfied', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          username: 'old-name',
          preferences: { dailyGoal: 30, darkMode: false },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      // The form patch: scalar fields + a full preferences object.
      const formPreferences = {
        dailyGoal: 60,
        darkMode: false,
        difficulty: 'Beginner',
        notifications: true,
      };
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      const fresh = {
        ...mockProfile,
        username: 'old-name',
        preferences: { ...formPreferences },
        preferences_version: 'v6',
        profile_revision: 6,
      };
      mockAuthService.getUserProfile.mockResolvedValueOnce(fresh);
      // Scalar-only PUT: the mock must not rotate the UUID.
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...fresh,
          username: 'new-name',
          profile_revision: 7,
        },
      });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...fresh,
        username: 'new-name',
        profile_revision: 7,
      });

      expect(
        await store.updateProfile({
          username: 'new-name',
          preferences: formPreferences,
        }),
      ).toBe(true);

      // First PUT ships the merged preferences with the CAS token...
      expect(mockAuthService.updateUserProfile.mock.calls[0]?.[1]).toMatchObject({
        username: 'new-name',
        preferences: formPreferences,
        expected_preferences_version: 'v5',
      });
      // ...the retry carries ONLY the scalar fields.
      expect(mockAuthService.updateUserProfile.mock.calls[1]?.[1]).toEqual({
        username: 'new-name',
      });
      expect(store.user?.username).toBe('new-name');
      // The scalar retry did not rotate the preferences UUID.
      expect(store.user?.preferences_version).toBe('v6');
      expect(store.user?.preferences).toMatchObject(formPreferences);
    });

    it('retries only the scalar fields that actually changed when the form resends unchanged values', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          username: 'old-name',
          avatar_url: 'same-pic',
          native_language: 'en',
          preferences: { dailyGoal: 30 },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      const fresh = {
        ...mockProfile,
        username: 'old-name',
        avatar_url: 'same-pic',
        native_language: 'en',
        preferences: { dailyGoal: 60 },
        preferences_version: 'v6',
        profile_revision: 6,
      };
      mockAuthService.getUserProfile.mockResolvedValueOnce(fresh);
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: { ...fresh, username: 'new-name', profile_revision: 7 },
      });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...fresh,
        username: 'new-name',
        profile_revision: 7,
      });

      // A real profile form resubmits every scalar it renders, changed or not.
      expect(
        await store.updateProfile({
          username: 'new-name',
          avatar_url: 'same-pic',
          native_language: 'en',
          preferences: { dailyGoal: 60 },
        }),
      ).toBe(true);

      // First PUT ships the whole form unchanged...
      expect(mockAuthService.updateUserProfile.mock.calls[0]?.[1]).toEqual({
        username: 'new-name',
        avatar_url: 'same-pic',
        native_language: 'en',
        preferences: { dailyGoal: 60 },
        expected_preferences_version: 'v5',
      });
      // ...but the scalar-only retry carries ONLY the field that changed
      // against the pre-write snapshot: a remote avatar/native_language edit
      // the form never touched cannot be overwritten.
      expect(mockAuthService.updateUserProfile.mock.calls[1]?.[1]).toEqual({
        username: 'new-name',
      });
      expect(store.user?.username).toBe('new-name');
      expect(store.user?.avatar_url).toBe('same-pic');
    });

    it('sends no second PUT when scalars are unchanged and all leaves are satisfied', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          username: 'same-name',
          preferences: { dailyGoal: 30 },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      const fresh = {
        ...mockProfile,
        username: 'same-name',
        preferences: { dailyGoal: 60 },
        preferences_version: 'v6',
        profile_revision: 6,
      };
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      mockAuthService.getUserProfile.mockResolvedValueOnce(fresh);

      expect(
        await store.updateProfile({ username: 'same-name', preferences: { dailyGoal: 60 } }),
      ).toBe(true);

      // Nothing changed against the pre-write snapshot: no retry PUT at all.
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
      expect(store.error).toBeNull();
      expect(store.user?.preferences_version).toBe('v6');
    });

    it('replays the frozen composite values even when the submitted object mutates while the PUT is pending', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { dailyGoal: 30, llm: { thinking: {}, defaultModel: { ...OPENAI_PAIR } } },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      let resolvePut!: (_v: unknown) => void;
      mockAuthService.updateUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolvePut = res;
          }),
      );
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: { ...mockProfile, preferences_version: 'v7', profile_revision: 7 },
      });
      const freshValues = {
        ...mockProfile,
        preferences: { dailyGoal: 30, llm: { thinking: {}, defaultModel: { ...OPENAI_PAIR } } },
        preferences_version: 'v6',
        profile_revision: 6,
      };
      mockAuthService.getUserProfile
        .mockResolvedValueOnce(freshValues)
        .mockResolvedValueOnce({ ...freshValues, preferences_version: 'v7', profile_revision: 7 });

      const patch = {
        dailyGoal: 60,
        llm: { thinking: { 'gemini-3.8-flash': 'high' }, defaultModel: { ...GOOGLE_PAIR } },
      };
      const pending = store.updatePreferences({ ...patch });
      // A caller holding the patch object keeps mutating it while the first
      // PUT is in flight; the replay must carry the FROZEN values.
      patch.llm.thinking['gemini-3.8-flash'] = 'low';
      patch.llm.defaultModel.provider = 'anthropic';
      patch.llm.defaultModel.model = 'rotated';
      resolvePut({ success: false, status: 409 });

      expect(await pending).toBe(true);
      expect(mockAuthService.updateUserProfile.mock.calls[1]?.[1]?.preferences?.llm).toEqual({
        thinking: { 'gemini-3.8-flash': 'high' },
        defaultModel: GOOGLE_PAIR,
      });
    });

    it('refuses with the LLM reload message when an unmarked fresh default would hide the pending pair change', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { llm: { thinking: {}, defaultModel: { ...OPENAI_PAIR } } },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      // Unmarked refetch with NO stored llm: its effective default IS the
      // desired Google pair, which would make the change look satisfied.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: {},
        preferences_version: 'v6',
        profile_revision: 6,
        preferences_read_contract: null,
      });

      expect(
        await store.updatePreferences({
          llm: { thinking: {}, defaultModel: { ...GOOGLE_PAIR } },
        }),
      ).toBe(false);

      // The unmarked-LLM fence fires BEFORE the satisfied check: the save may
      // not silently succeed (or report a plain overlap) without confirming.
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
      expect(store.error).toBe('Reload the page before saving LLM settings.');
    });

    it('does not let a display-only llm leaf block a disjoint retry', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { llm: { thinking: {}, defaultModel: { ...GOOGLE_PAIR } } },
          preferences_version: 'v0',
          profile_revision: 1,
        }),
      );

      // A thinking save commits without a usable projection and its refresh
      // fails, leaving the override as display-only unacknowledged state.
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: true });
      mockAuthService.getUserProfile.mockRejectedValueOnce(new Error('offline'));
      expect(
        await store.updatePreferences({
          llm: { thinking: { 'gemini-3.8-flash': 'high' }, defaultModel: { ...GOOGLE_PAIR } },
        }),
      ).toBe(true);
      expect(store.user?.preferences.llm).toEqual({
        thinking: { 'gemini-3.8-flash': 'high' },
        defaultModel: GOOGLE_PAIR,
      });

      // A disjoint default-pair save still carries the full llm object, but
      // the unchanged thinking override is stale sibling state, not new intent.
      // The remote row moved that override independently; the retry must keep
      // the remote value instead of refusing as a false resubmission conflict.
      const fresh = {
        ...mockProfile,
        preferences: {
          llm: { thinking: { 'gemini-3.8-flash': 'low' }, defaultModel: { ...GOOGLE_PAIR } },
        },
        preferences_version: 'v1',
        profile_revision: 2,
      };
      const committed = {
        ...fresh,
        preferences: {
          llm: { thinking: { 'gemini-3.8-flash': 'low' }, defaultModel: { ...OPENAI_PAIR } },
        },
        preferences_version: 'v2',
        profile_revision: 3,
      };
      mockAuthService.updateUserProfile
        .mockResolvedValueOnce({ success: false, status: 409 })
        .mockResolvedValueOnce({ success: true, profile: committed });
      mockAuthService.getUserProfile.mockResolvedValueOnce(fresh).mockResolvedValueOnce(committed);

      expect(
        await store.updatePreferences({
          llm: { thinking: { 'gemini-3.8-flash': 'high' }, defaultModel: { ...OPENAI_PAIR } },
        }),
      ).toBe(true);

      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(3);
      expect(mockAuthService.updateUserProfile.mock.calls[2]?.[1]).toEqual({
        preferences: {
          llm: { thinking: { 'gemini-3.8-flash': 'low' }, defaultModel: { ...OPENAI_PAIR } },
        },
        expected_preferences_version: 'v1',
        llm_write_contract: 'complete-llm-v1',
      });
      expect(store.user?.preferences.llm).toEqual({
        thinking: { 'gemini-3.8-flash': 'low' },
        defaultModel: OPENAI_PAIR,
      });
    });

    it('refuses a display-only llm resubmission when the conflict refetch is unmarked', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { llm: { thinking: {}, defaultModel: { ...OPENAI_PAIR } } },
          preferences_version: 'v0',
          profile_revision: 1,
        }),
      );

      // Resetting to the registry default committed without a projection.
      // Because that desired value equals the effective empty llm, an unmarked
      // refetch with no llm must not be allowed to call it satisfied.
      const resetToDefault = {
        llm: { thinking: {}, defaultModel: { ...GOOGLE_PAIR } },
      };
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: true });
      mockAuthService.getUserProfile.mockRejectedValueOnce(new Error('offline'));
      expect(await store.updatePreferences(resetToDefault)).toBe(true);

      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: {},
        preferences_version: 'v1',
        profile_revision: 2,
        preferences_read_contract: null,
      });

      expect(await store.updatePreferences(resetToDefault)).toBe(false);
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(2);
      expect(store.error).toBe('Reload the page before saving LLM settings.');
    });

    it('records only the leaves sent on a retry after a no-profile retry response', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { darkMode: false, dailyGoal: 30 },
          preferences_version: 'v0',
          profile_revision: 1,
        }),
      );

      // darkMode is already satisfied on the conflict refetch, so only
      // dailyGoal is outstanding on the retry PUT. That retry commits without
      // a usable projection and its refresh fails.
      mockAuthService.updateUserProfile
        .mockResolvedValueOnce({ success: false, status: 409 })
        .mockResolvedValueOnce({ success: true });
      mockAuthService.getUserProfile
        .mockResolvedValueOnce({
          ...mockProfile,
          preferences: { darkMode: true, dailyGoal: 30 },
          preferences_version: 'v1',
          profile_revision: 2,
        })
        .mockRejectedValueOnce(new Error('offline'));
      expect(await store.updatePreferences({ darkMode: true, dailyGoal: 60 })).toBe(true);
      expect(store.user?.preferences).toMatchObject({ darkMode: true, dailyGoal: 60 });

      // A later full-form resubmission must not treat the already satisfied
      // darkMode value as unacknowledged display-only intent. dailyGoal is
      // the only outstanding display-only leaf, and the fresh row satisfies it.
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      const refreshed = {
        ...mockProfile,
        preferences: { darkMode: false, dailyGoal: 60 },
        preferences_version: 'v2',
        profile_revision: 3,
      };
      mockAuthService.getUserProfile.mockResolvedValueOnce(refreshed);

      expect(await store.updatePreferences({ darkMode: true, dailyGoal: 60 })).toBe(true);
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(3);
      expect(store.error).toBeNull();
    });

    it('stops after a second conflict on the frozen replay', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { dailyGoal: 30 },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      mockAuthService.updateUserProfile
        .mockResolvedValueOnce({ success: false, status: 409 })
        .mockResolvedValueOnce({ success: false, status: 409 });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v6',
        profile_revision: 6,
      });

      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(false);

      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(2);
      expect(store.error).toBe(SAVE_CONFLICT_MESSAGE);
    });

    it('refuses the replay with the LLM reload message when an unmarked fresh snapshot leaves LLM intent', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      const storedLlm = { thinking: {}, defaultModel: { ...GOOGLE_PAIR } };
      store.setUser(
        makeUser({
          preferences: { llm: storedLlm },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { llm: storedLlm },
        preferences_version: 'v6',
        profile_revision: 6,
        preferences_read_contract: null,
      });

      expect(
        await store.updatePreferences((current) =>
          thinkingPatch({ 'gemini-3.8-flash': 'high' })(current),
        ),
      ).toBe(false);

      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
      expect(store.error).toBe('Reload the page before saving LLM settings.');
      expect(store.user?.preferences_read_contract).toBeNull();
    });

    it('returns false without a replay PUT when the session changes during the conflict refetch', async () => {
      let resolvePut!: (_v: unknown) => void;
      mockAuthService.updateUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolvePut = res;
          }),
      );
      let resolveGet!: (_v: unknown) => void;
      mockAuthService.getUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveGet = res;
          }),
      );
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { dailyGoal: 30 },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );

      const pending = store.updatePreferences({ dailyGoal: 60 });
      resolvePut({ success: false, status: 409 });
      await Promise.resolve();
      store.setSession(null);
      store.setUser(null);
      resolveGet({ ...mockProfile, preferences: { dailyGoal: 30 } });

      expect(await pending).toBe(false);
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
    });
  });

  it('accepts a newer-revision remote clear despite an earlier timestamp', async () => {
    mockAuthService.getUserProfile
      .mockResolvedValueOnce({
        ...mockProfile,
        preferences: {
          dailyGoal: 30,
          llm: { thinking: { 'gpt-6.1-sol': 'high' } },
        },
        preferences_version: 'v5',
        profile_revision: 5,
        updated_at: '2024-01-01T00:00:10Z',
      })
      .mockResolvedValueOnce({
        ...mockProfile,
        // The remote writer cleared the thinking override back to the
        // provider default: the override key is deleted, not replaced.
        preferences: { dailyGoal: 30 },
        preferences_version: 'v6',
        profile_revision: 6,
        // Strictly earlier than the local snapshot's: the revision alone
        // decides the accept.
        updated_at: '2024-01-01T00:00:05Z',
      });
    const { useAuthStore } = await import('./auth');
    const store = useAuthStore();
    store.setSession(mockSession);
    await store.loadUserProfile('user-123');
    await store.loadUserProfile('user-123');

    expect(store.user?.preferences).toEqual({ dailyGoal: 30 });
    expect(store.user?.preferences.llm).toBeUndefined();
    expect(store.user?.preferences_version).toBe('v6');
    expect(store.user?.profile_revision).toBe(6);
  });

  it('accepts a newer-revision remote clear at an equal timestamp', async () => {
    mockAuthService.getUserProfile
      .mockResolvedValueOnce({
        ...mockProfile,
        preferences: {
          dailyGoal: 30,
          llm: { thinking: { 'gpt-6.1-sol': 'high' } },
        },
        preferences_version: 'v5',
        profile_revision: 5,
        updated_at: '2024-01-01T00:00:10Z',
      })
      .mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v6',
        profile_revision: 6,
        updated_at: '2024-01-01T00:00:10Z',
      });
    const { useAuthStore } = await import('./auth');
    const store = useAuthStore();
    store.setSession(mockSession);
    await store.loadUserProfile('user-123');
    await store.loadUserProfile('user-123');

    expect(store.user?.preferences).toEqual({ dailyGoal: 30 });
    expect(store.user?.profile_revision).toBe(6);
  });

  it('ignores a delayed pre-save read that resolves after a committed save acknowledgment', async () => {
    let resolvePut!: (_v: unknown) => void;
    mockAuthService.updateUserProfile.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolvePut = res;
        }),
    );
    let resolvePreSaveGet!: (_v: unknown) => void;
    mockAuthService.getUserProfile.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolvePreSaveGet = res;
        }),
    );
    const { useAuthStore } = await import('./auth');
    const store = useAuthStore();
    store.setSession(mockSession);
    store.setUser(
      makeUser({
        preferences_version: 'v0',
        profile_revision: 0,
        updated_at: '2024-01-01T00:00:10Z',
      }),
    );

    // A read issued BEFORE the save; its promise is still pending when the
    // acknowledgment lands.
    const preSaveRead = store.loadUserProfile('user-123');
    const pending = store.updateProfile({ username: 'new-name' });
    // The post-save refresh FAILS, so only the acknowledgment can decide the
    // final state.
    mockAuthService.getUserProfile.mockRejectedValueOnce(new Error('offline'));
    // The save commits at revision 1; its response carries the timestamp
    // assigned when the request started.
    resolvePut({
      success: true,
      profile: {
        ...mockProfile,
        username: 'new-name',
        preferences_version: 'v0',
        profile_revision: 1,
        updated_at: '2024-01-01T00:00:15Z',
      },
    });
    await pending;

    // Intermediate state: the refresh failed, so the committed save is
    // installed by the acknowledgment alone.
    expect(store.user?.username).toBe('new-name');
    expect(store.user?.profile_revision).toBe(1);
    expect(store.error).toBe('Failed to load user profile');

    // Only now does the pre-save read resolve with a torn replica state: a
    // progress write is visible (newer updated_at) but the committed save is
    // not (older revision).
    resolvePreSaveGet({
      ...mockProfile,
      username: 'testuser',
      preferences_version: 'v0',
      profile_revision: 0,
      updated_at: '2024-01-01T00:00:20Z',
    });
    await preSaveRead;

    expect(store.user?.username).toBe('new-name');
    expect(store.user?.profile_revision).toBe(1);
  });

  describe('profile revision ordering (HPA-824)', () => {
    it('treats repeated revisionless rollback reads as last-read-wins until numbered responses return', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v5',
        profile_revision_unavailable: true,
        preferences_read_contract: null,
      });
      await store.loadUserProfile('user-123');
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 30 });

      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 45 },
        preferences_version: 'v6',
        profile_revision_unavailable: true,
        preferences_read_contract: null,
      });
      await store.loadUserProfile('user-123');
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 45 });

      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 60 },
        preferences_version: 'v7',
        profile_revision: 1,
      });
      await store.loadUserProfile('user-123');
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 60 });
      expect(store.user?.profile_revision).toBe(1);
      expect(store.user?.profile_revision_unavailable).toBeUndefined();
    });

    describe('compareProfileRevisions', () => {
      it('accepts any snapshot when nothing is tracked and orders revisions', async () => {
        const { compareProfileRevisions } = await import('./auth');
        const rev2 = { ...mockProfile, profile_revision: 2 };
        const rev3 = { ...mockProfile, profile_revision: 3 };
        expect(compareProfileRevisions(rev3, null)).toBe('accept');
        expect(compareProfileRevisions(rev3, rev2)).toBe('accept');
        expect(compareProfileRevisions(rev2, rev3)).toBe('ignore');
      });

      it('accepts a snapshot for a different user id regardless of revision', async () => {
        const { compareProfileRevisions } = await import('./auth');
        const incoming = { ...mockProfile, id: 'user-999', profile_revision: 1 };
        const tracked = { ...mockProfile, profile_revision: 9 };
        expect(compareProfileRevisions(incoming, tracked)).toBe('accept');
      });

      it('prefers a complete marked projection over an incomplete one on equal revisions', async () => {
        const { compareProfileRevisions } = await import('./auth');
        const marked = {
          ...mockProfile,
          profile_revision: 4,
          preferences_read_contract: 'complete-llm-v1',
        };
        const unmarked = { ...mockProfile, profile_revision: 4, preferences_read_contract: null };
        expect(compareProfileRevisions(marked, unmarked)).toBe('accept');
        expect(compareProfileRevisions(unmarked, marked)).toBe('ignore');
        expect(compareProfileRevisions(marked, marked)).toBe('ignore');
      });

      it('ignores only an unmarked revisionless response when a complete numbered snapshot is tracked', async () => {
        const { compareProfileRevisions } = await import('./auth');
        const completeNumbered = {
          ...mockProfile,
          profile_revision: 5,
          preferences_read_contract: 'complete-llm-v1',
        };
        const unmarkedRevisionless = {
          ...mockProfile,
          profile_revision: 0,
          profile_revision_unavailable: true,
          preferences_read_contract: null,
        };
        const markedRevisionless = {
          ...unmarkedRevisionless,
          preferences_read_contract: 'complete-llm-v1',
        };
        expect(compareProfileRevisions(unmarkedRevisionless, completeNumbered)).toBe('ignore');
        expect(compareProfileRevisions(markedRevisionless, completeNumbered)).toBe('accept');
      });

      it('ignores an unmarked revisionless response whenever a numbered snapshot is tracked', async () => {
        const { compareProfileRevisions } = await import('./auth');
        const incompleteNumbered = {
          ...mockProfile,
          profile_revision: 5,
          preferences_read_contract: null,
        };
        const unmarkedRevisionless = {
          ...mockProfile,
          profile_revision: 0,
          profile_revision_unavailable: true,
          preferences_read_contract: null,
        };
        expect(compareProfileRevisions(unmarkedRevisionless, incompleteNumbered)).toBe('ignore');
      });
    });

    it('ignores a lower-revision read despite a greater timestamp', async () => {
      mockAuthService.getUserProfile
        .mockResolvedValueOnce({
          ...mockProfile,
          preferences: { dailyGoal: 30 },
          preferences_version: 'v5',
          profile_revision: 5,
          updated_at: '2024-01-01T00:00:10Z',
        })
        .mockResolvedValueOnce({
          ...mockProfile,
          preferences: { dailyGoal: 99 },
          preferences_version: 'v5',
          profile_revision: 4,
          updated_at: '2024-01-01T00:00:20Z',
        });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      await store.loadUserProfile('user-123');
      await store.loadUserProfile('user-123');

      expect(store.user?.preferences).toMatchObject({ dailyGoal: 30 });
      expect(store.user?.profile_revision).toBe(5);
      // The ignored stale read never reaches the cache.
      const cached = mockQueryClient.setQueryData.mock.calls.at(-1)?.[1] as
        { profile_revision?: number } | undefined;
      expect(cached?.profile_revision).toBe(5);
    });

    it('replays from the tracked snapshot when the conflict refetch is older than the tracked snapshot', async () => {
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { darkMode: false },
        preferences_version: 'v5',
        profile_revision: 5,
      });
      let resolveFirstPut!: (_v: unknown) => void;
      mockAuthService.updateUserProfile
        .mockImplementationOnce(
          () =>
            new Promise((res) => {
              resolveFirstPut = res;
            }),
        )
        .mockResolvedValueOnce({
          success: true,
          profile: {
            ...mockProfile,
            preferences: { darkMode: true },
            preferences_version: 'v7',
            profile_revision: 7,
          },
        });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      await store.loadUserProfile('user-123');

      const pending = store.updatePreferences({ darkMode: true });
      // A racing read installs revision 6 AFTER the v5 PUT was dispatched:
      // unlike the rejected v5 token, v6 can legitimately authorize a retry.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { darkMode: false },
        preferences_version: 'v6',
        profile_revision: 6,
      });
      await store.loadUserProfile('user-123');
      resolveFirstPut({ success: false, status: 409 });

      // Torn replica: the conflict read serves the pre-write revision, then
      // the post-save refresh confirms the committed revision 7 snapshot.
      mockAuthService.getUserProfile
        .mockResolvedValueOnce({
          ...mockProfile,
          preferences: { darkMode: false },
          preferences_version: 'v4',
          profile_revision: 4,
        })
        .mockResolvedValueOnce({
          ...mockProfile,
          preferences: { darkMode: true },
          preferences_version: 'v7',
          profile_revision: 7,
        });

      expect(await pending).toBe(true);
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(2);
      expect(mockAuthService.updateUserProfile.mock.calls[1]?.[1]).toMatchObject({
        expected_preferences_version: 'v6',
      });
      expect(store.user?.preferences).toMatchObject({ darkMode: true });
      expect(store.user?.profile_revision).toBe(7);
    });

    it('allows a non-LLM replay from an equal unmarked tracked snapshot', async () => {
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { darkMode: false },
        preferences_version: 'v5',
        profile_revision: 5,
      });
      let resolveFirstPut!: (_v: unknown) => void;
      mockAuthService.updateUserProfile
        .mockImplementationOnce(
          () =>
            new Promise((res) => {
              resolveFirstPut = res;
            }),
        )
        .mockResolvedValueOnce({
          success: true,
          profile: {
            ...mockProfile,
            preferences: { darkMode: true },
            preferences_version: 'v7',
            profile_revision: 7,
          },
        });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      await store.loadUserProfile('user-123');

      const pending = store.updatePreferences({ darkMode: true });
      const unmarkedV6 = {
        ...mockProfile,
        preferences: { darkMode: false },
        preferences_version: 'v6',
        profile_revision: 6,
        preferences_read_contract: null,
      };
      mockAuthService.getUserProfile.mockResolvedValueOnce(unmarkedV6);
      await store.loadUserProfile('user-123');
      resolveFirstPut({ success: false, status: 409 });
      // The conflict refetch is only an equal duplicate of that unmarked
      // tracked snapshot; completeness is not required without LLM intent.
      mockAuthService.getUserProfile
        .mockResolvedValueOnce({ ...unmarkedV6 })
        .mockResolvedValueOnce({
          ...mockProfile,
          preferences: { darkMode: true },
          preferences_version: 'v7',
          profile_revision: 7,
        });

      expect(await pending).toBe(true);
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(2);
      expect(mockAuthService.updateUserProfile.mock.calls[1]?.[1]).toEqual({
        preferences: { darkMode: true },
        expected_preferences_version: 'v6',
      });
    });

    it('keeps the write lock after an omitted acknowledgment until a complete marked network GET lands', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences_version: 'v5',
        profile_revision: 5,
      });
      await store.loadUserProfile('user-123');

      // A successful PUT whose safe projection withholds preferences.
      const { preferences: _omitted, ...omittedProjection } = mockProfile;
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: { ...omittedProjection, preferences_version: 'v6', profile_revision: 6 },
        preferencesOmitted: true,
      });
      expect(await store.updateProfile({ username: 'new-name' })).toBe(true);
      expect(store.user?.profile_revision).toBe(6);
      expect(store.user?.preferences_read_contract).toBeNull();

      // The write lock refuses preference saves...
      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(false);
      expect(store.error).toBe('Reload the page before saving preferences.');
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);

      // ...and an accepted but unmarked higher-revision GET does not clear it.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences_version: 'v7',
        profile_revision: 7,
        preferences_read_contract: null,
      });
      await store.loadUserProfile('user-123');
      expect(store.user?.profile_revision).toBe(7);
      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(false);
      expect(store.error).toBe('Reload the page before saving preferences.');
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);

      // Only a complete marked network GET at the pending revision unlocks.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences_version: 'v7',
        profile_revision: 7,
      });
      await store.loadUserProfile('user-123');
      expect(store.user?.preferences_read_contract).toBe('complete-llm-v1');

      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: { ...mockProfile, preferences_version: 'v8', profile_revision: 8 },
      });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences_version: 'v8',
        profile_revision: 8,
      });
      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(true);
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(2);
    });

    it('does not let revisionless reads downgrade the omitted-lock watermark', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v5',
        profile_revision: 5,
      });
      await store.loadUserProfile('user-123');

      const { preferences: _omitted, ...omittedProjection } = mockProfile;
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...omittedProjection,
          username: 'locked-name',
          preferences_version: 'v6',
          profile_revision: 6,
        },
        preferencesOmitted: true,
      });
      mockAuthService.getUserProfile.mockRejectedValueOnce(new Error('offline'));
      expect(await store.updateProfile({ username: 'locked-name' })).toBe(true);
      expect(store.user?.profile_revision).toBe(6);
      expect(store.user?.preferences_read_contract).toBeNull();

      // A rolled-back revisionless read cannot prove ordering or completeness.
      // It must not replace the numbered watermark protecting the write lock.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 99 },
        preferences_version: 'legacy',
        profile_revision: 0,
        profile_revision_unavailable: true,
        preferences_read_contract: null,
      });
      await store.loadUserProfile('user-123');
      expect(store.user?.profile_revision).toBe(6);
      expect(store.user?.profile_revision_unavailable).toBeUndefined();
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 30 });

      // A complete marker proves that preferences exist, not that the
      // revisionless projection is at or above the pending numbered revision.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 99 },
        preferences_version: 'legacy',
        profile_revision: 0,
        profile_revision_unavailable: true,
      });
      await store.loadUserProfile('user-123');
      expect(store.user?.profile_revision).toBe(6);
      expect(store.user?.profile_revision_unavailable).toBeUndefined();
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 30 });
      expect(store.user?.preferences_read_contract).toBeNull();

      // Because the numbered watermark survived, this stale marked read is
      // ignored instead of unlocking recovery and rolling state back.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 99 },
        preferences_version: 'v1',
        profile_revision: 1,
      });
      await store.loadUserProfile('user-123');
      expect(store.user?.profile_revision).toBe(6);
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 30 });
      expect(store.user?.preferences_read_contract).toBeNull();
      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(false);
      expect(store.error).toBe('Reload the page before saving preferences.');
    });

    it('does not let a marked revisionless acknowledgment downgrade the omitted-lock watermark', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v5',
        profile_revision: 5,
      });
      await store.loadUserProfile('user-123');

      const { preferences: _omitted, ...omittedProjection } = mockProfile;
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...omittedProjection,
          username: 'locked-name',
          preferences_version: 'v6',
          profile_revision: 6,
        },
        preferencesOmitted: true,
      });
      mockAuthService.getUserProfile.mockRejectedValueOnce(new Error('offline'));
      expect(await store.updateProfile({ username: 'locked-name' })).toBe(true);
      expect(store.user?.profile_revision).toBe(6);
      expect(store.user?.preferences_read_contract).toBeNull();

      // A scalar save may proceed while preference writes are locked, but its
      // complete revisionless acknowledgment still cannot prove ordering.
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...mockProfile,
          username: 'newer-name',
          preferences: { dailyGoal: 99 },
          preferences_version: 'legacy',
          profile_revision: 0,
          profile_revision_unavailable: true,
        },
      });
      mockAuthService.getUserProfile.mockRejectedValueOnce(new Error('offline'));
      expect(await store.updateProfile({ username: 'newer-name' })).toBe(true);
      expect(store.user?.profile_revision).toBe(6);
      expect(store.user?.profile_revision_unavailable).toBeUndefined();
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 30 });
      expect(store.user?.preferences_read_contract).toBeNull();

      // The preserved numbered watermark still rejects a delayed stale read
      // instead of letting it unlock recovery through the legacy branch.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 99 },
        preferences_version: 'v1',
        profile_revision: 1,
      });
      await store.loadUserProfile('user-123');
      expect(store.user?.profile_revision).toBe(6);
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 30 });
      expect(store.user?.preferences_read_contract).toBeNull();
      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(false);
      expect(store.error).toBe('Reload the page before saving preferences.');
    });

    it('keeps the omitted lock when a marked scalar acknowledgment lands and the refresh fails', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v5',
        profile_revision: 5,
      });
      await store.loadUserProfile('user-123');
      // Both post-save refreshes fail; the lock must not depend on them.
      mockAuthService.getUserProfile
        .mockRejectedValueOnce(new Error('offline'))
        .mockRejectedValueOnce(new Error('offline'));

      // Enter the omitted lock with a committed scalar save whose projection
      // withholds preferences.
      const { preferences: _omitted, ...omittedProjection } = mockProfile;
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...omittedProjection,
          username: 'locked-name',
          preferences_version: 'v6',
          profile_revision: 6,
        },
        preferencesOmitted: true,
      });
      expect(await store.updateProfile({ username: 'locked-name' })).toBe(true);

      // A later scalar save returns a complete marked profile at a higher
      // revision — the lock is sticky across PUT acknowledgments, so the
      // marker is stored as null and the display fallback stands.
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...mockProfile,
          username: 'newer-name',
          preferences: { dailyGoal: 90 },
          preferences_version: 'v7',
          profile_revision: 7,
        },
      });

      expect(await store.updateProfile({ username: 'newer-name' })).toBe(true);
      expect(store.user?.profile_revision).toBe(7);
      expect(store.user?.preferences_read_contract).toBeNull();
      expect(store.hasCompleteLlmSnapshot).toBe(false);
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 30 });
      expect(store.error).toBe('Reload the page before saving preferences.');

      // And the lock still refuses preference writes.
      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(false);
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(2);
    });

    it('keeps the omitted lock when an unmarked scalar acknowledgment lands and the refresh fails', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v5',
        profile_revision: 5,
      });
      await store.loadUserProfile('user-123');
      mockAuthService.getUserProfile
        .mockRejectedValueOnce(new Error('offline'))
        .mockRejectedValueOnce(new Error('offline'));

      const { preferences: _omitted, ...omittedProjection } = mockProfile;
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...omittedProjection,
          username: 'locked-name',
          preferences_version: 'v6',
          profile_revision: 6,
        },
        preferencesOmitted: true,
      });
      expect(await store.updateProfile({ username: 'locked-name' })).toBe(true);

      // An unmarked higher-revision scalar acknowledgment carries server
      // preferences, but the lock keeps the display fallback instead.
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...mockProfile,
          username: 'newer-name',
          preferences: { dailyGoal: 90 },
          preferences_version: 'v7',
          profile_revision: 7,
          preferences_read_contract: null,
        },
      });

      expect(await store.updateProfile({ username: 'newer-name' })).toBe(true);
      expect(store.user?.profile_revision).toBe(7);
      expect(store.user?.preferences_read_contract).toBeNull();
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 30 });
      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(false);
      expect(store.error).toBe('Reload the page before saving preferences.');
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(2);
    });

    it('cannot unlock the omitted lock with a read whose marker lost its preferences, but a higher marked read releases it', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v5',
        profile_revision: 5,
      });
      await store.loadUserProfile('user-123');

      const { preferences: _omitted, ...omittedProjection } = mockProfile;
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...omittedProjection,
          username: 'locked-name',
          preferences_version: 'v6',
          profile_revision: 6,
        },
        preferencesOmitted: true,
      });
      mockAuthService.getUserProfile.mockRejectedValueOnce(new Error('offline'));
      expect(await store.updateProfile({ username: 'locked-name' })).toBe(true);

      // The real service rejects a marker-without-preferences GET before the
      // store sees it: the lock, revision, and display fallback all hold.
      mockAuthService.getUserProfile.mockRejectedValueOnce(
        new Error('Profile preferences unavailable'),
      );
      await store.loadUserProfile('user-123');
      expect(store.user?.profile_revision).toBe(6);
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 30 });
      expect(store.user?.preferences_read_contract).toBeNull();
      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(false);
      expect(store.error).toBe('Reload the page before saving preferences.');

      // A marked network GET at a revision >= the pending one releases the
      // lock (here a higher one).
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 45 },
        preferences_version: 'v8',
        profile_revision: 8,
      });
      await store.loadUserProfile('user-123');
      expect(store.user?.preferences_read_contract).toBe('complete-llm-v1');
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 45 });
      expect(store.error).toBeNull();

      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...mockProfile,
          preferences: { dailyGoal: 60 },
          preferences_version: 'v9',
          profile_revision: 9,
        },
      });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 60 },
        preferences_version: 'v9',
        profile_revision: 9,
      });
      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(true);
    });

    it('cannot unlock the omitted lock with a higher-revision response whose preferences are null', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v5',
        profile_revision: 5,
      });
      await store.loadUserProfile('user-123');

      const { preferences: _omitted, ...omittedProjection } = mockProfile;
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...omittedProjection,
          username: 'locked-name',
          preferences_version: 'v6',
          profile_revision: 6,
        },
        preferencesOmitted: true,
      });
      mockAuthService.getUserProfile.mockRejectedValueOnce(new Error('offline'));
      expect(await store.updateProfile({ username: 'locked-name' })).toBe(true);

      // The real service rejects an explicit `preferences: null` GET too
      // (see authService tests), so revision 7 never reaches the store.
      mockAuthService.getUserProfile.mockRejectedValueOnce(
        new Error('Profile preferences unavailable'),
      );
      await store.loadUserProfile('user-123');
      expect(store.user?.profile_revision).toBe(6);
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 30 });
      expect(store.user?.preferences_read_contract).toBeNull();
      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(false);
      expect(store.error).toBe('Reload the page before saving preferences.');
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
    });

    it('does not cache profile reads while the omitted lock is pending', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v5',
        profile_revision: 5,
      });
      await store.loadUserProfile('user-123');
      const cacheWritesAfterLoad = mockQueryClient.setQueryData.mock.calls.length;

      const { preferences: _omitted, ...omittedProjection } = mockProfile;
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...omittedProjection,
          username: 'locked-name',
          preferences_version: 'v6',
          profile_revision: 6,
        },
        preferencesOmitted: true,
      });
      mockAuthService.getUserProfile.mockRejectedValueOnce(new Error('offline'));
      expect(await store.updateProfile({ username: 'locked-name' })).toBe(true);
      // The failed post-save refresh wrote nothing to the cache.
      expect(mockQueryClient.setQueryData.mock.calls.length).toBe(cacheWritesAfterLoad);

      // An accepted but unmarked higher-revision GET keeps the lock (its
      // preferences are the display fallback) and must NOT be cached.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: {},
        preferences_version: 'v7',
        profile_revision: 7,
        preferences_read_contract: null,
      });
      await store.loadUserProfile('user-123');
      expect(store.user?.profile_revision).toBe(7);
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 30 });
      expect(mockQueryClient.setQueryData.mock.calls.length).toBe(cacheWritesAfterLoad);

      // An equal-revision read while locked is ignored without caching too.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: {},
        preferences_version: 'v7',
        profile_revision: 7,
        preferences_read_contract: null,
      });
      await store.loadUserProfile('user-123');
      expect(store.error).toBe('Reload the page before saving preferences.');
      expect(mockQueryClient.setQueryData.mock.calls.length).toBe(cacheWritesAfterLoad);
    });

    it('judges a held read by the lock a mid-flight omitted acknowledgment sets', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { darkMode: true },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );

      // A GET is in flight when an omitted PUT acknowledgment (revision 6)
      // sets the omitted-preferences lock.
      let resolveHeldGet!: (_v: unknown) => void;
      mockAuthService.getUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveHeldGet = res;
          }),
      );
      const heldLoad = store.loadUserProfile('user-123');

      const { preferences: _omitted, ...omittedProjection } = mockProfile;
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...omittedProjection,
          username: 'locked-name',
          preferences_version: 'v6',
          profile_revision: 6,
        },
        preferencesOmitted: true,
      });
      // The save's own refresh keeps the lock (equal revision, unmarked).
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: {},
        preferences_version: 'v6',
        profile_revision: 6,
        preferences_read_contract: null,
      });
      expect(await store.updateProfile({ username: 'locked-name' })).toBe(true);
      expect(store.user?.preferences).toMatchObject({ darkMode: true });
      expect(store.user?.preferences_read_contract).toBeNull();
      expect(store.user?.profile_revision).toBe(6);

      // R15: the held read settles AFTER the lock was set — the lock state
      // captured before its await is stale. The equal-revision unmarked
      // payload is ignored and must be judged by the CURRENT lock: no cache
      // write, the display fallback stands, the lock holds.
      const cacheWritesBeforeResolve = mockQueryClient.setQueryData.mock.calls.length;
      resolveHeldGet({
        ...mockProfile,
        preferences: {},
        preferences_version: 'v6',
        profile_revision: 6,
        preferences_read_contract: null,
      });
      await heldLoad;
      expect(mockQueryClient.setQueryData.mock.calls.length).toBe(cacheWritesBeforeResolve);
      expect(store.error).toBe('Reload the page before saving preferences.');
      expect(store.user?.preferences).toMatchObject({ darkMode: true });

      // The lock still holds: a preference write is refused without a PUT.
      const putCallsAfterAck = mockAuthService.updateUserProfile.mock.calls.length;
      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(false);
      expect(store.error).toBe('Reload the page before saving preferences.');
      expect(mockAuthService.updateUserProfile.mock.calls.length).toBe(putCallsAfterAck);

      // An accepted unmarked higher revision is also NOT cached; lock stays.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: {},
        preferences_version: 'v7',
        profile_revision: 7,
        preferences_read_contract: null,
      });
      await store.loadUserProfile('user-123');
      expect(store.user?.profile_revision).toBe(7);
      expect(store.user?.preferences).toMatchObject({ darkMode: true });
      expect(mockQueryClient.setQueryData.mock.calls.length).toBe(cacheWritesBeforeResolve);

      // Sanity: a marked higher revision is accepted, cached, and unlocks.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { darkMode: true, dailyGoal: 60 },
        preferences_version: 'v8',
        profile_revision: 8,
      });
      await store.loadUserProfile('user-123');
      expect(mockQueryClient.setQueryData.mock.calls.length).toBe(cacheWritesBeforeResolve + 1);
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 60 });
      expect(store.user?.preferences_read_contract).toBe('complete-llm-v1');
      expect(store.error).toBeNull();
    });

    it('judges a held read by the completion-time lock when a marked read cleared it mid-flight', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { darkMode: true },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );

      // An omitted PUT acknowledgment (revision 6) sets the omitted lock;
      // the save's own refresh fails, so the lock stands.
      const { preferences: _omitted, ...omittedProjection } = mockProfile;
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...omittedProjection,
          username: 'locked-name',
          preferences_version: 'v6',
          profile_revision: 6,
        },
        preferencesOmitted: true,
      });
      mockAuthService.getUserProfile.mockRejectedValueOnce(new Error('offline'));
      expect(await store.updateProfile({ username: 'locked-name' })).toBe(true);
      expect(store.error).toBe('Reload the page before saving preferences.');

      // A GET is held in flight while the lock is pending, so its pre-await
      // capture says the lock is set.
      let resolveHeldGet!: (_v: unknown) => void;
      mockAuthService.getUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveHeldGet = res;
          }),
      );
      const heldLoad = store.loadUserProfile('user-123');

      // While it is held, a marked network GET at the SAME revision clears
      // the lock and installs the authoritative snapshot.
      const markedUnlock = {
        ...mockProfile,
        username: 'locked-name',
        preferences: { darkMode: true, dailyGoal: 30 },
        preferences_version: 'v6',
        profile_revision: 6,
        preferences_read_contract: 'complete-llm-v1',
      };
      mockAuthService.getUserProfile.mockResolvedValueOnce(markedUnlock);
      await store.loadUserProfile('user-123');
      expect(store.error).toBeNull();
      expect(store.user?.preferences).toMatchObject({ darkMode: true, dailyGoal: 30 });
      const cacheWritesBeforeResolve = mockQueryClient.setQueryData.mock.calls.length;
      expect(cacheWritesBeforeResolve).toBe(1);

      // R15: the held GET settles AFTER the lock was cleared with an
      // equal-revision unmarked payload. Judged by the CURRENT lock state —
      // no reload-required error, and the tracked marked snapshot is
      // re-cached by identity (not the late GET payload copy).
      resolveHeldGet({
        ...mockProfile,
        preferences: {},
        preferences_version: 'v6',
        profile_revision: 6,
        preferences_read_contract: null,
      });
      await heldLoad;
      expect(store.error).toBeNull();
      expect(mockQueryClient.setQueryData.mock.calls.length).toBe(cacheWritesBeforeResolve + 1);
      expect(mockQueryClient.setQueryData.mock.calls[1]?.[1]).toBe(markedUnlock);
      expect(store.user?.preferences).toMatchObject({ darkMode: true, dailyGoal: 30 });

      // The lock is gone: a preference write goes through and commits.
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...mockProfile,
          username: 'locked-name',
          preferences: { darkMode: true, dailyGoal: 60 },
          preferences_version: 'v7',
          profile_revision: 7,
        },
      });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        username: 'locked-name',
        preferences: { darkMode: true, dailyGoal: 60 },
        preferences_version: 'v7',
        profile_revision: 7,
      });
      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(true);
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(2);
      expect(store.user?.profile_revision).toBe(7);
    });

    it('replays from the tracked snapshot when an equal-revision conflict refetch confirms it', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { darkMode: false },
          preferences_version: 'v5',
          profile_revision: 5,
          updated_at: '2024-01-01T00:00:10Z',
        }),
      );

      let resolvePut!: (_v: unknown) => void;
      mockAuthService.updateUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolvePut = res;
          }),
      );
      const pendingSave = store.updatePreferences({ darkMode: true });

      // A racing GET installs revision 6 / token v6 while the save (started
      // from token v5) is still in flight.
      const racingRead = {
        ...mockProfile,
        preferences: { darkMode: false },
        preferences_version: 'v6',
        profile_revision: 6,
        updated_at: '2024-01-01T00:00:12Z',
      };
      mockAuthService.getUserProfile
        .mockResolvedValueOnce(racingRead)
        // The 409's direct GET returns revision 6 again — the same snapshot
        // the racing read already installed, so the comparator ignores it.
        .mockResolvedValueOnce({ ...racingRead });
      await store.loadUserProfile('user-123');

      resolvePut({ success: false, status: 409 });
      await Promise.resolve();
      // The replay from the tracked snapshot commits.
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...mockProfile,
          preferences: { darkMode: true },
          preferences_version: 'v7',
          profile_revision: 7,
        },
      });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { darkMode: true },
        preferences_version: 'v7',
        profile_revision: 7,
      });

      expect(await pendingSave).toBe(true);
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(2);
      expect(mockAuthService.updateUserProfile.mock.calls[1]?.[1]).toMatchObject({
        expected_preferences_version: 'v6',
      });
      expect(store.user?.preferences).toMatchObject({ darkMode: true });
      expect(store.user?.preferences_version).toBe('v7');

      // Cache: (1) the racing GET accepted its snapshot, (2) the 409 refetch's
      // equal confirmation re-cached the TRACKED snapshot itself — not the
      // structurally equal but distinct GET payload — and (3) the post-save
      // refresh accepted and cached the committed revision.
      const cacheWrites = mockQueryClient.setQueryData.mock.calls;
      expect(cacheWrites.length).toBe(3);
      expect(cacheWrites[0]?.[1]).toBe(racingRead);
      expect(cacheWrites[1]?.[1]).toBe(racingRead);
      expect((cacheWrites[2]?.[1] as { profile_revision: number }).profile_revision).toBe(7);
    });

    it('surfaces an error when the conflict refetch returns no profile in an active session', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { darkMode: false },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      // The direct conflict GET fails to produce a profile at all.
      mockAuthService.getUserProfile.mockResolvedValueOnce(null);

      expect(await store.updatePreferences({ darkMode: true })).toBe(false);
      expect(store.error).toBe('Settings changed elsewhere. Please try saving again.');
      // No silent drop: exactly one PUT, no replay.
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
    });

    it('surfaces an error when the conflict refetch rejects in an active session', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { darkMode: false },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      // The direct conflict GET REJECTS instead of resolving to null.
      mockAuthService.getUserProfile.mockRejectedValueOnce(new Error('offline'));

      expect(await store.updatePreferences({ darkMode: true })).toBe(false);
      // R14: a rejected refetch in an active session is explained like an
      // empty one — never as the generic unexpected-error message.
      expect(store.error).toBe('Settings changed elsewhere. Please try saving again.');
      expect(store.error).not.toBe('An unexpected error occurred during profile update');
      // No silent drop: exactly one PUT, no replay.
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
    });

    it('uses sign-in guidance when the conflict refetch fails for authentication', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { darkMode: false },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      mockAuthService.getUserProfile.mockRejectedValueOnce(
        Object.assign(new Error('expired'), { status: 401 }),
      );

      expect(await store.updatePreferences({ darkMode: true })).toBe(false);
      expect(store.error).toBe('Your session cannot save settings. Please sign in again.');
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
    });

    it('refuses the replay when the conflict refetch carries no usable preferences (R20)', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { dailyGoal: 30 },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      // R20: authService.getUserProfile rejects a value-less GET projection
      // (absent or malformed preferences) before it can reach the comparator,
      // so it can never seed a destructive replay.
      mockAuthService.getUserProfile.mockRejectedValueOnce(
        new Error('Profile preferences unavailable'),
      );

      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(false);

      // No second PUT, the R14 conflict wording, and the watermark (and its
      // stored preferences) unchanged.
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
      expect(store.error).toBe('Settings changed elsewhere. Please try saving again.');
      expect(store.user?.profile_revision).toBe(5);
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 30 });
    });

    it('replays a non-LLM save from an accepted unmarked conflict refetch', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      const llm = {
        keys: { google: 'stored-key' },
        thinking: {},
        defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
      };
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { darkMode: false, llm },
        preferences_version: 'v5',
        profile_revision: 5,
      });
      await store.loadUserProfile('user-123');

      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      // The conflict read is accepted (higher revision) but unmarked: a
      // non-LLM replay stays allowed, shipping without the stored llm view.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { darkMode: false, llm },
        preferences_version: 'v6',
        profile_revision: 6,
        preferences_read_contract: null,
      });
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: {
          ...mockProfile,
          preferences: { darkMode: true, llm },
          preferences_version: 'v7',
          profile_revision: 7,
        },
      });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { darkMode: true, llm },
        preferences_version: 'v7',
        profile_revision: 7,
      });

      expect(await store.updatePreferences({ darkMode: true })).toBe(true);
      const replayBody = mockAuthService.updateUserProfile.mock.calls[1]?.[1];
      expect(replayBody).toMatchObject({ expected_preferences_version: 'v6' });
      expect(replayBody?.preferences).toEqual({ darkMode: true });
      expect(store.user?.profile_revision).toBe(7);
    });

    it('re-caches the tracked snapshot when an equal network GET confirms a save, but not on a lower revision', async () => {
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v5',
        profile_revision: 5,
      });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      await store.loadUserProfile('user-123');
      const cacheCallsAfterLoad = mockQueryClient.setQueryData.mock.calls.length;

      const acknowledgedProfile = {
        ...mockProfile,
        preferences: { dailyGoal: 60 },
        preferences_version: 'v6',
        profile_revision: 6,
      };
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: acknowledgedProfile,
      });
      // The forced post-save refresh serves the acknowledged revision as a
      // STRUCTURALLY EQUAL BUT DISTINCT object: it is ignored, but it
      // re-caches the tracked snapshot itself so the invalidated entry does
      // not force the next read back onto the network.
      mockAuthService.getUserProfile.mockResolvedValueOnce({ ...acknowledgedProfile });
      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(true);
      expect(mockAuthService.getUserProfile).toHaveBeenCalledTimes(2);
      const saveWindowWrites = mockQueryClient.setQueryData.mock.calls.slice(cacheCallsAfterLoad);
      expect(saveWindowWrites.length).toBe(1);
      const cached = saveWindowWrites[0]?.[1] as {
        profile_revision?: number;
        preferences?: Record<string, unknown>;
      };
      // The cached object is the tracked acknowledgment itself, not the GET
      // payload copy.
      expect(saveWindowWrites[0]?.[1]).toBe(acknowledgedProfile);
      expect(cached.profile_revision).toBe(6);
      expect(cached.preferences).toMatchObject({ dailyGoal: 60 });

      // A lower-revision network read is ignored without touching the cache.
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v5',
        profile_revision: 5,
      });
      await store.loadUserProfile('user-123');
      expect(store.user?.profile_revision).toBe(6);
      expect(mockQueryClient.setQueryData.mock.calls.length).toBe(cacheCallsAfterLoad + 1);
    });

    it('does not re-cache an equal stale read while display-only preference writes are unacknowledged', async () => {
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { darkMode: false },
        preferences_version: 'v0',
        profile_revision: 1,
      });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      await store.loadUserProfile('user-123');
      const cacheCallsAfterLoad = mockQueryClient.setQueryData.mock.calls.length;

      // The save commits without a usable projection, then an eventually
      // consistent refresh still serves the pre-write revision.
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: true });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { darkMode: false },
        preferences_version: 'v0',
        profile_revision: 1,
      });

      expect(await store.updatePreferences({ darkMode: true })).toBe(true);
      expect(store.user?.preferences).toMatchObject({ darkMode: true });
      expect(mockQueryClient.setQueryData.mock.calls.length).toBe(cacheCallsAfterLoad);
    });

    it('does not re-cache a numbered revision-zero snapshot when the ignored read is revisionless', async () => {
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 30 },
        preferences_version: 'v0',
        profile_revision: 0,
      });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      await store.loadUserProfile('user-123');
      const cacheCallsAfterLoad = mockQueryClient.setQueryData.mock.calls.length;

      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 99 },
        preferences_version: 'legacy',
        profile_revision: 0,
        profile_revision_unavailable: true,
        preferences_read_contract: null,
      });
      await store.loadUserProfile('user-123');

      expect(store.user?.preferences).toMatchObject({ dailyGoal: 30 });
      expect(store.user?.profile_revision).toBe(0);
      expect(store.user?.profile_revision_unavailable).toBeUndefined();
      expect(mockQueryClient.setQueryData.mock.calls.length).toBe(cacheCallsAfterLoad);
    });

    it('does not re-cache the tracked revision-zero snapshot for a revisionless conflict refetch', async () => {
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { darkMode: false },
        preferences_version: 'v0',
        profile_revision: 0,
      });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      await store.loadUserProfile('user-123');
      const cacheCallsAfterLoad = mockQueryClient.setQueryData.mock.calls.length;

      mockAuthService.updateUserProfile
        .mockResolvedValueOnce({ success: false, status: 409 })
        .mockResolvedValueOnce({
          success: true,
          profile: {
            ...mockProfile,
            preferences: { darkMode: true },
            preferences_version: 'v1',
            profile_revision: 1,
          },
        });
      mockAuthService.getUserProfile
        .mockResolvedValueOnce({
          ...mockProfile,
          preferences: { darkMode: false },
          preferences_version: 'legacy',
          profile_revision: 0,
          profile_revision_unavailable: true,
          preferences_read_contract: null,
        })
        .mockResolvedValueOnce({
          ...mockProfile,
          preferences: { darkMode: true },
          preferences_version: 'v1',
          profile_revision: 1,
        });

      expect(await store.updatePreferences({ darkMode: true })).toBe(true);
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(2);
      const saveWindowWrites = mockQueryClient.setQueryData.mock.calls.slice(cacheCallsAfterLoad);
      expect(saveWindowWrites.length).toBe(1);
      expect((saveWindowWrites[0]?.[1] as { profile_revision?: number }).profile_revision).toBe(1);
    });

    it('after a successful no-profile save with a failed refresh, the next preference write conflicts, refetches, and retries', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { darkMode: false },
          preferences_version: 'v0',
          profile_revision: 1,
        }),
      );

      // Committed save, unusable projection, and the refresh fails.
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: true });
      mockAuthService.getUserProfile.mockRejectedValueOnce(new Error('offline'));
      expect(await store.updatePreferences({ darkMode: true })).toBe(true);
      expect(store.error).toBe('Failed to load user profile');
      // The display fallback keeps the previous token and revision.
      expect(store.user?.preferences).toMatchObject({ darkMode: true });
      expect(store.user?.preferences_version).toBe('v0');
      expect(store.user?.profile_revision).toBe(1);

      // The next preference write conflicts against the preserved old token
      // and refetches. The display fallback shows the patch applied, but that
      // value was never acknowledged; because the fresh row does not carry it,
      // the save must refuse instead of reporting a hidden no-op success.
      let updaterCalls = 0;
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      const remoteWrite = {
        ...mockProfile,
        preferences: { darkMode: false },
        preferences_version: 'v1',
        profile_revision: 2,
      };
      // The conflict refetch installs the authoritative remote value.
      mockAuthService.getUserProfile.mockResolvedValueOnce(remoteWrite);
      expect(
        await store.updatePreferences(() => {
          updaterCalls += 1;
          return { darkMode: true };
        }),
      ).toBe(false);

      // The updater is evaluated exactly once per updateProfile call.
      expect(updaterCalls).toBe(1);
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(2);
      expect(store.error).toBe(
        'Settings changed elsewhere. Reload to see the remote settings, or save again to overwrite them.',
      );
      // The only PUT of this save carried the preserved stale token.
      expect(mockAuthService.updateUserProfile.mock.calls[1]?.[1]).toMatchObject({
        expected_preferences_version: 'v0',
      });
      // The refetched and refreshed snapshots converge the display onto the
      // server state the no-write path actually left behind.
      expect(store.user?.preferences).toMatchObject({ darkMode: false });
      expect(store.user?.preferences_version).toBe('v1');
      expect(store.user?.profile_revision).toBe(2);
    });

    it('does not overwrite a snapshot accepted while a no-profile save was in flight', async () => {
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences_version: 'v5',
        profile_revision: 5,
      });
      let resolvePut!: (_v: unknown) => void;
      mockAuthService.updateUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolvePut = res;
          }),
      );
      let resolveGet!: (_v: unknown) => void;
      mockAuthService.getUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveGet = res;
          }),
      );
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      await store.loadUserProfile('user-123');

      const pending = store.updateProfile({ username: 'new-name' });
      // Another client's write lands while our save is in flight and is accepted.
      const racingRead = {
        ...mockProfile,
        preferences: { dailyGoal: 90 },
        preferences_version: 'v9',
        profile_revision: 9,
      };
      const race = store.loadUserProfile('user-123');
      resolveGet(racingRead);
      await race;
      // Our save also commits, but the response carries no profile: the
      // optimistic fallback must not clobber the newer accepted snapshot.
      resolvePut({ success: true });
      // The post-save refresh observes the same revision and is ignored.
      mockAuthService.getUserProfile.mockResolvedValueOnce(racingRead);

      expect(await pending).toBe(true);
      expect(store.user?.profile_revision).toBe(9);
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 90 });
      expect(store.user?.username).toBe('testuser');
    });

    it('reports a load error for an invalid revision and the watermark still holds', async () => {
      mockAuthService.getUserProfile
        .mockResolvedValueOnce({ ...mockProfile, profile_revision: 5 })
        .mockRejectedValueOnce(new Error('Invalid profile revision'))
        .mockResolvedValueOnce({
          ...mockProfile,
          preferences: { dailyGoal: 99 },
          profile_revision: 4,
          updated_at: '2024-01-02T00:00:00Z',
        });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      await store.loadUserProfile('user-123');

      await store.loadUserProfile('user-123');
      expect(store.error).toBe('Failed to load user profile');

      // The failed load did not reset the watermark: a stale read is still ignored.
      await store.loadUserProfile('user-123');
      expect(store.user?.profile_revision).toBe(5);
      expect(store.user?.preferences).not.toMatchObject({ dailyGoal: 99 });
    });

    it('treats a successful save without a usable profile as the no-profile path', async () => {
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences_version: 'v5',
        profile_revision: 5,
      });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      await store.loadUserProfile('user-123');

      // { success: true, profile: null } is also what the service returns when a
      // committed projection fails normalization (e.g. an invalid revision).
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: true, profile: null });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { dailyGoal: 60 },
        preferences_version: 'v6',
        profile_revision: 6,
      });

      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(true);
      expect(mockAuthService.updateUserProfile.mock.calls[0]?.[1]).toMatchObject({
        expected_preferences_version: 'v5',
      });
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 60 });
      expect(store.user?.profile_revision).toBe(6);
    });

    it('does not carry an omitted-preferences lock across an account switch', async () => {
      mockAuthService.getUserProfile
        .mockResolvedValueOnce({ ...mockProfile, profile_revision: 2 })
        // Post-ack read for user A stays unmarked, so the lock remains set.
        .mockResolvedValueOnce({
          ...mockProfile,
          username: 'new-name',
          profile_revision: 3,
          preferences_read_contract: null,
        });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession(mockSession);
      await store.loadUserProfile('user-123');

      const { preferences: _omitted, ...omittedProjection } = mockProfile;
      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: { ...omittedProjection, username: 'new-name', profile_revision: 3 },
        preferencesOmitted: true,
      });
      expect(await store.updateProfile({ username: 'new-name' })).toBe(true);
      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(false);

      // Switching accounts clears the watermark with the session.
      store.setSession({ user: { id: 'user-b', email: 'b@example.com' }, provider: 'cognito' });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        id: 'user-b',
        email: 'b@example.com',
        username: 'user-b',
        profile_revision: 1,
      });
      await store.loadUserProfile('user-b');

      mockAuthService.updateUserProfile.mockResolvedValueOnce({
        success: true,
        profile: { ...mockProfile, id: 'user-b', preferences_version: 'vb2', profile_revision: 2 },
      });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        id: 'user-b',
        email: 'b@example.com',
        username: 'user-b',
        preferences_version: 'vb2',
        profile_revision: 2,
      });
      expect(await store.updatePreferences({ dailyGoal: 60 })).toBe(true);
      expect(store.error).toBeNull();
      expect(store.user?.id).toBe('user-b');
    });
  });

  describe('updateExperience', () => {
    it('returns false when no user is logged in', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      const result = await store.updateExperience(100);
      expect(result).toBe(false);
    });

    it('updates experience and level on success', async () => {
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: true });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        total_experience: 1100,
        current_level: 2,
      });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setUser(makeUser({ total_experience: 900, current_level: 1 }));
      const result = await store.updateExperience(200);
      expect(result).toBe(true);
      expect(store.user?.total_experience).toBe(1100);
      // Math.floor(1100 / 1000) + 1 = 2
      expect(store.user?.current_level).toBe(2);
    });

    it('returns false on exception', async () => {
      mockAuthService.updateUserProfile.mockRejectedValueOnce(new Error('network'));
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setUser(makeUser());
      const result = await store.updateExperience(100);
      expect(result).toBe(false);
    });
  });

  describe('updateStreak', () => {
    it('returns false when no user is logged in', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      const result = await store.updateStreak();
      expect(result).toBe(false);
    });

    it('increments learning streak on success with default increment=true', async () => {
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: true });
      mockAuthService.getUserProfile.mockResolvedValueOnce({ ...mockProfile, learning_streak: 4 });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setUser(makeUser({ learning_streak: 3 }));
      const result = await store.updateStreak();
      expect(result).toBe(true);
      expect(store.user?.learning_streak).toBe(4);
    });

    it('resets learning streak when increment=false', async () => {
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: true });
      mockAuthService.getUserProfile.mockResolvedValueOnce({ ...mockProfile, learning_streak: 0 });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setUser(makeUser({ learning_streak: 5 }));
      const result = await store.updateStreak(false);
      expect(result).toBe(true);
      expect(store.user?.learning_streak).toBe(0);
    });

    it('returns false on exception', async () => {
      mockAuthService.updateUserProfile.mockRejectedValueOnce(new Error('network'));
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setUser(makeUser());
      const result = await store.updateStreak();
      expect(result).toBe(false);
    });
  });

  describe('theme conflict draft preservation (HPA-824, R23)', () => {
    const THEME_CONFLICT_MESSAGE =
      'Settings changed elsewhere. Reload to see the remote settings, or save again to overwrite them.';

    it('restores the submitted toggle after a refused save re-syncs it to the remote value', async () => {
      const { useAuthStore } = await import('./auth');
      const { useThemeStore } = await import('./theme');
      const store = useAuthStore();
      const themeStore = useThemeStore();
      store.setSession(mockSession);
      // No stored darkMode; the local draft toggles dark mode on.
      store.setUser(
        makeUser({
          preferences: {},
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      themeStore.setDarkMode(true);

      // Mirror the $subscribe sync in boot/main.ts: apply the saved darkMode
      // whenever the user identity or the saved preference changes.
      let lastSyncedUserId: string | null = null;
      let lastSyncedDarkMode: boolean | undefined = undefined;
      store.$subscribe((_mutation, state) => {
        const currentUserId = state.user ? (state.user.id ?? '__authenticated__') : null;
        const currentDarkMode = state.user?.preferences?.darkMode;
        if (currentUserId !== lastSyncedUserId || currentDarkMode !== lastSyncedDarkMode) {
          lastSyncedUserId = currentUserId;
          lastSyncedDarkMode = currentDarkMode;
          if (currentDarkMode !== undefined) {
            themeStore.syncWithUserPreferences(currentDarkMode);
          }
        }
      });

      // Tab A saved darkMode:false; stale tab B tries true → 409 → the
      // refetch installs remote false and the replay refuses (third-value
      // overlap on the darkMode leaf).
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: false, status: 409 });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { darkMode: false },
        preferences_version: 'v6',
        profile_revision: 6,
      });

      expect(await themeStore.saveToUserPreferences()).toBe(false);

      // The auth-driven sync flipped the toggle to the remote false during
      // the conflict handling; the refusal restores the submitted draft.
      expect(store.error).toBe(THEME_CONFLICT_MESSAGE);
      expect(themeStore.darkMode).toBe(true);
      expect(mockAuthService.updateUserProfile).toHaveBeenCalledTimes(1);
    });

    it('does not restore when a save fails without an auth error message', async () => {
      const { useAuthStore } = await import('./auth');
      const { useThemeStore } = await import('./theme');
      const store = useAuthStore();
      const themeStore = useThemeStore();
      store.clearAuth();
      themeStore.setDarkMode(true);

      // No user: the save returns false before any auth interaction.
      expect(await themeStore.saveToUserPreferences()).toBe(false);
      expect(themeStore.darkMode).toBe(true);
    });

    it('captures a refused theme save error before the next queued save clears it', async () => {
      const { useAuthStore } = await import('./auth');
      const { useThemeStore } = await import('./theme');
      const store = useAuthStore();
      const themeStore = useThemeStore();
      store.setSession(mockSession);
      store.setUser(
        makeUser({
          preferences: { darkMode: false },
          preferences_version: 'v5',
          profile_revision: 5,
        }),
      );
      themeStore.setDarkMode(true);

      let resolveFirstPut!: (_v: unknown) => void;
      mockAuthService.updateUserProfile
        .mockImplementationOnce(
          () =>
            new Promise((res) => {
              resolveFirstPut = res;
            }),
        )
        .mockResolvedValueOnce({
          success: true,
          profile: {
            ...mockProfile,
            preferences: { darkMode: false, dailyGoal: 60 },
            preferences_version: 'v6',
            profile_revision: 6,
          },
        });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: { darkMode: false, dailyGoal: 60 },
        preferences_version: 'v6',
        profile_revision: 6,
      });

      const themeSave = themeStore.saveToUserPreferences();
      const queuedSave = store.updatePreferences({ dailyGoal: 60 });
      resolveFirstPut({ success: false, status: 400 });

      expect(await themeSave).toBe(false);
      expect(await queuedSave).toBe(true);
      expect(themeStore.saveError).toBe(
        'Some settings are invalid. Check your entries and try again.',
      );
    });
  });

  describe('updatePreferences', () => {
    it('returns false when no user is logged in', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      const result = await store.updatePreferences({ dailyGoal: 30 });
      expect(result).toBe(false);
    });

    it('updates user preferences on success', async () => {
      const updatedPrefs = { dailyGoal: 60, dailyLessonGoal: 10 };
      mockAuthService.updateUserProfile.mockResolvedValueOnce({ success: true });
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        preferences: updatedPrefs,
      });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setUser(makeUser({ preferences: { dailyGoal: 30 } }));
      const result = await store.updatePreferences({ dailyGoal: 60 });
      expect(result).toBe(true);
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 60 });
    });

    it('returns false on exception', async () => {
      mockAuthService.updateUserProfile.mockRejectedValueOnce(new Error('network'));
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setUser(makeUser({ preferences: {} }));
      const result = await store.updatePreferences({ dailyGoal: 30 });
      expect(result).toBe(false);
    });
  });

  describe('account transition guards', () => {
    it('does not merge an in-flight updatePreferences into a different account', async () => {
      let resolveUpdate!: (_v: { success: boolean }) => void;
      mockAuthService.updateUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveUpdate = res;
          }),
      );
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      store.setUser(makeUser({ id: 'user-a', preferences: { dailyGoal: 30 } }));

      const pending = store.updatePreferences({ dailyGoal: 60 });
      store.setSession({ user: { id: 'user-b', email: 'b@example.com' }, provider: 'cognito' });
      store.setUser(makeUser({ id: 'user-b', preferences: { dailyGoal: 10 } }));
      resolveUpdate({ success: true });

      const result = await pending;
      expect(result).toBe(false);
      expect(store.user?.id).toBe('user-b');
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 10 });
    });

    it('returns false and keeps error clear when the user signs out mid-request', async () => {
      let resolveUpdate!: (_v: { success: boolean }) => void;
      mockAuthService.updateUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveUpdate = res;
          }),
      );
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      store.setUser(makeUser({ id: 'user-a', preferences: { dailyGoal: 30 } }));

      const pending = store.updatePreferences({ dailyGoal: 60 });
      store.setSession(null);
      store.setUser(null);
      resolveUpdate({ success: true });

      const result = await pending;
      expect(result).toBe(false);
      expect(store.user).toBeNull();
      expect(store.error).toBeNull();
    });

    it('does not commit an in-flight updateExperience to a different account', async () => {
      let resolveUpdate!: (_v: { success: boolean }) => void;
      mockAuthService.updateUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveUpdate = res;
          }),
      );
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      store.setUser(makeUser({ id: 'user-a', total_experience: 900 }));

      const pending = store.updateExperience(200);
      store.setSession({ user: { id: 'user-b', email: 'b@example.com' }, provider: 'cognito' });
      store.setUser(makeUser({ id: 'user-b', total_experience: 0 }));
      resolveUpdate({ success: true });

      const result = await pending;
      expect(result).toBe(false);
      expect(store.user?.id).toBe('user-b');
      expect(store.user?.total_experience).toBe(0);
    });

    it('does not commit a loadUserProfile response for a different session user', async () => {
      let resolveGet!: (_v: unknown) => void;
      mockAuthService.getUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveGet = res;
          }),
      );
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });

      const pending = store.loadUserProfile('user-a');
      store.setSession({ user: { id: 'user-b', email: 'b@example.com' }, provider: 'cognito' });
      store.setUser(makeUser({ id: 'user-b' }));
      resolveGet({ ...mockProfile, id: 'user-a' });

      await pending;
      expect(store.user?.id).toBe('user-b');
    });

    it('commits a loadUserProfile response when the session still matches', async () => {
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        id: 'user-a',
      });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });

      await store.loadUserProfile('user-a');
      expect(store.user?.id).toBe('user-a');
      expect(store.user?.username).toBe('testuser');
    });

    it('does not commit a loadUserProfile response after sign-out', async () => {
      let resolveGet!: (_v: unknown) => void;
      mockAuthService.getUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveGet = res;
          }),
      );
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      store.setUser(makeUser({ id: 'user-a' }));

      const pending = store.loadUserProfile('user-a');
      store.setSession(null);
      store.setUser(null);
      resolveGet({ ...mockProfile, id: 'user-a' });

      await pending;
      expect(store.user).toBeNull();
    });

    it('exposes a session generation that changes across session boundaries only', async () => {
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      const g0 = store.sessionGeneration;

      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      const g1 = store.sessionGeneration;
      expect(g1).not.toBe(g0);

      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      expect(store.sessionGeneration).toBe(g1);

      store.setSession(null);
      const g2 = store.sessionGeneration;
      expect(g2).not.toBe(g1);

      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      const g3 = store.sessionGeneration;
      expect(g3).not.toBe(g2);
      expect(g3).not.toBe(g1);
    });

    it('does not merge an in-flight updatePreferences after same-account re-authentication', async () => {
      let resolveUpdate!: (_v: { success: boolean }) => void;
      mockAuthService.updateUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveUpdate = res;
          }),
      );
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      store.setUser(makeUser({ id: 'user-a', preferences: { dailyGoal: 30 } }));

      const pending = store.updatePreferences({ dailyGoal: 60 });
      store.setSession(null);
      store.setUser(null);
      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      store.setUser(makeUser({ id: 'user-a', preferences: { dailyGoal: 5 } }));
      resolveUpdate({ success: true });

      const result = await pending;
      expect(result).toBe(false);
      expect(store.user?.id).toBe('user-a');
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 5 });
    });

    it('does not commit an in-flight updateExperience after same-account re-authentication', async () => {
      let resolveUpdate!: (_v: { success: boolean }) => void;
      mockAuthService.updateUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveUpdate = res;
          }),
      );
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      store.setUser(makeUser({ id: 'user-a', total_experience: 900 }));

      const pending = store.updateExperience(200);
      store.setSession(null);
      store.setUser(null);
      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      store.setUser(makeUser({ id: 'user-a', total_experience: 42 }));
      resolveUpdate({ success: true });

      const result = await pending;
      expect(result).toBe(false);
      expect(store.user?.id).toBe('user-a');
      expect(store.user?.total_experience).toBe(42);
    });

    it('does not commit a loadUserProfile response after same-account re-authentication', async () => {
      let resolveGet!: (_v: unknown) => void;
      mockAuthService.getUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveGet = res;
          }),
      );
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      store.setUser(makeUser({ id: 'user-a', preferences: { dailyGoal: 11 } }));

      const pending = store.loadUserProfile('user-a');
      store.setSession(null);
      store.setUser(null);
      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      store.setUser(makeUser({ id: 'user-a', preferences: { dailyGoal: 7 } }));
      resolveGet({ ...mockProfile, id: 'user-a' });

      await pending;
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 7 });
    });

    it('returns false when updateProfile completes after same-account re-authentication', async () => {
      let resolveUpdate!: (_v: { success: boolean }) => void;
      mockAuthService.updateUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveUpdate = res;
          }),
      );
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      store.setUser(makeUser({ id: 'user-a', preferences: { dailyGoal: 30 } }));

      const pending = store.updateProfile({ preferences: { dailyGoal: 60 } });
      store.setSession(null);
      store.setUser(null);
      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      store.setUser(makeUser({ id: 'user-a', preferences: { dailyGoal: 5 } }));
      resolveUpdate({ success: true });

      const result = await pending;
      expect(result).toBe(false);
      expect(store.user?.id).toBe('user-a');
      expect(store.user?.preferences).toMatchObject({ dailyGoal: 5 });
    });

    it('returns false when the session changes during the updateProfile reload', async () => {
      let resolveUpdate!: (_v: { success: boolean }) => void;
      mockAuthService.updateUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveUpdate = res;
          }),
      );
      let resolveGet!: (_v: unknown) => void;
      const pendingProfile = new Promise((res) => {
        resolveGet = res;
      });
      mockAuthService.getUserProfile.mockImplementationOnce(() => pendingProfile);
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      store.setUser(makeUser({ id: 'user-a', preferences: { dailyGoal: 30 } }));

      const pending = store.updateProfile({ preferences: { dailyGoal: 60 } });
      resolveUpdate({ success: true });
      await Promise.resolve();

      void pendingProfile.then(() => {
        store.setSession(null);
        store.setUser(null);
      });
      resolveGet({ ...mockProfile, id: 'user-a' });

      const result = await pending;
      expect(result).toBe(false);
      expect(store.user).toBeNull();
    });

    it('does not set error or overwrite loading when update fails after session transition', async () => {
      let rejectUpdate!: (_v: unknown) => void;
      mockAuthService.updateUserProfile.mockImplementationOnce(
        () =>
          new Promise((_, rej) => {
            rejectUpdate = rej;
          }),
      );
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      store.setUser(makeUser({ id: 'user-a', preferences: { dailyGoal: 30 } }));

      const pending = store.updateProfile({ preferences: { dailyGoal: 60 } });

      // Session transitions before the request fails
      store.clearAuth();
      store.setLoading(true); // e.g. a new sign-in starts

      rejectUpdate(new Error('Network error'));
      const result = await pending;

      expect(result).toBe(false);
      expect(store.error).toBeNull();
      expect(store.isLoading).toBe(true);
    });

    it('clears previous user and maintains loading until new profile loads when switching accounts during pending updateProfile', async () => {
      let resolveUpdate!: (_v: { success: boolean }) => void;
      mockAuthService.updateUserProfile.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveUpdate = res;
          }),
      );
      mockAuthService.getUserProfile.mockResolvedValueOnce({
        ...mockProfile,
        id: 'user-b',
        email: 'b@example.com',
      });
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      store.setUser(makeUser({ id: 'user-a', preferences: { dailyGoal: 30 } }));

      const pending = store.updateProfile({ preferences: { dailyGoal: 60 } });
      expect(store.isLoading).toBe(true);

      // Account switches directly to user-b while update is in flight
      store.setSession({ user: { id: 'user-b', email: 'b@example.com' }, provider: 'cognito' });
      expect(store.user).toBeNull();
      expect(store.isLoading).toBe(true);

      // New user profile loads
      await store.loadUserProfile('user-b');
      expect(store.user?.id).toBe('user-b');
      expect(store.isLoading).toBe(false);

      resolveUpdate({ success: true });
      const result = await pending;

      expect(result).toBe(false);
      expect(store.isLoading).toBe(false);
    });

    it('clears user.value on account switch so user A profile is not retained if user B profile fails to load', async () => {
      mockAuthService.getUserProfile.mockRejectedValueOnce(new Error('Profile fetch failed'));
      const { useAuthStore } = await import('./auth');
      const store = useAuthStore();
      store.setSession({ user: { id: 'user-a', email: 'a@example.com' }, provider: 'cognito' });
      store.setUser(
        makeUser({
          id: 'user-a',
          preferences: { llm: { keys: { google: 'user-a-secret-key' } } },
        }),
      );

      // Switch to user-b: user A profile must be cleared immediately
      store.setSession({ user: { id: 'user-b', email: 'b@example.com' }, provider: 'cognito' });
      expect(store.user).toBeNull();

      // Profile load for user-b fails
      await store.loadUserProfile('user-b');
      expect(store.user).toBeNull();
      expect(store.error).toBe('Failed to load user profile');
      expect(store.isLoading).toBe(false);
    });
  });
});
