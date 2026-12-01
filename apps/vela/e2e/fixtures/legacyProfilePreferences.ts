import { isDeepStrictEqual } from 'node:util';
import { LLM_PROVIDERS } from '@vela/common';
import {
  isPlainObject,
  PreferencesSchema,
  sanitizePreferencesForRead,
} from '../../../vela-api/src/profile-preferences';

// The mocked browser tests exercise the current web client's profile contract
// until the client migrates to the dedicated credential endpoints.
const legacyPreferencesSchema = PreferencesSchema.omit({ llm_keys: true });
const providers: ReadonlySet<string> = new Set(LLM_PROVIDERS);

function validKeys(rawKeys: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(rawKeys).filter(
      ([provider, key]) =>
        providers.has(provider) && typeof key === 'string' && key.length >= 1 && key.length <= 4096,
    ),
  );
}

export function parseLegacyPreferences(value: unknown): Record<string, unknown> | null {
  if (!isPlainObject(value)) return null;
  const { llm } = value;
  if (llm === undefined) {
    const result = legacyPreferencesSchema.safeParse(value);
    return result.success ? result.data : null;
  }
  if (!isPlainObject(llm) || !isPlainObject(llm.keys)) return null;

  const keys = validKeys(llm.keys);
  if (Object.keys(keys).length !== Object.keys(llm.keys).length) return null;

  const result = legacyPreferencesSchema.safeParse({
    ...value,
    llm: { thinking: llm.thinking, defaultModel: llm.defaultModel },
  });
  return result.success ? { ...result.data, llm: { ...result.data.llm, keys } } : null;
}

export function sanitizeLegacyPreferencesForRead(preferences: unknown) {
  const sanitized = sanitizePreferencesForRead(preferences);
  if (!sanitized?.preferences.llm) return sanitized;

  const llm = isPlainObject(preferences) ? preferences.llm : undefined;
  const keys = isPlainObject(llm) && isPlainObject(llm.keys) ? llm.keys : {};
  return {
    preferences: {
      ...sanitized.preferences,
      llm: { ...sanitized.preferences.llm, keys: validKeys(keys) },
    },
    isCompleteLlmSnapshot: !Object.entries(keys).some(
      ([provider, key]) => !providers.has(provider) && typeof key === 'string' && key.length > 0,
    ),
  };
}

export function legacyLlmMatchesReadSnapshot(sentLlm: unknown, storedPreferences: unknown) {
  const storedLlm = isPlainObject(storedPreferences) ? storedPreferences.llm : undefined;
  const readLlm = sanitizeLegacyPreferencesForRead({ llm: storedLlm })?.preferences.llm;
  return isDeepStrictEqual(sentLlm, readLlm);
}
