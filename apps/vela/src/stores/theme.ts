import { defineStore } from 'pinia';
import { ref, computed, nextTick } from 'vue';
import { Dark, LocalStorage } from 'quasar';
import { useAuthStore } from './auth';

const THEME_STORAGE_KEY = 'vela-dark-mode';

export const useThemeStore = defineStore('theme', () => {
  // R29: bumped ONLY by the user-facing setDarkMode. Distinguishes a local user
  // edit from an auth-driven sync so a failed-save restore cannot overwrite a
  // newer local toggle.
  let localEditEpoch = 0;

  // State
  const darkMode = ref<boolean>(false);
  const initialized = ref(false);
  const saveError = ref<string | null>(null);

  // Getters
  const isDark = computed(() => darkMode.value);
  const themeLabel = computed(() => (darkMode.value ? 'Dark' : 'Light'));

  // Actions
  // Applies a value without marking it as a user edit (no epoch bump): used
  // by init, the auth-driven sync, and the failed-save restore.
  const applyDarkMode = (enabled: boolean) => {
    darkMode.value = enabled;
    Dark.set(enabled);
    LocalStorage.set(THEME_STORAGE_KEY, enabled);
  };

  const setDarkMode = (enabled: boolean) => {
    localEditEpoch += 1;
    applyDarkMode(enabled);
  };

  const toggle = () => {
    setDarkMode(!darkMode.value);
  };

  /**
   * Initialize dark mode from user preferences or localStorage
   */
  const initialize = () => {
    if (initialized.value) return;

    const authStore = useAuthStore();

    // Priority: user preferences > localStorage > system preference
    let darkModePreference: boolean | undefined;

    // 1. Check user preferences if logged in
    if (authStore.user?.preferences?.darkMode !== undefined) {
      darkModePreference = authStore.user.preferences.darkMode;
    }
    // 2. Check localStorage
    else if (LocalStorage.has(THEME_STORAGE_KEY)) {
      darkModePreference = LocalStorage.getItem(THEME_STORAGE_KEY) as boolean;
    }
    // 3. Use system preference as fallback
    else {
      darkModePreference = window.matchMedia('(prefers-color-scheme: dark)').matches;
    }

    applyDarkMode(darkModePreference);
    initialized.value = true;
  };

  /**
   * Sync theme with user preferences from database
   */
  const syncWithUserPreferences = (darkModePreference: boolean | undefined) => {
    if (darkModePreference !== undefined) {
      applyDarkMode(darkModePreference);
    }
  };

  /**
   * Save current theme to user preferences
   */
  const saveToUserPreferences = async (): Promise<boolean> => {
    const authStore = useAuthStore();

    if (authStore.user) {
      const submitted = darkMode.value;
      const generation = authStore.sessionGeneration;
      const editEpoch = localEditEpoch;
      let mutationError: string | null = null;
      let mutationErrorCaptured = false;
      const ok = await authStore.updatePreferences(
        { darkMode: submitted },
        {
          unchangedScalarKeysAreIntent: true,
          captureError: (message: string | null) => {
            mutationError = message;
            mutationErrorCaptured = true;
          },
        },
      );
      // The queued auth mutation reports its error before the next queued save
      // can clear the shared store field. The fallback only keeps unit-test
      // doubles compatible; the real store always invokes captureError.
      const failureError = mutationErrorCaptured ? mutationError : authStore.error;
      saveError.value = ok ? null : failureError;
      // R23/R26/R29: a refused save (conflict/refusal) re-syncs the toggle to
      // the remote value through the auth $subscribe in boot/main.ts. That
      // sync lands within the current scheduler flush, so after nextTick the
      // submitted draft can be restored. Restore only when the session is
      // unchanged and the user has not edited since submission — the edit
      // epoch is the sole user-edit signal, so a newer local re-toggle (even
      // one equal to the saved value) is left alone. A failure without an
      // error message needs no restore.
      if (!ok && failureError) {
        await nextTick();
        if (
          generation === authStore.sessionGeneration &&
          localEditEpoch === editEpoch &&
          darkMode.value !== submitted
        ) {
          applyDarkMode(submitted);
        }
      }
      return ok;
    }
    saveError.value = null;
    return false;
  };

  return {
    // State
    darkMode,
    initialized,
    saveError,

    // Getters
    isDark,
    themeLabel,

    // Actions
    setDarkMode,
    toggle,
    initialize,
    syncWithUserPreferences,
    saveToUserPreferences,
  };
});
