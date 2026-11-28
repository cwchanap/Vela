import { describe, it, expect } from 'vitest';
import {
  stripKeysFromEnv,
  scanForSecrets,
  isCredentialWriteExchange,
  urlPath,
  isRunOwnedTimestamp,
  dictionaryCreationProved,
  audioCreationProved,
  isNonEmptyBinaryCiphertext,
  rowHasNoPlaintextKeyMaterial,
  categorizeCleanupError,
  emptyCleanupOutcome,
  cleanupSummaryIsSafe,
  renderedSurfaceIsSafe,
  runSummaryIsSafe,
  type RunSummary,
} from './byokSafety';

const LLM = 'sk-live-llm-secret';
const TTS = 'sk-live-tts-secret';
const KEYS = [LLM, TTS];

describe('stripKeysFromEnv', () => {
  it('blanks both key variables while preserving the rest of the environment', () => {
    const stripped = stripKeysFromEnv({
      E2E_LLM_OPENAI_KEY: LLM,
      E2E_TTS_OPENAI_KEY: TTS,
      AWS_REGION: 'us-east-1',
    });
    expect(stripped.E2E_LLM_OPENAI_KEY).toBe('');
    expect(stripped.E2E_TTS_OPENAI_KEY).toBe('');
    expect(stripped.AWS_REGION).toBe('us-east-1');
    expect(JSON.stringify(stripped)).not.toContain(LLM);
    expect(JSON.stringify(stripped)).not.toContain(TTS);
  });

  it('does not mutate the input', () => {
    const input = { E2E_LLM_OPENAI_KEY: LLM };
    stripKeysFromEnv(input);
    expect(input.E2E_LLM_OPENAI_KEY).toBe(LLM);
  });
});

describe('scanForSecrets', () => {
  it('is Boolean-only and detects either key', () => {
    expect(scanForSecrets(`prefix ${LLM} suffix`, KEYS)).toBe(true);
    expect(scanForSecrets(TTS, KEYS)).toBe(true);
    expect(scanForSecrets('ordinary payload', KEYS)).toBe(false);
    expect(scanForSecrets('', KEYS)).toBe(false);
  });

  it('ignores empty keys so a blank never matches everything', () => {
    expect(scanForSecrets('anything', [''])).toBe(false);
  });
});

describe('isCredentialWriteExchange', () => {
  it('permits only explicit credential writes', () => {
    expect(isCredentialWriteExchange('PUT', '/api/credentials/llm/openai')).toBe(true);
    expect(isCredentialWriteExchange('DELETE', '/api/credentials/llm/openai')).toBe(true);
    expect(isCredentialWriteExchange('POST', '/api/tts/settings')).toBe(true);
    expect(isCredentialWriteExchange('DELETE', '/api/tts/settings/key')).toBe(true);
  });

  it('keeps reads and all other traffic scannable as ordinary', () => {
    // The TTS settings GET must stay scanned even though the POST is exempt.
    expect(isCredentialWriteExchange('GET', '/api/tts/settings')).toBe(false);
    expect(isCredentialWriteExchange('GET', '/api/credentials/llm')).toBe(false);
    expect(isCredentialWriteExchange('GET', '/api/credentials/llm/openai')).toBe(false);
    expect(isCredentialWriteExchange('POST', '/api/llm-chat')).toBe(false);
    expect(isCredentialWriteExchange('POST', '/api/my-dictionaries/analyze')).toBe(false);
    expect(isCredentialWriteExchange('PUT', '/api/profiles/update')).toBe(false);
    expect(isCredentialWriteExchange('POST', '/api/tts/generate')).toBe(false);
  });
});

describe('urlPath', () => {
  it('extracts the pathname and survives garbage input', () => {
    expect(urlPath('http://localhost:9000/api/tts/settings?x=1')).toBe('/api/tts/settings');
    expect(urlPath('not a url')).toBe('not a url');
  });
});

describe('isRunOwnedTimestamp', () => {
  it('accepts only finite numbers at or after the exact run start', () => {
    expect(isRunOwnedTimestamp(1000, 1000)).toBe(true);
    expect(isRunOwnedTimestamp(1001, 1000)).toBe(true);
    // No lookback: one millisecond before the run is not owned.
    expect(isRunOwnedTimestamp(999, 1000)).toBe(false);
    expect(isRunOwnedTimestamp('1000', 1000)).toBe(false);
    expect(isRunOwnedTimestamp(undefined, 1000)).toBe(false);
    expect(isRunOwnedTimestamp(NaN, 1000)).toBe(false);
  });
});

describe('dictionaryCreationProved', () => {
  it('rejects idempotent replays of pre-existing rows', () => {
    const replay = { success: true, data: { created_at: 500, sentence_id: 'x' } };
    expect(dictionaryCreationProved(replay, 1000)).toBe(false);
  });

  it('accepts a row created inside the run', () => {
    const created = { success: true, data: { created_at: 1500 } };
    expect(dictionaryCreationProved(created, 1000)).toBe(true);
  });

  it('rejects malformed bodies', () => {
    expect(dictionaryCreationProved(null, 1000)).toBe(false);
    expect(dictionaryCreationProved({ success: true }, 1000)).toBe(false);
    expect(dictionaryCreationProved({ data: { created_at: '1500' } }, 1000)).toBe(false);
  });
});

describe('audioCreationProved', () => {
  it('proves creation only for uncached generation with an audio URL', () => {
    expect(audioCreationProved({ audioUrl: 'https://x', cached: false })).toBe(true);
    expect(audioCreationProved({ audioUrl: 'https://x' })).toBe(true);
    // A cache hit means the object pre-existed: never owned.
    expect(audioCreationProved({ audioUrl: 'https://x', cached: true })).toBe(false);
    expect(audioCreationProved({ cached: false })).toBe(false);
    expect(audioCreationProved(null)).toBe(false);
  });
});

describe('isNonEmptyBinaryCiphertext', () => {
  it('accepts only nonempty Uint8Array', () => {
    expect(isNonEmptyBinaryCiphertext(new Uint8Array([1, 2, 3]))).toBe(true);
    expect(isNonEmptyBinaryCiphertext(new Uint8Array([]))).toBe(false);
    expect(isNonEmptyBinaryCiphertext('ciphertext-as-string')).toBe(false);
    expect(isNonEmptyBinaryCiphertext({ some: 'object' })).toBe(false);
    expect(isNonEmptyBinaryCiphertext(null)).toBe(false);
    expect(isNonEmptyBinaryCiphertext(undefined)).toBe(false);
  });
});

describe('rowHasNoPlaintextKeyMaterial', () => {
  it('detects plaintext anywhere in the serialized row', () => {
    const dirty = JSON.stringify({ encrypted_api_key: 'binary', api_key: LLM });
    expect(rowHasNoPlaintextKeyMaterial(dirty, KEYS)).toBe(false);
    const clean = JSON.stringify({ encrypted_api_key: 'binary', provider: 'openai' });
    expect(rowHasNoPlaintextKeyMaterial(clean, KEYS)).toBe(true);
  });
});

describe('categorizeCleanupError', () => {
  it('maps error names to sanitized categories', () => {
    expect(categorizeCleanupError({ name: 'ConditionalCheckFailedException' })).toBe(
      'ownership-unproven',
    );
    expect(categorizeCleanupError({ name: 'ResourceNotFoundException' })).toBe('resource-missing');
    expect(categorizeCleanupError({ name: 'ProvisionedThroughputExceededException' })).toBe(
      'throttled-or-transient',
    );
    expect(categorizeCleanupError({ name: 'AccessDeniedException' })).toBe('access-denied');
    expect(categorizeCleanupError(new Error('raw'))).toBe('unknown');
    expect(categorizeCleanupError('string-error')).toBe('unknown');
  });
});

describe('cleanupSummaryIsSafe', () => {
  it('accepts well-formed count summaries', () => {
    expect(cleanupSummaryIsSafe(emptyCleanupOutcome())).toBe(true);
  });
});

describe('renderedSurfaceIsSafe', () => {
  it('blocks capture when key material is in text or any input value', () => {
    expect(renderedSurfaceIsSafe('ordinary page text', [''], KEYS)).toBe(true);
    expect(renderedSurfaceIsSafe(`page with ${LLM}`, [''], KEYS)).toBe(false);
    expect(renderedSurfaceIsSafe('clean text', ['', TTS], KEYS)).toBe(false);
    expect(renderedSurfaceIsSafe('clean text', ['draft-not-a-key'], KEYS)).toBe(true);
  });
});

describe('runSummaryIsSafe', () => {
  it('detects key material anywhere in the serialized summary', () => {
    const base: RunSummary = {
      gitSha: 'abc123',
      environmentLabel: 'local',
      startedAt: '2026-01-01T00:00:00Z',
      counts: { credentialWrites: 2, inferenceCalls: 3, ttsGenerations: 2, screenshots: 4 },
      cleanup: emptyCleanupOutcome(),
    };
    expect(runSummaryIsSafe(base, KEYS)).toBe(true);
    const dirty = { ...base, environmentLabel: `env-${TTS}` };
    expect(runSummaryIsSafe(dirty, KEYS)).toBe(false);
  });
});

// Round-2 regression coverage.
import {
  teardownIsAllowed,
  planProfileCleanup,
  ciphertextMatchesRunWrite,
  createScanTracker,
  scanTrackerIsClean,
  trackScan,
  hasAudioMagicBytes,
  checkNoRemoteBrowserOverrides,
  checkNoEndpointOverrides,
} from './byokSafety';

describe('teardownIsAllowed — zero mutations on rejected pins', () => {
  it('forbids all teardown unless preflight completed', () => {
    expect(teardownIsAllowed(false)).toBe(false);
    expect(teardownIsAllowed(true)).toBe(true);
  });
});

describe('planProfileCleanup', () => {
  it('never plans deletion — restore-only for provisioned fixtures, none otherwise', () => {
    expect(planProfileCleanup(true, true)).toBe('restore-only');
    expect(planProfileCleanup(false, true)).toBe('none');
    // Rejected pins: absolutely nothing.
    expect(planProfileCleanup(true, false)).toBe('none');
    expect(planProfileCleanup(false, false)).toBe('none');
  });
});

describe('ciphertextMatchesRunWrite', () => {
  it('matches only exact nonempty fingerprints', () => {
    expect(ciphertextMatchesRunWrite('aabbcc', 'aabbcc')).toBe(true);
    expect(ciphertextMatchesRunWrite('aabbcc', 'aabbcd')).toBe(false);
    expect(ciphertextMatchesRunWrite(null, 'aabbcc')).toBe(false);
    expect(ciphertextMatchesRunWrite('aabbcc', null)).toBe(false);
    expect(ciphertextMatchesRunWrite('', '')).toBe(false);
  });
});

describe('scan tracker', () => {
  it('a dropped scan is a failure even with no leak', () => {
    const tracker = createScanTracker();
    trackScan(tracker, 'clean text', KEYS);
    expect(scanTrackerIsClean(tracker)).toBe(true);
    tracker.failedCount += 1;
    expect(scanTrackerIsClean(tracker)).toBe(false);
  });

  it('detects leaks in tracked text including the synthetic key', () => {
    const tracker = createScanTracker();
    trackScan(tracker, 'payload with sk-live-llm-secret inside', KEYS);
    expect(scanTrackerIsClean(tracker)).toBe(false);
  });
});

describe('hasAudioMagicBytes', () => {
  it('accepts MPEG/ID3 and rejects error payloads', () => {
    expect(hasAudioMagicBytes(new Uint8Array([0x49, 0x44, 0x33, 0x04]))).toBe(true); // ID3
    expect(hasAudioMagicBytes(new Uint8Array([0xff, 0xfb, 0x90, 0x00]))).toBe(true); // MPEG sync
    expect(hasAudioMagicBytes(new Uint8Array([0x7b, 0x22, 0x65]))).toBe(false); // '{"e' JSON error
    expect(hasAudioMagicBytes(new Uint8Array([0x3c, 0x68, 0x74]))).toBe(false); // '<ht' HTML error
    expect(hasAudioMagicBytes(new Uint8Array([]))).toBe(false);
  });
});

describe('remote browser and endpoint override rejection', () => {
  it('rejects remote-browser overrides', () => {
    expect(checkNoRemoteBrowserOverrides({ PW_TEST_CONNECT_WS_ENDPOINT: 'ws://x' }).length).toBe(1);
    expect(checkNoRemoteBrowserOverrides({}).length).toBe(0);
    expect(checkNoRemoteBrowserOverrides({ PW_TEST_CONNECT_WS_ENDPOINT: '' }).length).toBe(0);
  });

  it('rejects AWS endpoint overrides', () => {
    expect(checkNoEndpointOverrides({ AWS_ENDPOINT_URL: 'http://localhost:4566' }).length).toBe(1);
    expect(checkNoEndpointOverrides({ AWS_ENDPOINT_URL_DYNAMODB: 'http://x' }).length).toBe(1);
    expect(checkNoEndpointOverrides({}).length).toBe(0);
  });
});

describe('credential-write classification of native key submissions', () => {
  it('exempts both legitimate native key submissions and rejects ordinary key carriage', () => {
    // The exact paths apiFetch constructs (with the /api prefix applied).
    expect(isCredentialWriteExchange('PUT', '/api/credentials/llm/openai')).toBe(true);
    expect(isCredentialWriteExchange('POST', '/api/tts/settings')).toBe(true);
    // Ordinary requests carrying key material must never be exempt.
    expect(isCredentialWriteExchange('POST', '/api/llm-chat')).toBe(false);
    expect(isCredentialWriteExchange('PUT', '/api/profiles/update')).toBe(false);
    expect(isCredentialWriteExchange('POST', '/api/tts/generate')).toBe(false);
    expect(isCredentialWriteExchange('GET', '/api/tts/settings')).toBe(false);
  });
});
