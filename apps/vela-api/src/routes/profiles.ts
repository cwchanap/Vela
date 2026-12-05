import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import {
  ExpectedPreferencesVersionSchema,
  isPlainObject,
  llmMatchesReadSnapshot,
  LlmWriteContractSchema,
  normalizePreferences,
  preserveStoredLlm,
  PreferencesSchema,
  replacesLlm,
  sanitizePreferencesForRead,
} from '../profile-preferences';
import { PREFERENCES_READ_CONTRACT } from '@vela/common/contracts/llm';
import type { Env } from '../types';
import {
  COMMITTED_WITHOUT_PROJECTION,
  isValidProfileRevision,
  profiles as profilesDB,
  type Profile,
} from '../dynamodb';
import { requireAuth, type AuthContext } from '../middleware/auth';
import { UserIdQuerySchema } from '../validation';
import { sanitizeError } from '../utils/sanitize-error';

// Validation schemas
const UpdateProfileSchema = z.preprocess(
  (value) => {
    // Pre-cutover tabs echo an empty legacy `keys` object on unrelated preference
    // saves. Drop only that empty object before strict validation; nonempty key
    // material remains a strict 400 rather than plaintext the server accepts.
    if (!isPlainObject(value) || value.llm_write_contract !== undefined) return value;
    if (!isPlainObject(value.preferences) || !isPlainObject(value.preferences.llm)) return value;
    const keys = value.preferences.llm.keys;
    if (!isPlainObject(keys) || Object.keys(keys).length > 0) return value;
    const llm = { ...value.preferences.llm };
    delete llm.keys;
    return { ...value, preferences: { ...value.preferences, llm } };
  },
  z.object({
    user_id: z.string().min(1, 'user_id is required'),
    expected_preferences_version: ExpectedPreferencesVersionSchema,
    // Request metadata only: never written. Validated here so a malformed
    // marker is a 400 before the handler runs.
    llm_write_contract: LlmWriteContractSchema,
    username: z.string().optional(),
    avatar_url: z.string().optional(),
    native_language: z.string().optional(),
    preferences: PreferencesSchema.optional(),
    // Server-owned counter: never accepted from a client.
    profile_revision: z.never({ error: 'profile_revision is read-only' }).optional(),
  }),
);

/**
 * Response projection for an already-committed update. The write is durable
 * by the time this runs, so every unusable stored value degrades the response
 * (omit the profile, omit preferences, or both) instead of producing an error
 * status. Returns plain objects so the caller controls serialization.
 */
const buildProfileUpdateResponse = (
  updatedProfile: Profile | typeof COMMITTED_WITHOUT_PROJECTION | null | undefined,
): { success: true; profile?: Profile } => {
  // The db layer reports a committed write whose projection could not be
  // rebuilt as the COMMITTED_WITHOUT_PROJECTION sentinel; a missing projection
  // or invalid revision metadata is equally unusable. All mean the write is
  // durable: report success without a profile rather than a failed save or raw
  // data. (A legitimately empty object falls through to the revision check,
  // which rejects it.)
  if (updatedProfile === COMMITTED_WITHOUT_PROJECTION || updatedProfile == null) {
    console.error('Committed profile projection is unavailable');
    return { success: true };
  }
  if (!isValidProfileRevision(updatedProfile.profile_revision)) {
    console.error('Committed profile revision is invalid');
    return { success: true };
  }
  // Response metadata read from storage is never trusted. Strip it before
  // handling the committed record and add it back only after sanitization
  // succeeds.
  delete updatedProfile.preferences_read_contract;
  // The update already committed, so a malformed stored preference must not
  // turn this success response into an error. Sanitize when possible
  // (including profiles with no stored preferences yet) and fall back to a
  // projection without preferences otherwise. Only a complete, sanitized
  // response advertises the read contract. The spread stays outside the
  // try below: a hostile stored getter must hit the caller's post-commit
  // boundary, not re-enter sanitization.
  const responseProfile = { ...updatedProfile };
  try {
    const sanitized = sanitizePreferencesForRead(updatedProfile.preferences);
    if (sanitized) {
      responseProfile.preferences = sanitized.preferences;
      if (sanitized.isCompleteLlmSnapshot) {
        responseProfile.preferences_read_contract = PREFERENCES_READ_CONTRACT;
      }
    } else {
      console.error('Committed preferences failed sanitization');
      delete responseProfile.preferences;
      delete responseProfile.preferences_read_contract;
    }
  } catch (sanitizeFailure) {
    console.error(
      'Preferences sanitization threw for committed profile',
      sanitizeError(sanitizeFailure, 'profile_sanitize'),
    );
    delete responseProfile.preferences;
    delete responseProfile.preferences_read_contract;
  }
  // The write already committed, so a stored value JSON cannot encode (e.g. a
  // large integer the SDK decodes as bigint) must not turn this success
  // response into a 500. Serialization is probed first and a success without
  // the profile is returned instead.
  const body = { success: true as const, profile: responseProfile };
  try {
    JSON.stringify(body);
  } catch {
    console.error('Committed profile response serialization failed');
    return { success: true };
  }
  return body;
};

const createProfilesRoute = (env: Env) => {
  console.debug('Creating profiles route with env:', env ? 'provided' : 'not provided');
  const profiles = new Hono<{ Bindings: Env } & AuthContext>();
  profiles.use('*', requireAuth);

  /* ============
   * Routes
   * ============ */

  profiles.get('/', zValidator('query', UserIdQuerySchema), async (c) => {
    try {
      // Use authenticated user's ID from context instead of trusting client-supplied user_id
      const authenticatedUserId = c.get('userId');
      const { user_id } = c.req.valid('query');

      // Authorization check: ensure client can only access their own profile
      if (user_id !== authenticatedUserId) {
        return c.json({ error: "Forbidden: Cannot access another user's profile" }, 403);
      }

      // Try to get existing profile
      let profile = await profilesDB.get(user_id);

      // If profile doesn't exist, create it
      if (!profile) {
        const defaultPreferences = normalizePreferences({});
        const newProfile: Profile = {
          user_id,
          email: null,
          username: null,
          avatar_url: null,
          native_language: 'en',
          current_level: 1,
          total_experience: 0,
          learning_streak: 0,
          preferences: defaultPreferences,
          profile_revision: 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        try {
          await profilesDB.create(newProfile);
          profile = newProfile;
        } catch (error) {
          if (!(error instanceof Error) || error.name !== 'ConditionalCheckFailedException')
            throw error;
          profile = await profilesDB.get(user_id);
          if (!profile) throw error;
        }
      }
      // Legacy rows lack the attribute; only a present-but-invalid stored
      // revision is corruption. Never echo the raw value.
      if (profile.profile_revision === undefined) {
        profile.profile_revision = 0;
      } else if (!isValidProfileRevision(profile.profile_revision)) {
        console.error('Invalid profile revision data');
        return c.json({ error: 'Invalid profile revision data' }, 500);
      }
      const rawPreferences = profile.preferences;
      const sanitized = sanitizePreferencesForRead(rawPreferences);

      if (!sanitized) {
        console.error('Invalid preferences data');
        return c.json({ error: 'Invalid preferences data' }, 500);
      }

      // Return normalized preferences without persisting them on GET. The
      // read-contract marker is response metadata only and is never stored.
      profile.preferences = sanitized.preferences;

      return c.json({
        profile: sanitized.isCompleteLlmSnapshot
          ? { ...profile, preferences_read_contract: PREFERENCES_READ_CONTRACT }
          : profile,
      });
    } catch (e) {
      console.error('profiles get error', sanitizeError(e, 'profile_get'));
      return c.json({ error: 'Failed to load profile' }, 500);
    }
  });

  profiles.put(
    '/update',
    zValidator('json', UpdateProfileSchema, (result, c) => {
      if (!result.success) {
        return c.json({ error: 'Invalid profile update' }, 400);
      }
    }),
    async (c) => {
      try {
        // Use authenticated user's ID from context instead of trusting client-supplied user_id
        const authenticatedUserId = c.get('userId');
        const profileData = c.req.valid('json');
        // llm_write_contract is request metadata: destructured out, never stored.
        const { user_id, expected_preferences_version, llm_write_contract, ...updates } =
          profileData;

        // Authorization check: ensure client can only update their own profile
        if (user_id !== authenticatedUserId) {
          return c.json({ error: "Forbidden: Cannot update another user's profile" }, 403);
        }

        // Normalize preferences if they are being updated
        if (updates.preferences) {
          if (expected_preferences_version === undefined) {
            return c.json({ error: 'Reload your profile before saving preferences' }, 428);
          }
          updates.preferences = normalizePreferences(updates.preferences);

          // Validate the normalized preferences before persisting
          const parsedPreferences = PreferencesSchema.safeParse(updates.preferences);

          if (!parsedPreferences.success) {
            console.error('Invalid preferences data');
            return c.json({ error: 'Invalid preferences data' }, 400);
          }

          updates.preferences = parsedPreferences.data;
          const existing = await profilesDB.get(user_id);
          // A tab that read an older API cannot prove its LLM snapshot is
          // complete, so refuse LLM changes without the write marker. Old tabs
          // still send their full cached preferences on unrelated saves, so if
          // llm matches what GET would return for the stored profile, ignore it
          // and let preserveStoredLlm retain the non-secret projection.
          if (replacesLlm(updates.preferences) && llm_write_contract === undefined) {
            if (
              updates.preferences.llm !== undefined &&
              !llmMatchesReadSnapshot(updates.preferences.llm, existing?.preferences)
            ) {
              return c.json({ error: 'Reload the app before saving LLM settings' }, 428);
            }
            delete (updates.preferences as Record<string, unknown>).llm;
          }
          preserveStoredLlm(updates.preferences as Record<string, unknown>, existing?.preferences);
        }

        // Add updated_at timestamp
        const timestampedUpdates = { ...updates, updated_at: new Date().toISOString() };
        let updated: Profile | typeof COMMITTED_WITHOUT_PROJECTION | null | undefined;
        try {
          updated = await profilesDB.update(
            user_id,
            timestampedUpdates,
            updates.preferences ? expected_preferences_version : undefined,
            {
              readCommitted: true,
            },
          );
        } catch (e) {
          // The 409/500 mapping applies ONLY to the update call's own throw.
          if (e instanceof Error && e.name === 'ConditionalCheckFailedException') {
            return c.json({ error: 'Preferences changed elsewhere' }, 409);
          }
          console.error('profiles update error', sanitizeError(e, 'profile_update'));
          return c.json({ error: 'Failed to update profile' }, 500);
        }
        // Committed from here on: nothing may turn this into a non-200. The
        // response is pre-serialized inside the guard so a serialization
        // failure cannot escape as a half-sent error status.
        try {
          const body = buildProfileUpdateResponse(updated);
          return c.body(JSON.stringify(body), 200, {
            'content-type': 'application/json; charset=UTF-8',
          });
        } catch {
          console.error('Committed profile response construction failed');
          return c.json({ success: true });
        }
      } catch (e) {
        // Pre-commit failures only: once the update call resolves, the guarded
        // post-commit block above answers for itself and never reaches here.
        console.error('profiles update error', sanitizeError(e, 'profile_update'));
        return c.json({ error: 'Failed to update profile' }, 500);
      }
    },
  );

  profiles.post(
    '/create',
    zValidator(
      'json',
      z.object({
        user_id: z.string().min(1, 'user_id is required'),
        email: z.string().email().optional(),
        username: z.string().optional(),
        // Server-owned counter: never accepted from a client.
        profile_revision: z.never({ error: 'profile_revision is read-only' }).optional(),
      }),
      (result, c) => {
        if (!result.success) {
          return c.json({ error: 'Invalid profile creation' }, 400);
        }
      },
    ),
    async (c) => {
      try {
        // Use authenticated user's ID from context instead of trusting client-supplied user_id
        const authenticatedUserId = c.get('userId');
        const { user_id, email, username } = c.req.valid('json');

        // Authorization check: ensure client can only create their own profile
        if (user_id !== authenticatedUserId) {
          return c.json({ error: 'Forbidden: Cannot create profile for another user' }, 403);
        }

        // Check if profile already exists (upsert pattern)
        const existingProfile = await profilesDB.get(user_id);

        if (existingProfile) {
          // Profile exists - claim the username if provided and still unset.
          // The claim is conditional so a username set between the read and
          // the write is never overwritten.
          if (username && !existingProfile.username) {
            await profilesDB.claimUsername(user_id, username);
          }
          return c.json({ success: true, message: 'Profile already exists' });
        }

        const defaultPreferences = normalizePreferences({});
        const profile = {
          user_id,
          email: email || null,
          username: username || null,
          native_language: 'en',
          current_level: 1,
          total_experience: 0,
          learning_streak: 0,
          preferences: defaultPreferences,
          profile_revision: 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };

        try {
          await profilesDB.create(profile);
        } catch (error) {
          if (!(error instanceof Error) || error.name !== 'ConditionalCheckFailedException')
            throw error;
          // A concurrent request created the profile first (e.g. GET auto-create
          // with a null username). Preserve the supplied username when the
          // winning profile does not already carry one. The claim is a
          // conditional write so a username set after this re-read still wins.
          if (username) {
            const winner = await profilesDB.get(user_id);
            if (winner && !winner.username) {
              await profilesDB.claimUsername(user_id, username);
            }
          }
        }

        return c.json({ success: true });
      } catch (e) {
        console.error('profiles create error', sanitizeError(e, 'profile_create'));
        return c.json({ error: 'Failed to create profile' }, 500);
      }
    },
  );

  return profiles;
};

export { createProfilesRoute as profiles };
