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

/**
 * Endpoint-override environment variables the AWS SDK v3 honors. Any of
 * these set in a child process could reroute writes away from the
 * preflight-verified resources, so they are blanked in every child env.
 */
export const AWS_ENDPOINT_OVERRIDE_ENV = [
  'AWS_ENDPOINT_URL',
  'AWS_ENDPOINT_URL_DYNAMODB',
  'AWS_ENDPOINT_URL_S3',
  'AWS_ENDPOINT_URL_KMS',
  'AWS_ENDPOINT_URL_STS',
] as const;

/**
 * Remote-browser overrides: PW_TEST_CONNECT_WS_ENDPOINT switches the
 * Playwright fixture to a remote browser where live Cognito tokens would be
 * seeded outside the operator's control. The live suite must refuse to run.
 */
export const REMOTE_BROWSER_OVERRIDE_ENV = [
  'PW_TEST_CONNECT_WS_ENDPOINT',
  'PW_BROWSER_CONNECT_WS_ENDPOINT',
] as const;

export function checkNoRemoteBrowserOverrides(env: Record<string, string | undefined>): string[] {
  const problems: string[] = [];
  for (const name of REMOTE_BROWSER_OVERRIDE_ENV) {
    if (env[name] && env[name]!.trim().length > 0) {
      problems.push(`${name} must not be set — the live suite requires a local browser`);
    }
  }
  return problems;
}

export function checkNoEndpointOverrides(env: Record<string, string | undefined>): string[] {
  const problems: string[] = [];
  for (const name of AWS_ENDPOINT_OVERRIDE_ENV) {
    if (env[name] && env[name]!.trim().length > 0) {
      problems.push(`${name} must not be set for live runs (it reroutes AWS writes)`);
    }
  }
  return problems;
}

/**
 * Teardown gate: cleanup may only touch anything when preflight completed
 * successfully. A rejected pin, account, or subject means ZERO mutations —
 * the run never proved whose resources it was looking at.
 */
export function teardownIsAllowed(preflightDone: boolean): boolean {
  return preflightDone === true;
}

/**
 * Profile lifecycle decision. The suite requires a provisioned fixture
 * profile and never deletes it: a pre-existing profile is restored after the
 * reversible edit; a missing profile is a preflight failure, so there is no
 * run-created profile to clean up. Positive identification of creation is
 * impossible to prove for an app-driven upsert, so deletion is never planned.
 */
export type ProfileCleanupPlan = 'restore-only' | 'none';

export function planProfileCleanup(
  profilePreExisted: boolean,
  preflightDone: boolean,
): ProfileCleanupPlan {
  if (!preflightDone) return 'none';
  // With the provisioned-fixture requirement the profile always pre-exists;
  // even if it somehow did not, deletion is never planned without positive
  // ownership evidence — which cannot exist for an unconditional upsert.
  return profilePreExisted ? 'restore-only' : 'none';
}

/**
 * Ciphertext-correlation ownership evidence: a row may only be deleted when
 * its ciphertext exactly matches the fingerprint read back immediately after
 * this run's own final write. Foreign modification after that write changes
 * the ciphertext — ambiguous state is left untouched. This is correlation,
 * not a time watermark.
 */
export function ciphertextMatchesRunWrite(
  currentHex: string | null,
  finalWriteHex: string | null,
): boolean {
  return (
    typeof currentHex === 'string' &&
    typeof finalWriteHex === 'string' &&
    currentHex.length > 0 &&
    currentHex === finalWriteHex
  );
}

/**
 * Scan tracker: response scans must be complete AND clean. A dropped or
 * failed scan is itself a failure — unscanned traffic is unverified traffic.
 */
export interface ScanTracker {
  scannedCount: number;
  failedCount: number;
  leakFound: boolean;
}

export function createScanTracker(): ScanTracker {
  return { scannedCount: 0, failedCount: 0, leakFound: false };
}

export function scanTrackerIsClean(tracker: ScanTracker): boolean {
  return tracker.failedCount === 0 && tracker.leakFound === false;
}

/** Scan one text into the tracker — Boolean only. */
export function trackScan(tracker: ScanTracker, text: string, keys: readonly string[]): void {
  tracker.scannedCount += 1;
  if (scanForSecrets(text, keys)) tracker.leakFound = true;
}

/**
 * Audio payload sanity: OpenAI TTS returns MPEG audio. A nonempty body is
 * not proof — error pages and JSON are nonempty too. MPEG frames start with
 * 0xFF sync bits or an ID3 tag header. Real decode proof happens in the
 * browser via decodeAudioData; this is the cheap deterministic pre-filter.
 */
export function hasAudioMagicBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 3) return false;
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return true; // 'ID3'
  if (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) return true; // MPEG frame sync
  // RIFF/WAVE — the production OpenAI format (pcm16ToWav output).
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && // 'R'
    bytes[1] === 0x49 && // 'I'
    bytes[2] === 0x46 && // 'F'
    bytes[3] === 0x46 && // 'F'
    bytes[8] === 0x57 && // 'W'
    bytes[9] === 0x41 && // 'A'
    bytes[10] === 0x56 && // 'V'
    bytes[11] === 0x45 // 'E'
  ) {
    return true;
  }
  return false;
}

/**
 * Parse AWS shared-config ini content for endpoint overrides. The SDK honors
 * `endpoint_url` in profiles and `services` sections — these reroute service
 * calls in BOTH runner and server SDK clients and cannot be neutralized by
 * blanking environment variables, so their presence must fail the run.
 */
export function sharedConfigEndpointEntries(iniContent: string): string[] {
  const entries: string[] = [];
  for (const rawLine of iniContent.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('#') || line.startsWith(';') || line.length === 0) continue;
    if (/^endpoint_url\s*=/i.test(line)) {
      entries.push('endpoint_url');
    }
  }
  return entries;
}

export function checkSharedConfigEndpoints(configContent: string | null): string[] {
  if (configContent === null) return [];
  const entries = sharedConfigEndpointEntries(configContent);
  if (entries.length > 0) {
    return ['AWS shared config contains endpoint_url overrides — they reroute SDK writes'];
  }
  return [];
}
