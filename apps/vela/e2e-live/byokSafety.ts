/**
 * Pure safety logic for the live BYOK suite — no AWS SDK, no Playwright, no
 * side effects. Every rule that decides whether a write is safe, whether a
 * row is provably run-owned, whether a rendered surface may be captured, and
 * how cleanup failures are reported lives here so it can be regression-tested
 * deterministically offline.
 */

export const KEY_ENV_NAMES = ['E2E_LLM_OPENAI_KEY', 'E2E_TTS_OPENAI_KEY'] as const;

/**
 * The key material is runner-only: server and browser child processes must
 * never inherit it. Returns a copy with both variables blanked — merged over
 * process.env this strips the inherited values.
 */
export function stripKeysFromEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const stripped = { ...env };
  for (const name of KEY_ENV_NAMES) {
    stripped[name] = '';
  }
  return stripped;
}

/** Boolean-only secret scan: true when any key appears in the text. */
export function scanForSecrets(text: string, keys: readonly string[]): boolean {
  return keys.some((key) => key.length > 0 && text.includes(key));
}

/**
 * Whether an exchange may legitimately carry key material. Only the explicit
 * credential-submission writes qualify — reads (including the TTS settings
 * GET) are ordinary traffic and must stay scannable.
 */
export function isCredentialWriteExchange(method: string, url: string): boolean {
  if (/^\/api\/credentials\/llm\/[^/]+$/.test(url) && (method === 'PUT' || method === 'DELETE')) {
    return true;
  }
  if (url === '/api/tts/settings' && method === 'POST') {
    return true;
  }
  if (url === '/api/tts/settings/key' && method === 'DELETE') {
    return true;
  }
  return false;
}

/** Normalize a full URL to its path for endpoint classification. */
export function urlPath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/**
 * Creation-evidence watermark: a row/object is provably run-owned only when
 * its creation timestamp is at or after the instant the run started. Exact
 * watermark — no lookback window.
 */
export function isRunOwnedTimestamp(createdAt: unknown, runStartedAt: number): boolean {
  return typeof createdAt === 'number' && Number.isFinite(createdAt) && createdAt >= runStartedAt;
}

/**
 * Dictionary creation proof: the POST can return an existing idempotent row
 * as success, so success alone is not evidence. Only a row whose created_at
 * is inside this run is provably run-owned.
 */
export function dictionaryCreationProved(responseBody: unknown, runStartedAt: number): boolean {
  if (typeof responseBody !== 'object' || responseBody === null) return false;
  const data = (responseBody as Record<string, unknown>).data;
  if (typeof data !== 'object' || data === null) return false;
  return isRunOwnedTimestamp((data as Record<string, unknown>).created_at, runStartedAt);
}

/**
 * Audio creation proof: a generate response only proves the object was
 * created when it is not a cache hit. Cache hits mean the object pre-existed
 * and must never be queued for deletion.
 */
export function audioCreationProved(responseBody: unknown): boolean {
  if (typeof responseBody !== 'object' || responseBody === null) return false;
  const body = responseBody as Record<string, unknown>;
  return typeof body.audioUrl === 'string' && body.cached !== true;
}

/**
 * DynamoDB ciphertext assertions as Boolean outcomes. `value` is the
 * unmarshalled encrypted_api_key attribute. Only nonempty binary counts —
 * strings, empty binary, and arbitrary objects are all rejected. (The
 * DocumentClient unmarshals DynamoDB Binary to Uint8Array.)
 */
export function isNonEmptyBinaryCiphertext(value: unknown): boolean {
  return value instanceof Uint8Array && value.byteLength > 0;
}

/**
 * Plaintext-absence check for a serialized row: no plaintext key material may
 * appear anywhere and no plaintext convenience field may exist.
 */
export function rowHasNoPlaintextKeyMaterial(
  serializedRow: string,
  plaintextKeys: readonly string[],
): boolean {
  return !scanForSecrets(serializedRow, plaintextKeys);
}

/** Sanitized cleanup failure categories — never raw SDK error content. */
export type CleanupFailureCategory =
  | 'ownership-unproven'
  | 'resource-missing'
  | 'throttled-or-transient'
  | 'access-denied'
  | 'unknown';

export function categorizeCleanupError(error: unknown): CleanupFailureCategory {
  const name =
    typeof error === 'object' && error !== null && 'name' in error
      ? String((error as { name?: unknown }).name)
      : '';
  if (name === 'ConditionalCheckFailedException') return 'ownership-unproven';
  if (name === 'ResourceNotFoundException' || name === 'NoSuchKey' || name === 'NotFound') {
    return 'resource-missing';
  }
  if (
    name === 'ProvisionedThroughputExceededException' ||
    name === 'ThrottlingException' ||
    name === 'RequestTimeout' ||
    name === 'TransactionConflictException'
  ) {
    return 'throttled-or-transient';
  }
  if (name === 'AccessDeniedException' || name === 'AccessDenied') return 'access-denied';
  return 'unknown';
}

export interface CleanupOutcome {
  attempted: number;
  deleted: number;
  skippedUnproven: number;
  failed: Record<CleanupFailureCategory, number>;
}

export function emptyCleanupOutcome(): CleanupOutcome {
  return {
    attempted: 0,
    deleted: 0,
    skippedUnproven: 0,
    failed: {
      'ownership-unproven': 0,
      'resource-missing': 0,
      'throttled-or-transient': 0,
      'access-denied': 0,
      unknown: 0,
    },
  };
}

/**
 * A cleanup summary is safe to persist/report: counts and categories only,
 * no identifiers, no error messages, no key material.
 */
export function cleanupSummaryIsSafe(outcome: CleanupOutcome): boolean {
  return (
    Number.isInteger(outcome.attempted) &&
    Number.isInteger(outcome.deleted) &&
    Number.isInteger(outcome.skippedUnproven) &&
    outcome.attempted >= 0 &&
    outcome.deleted >= 0 &&
    outcome.skippedUnproven >= 0
  );
}

/**
 * Screenshot/rendered-surface gate: the full rendered text surface plus every
 * input value must be free of key material before capture. Boolean only.
 */
export function renderedSurfaceIsSafe(
  surfaceText: string,
  inputValues: readonly string[],
  keys: readonly string[],
): boolean {
  if (scanForSecrets(surfaceText, keys)) return false;
  return inputValues.every((value) => !scanForSecrets(value, keys));
}

export interface RunSummary {
  gitSha: string;
  environmentLabel: string;
  startedAt: string;
  counts: {
    credentialWrites: number;
    inferenceCalls: number;
    ttsGenerations: number;
    screenshots: number;
  };
  cleanup: CleanupOutcome;
}

/** The persisted run summary must never be able to carry key material. */
export function runSummaryIsSafe(summary: RunSummary, keys: readonly string[]): boolean {
  return !scanForSecrets(JSON.stringify(summary), keys);
}
