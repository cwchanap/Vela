import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import type { Env } from '../types';
import { ttsSettings as ttsSettingsDB, storedRevocationGeneration } from '../dynamodb';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { requireAuth, type AuthContext } from '../middleware/auth';
import { createHash } from 'crypto';
import {
  resolveTtsSelection,
  TTS_PROVIDER_REGISTRY,
  TTS_PROVIDERS,
  type TtsApiErrorCode,
} from '@vela/common/contracts/tts';
import { createTTSProvider } from '../tts/factory';
import { encryptApiKey, decryptApiKey, CredentialValidationError } from '../credentials';
import { extractErrorName, sanitizeError } from '../utils/sanitize-error';
import {
  isRevocationGeneration,
  parseExpectedGeneration,
  type RevocationGeneration,
} from '@vela/common/contracts/llm';

function ttsError(error: string, code: TtsApiErrorCode) {
  return { error, code };
}

const CREDENTIAL_SERVICE_ERROR = ttsError(
  'Credential service temporarily unavailable. Please try again.',
  'tts_credential_service_unavailable',
);

/**
 * Generate a cache key that includes userId, provider, and TTS settings
 * Format: tts/{userId}/{vocabularyId}/{settingsHash}
 */
function generateCacheKey(
  userId: string,
  vocabularyId: string,
  provider: string,
  voiceId: string,
  model: string,
): string {
  const settingsHash = createHash('sha256')
    .update(`${provider}:${voiceId}:${model}`)
    .digest('hex')
    .substring(0, 16);

  return `tts/${userId}/${vocabularyId}/${settingsHash}`;
}

function isBinaryCiphertext(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array && value.byteLength > 0;
}

function settingsProjection(settings: Record<string, unknown> | null | undefined) {
  const providerValue = settings?.provider || 'elevenlabs';
  const providerParse = TTSProviderSchema.safeParse(providerValue);
  if (!providerParse.success) {
    console.warn('Invalid provider value in TTS settings');
  }
  const provider = providerParse.success ? providerParse.data : 'elevenlabs';
  return {
    hasApiKey: isBinaryCiphertext(settings?.encrypted_api_key),
    ...resolveTtsSelection(provider, settings?.model ?? null, settings?.voice_id ?? null),
  };
}

function hasTtsSettings(
  settings: Record<string, unknown> | null | undefined,
): settings is Record<string, unknown> {
  return (
    !!settings &&
    ['provider', 'voice_id', 'model', 'encrypted_api_key', 'api_key'].some((field) =>
      Object.hasOwn(settings, field),
    )
  );
}

const TTSProviderSchema = z.enum(TTS_PROVIDERS);

const GenerateTTSSchema = z.object({
  vocabularyId: z.string().min(1),
  text: z.string().min(1),
  // Credentials are server-side only; a smuggled key is rejected, never used.
  apiKey: z.never({ error: 'API keys must be configured in Settings' }).optional(),
});

const SaveTTSSettingsSchema = z
  .object({
    provider: TTSProviderSchema,
    // Blank/omitted is allowed only when the stored row already holds a key for
    // this same provider; the handler retains that key.
    apiKey: z.string().optional(),
    expectedGeneration: z.unknown().optional(),
    voiceId: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
  })
  // Stored settings are normalized on read; new writes must be supported now.
  .superRefine(({ provider, voiceId, model }, ctx) => {
    const providerInfo = TTS_PROVIDER_REGISTRY[provider];
    if (model != null && !providerInfo.models.some(({ id }) => id === model)) {
      ctx.addIssue({ code: 'custom', path: ['model'], message: 'Unsupported TTS model' });
    }
    if (voiceId != null && providerInfo.voices !== null && !providerInfo.voices.includes(voiceId)) {
      ctx.addIssue({ code: 'custom', path: ['voiceId'], message: 'Unsupported TTS voice' });
    }
  });

const VocabularyIdParamSchema = z.object({
  vocabularyId: z.string().min(1),
});

const createTTSRoute = (env: Env) => {
  const tts = new Hono<{ Bindings: Env } & AuthContext>();

  const region = env.AWS_REGION || process.env.AWS_REGION || 'us-east-1';
  const s3Client = new S3Client({ region });

  /**
   * POST /api/tts/generate
   * Generate TTS audio for a vocabulary word.
   * Checks S3 cache before decrypting or calling the configured provider API.
   */
  tts.post('/generate', requireAuth, zValidator('json', GenerateTTSSchema), async (c) => {
    try {
      const { vocabularyId, text } = c.req.valid('json');
      const userId = c.get('userId');

      if (!userId) {
        return c.json({ error: 'Unauthorized: User ID not found' }, 401);
      }

      let settings;
      try {
        settings = await ttsSettingsDB.getSettings(userId);
      } catch (error) {
        console.error(
          'TTS credential settings lookup failed',
          sanitizeError(error, 'credential_store'),
        );
        return c.json(CREDENTIAL_SERVICE_ERROR, 503);
      }

      if (!hasTtsSettings(settings)) {
        return c.json(
          ttsError(
            'TTS API key not configured. Please configure in Settings.',
            'tts_not_configured',
          ),
          400,
        );
      }
      const bucketName = env.TTS_AUDIO_BUCKET_NAME || process.env.TTS_AUDIO_BUCKET_NAME;
      if (!bucketName) {
        return c.json(
          ttsError('TTS audio bucket not configured', 'tts_audio_bucket_not_configured'),
          500,
        );
      }

      const providerValue = settings.provider || 'elevenlabs';
      const providerParse = TTSProviderSchema.safeParse(providerValue);
      if (!providerParse.success) {
        return c.json(
          ttsError('Invalid TTS provider configuration', 'tts_invalid_provider_configuration'),
          400,
        );
      }
      const provider = providerParse.data;
      // Resolve persisted null/legacy/unsupported values once, then use exactly
      // these values for the cache key, adapter call and client echo.
      const selection = resolveTtsSelection(provider, settings.model, settings.voice_id);
      const s3Key = generateCacheKey(
        userId,
        vocabularyId,
        selection.provider,
        selection.voiceId,
        selection.model,
      );

      // The effective settings the backend used to derive the cache key. The
      // client compares these against its GET /tts/settings/selection snapshot to detect
      // a settings change between the two requests and avoid caching under a
      // stale identity.
      const effectiveSettings = selection;

      // Check S3 cache first. A cache hit never decrypts credential material.
      try {
        await s3Client.send(new HeadObjectCommand({ Bucket: bucketName, Key: s3Key }));

        const audioUrl = await getSignedUrl(
          s3Client,
          new GetObjectCommand({ Bucket: bucketName, Key: s3Key }),
          { expiresIn: 900 },
        );

        return c.json({ audioUrl, cached: true, effectiveSettings });
      } catch (error: any) {
        if (error.name === 'NotFound' || error.name === 'NoSuchKey') {
          // Cache miss — fall through to credential resolution and generation.
        } else {
          console.error('S3 cache check failed', {
            ...sanitizeError(error, 's3_cache_lookup'),
            provider,
          });
          return c.json(
            ttsError(
              'Audio service temporarily unavailable. Please try again.',
              'tts_audio_service_unavailable',
            ),
            503,
          );
        }
      }

      // The cache-key snapshot may predate a removal or provider switch that
      // landed during the S3 lookup; a key-bearing save rotates the stored
      // ciphertext without advancing the revocation fence, so decrypting the
      // stale snapshot could hand superseded plaintext to a provider. Re-read
      // the row and require the same cache identity before using its
      // credential material.
      let freshSettings;
      try {
        freshSettings = await ttsSettingsDB.getSettings(userId);
      } catch (error) {
        console.error(
          'TTS credential settings lookup failed',
          sanitizeError(error, 'credential_store'),
        );
        return c.json(CREDENTIAL_SERVICE_ERROR, 503);
      }

      if (!hasTtsSettings(freshSettings)) {
        return c.json(
          ttsError(
            'TTS API key not configured. Please configure in Settings.',
            'tts_not_configured',
          ),
          400,
        );
      }
      const freshProviderValue = freshSettings.provider || 'elevenlabs';
      const freshProviderParse = TTSProviderSchema.safeParse(freshProviderValue);
      if (!freshProviderParse.success) {
        return c.json(
          ttsError('Invalid TTS provider configuration', 'tts_invalid_provider_configuration'),
          400,
        );
      }
      const freshSelection = resolveTtsSelection(
        freshProviderParse.data,
        freshSettings.model,
        freshSettings.voice_id,
      );
      if (
        freshSelection.provider !== selection.provider ||
        freshSelection.voiceId !== selection.voiceId ||
        freshSelection.model !== selection.model
      ) {
        return c.json(
          ttsError(
            'TTS settings changed while generating. Please try again.',
            'tts_settings_conflict',
          ),
          409,
        );
      }
      // The identity check proves provider/voice/model still match, so the
      // derived cache key, effective settings, and decrypt context are
      // unchanged; only the credential material and fence come from the
      // fresher row.
      settings = freshSettings;

      if (!isBinaryCiphertext(settings.encrypted_api_key)) {
        return c.json(
          ttsError(
            'TTS API key not configured. Please configure in Settings.',
            'tts_not_configured',
          ),
          400,
        );
      }

      // The fence value captured with the settings snapshot; a corrupt value
      // fails closed before any KMS call.
      let snapshotGeneration: RevocationGeneration;
      try {
        snapshotGeneration = storedRevocationGeneration(settings);
      } catch (error) {
        console.error(
          'TTS credential settings lookup failed',
          sanitizeError(error, 'credential_store'),
        );
        return c.json(CREDENTIAL_SERVICE_ERROR, 503);
      }

      let apiKey: string;
      try {
        apiKey = await decryptApiKey(
          { userId, purpose: 'tts', provider },
          settings.encrypted_api_key,
        );
      } catch (error) {
        console.error('TTS credential decrypt failed', sanitizeError(error, 'credential_kms'));
        return c.json(CREDENTIAL_SERVICE_ERROR, 503);
      }

      // Re-check the revocation fence after decrypt: a confirmed removal that
      // landed while KMS ran must not hand the superseded plaintext to a
      // provider. Rotation keeps the generation, so only removal trips this.
      let currentGeneration: RevocationGeneration;
      try {
        currentGeneration = await ttsSettingsDB.getRevocationGeneration(userId);
      } catch (error) {
        console.error(
          'TTS credential settings lookup failed',
          sanitizeError(error, 'credential_store'),
        );
        return c.json(CREDENTIAL_SERVICE_ERROR, 503);
      }
      if (currentGeneration !== snapshotGeneration) {
        return c.json(
          ttsError(
            'TTS API key not configured. Please configure in Settings.',
            'tts_not_configured',
          ),
          400,
        );
      }

      // Generate audio via provider
      let result;
      try {
        result = await createTTSProvider(provider).generate({
          text,
          apiKey,
          voiceId: selection.voiceId,
          model: selection.model,
        });
      } catch (error: any) {
        // Named class, never a message substring: upstream bodies commonly
        // contain the word "timeout" and must not be reclassified.
        if (extractErrorName(error) === 'TimeoutError') {
          console.error('TTS provider timeout', {
            ...sanitizeError(error, 'provider_timeout'),
            provider,
          });
          return c.json(ttsError('TTS generation timed out', 'tts_generation_timeout'), 504);
        }
        console.error('TTS provider error', {
          ...sanitizeError(error, 'provider_generate'),
          provider,
        });
        return c.json(ttsError('Failed to generate TTS audio', 'tts_generation_failed'), 500);
      }

      // Upload to S3
      try {
        await s3Client.send(
          new PutObjectCommand({
            Bucket: bucketName,
            Key: s3Key,
            Body: result.audioBuffer,
            ContentType: result.contentType,
          }),
        );
      } catch (uploadError: any) {
        console.error('S3 upload failed after successful TTS generation', {
          ...sanitizeError(uploadError, 's3_upload'),
          provider,
        });
        return c.json(
          ttsError(
            'Audio was generated but could not be saved. Please try again.',
            'tts_audio_storage_failed',
          ),
          500,
        );
      }

      let audioUrl: string;
      try {
        audioUrl = await getSignedUrl(
          s3Client,
          new GetObjectCommand({ Bucket: bucketName, Key: s3Key }),
          { expiresIn: 900 },
        );
      } catch (signingError: any) {
        console.error('Failed to generate presigned URL after S3 upload', {
          ...sanitizeError(signingError, 's3_signing'),
        });
        return c.json(
          ttsError(
            'Audio was saved but could not be accessed. Please try again.',
            'tts_audio_access_failed',
          ),
          500,
        );
      }

      return c.json({ audioUrl, cached: false, effectiveSettings });
    } catch (error) {
      console.error('TTS generation error', sanitizeError(error, 'unexpected'));
      return c.json(ttsError('Failed to generate TTS audio', 'tts_unexpected_error'), 500);
    }
  });

  /**
   * GET /api/tts/audio/:vocabularyId
   * Get presigned URL for existing cached audio. This path uses only non-secret
   * settings metadata and never decrypts credential material.
   */
  tts.get(
    '/audio/:vocabularyId',
    requireAuth,
    zValidator('param', VocabularyIdParamSchema),
    async (c) => {
      try {
        const { vocabularyId } = c.req.valid('param');
        const userId = c.get('userId');

        if (!userId) {
          return c.json({ error: 'Unauthorized: User ID not found' }, 401);
        }

        let settings;
        try {
          settings = await ttsSettingsDB.getSettings(userId);
        } catch (error) {
          console.error('TTS settings lookup failed', sanitizeError(error, 'credential_store'));
          return c.json(CREDENTIAL_SERVICE_ERROR, 503);
        }
        if (!hasTtsSettings(settings)) {
          return c.json(
            ttsError('TTS settings not found. Please configure in Settings.', 'tts_not_configured'),
            400,
          );
        }

        const bucketName = env.TTS_AUDIO_BUCKET_NAME || process.env.TTS_AUDIO_BUCKET_NAME;
        if (!bucketName) {
          return c.json(
            ttsError('TTS audio bucket not configured', 'tts_audio_bucket_not_configured'),
            500,
          );
        }

        const providerValue = settings.provider || 'elevenlabs';
        const providerParse = TTSProviderSchema.safeParse(providerValue);
        if (!providerParse.success) {
          return c.json(
            ttsError('Invalid TTS provider configuration', 'tts_invalid_provider_configuration'),
            400,
          );
        }
        const provider = providerParse.data;
        const selection = resolveTtsSelection(provider, settings.model, settings.voice_id);
        const s3Key = generateCacheKey(
          userId,
          vocabularyId,
          selection.provider,
          selection.voiceId,
          selection.model,
        );

        // The effective settings the backend used to derive the cache key. The
        // client compares these against its GET /tts/settings/selection snapshot to detect
        // a settings change between the two requests and avoid caching under a
        // stale identity.
        const effectiveSettings = selection;

        try {
          await s3Client.send(new HeadObjectCommand({ Bucket: bucketName, Key: s3Key }));

          const audioUrl = await getSignedUrl(
            s3Client,
            new GetObjectCommand({ Bucket: bucketName, Key: s3Key }),
            { expiresIn: 900 },
          );

          return c.json({ audioUrl, effectiveSettings });
        } catch (error: any) {
          if (error.name === 'NotFound' || error.name === 'NoSuchKey') {
            return c.json(
              ttsError('Audio not found. Please generate it first.', 'tts_audio_not_found'),
              404,
            );
          }
          console.error('S3 error', sanitizeError(error, 's3_cache_lookup'));
          return c.json(ttsError('Failed to retrieve audio', 'tts_audio_access_failed'), 500);
        }
      } catch (error) {
        console.error('Get audio error', sanitizeError(error, 'unexpected'));
        return c.json(ttsError('Failed to get audio URL', 'tts_unexpected_error'), 500);
      }
    },
  );

  /**
   * POST /api/tts/settings
   * Save TTS settings. Replacement keys are encrypted before the single row
   * update; blank keys retain only a same-provider ciphertext.
   */
  tts.post(
    '/settings',
    requireAuth,
    zValidator('json', SaveTTSSettingsSchema, (result, c) => {
      if (!result.success) {
        const message = result.error.issues.map((issue) => issue.message).join(', ');
        return c.json(ttsError(message, 'tts_invalid_provider_configuration'), 400);
      }
    }),
    async (c) => {
      const {
        provider,
        apiKey,
        voiceId,
        model,
        expectedGeneration: expectedGenerationInput,
      } = c.req.valid('json');
      const userId = c.get('userId');

      if (!userId) {
        return c.json({ error: 'Unauthorized: User ID not found' }, 401);
      }

      const providedKey = typeof apiKey === 'string' ? apiKey.trim() : '';

      if (providedKey) {
        const expectedGeneration = parseExpectedGeneration(expectedGenerationInput);
        if (expectedGeneration === undefined) {
          return c.json(
            ttsError('Invalid credential generation', 'tts_invalid_provider_configuration'),
            400,
          );
        }
        let ciphertext: Uint8Array;
        try {
          ciphertext = await encryptApiKey({ userId, purpose: 'tts', provider }, apiKey ?? '');
        } catch (error) {
          if (error instanceof CredentialValidationError) {
            return c.json(
              ttsError('Invalid TTS API key', 'tts_invalid_provider_configuration'),
              400,
            );
          }
          console.error('TTS credential encrypt failed', sanitizeError(error, 'credential_kms'));
          return c.json({ ...CREDENTIAL_SERVICE_ERROR, mutationOutcome: 'not_started' }, 503);
        }

        try {
          await ttsSettingsDB.put({
            user_id: userId,
            provider,
            encrypted_api_key: ciphertext,
            voice_id: voiceId || null,
            model: model || null,
            expectedGeneration,
          });
        } catch (error) {
          if (
            ['CredentialConflictError', 'ConditionalCheckFailedException'].includes(
              extractErrorName(error),
            )
          ) {
            return c.json(
              ttsError('TTS settings changed. Refresh and try again.', 'tts_settings_conflict'),
              409,
            );
          }
          console.error('Save TTS credential failed', sanitizeError(error, 'credential_store'));
          return c.json(CREDENTIAL_SERVICE_ERROR, 503);
        }
      } else {
        // Settings-only saves carry the same revocation fence as key writes so
        // a removal racing the save cannot be silently retained.
        const expectedGeneration = parseExpectedGeneration(expectedGenerationInput);
        if (expectedGeneration === undefined) {
          return c.json(
            ttsError('Invalid credential generation', 'tts_invalid_provider_configuration'),
            400,
          );
        }

        let existing;
        try {
          existing = await ttsSettingsDB.getSettings(userId);
        } catch (error) {
          console.error(
            'Read TTS credential settings failed',
            sanitizeError(error, 'credential_store'),
          );
          return c.json({ ...CREDENTIAL_SERVICE_ERROR, mutationOutcome: 'not_started' }, 503);
        }

        // Fence before retention classification: a save carrying a superseded
        // generation must conflict even when the row no longer offers a
        // retainable key, so the client refreshes instead of treating the
        // rejection as a missing-key error. A corrupt fence matches no
        // representable generation, and the conditional write below could not
        // commit against it anyway.
        let fenceCurrent = false;
        try {
          fenceCurrent = storedRevocationGeneration(existing) === expectedGeneration;
        } catch {
          fenceCurrent = false;
        }
        if (!fenceCurrent) {
          return c.json(
            ttsError(
              'TTS settings changed while saving. Please reload and try again.',
              'tts_settings_conflict',
            ),
            409,
          );
        }

        // Rows saved before multi-provider support are surfaced as ElevenLabs,
        // but the conditional write itself accepts only an exact provider.
        const existingProvider = existing ? existing.provider || 'elevenlabs' : null;
        const canRetain =
          existingProvider === provider && isBinaryCiphertext(existing?.encrypted_api_key);

        if (!canRetain) {
          return c.json(
            ttsError('TTS API key required. Enter a key for this provider.', 'tts_not_configured'),
            400,
          );
        }

        let retention;
        try {
          retention = await ttsSettingsDB.putRetainingKey({
            user_id: userId,
            provider,
            voice_id: voiceId || null,
            model: model || null,
            expectedGeneration,
          });
        } catch (error) {
          console.error('Retain TTS credential failed', sanitizeError(error, 'credential_store'));
          return c.json(CREDENTIAL_SERVICE_ERROR, 503);
        }
        if (retention === 'stale') {
          return c.json(
            ttsError(
              'TTS settings changed while saving. Please reload and try again.',
              'tts_settings_conflict',
            ),
            409,
          );
        }
      }

      return c.json({ success: true, message: 'TTS settings saved successfully' });
    },
  );

  /**
   * DELETE /api/tts/settings/key
   * Remove credential material while preserving provider/model/voice settings.
   */
  tts.delete('/settings/key', requireAuth, async (c) => {
    const userId = c.get('userId');
    if (!userId) {
      return c.json({ error: 'Unauthorized: User ID not found' }, 401);
    }

    try {
      await ttsSettingsDB.deleteKey(userId);
    } catch (error) {
      console.error('Delete TTS credential failed', sanitizeError(error, 'credential_store'));
      return c.json(CREDENTIAL_SERVICE_ERROR, 503);
    }
    return c.json({ success: true });
  });

  /**
   * GET /api/tts/settings
   * Get metadata-only TTS settings for the authenticated user.
   */
  tts.get('/settings', requireAuth, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const userId = c.get('userId');

    if (!userId) {
      return c.json({ error: 'Unauthorized: User ID not found' }, 401);
    }

    let settings;
    try {
      settings = await ttsSettingsDB.get(userId);
    } catch (error) {
      console.error('Get TTS settings error', sanitizeError(error, 'credential_store'));
      return c.json(CREDENTIAL_SERVICE_ERROR, 503);
    }

    let revocationGeneration = null;
    if (settings && Object.hasOwn(settings, 'revocation_generation')) {
      if (
        settings.revocation_generation === null ||
        !isRevocationGeneration(settings.revocation_generation)
      ) {
        console.error('Get TTS settings error', sanitizeError(new Error(), 'credential_store'));
        return c.json(CREDENTIAL_SERVICE_ERROR, 503);
      }
      revocationGeneration = settings.revocation_generation;
    }

    return c.json({
      ...settingsProjection(settings),
      revocationGeneration,
    });
  });

  /** Read non-secret selections and key presence independently of the fence. */
  tts.get('/settings/selection', requireAuth, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const userId = c.get('userId');
    if (!userId) return c.json({ error: 'Unauthorized: User ID not found' }, 401);
    try {
      return c.json(settingsProjection(await ttsSettingsDB.getSettings(userId)));
    } catch (error) {
      console.error('Get TTS selection error', sanitizeError(error, 'credential_store'));
      return c.json(CREDENTIAL_SERVICE_ERROR, 503);
    }
  });

  return tts;
};

export default createTTSRoute;
