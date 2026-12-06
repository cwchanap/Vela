import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import {
  authService,
  type AppSession,
  type AuthResponse,
  type ProfileData,
} from '../services/authService';
import type { UserPreferences, Profile } from '../types/shared';
import { queryClient, QUERY_STALE_TIME } from '../boot/query';
import { authKeys, llmKeys, PREFERENCES_READ_CONTRACT, ttsKeys } from '@vela/common';
import {
  LLM_RELOAD_REQUIRED_MESSAGE,
  freezePreferenceIntent,
  isFrozenLeafSatisfied,
  planRetry,
  type FrozenLeaf,
} from '../utils/preferenceIntent';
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
  /** Server-owned snapshot counter carried through from the API profile. */
  profile_revision: number;
  /** Client-internal rollback marker carried through from the API profile. */
  profile_revision_unavailable?: boolean | undefined;
  preferences_read_contract?: string | null;
  last_activity?: string | undefined;
  created_at: string;
  updated_at: string;
}

const AUTH_REDIRECT_STORAGE_KEY = 'vela.auth.redirectTo';
const PREFERENCES_RELOAD_REQUIRED_MESSAGE = 'Reload the page before saving preferences.';
const PREFERENCES_CONFLICT_MESSAGE =
  'Settings changed elsewhere. Reload to see the remote settings, or save again to overwrite them.';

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

/**
 * The one acceptance rule for server profile snapshots. A higher server
 * revision wins as a WHOLE snapshot; a lower revision is stale; an equal
 * revision is the same visible row, so a complete marked projection may
 * complete an incomplete tracked snapshot, but a late equal/lower incomplete
 * response can never degrade a complete accepted snapshot.
 */
export const compareProfileRevisions = (
  incoming: Profile,
  tracked: Profile | null,
): 'accept' | 'ignore' => {
  if (tracked === null || tracked.id !== incoming.id) return 'accept';
  const incomingComplete = incoming.preferences_read_contract === PREFERENCES_READ_CONTRACT;
  const trackedComplete = tracked.preferences_read_contract === PREFERENCES_READ_CONTRACT;
  // Rolled-back revisionless responses cannot be ordered. While either side is
  // legacy, latest response wins; the first numbered response re-enables
  // ordering. One exception: an unmarked/incomplete legacy response must not
  // overwrite a numbered snapshot's watermark.
  if (incoming.profile_revision_unavailable === true) {
    if (tracked.profile_revision_unavailable !== true && !incomingComplete) {
      return 'ignore';
    }
    return 'accept';
  }
  if (tracked.profile_revision_unavailable === true) return 'accept';
  if (incoming.profile_revision > tracked.profile_revision) return 'accept';
  if (incoming.profile_revision < tracked.profile_revision) return 'ignore';
  return incomingComplete && !trackedComplete ? 'accept' : 'ignore';
};

const pathsOverlap = (a: readonly string[], b: readonly string[]): boolean => {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
};

type PreferencesUpdater = (_current: UserPreferences) => Partial<UserPreferences>;

type PreferencesPatch = Record<string, unknown> | PreferencesUpdater;

type ProfilePatch = Omit<ProfileData, 'preferences'> & {
  preferences?: PreferencesPatch | undefined;
};

interface PreferenceWriteOptions {
  unchangedScalarKeysAreIntent?: boolean;
  captureError?: (_errorMessage: string | null) => void;
}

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
    generation: number;
    /** True while local preferences are a display-only snapshot from an incomplete PUT projection. */
    preferencesOmitted: boolean;
  } | null = null;

  // Preference leaves applied only by an unacknowledged no-profile fallback.
  // They are display state, not server evidence, until an authoritative read
  // or acknowledgment replaces them.
  let displayOnlyPreferenceWrites: {
    generation: number;
    userId: string;
    leaves: FrozenLeaf[];
  } | null = null;

  const clearDisplayOnlyPreferenceWrites = () => {
    displayOnlyPreferenceWrites = null;
  };

  const recordDisplayOnlyPreferenceWrites = (
    generation: number,
    userId: string,
    leaves: readonly FrozenLeaf[],
  ) => {
    if (leaves.length === 0) return;
    const existing =
      displayOnlyPreferenceWrites?.generation === generation &&
      displayOnlyPreferenceWrites.userId === userId
        ? displayOnlyPreferenceWrites.leaves
        : [];
    const byPath = new Map(existing.map((leaf) => [JSON.stringify(leaf.path), leaf]));
    for (const leaf of leaves) byPath.set(JSON.stringify(leaf.path), leaf);
    displayOnlyPreferenceWrites = { generation, userId, leaves: [...byPath.values()] };
  };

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
      clearDisplayOnlyPreferenceWrites();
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
    clearDisplayOnlyPreferenceWrites();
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
    profile_revision: profile.profile_revision,
    profile_revision_unavailable: profile.profile_revision_unavailable,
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
    profile_revision: source.profile_revision,
    profile_revision_unavailable: source.profile_revision_unavailable,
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

  // The service serializes before its first await; this captures those wire
  // values so a later caller mutation cannot rewrite the display fallback.
  const cloneWireProfileData = (data: ProfileData): ProfileData =>
    JSON.parse(JSON.stringify(data)) as ProfileData;

  /**
   * Run a save acknowledgment (or any server snapshot) through the revision
   * rule. An ignored late equal/lower acknowledgment leaves the tracked
   * snapshot and the displayed user untouched.
   *
   * The omitted-preferences lock is sticky across acknowledgments: a PUT ack
   * never releases it — while it is pending the stored profile keeps the
   * display fallback preferences with a null read-contract marker, so only a
   * qualifying network GET (see acceptNetworkRead) can restore a complete
   * snapshot and clear the lock.
   */
  const registerAcknowledgedProfile = (
    acknowledged: Profile,
    generation: number,
    preferencesOmitted = false,
  ) => {
    const tracked = lastAcknowledgedProfile;
    const applies =
      tracked !== null &&
      tracked.generation === generation &&
      tracked.profile.id === acknowledged.id;
    if (compareProfileRevisions(acknowledged, applies ? tracked.profile : null) === 'ignore') {
      return;
    }
    const locked = applies && tracked !== null && tracked.preferencesOmitted === true;
    if (locked && acknowledged.profile_revision_unavailable === true) return;
    const stored = locked
      ? {
          ...acknowledged,
          preferences: tracked.profile.preferences,
          preferences_read_contract: null,
        }
      : acknowledged;
    lastAcknowledgedProfile = {
      profile: stored,
      generation,
      preferencesOmitted: locked || preferencesOmitted,
    };
    if (!locked && !preferencesOmitted) clearDisplayOnlyPreferenceWrites();
    setUser(userFromProfile(stored));
  };

  /**
   * Install a snapshot that was read over the network (initial load,
   * post-save refresh or conflict refetch). Returns the stored snapshot, or
   * null when the revision rule ignored the read. While the
   * omitted-preferences lock is pending, an accepted but unmarked read keeps
   * the display fallback preferences with a null marker and holds the lock;
   * only a marked read accepted at revision >= the pending one releases it.
   */
  const acceptNetworkRead = (
    profile: Profile,
    generation: number,
    userId: string,
  ): Profile | null => {
    const tracked = lastAcknowledgedProfile;
    const trackedApplies =
      tracked !== null && tracked.generation === generation && tracked.profile.id === userId;
    if (compareProfileRevisions(profile, trackedApplies ? tracked.profile : null) === 'ignore') {
      return null;
    }
    const locked = trackedApplies && tracked !== null && tracked.preferencesOmitted === true;
    // While recovery is pending, an unordered rollback projection cannot prove ordering.
    if (locked && profile.profile_revision_unavailable === true) return null;
    const marked = profile.preferences_read_contract === PREFERENCES_READ_CONTRACT;
    const stillLocked = locked && !marked;
    const stored = stillLocked
      ? {
          ...profile,
          preferences: tracked.profile.preferences,
          preferences_read_contract: null,
        }
      : profile;
    lastAcknowledgedProfile = { profile: stored, generation, preferencesOmitted: stillLocked };
    if (!stillLocked) {
      clearDisplayOnlyPreferenceWrites();
      // R15: a read that leaves the omitted lock pending carries only the
      // display fallback — it must never enter the query cache. Reads that
      // accept or release the lock install authoritative snapshots.
      queryClient.setQueryData(authKeys.profile(userId), stored);
    }
    setUser(userFromProfile(stored));
    if (stillLocked) {
      setError(PREFERENCES_RELOAD_REQUIRED_MESSAGE);
    }
    return stored;
  };

  /**
   * R21: a fresh cache read passes through the same revision rule before it
   * is installed — as the baseline when nothing is tracked, on a higher
   * revision, or on an equal revision only when it completes an incomplete
   * tracked snapshot. A cache entry can never release the omitted-preferences
   * lock and is never written back to the cache. (While the lock is pending
   * the cache is bypassed entirely — see isFresh in loadUserProfile — and if
   * a pending lock is ever seen here anyway, nothing is installed.)
   */
  const acceptCachedRead = (
    cached: Profile,
    generation: number,
    userId: string,
  ): Profile | null => {
    const tracked = lastAcknowledgedProfile;
    const trackedApplies =
      tracked !== null && tracked.generation === generation && tracked.profile.id === userId;
    if (compareProfileRevisions(cached, trackedApplies ? tracked.profile : null) === 'ignore') {
      return null;
    }
    if (trackedApplies && tracked !== null && tracked.preferencesOmitted === true) {
      return null;
    }
    lastAcknowledgedProfile = { profile: cached, generation, preferencesOmitted: false };
    clearDisplayOnlyPreferenceWrites();
    setUser(userFromProfile(cached));
    return cached;
  };

  /**
   * Whether the omitted-preferences write lock is pending for this session
   * generation and user RIGHT NOW. Recovery-sensitive decisions (cache
   * bypass, error re-assertion, cache writes) consult this at the moment
   * they act — R15: never from a value captured before an await.
   */
  const isOmittedLockPending = (gen: number, userId: string) =>
    lastAcknowledgedProfile?.preferencesOmitted === true &&
    lastAcknowledgedProfile.generation === gen &&
    lastAcknowledgedProfile.profile.id === userId;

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
      const recoveryPending = isOmittedLockPending(generation, userId);
      const isFresh = !recoveryPending && !isInvalidated && !isStale && queryState?.data;
      const cachedProfile = isFresh ? queryClient.getQueryData<Profile>(queryKey) : null;

      const profile = cachedProfile || (await authService.getUserProfile(userId));
      if (!profile) throw new Error('Profile unavailable');

      if (session.value?.user?.id === userId && sessionGeneration.value === generation) {
        const tracked = lastAcknowledgedProfile;
        const trackedApplies =
          tracked !== null && tracked.generation === generation && tracked.profile.id === userId;
        if (cachedProfile) {
          // R21: a fresh cache hit is judged by the same revision rule as a
          // network read before it is installed. It never releases the
          // omitted lock and never writes back to the cache; an ignored
          // cached read (equal/lower, or equal-incomplete) leaves the
          // tracked snapshot and the displayed user untouched.
          acceptCachedRead(cachedProfile, generation, userId);
        } else if (acceptNetworkRead(profile, generation, userId) !== null) {
          // Accepted network read (the lock rules live in acceptNetworkRead).
        } else if (isOmittedLockPending(generation, userId)) {
          // A late equal/lower read cannot satisfy recovery; the displayed
          // snapshot stands and the next retry must hit the network again.
          // R15: judged by the lock state at completion, never by the
          // pre-await capture — while this GET is in flight an omitted
          // acknowledgment can set the lock, or another marked GET can clear
          // it. When it is already cleared this is a plain equal confirmation
          // and the branch below re-caches the tracked snapshot.
          setError(PREFERENCES_RELOAD_REQUIRED_MESSAGE);
        } else if (
          trackedApplies &&
          displayOnlyPreferenceWrites === null &&
          profile.profile_revision_unavailable !== true &&
          tracked.profile.profile_revision_unavailable !== true &&
          profile.profile_revision === tracked.profile.profile_revision
        ) {
          // An equal-revision network confirmation re-caches the tracked
          // snapshot (server-sourced and authoritative) so a post-save
          // invalidation does not force every later read back onto the
          // network. Unacknowledged display-only writes instead keep the cache
          // invalidated so a later read can heal them. Local display state stands.
          queryClient.setQueryData(queryKey, tracked.profile);
        }
      }
    } catch (err) {
      console.error('Error loading user profile:', err);
      if (sessionGeneration.value === generation) {
        const incomplete = isOmittedLockPending(generation, userId);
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
  const updateProfile = async (
    profileData: ProfilePatch,
    preferenceWriteOptions: PreferenceWriteOptions = {},
  ) => {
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
        preferenceWriteOptions.captureError?.(null);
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
        preferenceWriteOptions.captureError?.(error.value);
        return false;
      }

      setLoading(true);
      setError(null);

      try {
        const { preferences: preferencesPatch, ...profileFields } = profileData;
        // The patch is evaluated exactly once, against this first snapshot;
        // a 409 replay applies the frozen intent and never re-runs it.
        const resolvedPreferences: Record<string, unknown> | undefined =
          typeof preferencesPatch === 'function'
            ? { ...preferencesPatch(current.preferences) }
            : preferencesPatch;
        const snapshotComplete = current.preferences_read_contract === PREFERENCES_READ_CONTRACT;
        const replacesLlm =
          resolvedPreferences !== undefined && Object.hasOwn(resolvedPreferences, 'llm');
        if (replacesLlm && !snapshotComplete) {
          // Never send an LLM replacement derived from a possibly incomplete
          // read, including a 409 replay after an unsafe refetch.
          setError(LLM_RELOAD_REQUIRED_MESSAGE);
          return false;
        }
        // Freeze the intent once, against this pre-write snapshot. Leaves
        // hold deep-cloned originals/desireds, so later mutations of the
        // caller's patch objects cannot change what a replay would write.
        const frozenLeaves: FrozenLeaf[] =
          resolvedPreferences === undefined
            ? []
            : freezePreferenceIntent(
                resolvedPreferences,
                current.preferences as unknown as Record<string, unknown>,
                {
                  unchangedScalarKeysAreIntent:
                    preferenceWriteOptions.unchangedScalarKeysAreIntent === true,
                },
              );
        const frozenPaths = new Set(frozenLeaves.map((leaf) => JSON.stringify(leaf.path)));
        let displayFallbackLeaves = frozenLeaves;
        const displayOnlyState =
          displayOnlyPreferenceWrites?.generation === generation &&
          displayOnlyPreferenceWrites.userId === userId
            ? displayOnlyPreferenceWrites
            : null;
        // A no-profile fallback can already show the submitted value. Freezing
        // then yields no leaf, but that value is still unacknowledged. Track
        // exact resubmissions so a 409 refetch must reconcile them instead of
        // reporting a false no-op success. Unchanged sibling values carried by
        // a composite/full-form patch are not intent when this save edits
        // disjoint leaves.
        const displayOnlyResubmissions: FrozenLeaf[] =
          resolvedPreferences === undefined || displayOnlyState === null
            ? []
            : displayOnlyState.leaves.filter((leaf) => {
                if (
                  leaf.path.length === 0 ||
                  !Object.hasOwn(resolvedPreferences, leaf.path[0] as string) ||
                  frozenPaths.has(JSON.stringify(leaf.path)) ||
                  !isFrozenLeafSatisfied(leaf, resolvedPreferences)
                ) {
                  return false;
                }
                return (
                  frozenLeaves.length === 0 ||
                  frozenLeaves.some((frozenLeaf) => pathsOverlap(frozenLeaf.path, leaf.path))
                );
              });
        // Scalars a retry may resend: only fields that actually changed
        // against this pre-write snapshot, never CAS metadata.
        const originalScalars = {
          username: current.username,
          avatar_url: current.avatar_url,
          native_language: current.native_language,
        };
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
        let payload: ProfileData =
          mergedPreferences === undefined
            ? profileFields
            : {
                ...profileFields,
                preferences: mergedPreferences,
                expected_preferences_version: current.preferences_version ?? null,
                ...(snapshotComplete && Object.hasOwn(mergedPreferences, 'llm')
                  ? { llm_write_contract: PREFERENCES_READ_CONTRACT }
                  : {}),
              };
        let lastPayloadHadLlm =
          payload.preferences !== undefined && Object.hasOwn(payload.preferences, 'llm');
        let preWriteTracked: typeof lastAcknowledgedProfile = lastAcknowledgedProfile;
        let fallbackSentPayload: ProfileData = cloneWireProfileData(payload);
        let currentForAck = current;
        let conflictRefetchSatisfiedIntent = false;
        let response: AuthResponse = await authService.updateUserProfile(userId, payload);

        if (response.status === 409 && resolvedPreferences !== undefined) {
          let fresh: Profile | null = null;
          let freshErrorStatus: number | undefined;
          try {
            fresh = await authService.getUserProfile(userId);
          } catch (refetchError) {
            freshErrorStatus =
              typeof (refetchError as { status?: unknown }).status === 'number'
                ? (refetchError as { status: number }).status
                : undefined;
            // R14: a rejected conflict refetch is handled like an empty one
            // below; the session checks decide whether it may surface.
          }
          if (sessionGeneration.value !== generation || user.value?.id !== userId) {
            return false;
          }
          if (!fresh) {
            // R14: a null or rejected conflict refetch while the session is
            // still active must explain the dropped save instead of failing
            // silently.
            setError(
              freshErrorStatus === 401 || freshErrorStatus === 403
                ? 'Your session cannot save settings. Please sign in again.'
                : 'Settings changed elsewhere. Please try saving again.',
            );
            return false;
          }
          const installed = acceptNetworkRead(fresh, generation, userId);
          if (installed !== null) {
            const tracked = lastAcknowledgedProfile;
            const stillRecovering =
              tracked !== null &&
              tracked.generation === generation &&
              tracked.profile.id === userId &&
              tracked.preferencesOmitted === true;
            if (stillRecovering) {
              // R14: the accepted read kept the omitted lock, so the stored
              // preferences are a display fallback and must never seed a
              // write — refuse the replay even for a non-LLM patch.
              setError(PREFERENCES_RELOAD_REQUIRED_MESSAGE);
              return false;
            }
            current = userFromProfile(installed);
          } else {
            // The refetch confirms no snapshot newer than the tracked one, so
            // "ignore" means no snapshot replacement, not staleness. An equal
            // confirmation re-caches the tracked snapshot when unlocked
            // (R13) — never while the lock is pending (R15). Replay from a
            // complete unlocked tracked snapshot — it is at least as current
            // as the server's consistent read — otherwise surface the
            // conflict instead of silently dropping the save.
            const tracked = lastAcknowledgedProfile;
            const trackedApplies =
              tracked !== null &&
              tracked.generation === generation &&
              tracked.profile.id === userId;
            const trackedLocked = trackedApplies && tracked.preferencesOmitted === true;
            if (
              trackedApplies &&
              !trackedLocked &&
              fresh.profile_revision_unavailable !== true &&
              tracked.profile.profile_revision_unavailable !== true &&
              fresh.profile_revision === tracked.profile.profile_revision
            ) {
              queryClient.setQueryData(authKeys.profile(userId), tracked.profile);
            }
            const trackedUsable = trackedApplies && !trackedLocked;
            if (trackedUsable) {
              // An unmarked but unlocked snapshot is still a safe non-LLM
              // baseline; planRetry refuses LLM intent on it.
              current = userFromProfile(tracked.profile);
            } else {
              setError(
                trackedLocked
                  ? PREFERENCES_RELOAD_REQUIRED_MESSAGE
                  : 'Settings changed elsewhere. Please try saving again.',
              );
              return false;
            }
          }

          // Spec §3: replay from the frozen intent against the fresh baseline.
          const baseline = current;
          const baselinePreferences = (baseline.preferences ?? {}) as unknown as Record<
            string,
            unknown
          >;
          const baselineMarked = baseline.preferences_read_contract === PREFERENCES_READ_CONTRACT;
          if (!baselineMarked && displayOnlyResubmissions.some((leaf) => leaf.path[0] === 'llm')) {
            // An unmarked read can make llm intent look satisfied through the
            // effective default without proving the server's raw llm state.
            setError(LLM_RELOAD_REQUIRED_MESSAGE);
            return false;
          }
          if (
            displayOnlyResubmissions.some(
              (leaf) => !isFrozenLeafSatisfied(leaf, baselinePreferences),
            )
          ) {
            // The fresh row does not carry a value the user explicitly
            // resubmitted from display-only state. Refuse the hidden no-op;
            // the next intentional save can overwrite the now-visible value.
            setError(PREFERENCES_CONFLICT_MESSAGE);
            return false;
          }
          displayFallbackLeaves = frozenLeaves.filter(
            (leaf) => !isFrozenLeafSatisfied(leaf, baselinePreferences),
          );
          const plan = planRetry({
            leaves: frozenLeaves,
            submittedScalars: profileFields,
            originalScalars,
            freshScalars: {
              username: baseline.username,
              avatar_url: baseline.avatar_url,
              native_language: baseline.native_language,
            },
            freshPreferences: baselinePreferences,
            freshPreferencesVersion: baseline.preferences_version ?? null,
            freshMarked: baselineMarked,
          });
          if (plan.kind === 'refuse') {
            // The fresh snapshot stays displayed; form drafts are untouched.
            setError(plan.message);
            return false;
          }
          currentForAck = baseline;
          if (plan.kind === 'put') {
            payload =
              plan.preferences !== undefined
                ? {
                    ...plan.scalars,
                    preferences: plan.preferences,
                    expected_preferences_version: plan.expectedPreferencesVersion ?? null,
                    ...(plan.llmWriteContract
                      ? { llm_write_contract: PREFERENCES_READ_CONTRACT }
                      : {}),
                  }
                : { ...plan.scalars };
            lastPayloadHadLlm =
              plan.preferences !== undefined && Object.hasOwn(plan.preferences, 'llm');
            preWriteTracked = lastAcknowledgedProfile;
            fallbackSentPayload = cloneWireProfileData(payload);
            response = await authService.updateUserProfile(userId, payload);
          } else {
            // Nothing remains to write: the fresh snapshot already reflects
            // the intent. Acknowledge it and skip the second PUT.
            response = { success: true, profile: profileFromUser(baseline) };
            conflictRefetchSatisfiedIntent = true;
          }
        }

        if (!response.success) {
          if (sessionGeneration.value === generation && user.value?.id === userId) {
            console.warn('Profile save failed', { status: response?.status ?? 'network' });
            setError(
              response?.status === 409
                ? 'Settings changed elsewhere. Please try saving again.'
                : response?.status === 400
                  ? 'Some settings are invalid. Check your entries and try again.'
                  : response?.status === 428
                    ? lastPayloadHadLlm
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
            // Unrelated preference saves delete llm from the sent payload before
            // sending; restore the acknowledged snapshot's llm in the fallback
            // profile so a missing response.profile plus failed refresh cannot
            // leave a marked profile without its non-secret llm preferences.
            const fallbackProfileData: ProfileData =
              fallbackSentPayload.preferences &&
              !Object.hasOwn(fallbackSentPayload.preferences, 'llm') &&
              currentForAck.preferences?.llm !== undefined
                ? {
                    ...fallbackSentPayload,
                    preferences: {
                      ...fallbackSentPayload.preferences,
                      llm: currentForAck.preferences.llm,
                    },
                  }
                : fallbackSentPayload;
            if (response.profile != null) {
              // Returned valid-revision profile (possibly without preferences):
              // the revision rule decides against the tracked snapshot.
              const acknowledged: Profile = response.preferencesOmitted
                ? {
                    ...response.profile,
                    preferences: currentForAck.preferences,
                    preferences_read_contract: null,
                  }
                : response.profile;
              registerAcknowledgedProfile(
                acknowledged,
                generation,
                response.preferencesOmitted === true,
              );
            } else {
              // No profile at all: the save committed but the projection is
              // unusable. The optimistic fallback is display-only — never
              // advance the watermark, set the omitted lock, or cache it; the
              // previous revision and UUID stand so the next preference write
              // conflicts and refetches before replaying.
              if (lastAcknowledgedProfile === preWriteTracked) {
                setUser(
                  userFromProfile(
                    applyProfileData(profileFromUser(currentForAck), fallbackProfileData),
                  ),
                );
                recordDisplayOnlyPreferenceWrites(generation, userId, displayFallbackLeaves);
              }
            }
            if (!conflictRefetchSatisfiedIntent) {
              queryClient.invalidateQueries({ queryKey: authKeys.profile(userId) });
              await loadUserProfile(userId);
            }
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
        preferenceWriteOptions.captureError?.(error.value);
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
  const updatePreferences = async (
    preferences: Partial<UserPreferences> | PreferencesUpdater,
    preferenceWriteOptions: PreferenceWriteOptions = {},
  ) => {
    const initiator = user.value;
    if (!initiator) return false;
    const generation = sessionGeneration.value;

    try {
      const success = await updateProfile(
        {
          preferences: typeof preferences === 'function' ? preferences : { ...preferences },
        },
        preferenceWriteOptions,
      );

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
