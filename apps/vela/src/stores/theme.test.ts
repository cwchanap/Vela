import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

// Mock Quasar Dark and LocalStorage
const mockDark = { set: vi.fn() };
const mockLocalStorage = {
  set: vi.fn(),
  has: vi.fn(() => false),
  getItem: vi.fn(() => null),
};

vi.mock('quasar', () => ({
  Dark: mockDark,
  LocalStorage: mockLocalStorage,
}));

const mockAuthStore = {
  user: null as null | { id: string; preferences?: Record<string, unknown> },
  sessionGeneration: 0,
  error: null as string | null,
  updatePreferences: vi.fn(),
};

vi.mock('./auth', () => ({
  useAuthStore: () => mockAuthStore,
}));

const makeMatchMedia = (matches: boolean) =>
  vi.fn().mockImplementation((query: string) => ({
    matches,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));

vi.stubGlobal('matchMedia', makeMatchMedia(false));

afterAll(() => vi.unstubAllGlobals());

describe('useThemeStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    mockAuthStore.user = null;
    mockAuthStore.sessionGeneration = 0;
    mockAuthStore.error = null;
    mockLocalStorage.has.mockReturnValue(false);
    mockLocalStorage.getItem.mockReturnValue(null);
  });

  describe('initial state', () => {
    it('has darkMode false by default', async () => {
      const { useThemeStore } = await import('./theme');
      const store = useThemeStore();
      expect(store.darkMode).toBe(false);
      expect(store.initialized).toBe(false);
    });
  });

  describe('computed: isDark', () => {
    it('reflects darkMode state', async () => {
      const { useThemeStore } = await import('./theme');
      const store = useThemeStore();
      expect(store.isDark).toBe(false);
      store.setDarkMode(true);
      expect(store.isDark).toBe(true);
    });
  });

  describe('computed: themeLabel', () => {
    it('returns "Light" when not dark', async () => {
      const { useThemeStore } = await import('./theme');
      const store = useThemeStore();
      expect(store.themeLabel).toBe('Light');
    });

    it('returns "Dark" when dark', async () => {
      const { useThemeStore } = await import('./theme');
      const store = useThemeStore();
      store.setDarkMode(true);
      expect(store.themeLabel).toBe('Dark');
    });
  });

  describe('setDarkMode', () => {
    it('sets dark mode and calls Quasar Dark.set', async () => {
      const { useThemeStore } = await import('./theme');
      const store = useThemeStore();
      store.setDarkMode(true);
      expect(store.darkMode).toBe(true);
      expect(mockDark.set).toHaveBeenCalledWith(true);
      expect(mockLocalStorage.set).toHaveBeenCalledWith('vela-dark-mode', true);
    });

    it('can disable dark mode', async () => {
      const { useThemeStore } = await import('./theme');
      const store = useThemeStore();
      store.setDarkMode(true);
      store.setDarkMode(false);
      expect(store.darkMode).toBe(false);
      expect(mockDark.set).toHaveBeenLastCalledWith(false);
    });
  });

  describe('toggle', () => {
    it('toggles dark mode on', async () => {
      const { useThemeStore } = await import('./theme');
      const store = useThemeStore();
      expect(store.darkMode).toBe(false);
      store.toggle();
      expect(store.darkMode).toBe(true);
    });

    it('toggles dark mode off', async () => {
      const { useThemeStore } = await import('./theme');
      const store = useThemeStore();
      store.setDarkMode(true);
      store.toggle();
      expect(store.darkMode).toBe(false);
    });
  });

  describe('initialize', () => {
    it('uses user preferences when logged in', async () => {
      const { useThemeStore } = await import('./theme');
      mockAuthStore.user = { id: 'user-1', preferences: { darkMode: true } };
      const store = useThemeStore();
      store.initialize();
      expect(store.darkMode).toBe(true);
      expect(store.initialized).toBe(true);
    });

    it('falls back to localStorage when no user preferences', async () => {
      const { useThemeStore } = await import('./theme');
      mockLocalStorage.has.mockReturnValue(true);
      mockLocalStorage.getItem.mockReturnValue(true);
      const store = useThemeStore();
      store.initialize();
      expect(store.darkMode).toBe(true);
      expect(store.initialized).toBe(true);
    });

    it('falls back to system preference when no localStorage', async () => {
      const { useThemeStore } = await import('./theme');
      (window.matchMedia as ReturnType<typeof vi.fn>).mockImplementation((query: string) => ({
        matches: query === '(prefers-color-scheme: dark)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
      const store = useThemeStore();
      store.initialize();
      expect(store.darkMode).toBe(true);
      expect(store.initialized).toBe(true);
    });

    it('does not re-initialize if already initialized', async () => {
      const { useThemeStore } = await import('./theme');
      const store = useThemeStore();
      store.initialized = true;
      const callsBefore = mockDark.set.mock.calls.length;
      store.initialize();
      expect(mockDark.set.mock.calls.length).toBe(callsBefore); // no new calls
    });
  });

  describe('syncWithUserPreferences', () => {
    it('updates dark mode when preference provided', async () => {
      const { useThemeStore } = await import('./theme');
      const store = useThemeStore();
      store.syncWithUserPreferences(true);
      expect(store.darkMode).toBe(true);
    });

    it('does nothing when preference is undefined', async () => {
      const { useThemeStore } = await import('./theme');
      const store = useThemeStore();
      store.setDarkMode(false);
      store.syncWithUserPreferences(undefined);
      expect(store.darkMode).toBe(false);
      // Dark.set was called once by setDarkMode but not by syncWithUserPreferences
    });
  });

  describe('saveToUserPreferences', () => {
    it('calls updatePreferences when user is logged in', async () => {
      const { useThemeStore } = await import('./theme');
      mockAuthStore.user = { id: 'user-1' };
      mockAuthStore.updatePreferences.mockResolvedValue(true);
      const store = useThemeStore();
      store.setDarkMode(true);
      expect(await store.saveToUserPreferences()).toBe(true);
      expect(mockAuthStore.updatePreferences).toHaveBeenCalledWith(
        { darkMode: true },
        expect.objectContaining({ unchangedScalarKeysAreIntent: true }),
      );
    });

    it('does nothing when no user', async () => {
      const { useThemeStore } = await import('./theme');
      const store = useThemeStore();
      store.saveError = 'stale save error';
      expect(await store.saveToUserPreferences()).toBe(false);
      expect(store.saveError).toBeNull();
      expect(mockAuthStore.updatePreferences).not.toHaveBeenCalled();
    });

    it('returns false when the preference save fails', async () => {
      const { useThemeStore } = await import('./theme');
      mockAuthStore.user = { id: 'user-1' };
      mockAuthStore.updatePreferences.mockResolvedValue(false);
      expect(await useThemeStore().saveToUserPreferences()).toBe(false);
    });

    // R26/R29: the refused-save restore must not overwrite a newer user
    // re-toggle and must not fire across a session change. The auth
    // $subscribe in boot/main.ts is simulated by calling
    // syncWithUserPreferences next to the user.preferences update, mirroring
    // the real refusal sequence.
    it('keeps a newer re-toggle when a failed save has no synced change', async () => {
      const { useThemeStore } = await import('./theme');
      mockAuthStore.user = { id: 'user-1' }; // no synced darkMode snapshot
      let resolveSave: ((_ok: boolean) => void) | undefined;
      mockAuthStore.updatePreferences.mockImplementation(
        () =>
          new Promise<boolean>((resolve) => {
            resolveSave = resolve;
          }),
      );
      const store = useThemeStore();
      store.setDarkMode(true); // submitted dark
      const pending = store.saveToUserPreferences();
      store.toggle(); // user re-toggles to light while the save is pending
      expect(store.darkMode).toBe(false);
      mockAuthStore.error = 'An unexpected error occurred during profile update';
      resolveSave?.(false);
      await pending;
      expect(store.darkMode).toBe(false); // the user's newer choice stays
    });

    // R26 round 2: even when the re-toggle equals the saved value (local
    // Light, saved Light), the restore must not fire — the edit epoch, not a
    // value comparison, decides whether the user edited since submission.
    it('keeps a re-toggle to the saved value when a failed save has no profile change', async () => {
      const { useThemeStore } = await import('./theme');
      mockAuthStore.user = { id: 'user-1', preferences: { darkMode: false } }; // saved Light
      let resolveSave: ((_ok: boolean) => void) | undefined;
      mockAuthStore.updatePreferences.mockImplementation(
        () =>
          new Promise<boolean>((resolve) => {
            resolveSave = resolve;
          }),
      );
      const store = useThemeStore();
      store.setDarkMode(true); // submitted dark
      const pending = store.saveToUserPreferences();
      store.setDarkMode(false); // user re-toggles to light while the save is pending
      expect(store.darkMode).toBe(false);
      // Transport failure; no profile change, so no sync lands.
      mockAuthStore.error = 'Network request failed';
      resolveSave?.(false);
      await pending;
      expect(store.darkMode).toBe(false); // stays light — no restore
    });

    it('keeps a re-toggle to the saved value when a refused save syncs the remote value', async () => {
      const { useThemeStore } = await import('./theme');
      mockAuthStore.user = { id: 'user-1', preferences: { darkMode: false } }; // saved Light
      let resolveSave: ((_ok: boolean) => void) | undefined;
      mockAuthStore.updatePreferences.mockImplementation(
        () =>
          new Promise<boolean>((resolve) => {
            resolveSave = resolve;
          }),
      );
      const store = useThemeStore();
      store.setDarkMode(true); // submitted dark
      const pending = store.saveToUserPreferences();
      store.setDarkMode(false); // user re-toggles to light while the save is pending
      // PUT is refused; the refusal sync installs the remote false via the
      // simulated $subscribe — the same value the user already chose.
      mockAuthStore.error = 'Settings changed elsewhere.';
      store.syncWithUserPreferences(false);
      resolveSave?.(false);
      await pending;
      expect(store.darkMode).toBe(false); // the user's newer choice wins over the restore
    });

    it('captures the refusal error before the reactive restore wait', async () => {
      const { useThemeStore } = await import('./theme');
      mockAuthStore.user = { id: 'user-1', preferences: {} };
      const store = useThemeStore();
      store.setDarkMode(true);
      const conflict = 'Settings changed elsewhere. Reload to see the remote settings.';
      let resolveUpdate!: (_ok: boolean) => void;
      mockAuthStore.updatePreferences.mockImplementation(
        () =>
          new Promise<boolean>((resolve) => {
            resolveUpdate = resolve;
          }),
      );
      mockAuthStore.error = conflict;

      const pending = store.saveToUserPreferences();
      resolveUpdate(false);
      await Promise.resolve();
      mockAuthStore.error = null;
      expect(await pending).toBe(false);
      expect(store.saveError).toBe(conflict);
    });

    it('restores the submitted draft when a refused save installs the remote value', async () => {
      const { useThemeStore } = await import('./theme');
      mockAuthStore.user = { id: 'user-1', preferences: {} };
      const store = useThemeStore();
      store.setDarkMode(true); // submitted dark
      mockAuthStore.updatePreferences.mockImplementation(async () => {
        // Simulated refusal path in auth: the refreshed remote profile lands
        // (darkMode false), the $subscribe sync installs it, and the save
        // reports refusal with the conflict error.
        mockAuthStore.user = { id: 'user-1', preferences: { darkMode: false } };
        mockAuthStore.error = 'Settings changed elsewhere.';
        store.syncWithUserPreferences(false);
        return false;
      });
      expect(await store.saveToUserPreferences()).toBe(false);
      expect(store.darkMode).toBe(true); // submitted draft restored
    });

    it('keeps edit epochs independent across Pinia instances', async () => {
      const { useThemeStore } = await import('./theme');
      mockAuthStore.user = { id: 'user-1', preferences: {} };
      const piniaA = createPinia();
      const piniaB = createPinia();
      const storeA = useThemeStore(piniaA);
      const storeB = useThemeStore(piniaB);
      storeA.setDarkMode(true); // submitted dark in instance A
      let resolveSave: ((_ok: boolean) => void) | undefined;
      mockAuthStore.updatePreferences.mockImplementation(
        () =>
          new Promise<boolean>((resolve) => {
            resolveSave = resolve;
          }),
      );
      const pending = storeA.saveToUserPreferences();
      // A's refusal sync installs the remote value. An edit in a separate
      // Pinia instance is not an edit in A and must not block A's restore.
      storeA.syncWithUserPreferences(false);
      storeB.setDarkMode(true);
      mockAuthStore.error = 'Settings changed elsewhere.';
      resolveSave?.(false);
      await pending;
      expect(storeA.darkMode).toBe(true);
    });

    it('does not restore when the session generation changes while pending', async () => {
      const { useThemeStore } = await import('./theme');
      mockAuthStore.user = { id: 'user-1', preferences: {} };
      const store = useThemeStore();
      store.setDarkMode(true); // submitted dark
      let resolveSave: ((_ok: boolean) => void) | undefined;
      mockAuthStore.updatePreferences.mockImplementation(
        () =>
          new Promise<boolean>((resolve) => {
            resolveSave = resolve;
          }),
      );
      const pending = store.saveToUserPreferences();
      // The remote refusal sync lands, then the session changes (sign-out or
      // account switch) before the save settles.
      mockAuthStore.user = { id: 'user-1', preferences: { darkMode: false } };
      store.syncWithUserPreferences(false);
      mockAuthStore.sessionGeneration += 1;
      mockAuthStore.error = 'Settings changed elsewhere.';
      resolveSave?.(false);
      await pending;
      expect(store.darkMode).toBe(false); // session changed → no restore
    });

    it('does not restore on a successful save', async () => {
      const { useThemeStore } = await import('./theme');
      mockAuthStore.user = { id: 'user-1', preferences: {} };
      mockAuthStore.updatePreferences.mockImplementation(async () => {
        mockAuthStore.user = { id: 'user-1', preferences: { darkMode: true } };
        return true;
      });
      const store = useThemeStore();
      store.setDarkMode(true);
      expect(await store.saveToUserPreferences()).toBe(true);
      expect(store.darkMode).toBe(true); // success path: no restore, sync normal
    });
  });
});
