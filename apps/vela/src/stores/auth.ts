import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import { authService, type ProfileData } from '../services/authService';
import type { UserPreferences, Profile } from '../types/shared';
import type { AppSession } from '../services/authService';
import { queryClient, QUERY_STALE_TIME } from '../boot/query';
import { authKeys, llmKeys, PREFERENCES_READ_CONTRACT, ttsKeys } from '@vela/common';
import { clearAudioUrlCache } from '../services/ttsService';

export interface User {
  id: string;
  email: string;
  username?: string | undefined;
  avatar_url?: string | undefined;
  current_level: number;
  total_experience: number;
  learning_streak: number;
  native_language: string;
  preferences: UserPreferences;
  preferences_version?: string | null;
  preferences_read_contract?: string | null;
  last_activity?: string | undefined;
  created_at: string;
  updated_at: string;
}

const AUTH_REDIRECT_STORAGE_KEY = 'vela.auth.redirectTo';
const LLM_RELOAD_REQUIRED_MESSAGE = 'Reload the page before saving LLM settings.';
const PREFERENCES_RELOAD_REQUIRED_MESSAGE = 'Reload the page before saving preferences.';

const getSafeAuthRedirect = (redirectTo: unknown): string => {
  if (typeof redirectTo !== 'string') {
    return '/';
  }

  const trimmedRedirect = redirectTo.trim();
  if (!trimmedRedirect.startsWith('/') || trimmedRedirect.startsWith('//')) {
    return '/';
  }

  return trimmedRedirect;
};

const getSessionStorage = (): Storage | null => {
  if (typeof window === 'undefined') {
    return null;
  }

  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
};

const savePendingAuthRedirect = (redirectTo: unknown) => {
  const storage = getSessionStorage();
  if (!storage) return;

  try {
    storage.setItem(AUTH_REDIRECT_STORAGE_KEY, getSafeAuthRedirect(redirectTo));
  } catch {
    // Ignore storage failures; the callback will fall back to '/'.
  }
};

const clearPendingAuthRedirect = () => {
  const storage = getSessionStorage();
  if (!storage) return;

  try {
    storage.removeItem(AUTH_REDIRECT_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
};

interface ProfileFingerprint {
  username?: string | null;
  avatar_url?: string | null;
  native_language?: string;
  preferences?: Record<string, unknown>;
}

type PreferencesUpdater = (_current: UserPreferences) => Partial<UserPreferences>;

type PreferencesPatch = Record<string, unknown> | PreferencesUpdater;

type ProfilePatch = Omit<ProfileData, 'preferences'> & {
  preferences?: PreferencesPatch | undefined;
};

// Distinguish deletion from an unchanged field in acknowledgment fingerprints.
const REMOVED_VALUE: unique symbol = Symbol('removed');

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isSameJsonValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => isSameJsonValue(item, b[index]))
    );
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  return (
    Object.keys(aRecord).every((key) => isSameJsonValue(aRecord[key], bRecord[key])) &&
    Object.keys(bRecord).every((key) => isSameJsonValue(aRecord[key], bRecord[key]))
  );
};

const diffToFingerprint = (
  baseline: unknown,
  committed: unknown,
  path: readonly string[],
): unknown => {
  // The provider and model form one selection, even when only one changed.
  const isAtomic = path.length === 2 && path[0] === 'llm' && path[1] === 'defaultModel';
  if (!isAtomic && isPlainRecord(committed)) {
    const base = isPlainRecord(baseline) ? baseline : {};
    const node: Record<string, unknown> = {};
    let changed = false;
    for (const key of new Set([...Object.keys(base), ...Object.keys(committed)])) {
      const child = diffToFingerprint(base[key], committed[key], [...path, key]);
      if (child !== undefined) {
        node[key] = child;
        changed = true;
      }
    }
    return changed ? node : undefined;
  }
  if (isSameJsonValue(baseline, committed)) return undefined;
  return committed === undefined ? REMOVED_VALUE : committed;
};

const fingerprintFromPatch = (
  source: Profile,
  patch: ProfileData,
  baseline: Profile,
): ProfileFingerprint => {
  const fingerprint: ProfileFingerprint = {};
  if (patch.username !== undefined) fingerprint.username = source.username;
  if (patch.avatar_url !== undefined) fingerprint.avatar_url = source.avatar_url;
  if (patch.native_language !== undefined) fingerprint.native_language = source.native_language;
  if (patch.preferences) {
    const baselinePreferences = baseline.preferences as unknown as
      Record<string, unknown> | undefined;
    const sourcePreferences = source.preferences as unknown as Record<string, unknown> | undefined;
    const preferences: Record<string, unknown> = {};
    for (const key of Object.keys(patch.preferences)) {
      const child = diffToFingerprint(baselinePreferences?.[key], sourcePreferences?.[key], [key]);
      if (child !== undefined) preferences[key] = child;
    }
    if (Object.keys(preferences).length > 0) fingerprint.preferences = preferences;
  }
  return fingerprint;
};

const coversFingerprintNode = (recordValue: unknown, node: unknown): boolean => {
  if (node === REMOVED_VALUE) return recordValue === undefined;
  if (isPlainRecord(node)) {
    const record = isPlainRecord(recordValue) ? recordValue : {};
    return Object.entries(node).every(([key, child]) => coversFingerprintNode(record[key], child));
  }
  return isSameJsonValue(recordValue, node);
};

const recordCoversFingerprint = (record: Profile, fingerprint: ProfileFingerprint): boolean => {
  if (
    fingerprint.username !== undefined &&
    !isSameJsonValue(record.username, fingerprint.username)
  ) {
    return false;
  }
  if (
    fingerprint.avatar_url !== undefined &&
    !isSameJsonValue(record.avatar_url, fingerprint.avatar_url)
  ) {
    return false;
  }
  if (
    fingerprint.native_language !== undefined &&
    !isSameJsonValue(record.native_language, fingerprint.native_language)
  ) {
    return false;
  }
  if (fingerprint.preferences) {
    return coversFingerprintNode(record.preferences, fingerprint.preferences);
  }
  return true;
};

const retainFingerprintNode = (recordValue: unknown, node: unknown): unknown => {
  if (isPlainRecord(node)) {
    const record = isPlainRecord(recordValue) ? recordValue : {};
    const retained: Record<string, unknown> = {};
    let kept = false;
    for (const [key, child] of Object.entries(node)) {
      const retainedChild = retainFingerprintNode(record[key], child);
      if (retainedChild !== undefined) {
        retained[key] = retainedChild;
        kept = true;
      }
    }
    return kept ? retained : undefined;
  }
  return coversFingerprintNode(recordValue, node) ? node : undefined;
};

const retainedFingerprint = (
  record: Profile,
  fingerprint: ProfileFingerprint | null,
): ProfileFingerprint | null => {
  if (!fingerprint) return null;
  const retained: ProfileFingerprint = {};
  if (
    fingerprint.username !== undefined &&
    isSameJsonValue(record.username, fingerprint.username)
  ) {
    retained.username = fingerprint.username;
  }
  if (
    fingerprint.avatar_url !== undefined &&
    isSameJsonValue(record.avatar_url, fingerprint.avatar_url)
  ) {
    retained.avatar_url = fingerprint.avatar_url;
  }
  if (
    fingerprint.native_language !== undefined &&
    isSameJsonValue(record.native_language, fingerprint.native_language)
  ) {
    retained.native_language = fingerprint.native_language;
  }
  if (fingerprint.preferences) {
    const kept = retainFingerprintNode(record.preferences, fingerprint.preferences);
    if (kept !== undefined) retained.preferences = kept as Record<string, unknown>;
  }
  return Object.keys(retained).length > 0 ? retained : null;
};

const reconcileFingerprintNode = (
  tracked: unknown,
  node: unknown,
  baseline: unknown,
): { applied: unknown; resolved: unknown } => {
  if (isPlainRecord(node)) {
    if (tracked !== undefined && !isPlainRecord(tracked)) {
      return { applied: tracked, resolved: tracked };
    }
    const base = isPlainRecord(tracked) ? tracked : {};
    const baselineBase = isPlainRecord(baseline) ? baseline : {};
    const applied: Record<string, unknown> = { ...base };
    const resolved: Record<string, unknown> = {};
    let hasResolved = false;
    for (const [key, child] of Object.entries(node)) {
      const childResult = reconcileFingerprintNode(base[key], child, baselineBase[key]);
      if (childResult.applied === REMOVED_VALUE) {
        delete applied[key];
      } else {
        applied[key] = childResult.applied;
      }
      if (childResult.resolved !== undefined) {
        resolved[key] = childResult.resolved;
        hasResolved = true;
      }
    }
    return { applied, resolved: hasResolved ? resolved : undefined };
  }
  if (node === REMOVED_VALUE) {
    return tracked === undefined
      ? { applied: REMOVED_VALUE, resolved: REMOVED_VALUE }
      : { applied: tracked, resolved: tracked };
  }
  if (tracked === undefined) {
    return baseline === undefined
      ? { applied: node, resolved: node }
      : { applied: REMOVED_VALUE, resolved: REMOVED_VALUE };
  }
  if (isSameJsonValue(tracked, node)) {
    return { applied: node, resolved: node };
  }
  return { applied: tracked, resolved: tracked };
};

const reconcileScalar = (applied: unknown, fallback: unknown): unknown =>
  applied === REMOVED_VALUE ? fallback : applied;

const reconcileAcknowledgedProfile = (
  tracked: Profile,
  fingerprint: ProfileFingerprint,
  baseline: Profile,
): { profile: Profile; fingerprint: ProfileFingerprint | null } => {
  const username =
    fingerprint.username !== undefined
      ? reconcileFingerprintNode(tracked.username, fingerprint.username, baseline.username)
      : { applied: tracked.username, resolved: undefined };
  const avatarUrl =
    fingerprint.avatar_url !== undefined
      ? reconcileFingerprintNode(tracked.avatar_url, fingerprint.avatar_url, baseline.avatar_url)
      : { applied: tracked.avatar_url, resolved: undefined };
  const nativeLanguage =
    fingerprint.native_language !== undefined
      ? reconcileFingerprintNode(
          tracked.native_language,
          fingerprint.native_language,
          baseline.native_language,
        )
      : { applied: tracked.native_language, resolved: undefined };
  const preferences =
    fingerprint.preferences !== undefined
      ? reconcileFingerprintNode(tracked.preferences, fingerprint.preferences, baseline.preferences)
      : { applied: tracked.preferences, resolved: undefined };
  const resolvedFingerprint: ProfileFingerprint = {};
  if (username.resolved !== undefined) {
    resolvedFingerprint.username = username.resolved as string | null;
  }
  if (avatarUrl.resolved !== undefined) {
    resolvedFingerprint.avatar_url = avatarUrl.resolved as string | null;
  }
  if (nativeLanguage.resolved !== undefined) {
    resolvedFingerprint.native_language = nativeLanguage.resolved as string;
  }
  if (preferences.resolved !== undefined) {
    resolvedFingerprint.preferences = preferences.resolved as Record<string, unknown>;
  }
  return {
    profile: {
      ...tracked,
      username: reconcileScalar(username.applied, tracked.username) as string | null,
      avatar_url: reconcileScalar(avatarUrl.applied, tracked.avatar_url) as string | null,
      native_language: reconcileScalar(nativeLanguage.applied, tracked.native_language) as string,
      preferences: preferences.applied as Profile['preferences'],
    },
    fingerprint: Object.keys(resolvedFingerprint).length > 0 ? resolvedFingerprint : null,
  };
};

const mergeFingerprintNodes = (base: unknown, next: unknown): unknown => {
  if (isPlainRecord(base) && isPlainRecord(next)) {
    const merged: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(next)) {
      merged[key] = Object.prototype.hasOwnProperty.call(merged, key)
        ? mergeFingerprintNodes(merged[key], value)
        : value;
    }
    return merged;
  }
  return next !== undefined ? next : base;
};

const mergeFingerprints = (
  base: ProfileFingerprint | null,
  next: ProfileFingerprint | null,
): ProfileFingerprint | null => {
  const merged: ProfileFingerprint = {};
  const username = next?.username !== undefined ? next.username : base?.username;
  if (username !== undefined) merged.username = username;
  const avatarUrl = next?.avatar_url !== undefined ? next.avatar_url : base?.avatar_url;
  if (avatarUrl !== undefined) merged.avatar_url = avatarUrl;
  const nativeLanguage =
    next?.native_language !== undefined ? next.native_language : base?.native_language;
  if (nativeLanguage !== undefined) merged.native_language = nativeLanguage;
  const preferences = mergeFingerprintNodes(base?.preferences, next?.preferences);
  if (isPlainRecord(preferences) && Object.keys(preferences).length > 0) {
    merged.preferences = preferences;
  }
  return Object.keys(merged).length > 0 ? merged : null;
};

export const useAuthStore = defineStore('auth', () => {
  // State
  const user = ref<User | null>(null);
  const session = ref<AppSession | null>(null);
  const isLoading = ref(false);
  const error = ref<string | null>(null);
  const isInitialized = ref(false);
  // Increments whenever the session user identity changes (sign-in, sign-out,
  // account switch); same-user session updates keep it stable. Async work
  // captures it to reject completions that land in a different session.
  const sessionGeneration = ref(0);

  let lastAcknowledgedProfile: {
    profile: Profile;
    fingerprint: ProfileFingerprint | null;
    generation: number;
    // preferences_version tokens replaced by acknowledged saves. DynamoDB
    // replicates attribute updates independently, so a read can observe a
    // later unrelated write (e.g. game progress — newer updated_at) while
    // still serving the pre-save preferences_version. Such a read is
    // provably pre-save and must not replace the acknowledged profile.
    supersededPreferencesVersions: Set<string | null>;
    /** True while local preferences are a display-only snapshot from an incomplete PUT projection. */
    preferencesOmitted: boolean;
  } | null = null;

  // Getters
  const isAuthenticated = computed(() => !!user.value && !!session.value);
  const userLevel = computed(() => user.value?.current_level ?? 1);
  const userExperience = computed(() => user.value?.total_experience ?? 0);
  const userStreak = computed(() => user.value?.learning_streak ?? 0);
  const userName = computed(
    () => user.value?.username || user.value?.email?.split('@')[0] || 'User',
  );
  // Only a sanitized API read may authorise an LLM preference replacement.
  const hasCompleteLlmSnapshot = computed(
    () => user.value?.preferences_read_contract === PREFERENCES_READ_CONTRACT,
  );

  // Actions
  const setUser = (userData: User | null) => {
    user.value = userData;
    if (userData) {
      error.value = null;
    }
  };

  const setSession = (sessionData: AppSession | null) => {
    const previousUserId = session.value?.user?.id ?? null;
    const nextUserId = sessionData?.user?.id ?? null;
    if (previousUserId !== nextUserId) {
      sessionGeneration.value += 1;
      if (user.value?.id !== nextUserId) {
        user.value = null;
      }
      lastAcknowledgedProfile = null;
      if (previousUserId) {
        queryClient.invalidateQueries({ queryKey: authKeys.profile(previousUserId) });
      }
      if (nextUserId) {
        isLoading.value = true;
        queryClient.invalidateQueries({ queryKey: authKeys.profile(nextUserId) });
      } else {
        isLoading.value = false;
      }
    }
    session.value = sessionData;
  };

  const setLoading = (loading: boolean) => {
    isLoading.value = loading;
  };

  const setError = (errorMessage: string | null) => {
    error.value = errorMessage;
  };

  const setInitialized = (initialized: boolean) => {
    isInitialized.value = initialized;
  };

  const clearAuth = () => {
    const previousUserId = session.value?.user?.id ?? null;
    if (previousUserId) {
      sessionGeneration.value += 1;
      queryClient.invalidateQueries({ queryKey: authKeys.profile(previousUserId) });
      queryClient.invalidateQueries({ queryKey: llmKeys.credentials(previousUserId) });
      queryClient.invalidateQueries({ queryKey: ttsKeys.settings(previousUserId) });
    }
    clearAudioUrlCache();
    user.value = null;
    session.value = null;
    error.value = null;
    isLoading.value = false;
    lastAcknowledgedProfile = null;
  };

  const userFromProfile = (profile: Profile): User => ({
    id: profile.id,
    email: profile.email || '',
    username: profile.username || undefined,
    avatar_url: profile.avatar_url || undefined,
    current_level: profile.current_level,
    total_experience: profile.total_experience,
    learning_streak: profile.learning_streak,
    native_language: profile.native_language,
    preferences: profile.preferences as unknown as UserPreferences,
    preferences_version: profile.preferences_version ?? null,
    preferences_read_contract: profile.preferences_read_contract ?? null,
    last_activity: profile.last_activity || undefined,
    created_at: profile.created_at,
    updated_at: profile.updated_at,
  });

  const profileFromUser = (source: User): Profile => ({
    id: source.id,
    username: source.username ?? null,
    email: source.email || null,
    avatar_url: source.avatar_url ?? null,
    native_language: source.native_language,
    current_level: source.current_level,
    total_experience: source.total_experience,
    learning_streak: source.learning_streak,
    last_activity: source.last_activity ?? null,
    preferences: source.preferences,
    preferences_version: source.preferences_version ?? null,
    preferences_read_contract: source.preferences_read_contract ?? null,
    created_at: source.created_at,
    updated_at: source.updated_at,
  });

  const applyProfileData = (base: Profile, data: ProfileData): Profile => ({
    ...base,
    username: data.username ?? base.username,
    avatar_url: data.avatar_url ?? base.avatar_url,
    native_language: data.native_language ?? base.native_language,
    preferences: (data.preferences ?? base.preferences) as unknown as Profile['preferences'],
  });

  const registerAcknowledgedProfile = (
    acknowledged: Profile,
    patch: ProfileData,
    baseline: Profile,
    generation: number,
    preferencesOmitted = false,
  ) => {
    const fingerprint = fingerprintFromPatch(acknowledged, patch, baseline);
    if (preferencesOmitted && fingerprint?.preferences !== undefined) {
      delete fingerprint.preferences;
    }
    const tracked = lastAcknowledgedProfile;
    const trackedApplies =
      tracked !== null &&
      tracked.generation === generation &&
      tracked.profile.id === acknowledged.id;
    // A preference save that passed its version CAS is the direct successor of
    // the version it replaced. When the tracked profile still carries that base
    // version, the acknowledgment is newer in commit order even if updated_at
    // says otherwise — unrelated writes (e.g. game progress) move updated_at
    // without touching preferences_version.
    const acknowledgedSucceedsTracked =
      trackedApplies &&
      (acknowledged.preferences_version ?? null) !== null &&
      (acknowledged.preferences_version ?? null) !==
        (tracked.profile.preferences_version ?? null) &&
      (tracked.profile.preferences_version ?? null) === (baseline.preferences_version ?? null);
    const supersededPreferencesVersions = new Set(
      trackedApplies ? tracked.supersededPreferencesVersions : [],
    );
    if ((acknowledged.preferences_version ?? null) !== (baseline.preferences_version ?? null)) {
      supersededPreferencesVersions.add(baseline.preferences_version ?? null);
    }
    // API timestamps are ISO UTC strings, so lexical order is chronological.
    if (
      trackedApplies &&
      !acknowledgedSucceedsTracked &&
      (tracked.profile.updated_at > acknowledged.updated_at ||
        (tracked.profile.updated_at === acknowledged.updated_at &&
          recordCoversFingerprint(tracked.profile, fingerprint)))
    ) {
      const reconciled = reconcileAcknowledgedProfile(tracked.profile, fingerprint, baseline);
      // These preferences are retained from the tracked snapshot, so its read
      // contract must travel with them: a marked acknowledgment of different
      // preferences cannot mark this snapshot complete.
      const reconciledProfile = {
        ...reconciled.profile,
        preferences_read_contract: tracked.profile.preferences_read_contract ?? null,
      };
      lastAcknowledgedProfile = {
        profile: reconciledProfile,
        fingerprint: mergeFingerprints(tracked.fingerprint, reconciled.fingerprint),
        generation,
        supersededPreferencesVersions,
        // The tracked snapshot won reconciliation, so its completeness state
        // wins with it. An older/equal omitted acknowledgement cannot turn an
        // already accepted complete snapshot display-only.
        preferencesOmitted: tracked.preferencesOmitted,
      };
      setUser(userFromProfile(reconciledProfile));
      return;
    }
    const retained = trackedApplies ? retainedFingerprint(acknowledged, tracked.fingerprint) : null;
    if (preferencesOmitted && retained?.preferences !== undefined) {
      delete retained.preferences;
    }
    lastAcknowledgedProfile = {
      profile: acknowledged,
      fingerprint: mergeFingerprints(retained, fingerprint),
      generation,
      supersededPreferencesVersions,
      preferencesOmitted,
    };
    setUser(userFromProfile(acknowledged));
  };

  /**
   * Initialize authentication state
   */
  const initialize = async () => {
    if (isInitialized.value) return;

    setLoading(true);

    try {
      // Get current session
      const currentSession = await authService.getCurrentSession();

      if (currentSession?.user) {
        setSession(currentSession);
        await loadUserProfile(currentSession.user.id);
      }

      // Listen for auth state changes
      authService.onAuthStateChange((event, session) => {
        void (async () => {
          if (event === 'OAUTH_FAILURE') {
            console.error('OAuth sign-in failed');
            setError('Sign-in failed. Please try again.');
            return;
          }

          if (event === 'TOKEN_REFRESH_FAILURE') {
            console.error('Token refresh failed');
            return;
          }

          if (session?.user) {
            setSession(session);
            await loadUserProfile(session.user.id);
          } else {
            clearAuth();
          }
        })();
      });

      setInitialized(true);
    } catch (err) {
      console.error('Error initializing auth:', err);
      setError('Failed to initialize authentication');
    } finally {
      setLoading(false);
    }
  };

  /**
   * Load user profile from database
   */
  const loadUserProfile = async (userId: string) => {
    const generation = sessionGeneration.value;
    if (session.value?.user?.id === userId) setLoading(true);
    try {
      const queryKey = authKeys.profile(userId);
      const queryState = queryClient.getQueryState(queryKey);

      // Check if cached data is fresh (not invalidated AND not stale)
      // staleTime is 5 minutes (from @vela/query)
      const isInvalidated = queryState?.isInvalidated ?? true;
      const dataAge = queryState?.dataUpdatedAt ? Date.now() - queryState.dataUpdatedAt : Infinity;
      const isStale = dataAge > QUERY_STALE_TIME;

      // A display-only acknowledgement is recovery state, not an authoritative
      // profile snapshot. While it is pending, even a fresh-looking cache entry
      // can be that same object; only a network GET can clear it.
      const recoveryPending =
        lastAcknowledgedProfile?.preferencesOmitted === true &&
        lastAcknowledgedProfile.generation === generation &&
        lastAcknowledgedProfile.profile.id === userId;
      const isFresh = !recoveryPending && !isInvalidated && !isStale && queryState?.data;
      const cachedProfile = isFresh ? queryClient.getQueryData<Profile>(queryKey) : null;

      const profile = cachedProfile || (await authService.getUserProfile(userId));
      if (!profile) throw new Error('Profile unavailable');

      if (profile && session.value?.user?.id === userId && sessionGeneration.value === generation) {
        const tracked = lastAcknowledgedProfile;
        let effectiveProfile = profile;
        let rejectedRecoveryRead = false;
        if (
          tracked === null ||
          tracked.generation !== generation ||
          tracked.profile.id !== userId
        ) {
          lastAcknowledgedProfile = {
            profile,
            fingerprint: null,
            generation,
            supersededPreferencesVersions: new Set(),
            preferencesOmitted: false,
          };
        } else if (
          tracked.supersededPreferencesVersions.has(profile.preferences_version ?? null) ||
          profile.updated_at < tracked.profile.updated_at ||
          (profile.updated_at === tracked.profile.updated_at &&
            tracked.fingerprint !== null &&
            !recordCoversFingerprint(profile, tracked.fingerprint)) ||
          (tracked.preferencesOmitted &&
            profile.preferences_read_contract !== PREFERENCES_READ_CONTRACT)
        ) {
          effectiveProfile = tracked.profile;
          rejectedRecoveryRead = tracked.preferencesOmitted;
        } else {
          lastAcknowledgedProfile = {
            profile,
            fingerprint: retainedFingerprint(profile, tracked.fingerprint),
            generation,
            supersededPreferencesVersions: tracked.supersededPreferencesVersions,
            preferencesOmitted: false,
          };
        }

        // Do not turn a rejected recovery read back into fresh cache data; the
        // next retry must hit the network rather than accepting its own echo.
        if (!rejectedRecoveryRead) {
          queryClient.setQueryData(queryKey, effectiveProfile);
        }

        setUser(userFromProfile(effectiveProfile));
        if (rejectedRecoveryRead) {
          setError(PREFERENCES_RELOAD_REQUIRED_MESSAGE);
        }
      }
    } catch (err) {
      console.error('Error loading user profile:', err);
      if (sessionGeneration.value === generation) {
        const incomplete =
          lastAcknowledgedProfile?.preferencesOmitted === true &&
          lastAcknowledgedProfile.generation === generation &&
          lastAcknowledgedProfile.profile.id === userId;
        setError(incomplete ? PREFERENCES_RELOAD_REQUIRED_MESSAGE : 'Failed to load user profile');
      }
    } finally {
      if (sessionGeneration.value === generation) {
        isLoading.value = false;
      }
    }
  };

  /**
   * Start Google sign-in through Cognito Hosted UI.
   */
  const signInWithGoogle = async (redirectTo: unknown = '/') => {
    setLoading(true);
    setError(null);

    try {
      savePendingAuthRedirect(redirectTo);
      await authService.signInWithGoogle();
      return true;
    } catch (err) {
      clearPendingAuthRedirect();
      console.error('Google sign-in error:', err);
      setError(err instanceof Error ? err.message : 'An unexpected error occurred during sign in');
      return false;
    } finally {
      setLoading(false);
    }
  };

  const consumePendingAuthRedirect = (fallbackRedirect: unknown = '/') => {
    const fallback = getSafeAuthRedirect(fallbackRedirect);
    const storage = getSessionStorage();
    if (!storage) return fallback;

    try {
      const storedRedirect = storage.getItem(AUTH_REDIRECT_STORAGE_KEY);
      storage.removeItem(AUTH_REDIRECT_STORAGE_KEY);
      return storedRedirect ? getSafeAuthRedirect(storedRedirect) : fallback;
    } catch {
      return fallback;
    }
  };

  /**
   * Sign out the current user
   */
  const signOut = async () => {
    setLoading(true);
    setError(null);

    try {
      const response = await authService.signOut();

      if (!response.success) {
        setError(response.error || 'Sign out failed');
        return false;
      }

      // Clear all cached queries on sign out
      queryClient.clear();

      clearAuth();
      return true;
    } catch (err) {
      console.error('Sign out error:', err);
      setError('An unexpected error occurred during sign out');
      return false;
    } finally {
      setLoading(false);
    }
  };

  // PUT replaces preferences, so evaluate each updater only after the prior save settles.
  let preferenceMutationQueue: Promise<void> = Promise.resolve();
  let pendingPreferenceMutations = 0;

  const enqueuePreferenceMutation = <T>(task: () => Promise<T>): Promise<T> => {
    pendingPreferenceMutations += 1;
    const runTask = () =>
      task().finally(() => {
        pendingPreferenceMutations -= 1;
      });
    const run =
      pendingPreferenceMutations === 1 ? runTask() : preferenceMutationQueue.then(runTask);
    preferenceMutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  /**
   * Update user profile
   */
  const updateProfile = async (profileData: ProfilePatch) => {
    const initiator = user.value;
    if (!initiator) {
      setError('No user logged in');
      return false;
    }
    const userId = initiator.id;
    const generation = sessionGeneration.value;

    return enqueuePreferenceMutation(async () => {
      let current = user.value;
      if (!current || current.id !== userId || sessionGeneration.value !== generation) {
        return false;
      }

      const trackedAcknowledgment = lastAcknowledgedProfile;
      if (
        profileData.preferences !== undefined &&
        trackedAcknowledgment?.preferencesOmitted === true &&
        trackedAcknowledgment.generation === generation &&
        trackedAcknowledgment.profile.id === userId
      ) {
        setError(PREFERENCES_RELOAD_REQUIRED_MESSAGE);
        return false;
      }

      setLoading(true);
      setError(null);

      try {
        const { preferences: preferencesPatch, ...profileFields } = profileData;
        let resolvedProfileData: ProfileData = profileFields;
        let mergedProfileData: ProfileData = profileFields;
        let lastReplacesLlm = false;
        let response;
        for (let attempt = 0; attempt < 2; attempt++) {
          const resolvedPreferences: Record<string, unknown> | undefined =
            typeof preferencesPatch === 'function'
              ? { ...preferencesPatch(current.preferences) }
              : preferencesPatch;
          resolvedProfileData =
            resolvedPreferences === undefined
              ? profileFields
              : { ...profileFields, preferences: resolvedPreferences };
          const snapshotComplete = current.preferences_read_contract === PREFERENCES_READ_CONTRACT;
          const replacesLlm =
            resolvedPreferences !== undefined && Object.hasOwn(resolvedPreferences, 'llm');
          lastReplacesLlm = replacesLlm;
          if (replacesLlm && !snapshotComplete) {
            // Never send an LLM replacement derived from a possibly incomplete
            // read, including a 409 replay after an unsafe refetch.
            setError(LLM_RELOAD_REQUIRED_MESSAGE);
            return false;
          }
          const mergedPreferences: Record<string, unknown> | undefined =
            resolvedPreferences === undefined
              ? undefined
              : { ...current.preferences, ...resolvedPreferences };
          if (mergedPreferences && !replacesLlm) {
            // An unrelated save must never ship the stored llm view — even a
            // complete one, which is a sanitized copy whose fallback defaults
            // would overwrite the raw stored subtree. Omitting it makes the
            // API keep the raw stored subtree.
            delete mergedPreferences.llm;
          }
          mergedProfileData =
            mergedPreferences === undefined
              ? resolvedProfileData
              : {
                  ...resolvedProfileData,
                  preferences: mergedPreferences,
                  expected_preferences_version: current.preferences_version ?? null,
                  ...(snapshotComplete && Object.hasOwn(mergedPreferences, 'llm')
                    ? { llm_write_contract: PREFERENCES_READ_CONTRACT }
                    : {}),
                };
          response = await authService.updateUserProfile(userId, mergedProfileData);
          if (response.status !== 409 || attempt !== 0 || resolvedPreferences === undefined) break;

          const fresh = await authService.getUserProfile(userId);
          if (!fresh || sessionGeneration.value !== generation || user.value?.id !== userId) {
            return false;
          }
          lastAcknowledgedProfile = {
            profile: fresh,
            fingerprint: null,
            generation,
            supersededPreferencesVersions: new Set(
              lastAcknowledgedProfile?.supersededPreferencesVersions ?? [],
            ),
            preferencesOmitted: false,
          };
          queryClient.setQueryData(authKeys.profile(userId), fresh);
          current = userFromProfile(fresh);
          setUser(current);
        }

        if (!response?.success) {
          if (sessionGeneration.value === generation && user.value?.id === userId) {
            console.warn('Profile save failed', { status: response?.status ?? 'network' });
            setError(
              response?.status === 409
                ? 'Settings changed elsewhere. Please try saving again.'
                : response?.status === 400
                  ? 'Some settings are invalid. Check your entries and try again.'
                  : response?.status === 428
                    ? lastReplacesLlm
                      ? LLM_RELOAD_REQUIRED_MESSAGE
                      : PREFERENCES_RELOAD_REQUIRED_MESSAGE
                    : response?.status === 401 || response?.status === 403
                      ? 'Your session cannot save settings. Please sign in again.'
                      : response?.status
                        ? `Save failed (HTTP ${response.status}). Please try again.`
                        : response?.error || 'Profile update failed',
            );
          }
          return false;
        }

        try {
          if (sessionGeneration.value === generation && user.value?.id === userId) {
            // Unrelated preference saves delete llm from mergedProfileData before
            // sending; restore current.preferences.llm in the fallback profile so
            // a missing response.profile plus failed refresh cannot leave a
            // marked profile without its non-secret llm preferences.
            const fallbackProfileData: ProfileData =
              mergedProfileData.preferences &&
              !Object.hasOwn(mergedProfileData.preferences, 'llm') &&
              current.preferences?.llm !== undefined
                ? {
                    ...mergedProfileData,
                    preferences: {
                      ...mergedProfileData.preferences,
                      llm: current.preferences.llm,
                    },
                  }
                : mergedProfileData;
            const acknowledgedBase: Profile =
              response.profile ?? applyProfileData(profileFromUser(current), fallbackProfileData);
            const acknowledged: Profile = response.preferencesOmitted
              ? {
                  ...acknowledgedBase,
                  preferences: current.preferences,
                  preferences_read_contract: null,
                }
              : acknowledgedBase;
            registerAcknowledgedProfile(
              acknowledged,
              resolvedProfileData,
              profileFromUser(current),
              generation,
              response.preferencesOmitted === true,
            );
            queryClient.invalidateQueries({ queryKey: authKeys.profile(userId) });
            await loadUserProfile(userId);
          }
        } catch (err) {
          console.error('Profile was saved but local refresh failed:', err);
          if (sessionGeneration.value === generation && user.value?.id === userId) {
            setError(
              'Settings were saved, but the profile could not be refreshed. Reload the page.',
            );
          }
        }
        return sessionGeneration.value === generation && user.value?.id === userId;
      } catch (err) {
        console.error('Profile update error:', err);
        if (sessionGeneration.value === generation && user.value?.id === userId) {
          setError('An unexpected error occurred during profile update');
        }
        return false;
      } finally {
        if (sessionGeneration.value === generation && user.value?.id === userId) {
          setLoading(false);
        }
      }
    });
  };

  /**
   * Update user experience and level
   */
  const updateExperience = async (experienceGained: number) => {
    const initiator = user.value;
    if (!initiator) return false;
    const generation = sessionGeneration.value;

    const newExperience = initiator.total_experience + experienceGained;
    const newLevel = Math.floor(newExperience / 1000) + 1; // Simple level calculation

    try {
      const success = await updateProfile({
        preferences: {
          last_experience_gain: experienceGained,
        },
      });

      const stillCurrent =
        user.value?.id === initiator.id && sessionGeneration.value === generation;
      if (success && stillCurrent && user.value) {
        // Update local state immediately for better UX
        user.value.total_experience = newExperience;
        user.value.current_level = newLevel;
      }

      return success && stillCurrent;
    } catch (err) {
      console.error('Experience update error:', err);
      return false;
    }
  };

  /**
   * Update learning streak
   */
  const updateStreak = async (increment: boolean = true) => {
    const initiator = user.value;
    if (!initiator) return false;
    const generation = sessionGeneration.value;

    const newStreak = increment ? initiator.learning_streak + 1 : 0;

    try {
      const success = await updateProfile({
        preferences: {
          last_activity_date: new Date().toISOString().split('T')[0],
        },
      });

      const stillCurrent =
        user.value?.id === initiator.id && sessionGeneration.value === generation;
      if (success && stillCurrent && user.value) {
        user.value.learning_streak = newStreak;
      }

      return success && stillCurrent;
    } catch (err) {
      console.error('Streak update error:', err);
      return false;
    }
  };

  /**
   * Update user preferences
   */
  const updatePreferences = async (preferences: Partial<UserPreferences> | PreferencesUpdater) => {
    const initiator = user.value;
    if (!initiator) return false;
    const generation = sessionGeneration.value;

    try {
      const success = await updateProfile({
        preferences: typeof preferences === 'function' ? preferences : { ...preferences },
      });

      const stillCurrent =
        user.value?.id === initiator.id && sessionGeneration.value === generation;

      return success && stillCurrent;
    } catch (err) {
      console.error('Preferences update error:', err);
      return false;
    }
  };

  return {
    // State
    user,
    session,
    isLoading,
    error,
    isInitialized,
    sessionGeneration,
    // Getters
    isAuthenticated,
    userLevel,
    userExperience,
    userStreak,
    userName,
    hasCompleteLlmSnapshot,
    // Actions
    setUser,
    setSession,
    setLoading,
    setError,
    setInitialized,
    clearAuth,
    initialize,
    loadUserProfile,
    signInWithGoogle,
    consumePendingAuthRedirect,
    getSafeAuthRedirect,
    signOut,
    updateProfile,
    updateExperience,
    updateStreak,
    updatePreferences,
  };
});
