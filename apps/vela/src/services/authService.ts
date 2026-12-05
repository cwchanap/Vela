// AWS Cognito authentication using Amplify
// Side-effect import: registers the OAuth redirect listener so that
// the authorization code exchange completes when the browser returns
// from the Cognito Hosted UI to /auth/callback.
import 'aws-amplify/auth/enable-oauth-listener';
import { Amplify } from 'aws-amplify';
import { signInWithRedirect, signOut, getCurrentUser, fetchAuthSession } from 'aws-amplify/auth';
import { Hub } from 'aws-amplify/utils';
import type { Profile, ProfileInsert } from '../types/shared';
import { config } from '../config';
import { httpJsonAuth } from '@/utils/httpClient';

// Configure Amplify with Cognito
const configureAmplify = () => {
  const { userPoolId, userPoolClientId, region, oauth } = config.cognito;
  if (!userPoolId || !userPoolClientId || !region || !oauth.domain) {
    console.warn('⚠️ Missing Cognito configuration. Authentication will be disabled.');
    return false;
  }

  Amplify.configure({
    Auth: {
      Cognito: {
        userPoolId,
        userPoolClientId,
        loginWith: {
          oauth: {
            domain: oauth.domain,
            scopes: ['email', 'openid', 'profile'],
            redirectSignIn: oauth.redirectSignIn,
            redirectSignOut: oauth.redirectSignOut,
            responseType: oauth.responseType,
            providers: [...oauth.providers],
          },
        },
      },
    },
  });

  if (config.app?.isDev) {
    console.debug('✅ Amplify configured with Cognito', {
      userPoolId,
      userPoolClientId,
    });
  } else {
    console.log('✅ Amplify configured with Cognito');
  }
  return true;
};

const cognitoEnabled = configureAmplify();

// Per-user memo to avoid redundant profile-creation POSTs.
// Reset to null on sign-out so a different user can trigger a fresh check.
let profileEnsuredForUserId: string | null = null;

// Listen to auth events — both success and failure.
// Failure events (signInWithRedirect_failure, tokenRefresh_failure) fire when
// the OAuth code exchange, token refresh, or hosted-UI redirect goes wrong.
// Without these listeners the user is stranded on /auth/callback with no feedback.
if (cognitoEnabled) {
  Hub.listen('auth', (data) => {
    const { event } = data.payload;
    if (event === 'signedIn') {
      console.log('✅ User signed in to Cognito');
    } else if (event === 'signedOut') {
      profileEnsuredForUserId = null;
      console.log('✅ User signed out from Cognito');
    } else if (event === 'tokenRefresh') {
      console.log('✅ Cognito token refreshed successfully');
    } else if (event === 'signInWithRedirect_failure') {
      console.error('❌ OAuth sign-in redirect failed:', data.payload.data);
    } else if (event === 'tokenRefresh_failure') {
      console.error('❌ Token refresh failed:', data.payload.data);
    }
  });
}

export interface AuthResponse {
  success: boolean;
  error?: string;
  status?: number;
  user?: { id: string; email?: string | null } | null;
  session?: AppSession | null;
  profile?: Profile | null;
  /** True when a successful PUT intentionally omitted preferences from its safe projection. */
  preferencesOmitted?: boolean;
}

export interface ProfileData {
  username?: string | undefined;
  avatar_url?: string | undefined;
  native_language?: string | undefined;
  preferences?: Record<string, unknown> | undefined;
  expected_preferences_version?: string | null | undefined;
  // Explicit llm replacement proof from a complete read contract snapshot.
  llm_write_contract?: string | undefined;
}

export interface AppUser {
  id: string;
  email?: string | null;
}

export interface AppSession {
  user: AppUser | null;
  provider?: 'cognito';
}

interface HydratedAuthUser {
  id: string;
  email: string | null;
  username: string | null;
}

interface ProfileApiRecord {
  user_id: string;
  username?: string | null;
  email?: string | null;
  avatar_url?: string | null;
  native_language?: string;
  current_level?: number;
  total_experience?: number;
  learning_streak?: number;
  last_activity?: string | null;
  preferences?: Record<string, unknown>;
  preferences_version?: string | null;
  profile_revision?: number;
  preferences_read_contract?: string | null;
  created_at?: string;
  updated_at?: string;
}

const isNonNegativeSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

// A projection proves it carries preference values only with a plain record:
// null, arrays and non-objects behave like an absent key (marker stripped).
const isPlainPreferencesRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// Fixed diagnostic for a committed save whose returned projection failed
// normalization. Never includes the payload.
const INVALID_SAVE_PROFILE_WARNING = 'Discarding invalid profile returned by a successful save';

// Fixed warning for a GET whose projection carries no usable preferences.
// Never includes the payload (R20).
const VALUELESS_READ_WARNING = 'Profile read carried no usable preferences';

const normalizeProfileRecord = (record: ProfileApiRecord): Profile => {
  // The new API always emits a revision, normalizing absent stored metadata to
  // 0. An omitted response field therefore means a rolled-back old API; accept
  // it as legacy revision 0 and mark it unordered. A present malformed value is
  // still corrupt metadata.
  const revisionless = record.profile_revision === undefined;
  if (!revisionless && !isNonNegativeSafeInteger(record.profile_revision)) {
    throw new Error('Invalid profile revision');
  }
  // A projection that carries no preference values cannot prove a complete
  // read, so its read-contract marker (if any) is stripped before the store
  // ever sees it.
  const carriesPreferences = isPlainPreferencesRecord(record.preferences);
  return {
    id: record.user_id,
    username: record.username ?? null,
    email: record.email ?? null,
    avatar_url: record.avatar_url ?? null,
    native_language: record.native_language ?? 'en',
    current_level: record.current_level ?? 1,
    total_experience: record.total_experience ?? 0,
    learning_streak: record.learning_streak ?? 0,
    last_activity: record.last_activity ?? null,
    preferences: (carriesPreferences
      ? record.preferences
      : {}) as unknown as Profile['preferences'],
    preferences_version: record.preferences_version ?? null,
    profile_revision: revisionless ? 0 : record.profile_revision,
    ...(revisionless ? { profile_revision_unavailable: true } : {}),
    preferences_read_contract: carriesPreferences
      ? (record.preferences_read_contract ?? null)
      : null,
    created_at: record.created_at ?? '',
    updated_at: record.updated_at ?? '',
  };
};

class AuthService {
  /**
   * Start Cognito Hosted UI sign-in with Google.
   */
  signInWithGoogle(): ReturnType<typeof signInWithRedirect> {
    if (!cognitoEnabled) {
      return Promise.reject(
        new Error('Authentication is currently disabled. Please check Cognito configuration.'),
      );
    }

    return signInWithRedirect({ provider: 'Google' });
  }

  /**
   * Sign out the current user
   */
  async signOut(): Promise<AuthResponse> {
    if (!cognitoEnabled) {
      return { success: true }; // Already "signed out" if auth is disabled
    }

    try {
      await signOut();
      profileEnsuredForUserId = null;
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'An unexpected error occurred',
      };
    }
  }

  /**
   * Get the current user session
   */
  async getCurrentSession(): Promise<AppSession | null> {
    if (!cognitoEnabled) {
      return null;
    }

    try {
      const session = await fetchAuthSession();
      if (session.tokens?.accessToken) {
        const user = await this.hydrateCurrentUser();
        const profileEnsured = await this.ensureProfileForCurrentUser(
          user.id,
          user.email,
          user.username,
        );
        if (!profileEnsured) {
          console.warn(
            '⚠️ Profile creation failed — the user session is valid but the profile may not exist.',
          );
        }
        return {
          user: { id: user.id, email: user.email },
          provider: 'cognito',
        };
      }
      return null;
    } catch (error) {
      console.error('Error getting session:', error);
      return null;
    }
  }

  /**
   * Get the current user
   */
  async getCurrentUser(): Promise<{ id: string; email?: string | null } | null> {
    if (!cognitoEnabled) {
      return null;
    }

    try {
      const user = await this.hydrateCurrentUser();
      return { id: user.id, email: user.email };
    } catch (error) {
      console.error('Error getting user:', error);
      return null;
    }
  }

  /**
   * Check whether the current browser has a valid Cognito session.
   * Read-only — does not trigger profile creation or user attribute fetches.
   */
  async isAuthenticated(): Promise<boolean> {
    if (!cognitoEnabled) {
      return false;
    }

    try {
      const session = await fetchAuthSession();
      return session.tokens?.accessToken !== undefined;
    } catch {
      return false;
    }
  }

  /**
   * Create user profile via API.
   * Returns true when the request succeeded (or profile already existed),
   * false when the creation attempt failed and should be retried later.
   */
  private async createUserProfile(
    userId: string,
    profileData: Partial<ProfileInsert>,
  ): Promise<boolean> {
    try {
      const body: Record<string, unknown> = { user_id: userId };
      if (profileData.email !== undefined && profileData.email !== null) {
        body.email = profileData.email;
      }
      if (profileData.username !== undefined && profileData.username !== null) {
        body.username = profileData.username;
      }

      await httpJsonAuth<{ success: boolean }>(`${config.api.url}profiles/create`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      return true;
    } catch (error) {
      // Profile already exists — backend returns a conflict/duplicate error.
      // This is not a failure; the profile is present, so we can mark it as ensured.
      const msg = error instanceof Error ? error.message : String(error);
      if (/already exist|conflict|duplicate|409/i.test(msg)) {
        return true;
      }
      console.error('Error creating user profile:', error);
      return false;
    }
  }

  /**
   * Get user profile from API
   */
  async getUserProfile(userId: string): Promise<Profile | null> {
    const data = await httpJsonAuth<{ profile: ProfileApiRecord | null }>(
      `${config.api.url}profiles?user_id=${encodeURIComponent(userId)}`,
    );
    // R20: a GET projection without usable preferences (absent, or not a
    // plain record) is a FAILED read, not a baseline — reject it before the
    // {} shape fallback can erase the omission signal. The fallback stays
    // only for the PUT omitted-projection path in updateUserProfile.
    if (data.profile && !isPlainPreferencesRecord(data.profile.preferences)) {
      console.warn(VALUELESS_READ_WARNING);
      throw new Error('Profile preferences unavailable');
    }
    return data.profile ? normalizeProfileRecord(data.profile) : null;
  }

  /**
   * Update user profile via API
   */
  async updateUserProfile(userId: string, profileData: ProfileData): Promise<AuthResponse> {
    try {
      const data = await httpJsonAuth<{
        success: boolean;
        profile?: ProfileApiRecord | null;
      }>(`${config.api.url}profiles/update`, {
        method: 'PUT',
        body: JSON.stringify({
          user_id: userId,
          ...profileData,
        }),
      });

      if (data.profile == null) {
        return { success: true, profile: null };
      }
      // Normalization of a committed save's projection is separate from the
      // transport/write failure above: the write happened, so report success
      // without an authoritative profile rather than a failed save.
      let profile: Profile;
      try {
        profile = normalizeProfileRecord(data.profile);
      } catch {
        console.warn(INVALID_SAVE_PROFILE_WARNING);
        return { success: true, profile: null };
      }
      const preferencesOmitted = !isPlainPreferencesRecord(data.profile.preferences);
      return {
        success: true,
        profile,
        ...(preferencesOmitted ? { preferencesOmitted: true } : {}),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'An unexpected error occurred',
        ...(typeof error === 'object' &&
        error !== null &&
        'status' in error &&
        typeof error.status === 'number'
          ? { status: error.status }
          : {}),
      };
    }
  }

  /**
   * Listen to authentication state changes
   */
  onAuthStateChange(callback: (_event: string, _session: AppSession | null) => void) {
    if (!cognitoEnabled) {
      console.warn('⚠️ Cognito authentication is disabled');
      return {
        unsubscribe: () => {
          /* noop */
        },
      };
    }

    const unsubscribe = Hub.listen('auth', async (data) => {
      const { event } = data.payload;

      if (event === 'signedIn') {
        try {
          const user = await this.hydrateCurrentUser();
          const session = await fetchAuthSession();

          if (session.tokens?.accessToken) {
            const profileEnsured = await this.ensureProfileForCurrentUser(
              user.id,
              user.email,
              user.username,
            );
            if (!profileEnsured) {
              console.warn('⚠️ Profile creation failed during sign-in — profile may not exist.');
            }

            callback('SIGNED_IN', {
              user: { id: user.id, email: user.email },
              provider: 'cognito',
            });
          }
        } catch (error) {
          console.error('Error handling sign in:', error);
          callback('SIGNED_IN_ERROR', null);
        }
      } else if (event === 'signedOut') {
        callback('SIGNED_OUT', null);
      } else if (event === 'signInWithRedirect_failure') {
        console.error('❌ OAuth redirect failure in onAuthStateChange:', data.payload.data);
        callback('OAUTH_FAILURE', null);
      } else if (event === 'tokenRefresh_failure') {
        console.error('❌ Token refresh failure in onAuthStateChange:', data.payload.data);
        callback('TOKEN_REFRESH_FAILURE', null);
      }
    });

    return {
      unsubscribe: () => unsubscribe(),
    };
  }

  /**
   * Hydrate the current user by reading claims directly from the ID token.
   *
   * Uses the decoded JWT payload instead of `fetchUserAttributes()` because
   * that method calls the Cognito `GetUser` API, which requires the
   * `aws.cognito.signin.user.admin` scope — a scope the app deliberately
   * omits. The ID token already contains email/name claims from the Google
   * OIDC flow, so we avoid an extra network call and the missing-scope error.
   */
  private async hydrateCurrentUser(): Promise<HydratedAuthUser> {
    const [user, session] = await Promise.all([getCurrentUser(), fetchAuthSession()]);

    let email = user.signInDetails?.loginId || null;
    let username: string | null = null;

    const idToken = session.tokens?.idToken;
    if (idToken) {
      const claims = idToken.payload;
      email = email || (claims.email as string | undefined) || null;
      username =
        (claims.preferred_username as string | undefined) ||
        (claims.name as string | undefined) ||
        null;
    }

    return {
      id: user.userId,
      email,
      username,
    };
  }

  /**
   * Ensure a user profile exists; create it if missing.
   * Uses upsert pattern to avoid race condition where GET auto-creates without username.
   * Returns true if the profile exists (created or already present), false on failure.
   */
  private async ensureProfileForCurrentUser(
    userId: string,
    email?: string | null,
    username?: string | null,
  ): Promise<boolean> {
    if (profileEnsuredForUserId === userId) {
      return true;
    }

    const created = await this.createUserProfile(userId, {
      email: email || null,
      username: username || null,
    });

    if (created) {
      profileEnsuredForUserId = userId;
      return true;
    }
    return false;
  }
}

// Export singleton instance
export const authService = new AuthService();

/** @internal Reset the per-user profile-ensured guard. For test isolation only. */
export const _resetProfileGuard = () => {
  profileEnsuredForUserId = null;
};
