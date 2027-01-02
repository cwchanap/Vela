import { describe, test, expect, beforeEach, afterEach, vi } from 'bun:test';

const mockLlmCredentials = {
  get: vi.fn(),
  getRevocationGeneration: vi.fn(),
  listConfiguredProviders: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
};

vi.mock('../src/dynamodb', () => ({
  llmCredentials: mockLlmCredentials,
}));

const { CredentialConfigError, encryptApiKey, decryptApiKey, resolveLlmApiKey } =
  await import('../src/credentials');
const { sanitizeError, extractErrorName } = await import('../src/utils/sanitize-error');

const MASTER_KEY_HEX = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const FIXED_STORED_VALUE_HEX =
  '000102030405060708090a0bb8a4e6d6ac626804dabbdc866b43398a347bb86fad80b672ee6cfceec8c4bbc4';
const encoder = new TextEncoder();

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = Number.parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

function llmContext(userId = 'test-user-id', provider: 'openai' | 'google' = 'openai') {
  return { userId, purpose: 'llm' as const, provider };
}

function ttsContext(userId = 'test-user-id', provider: 'openai' | 'elevenlabs' = 'openai') {
  return { userId, purpose: 'tts' as const, provider };
}

describe('credential encryption helpers', () => {
  const originalMasterKey = process.env.CREDENTIALS_MASTER_KEY;

  beforeEach(() => {
    process.env.CREDENTIALS_MASTER_KEY = MASTER_KEY_HEX;
    vi.clearAllMocks();
    mockLlmCredentials.get.mockReset();
    mockLlmCredentials.getRevocationGeneration.mockReset();
    // Rows without a stored fence read back as null on both sides.
    mockLlmCredentials.getRevocationGeneration.mockResolvedValue(null);
  });

  afterEach(() => {
    if (originalMasterKey === undefined) {
      delete process.env.CREDENTIALS_MASTER_KEY;
    } else {
      process.env.CREDENTIALS_MASTER_KEY = originalMasterKey;
    }
  });

  test('round-trips a key for both LLM and TTS contexts after trimming', async () => {
    const llmCiphertext = await encryptApiKey(llmContext('user-1', 'openai'), '  sk-llm-secret\n');
    const ttsCiphertext = await encryptApiKey(ttsContext('user-1', 'openai'), '\t sk-tts-secret  ');

    expect(llmCiphertext).toBeInstanceOf(Uint8Array);
    expect(ttsCiphertext).toBeInstanceOf(Uint8Array);
    expect(await decryptApiKey(llmContext('user-1', 'openai'), llmCiphertext)).toBe(
      'sk-llm-secret',
    );
    expect(await decryptApiKey(ttsContext('user-1', 'openai'), ttsCiphertext)).toBe(
      'sk-tts-secret',
    );
  });

  test('decrypts the fixed design §3.1 stored value to its expected UTF-8 key', async () => {
    const stored = hexToBytes(FIXED_STORED_VALUE_HEX);

    await expect(
      decryptApiKey({ userId: 'user-a', purpose: 'llm', provider: 'openai' }, stored),
    ).resolves.toBe('synthetic-key-é');
  });

  test('produces different stored values for repeated saves of the same key', async () => {
    const first = await encryptApiKey(llmContext(), 'same-api-key');
    const second = await encryptApiKey(llmContext(), 'same-api-key');

    expect(first).not.toEqual(second);
    expect(await decryptApiKey(llmContext(), first)).toBe('same-api-key');
    expect(await decryptApiKey(llmContext(), second)).toBe('same-api-key');
  });

  test('rejects decryption under another user, purpose, or provider', async () => {
    const ciphertext = await encryptApiKey(llmContext('user-a', 'openai'), 'bound-secret');

    await expect(decryptApiKey(llmContext('user-b', 'openai'), ciphertext)).rejects.toThrow();
    await expect(decryptApiKey(ttsContext('user-a', 'openai'), ciphertext)).rejects.toThrow();
    await expect(decryptApiKey(llmContext('user-a', 'google'), ciphertext)).rejects.toThrow();
  });

  test('rejects tampered nonce, tag, or ciphertext bytes', async () => {
    const ciphertext = await encryptApiKey(llmContext(), 'tamper-secret');

    for (const index of [0, 12, ciphertext.byteLength - 1]) {
      const tampered = new Uint8Array(ciphertext);
      tampered[index] = (tampered[index] ?? 0) ^ 0x01;
      await expect(decryptApiKey(llmContext(), tampered)).rejects.toThrow();
    }
  });

  test('rejects stored values shorter than 29 bytes', async () => {
    await expect(decryptApiKey(llmContext(), new Uint8Array(0))).rejects.toThrow();
    await expect(decryptApiKey(llmContext(), new Uint8Array(28))).rejects.toThrow();
  });

  test('rejects decryption under a different valid 64-hex master key', async () => {
    const ciphertext = await encryptApiKey(llmContext(), 'rotated-secret');
    process.env.CREDENTIALS_MASTER_KEY = 'ff'.repeat(32);

    let caught: unknown;
    try {
      await decryptApiKey(llmContext(), ciphertext);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(CredentialConfigError);
    expect(sanitizeError(caught, 'credential_crypto').errorName).toBe('Error');
  });

  test('decrypts a Uint8Array view with a non-zero byteOffset', async () => {
    const ciphertext = await encryptApiKey(llmContext(), 'slice-secret');
    const padded = new Uint8Array(ciphertext.byteLength + 10);
    padded.fill(0xaa);
    padded.set(ciphertext, 5);
    const view = padded.subarray(5, 5 + ciphertext.byteLength);

    expect(view.byteOffset).toBe(5);
    await expect(decryptApiKey(llmContext(), view)).resolves.toBe('slice-secret');
  });

  test('accepts the inclusive 1 and 4,096 UTF-8 byte boundaries', async () => {
    const minCipher = await encryptApiKey(llmContext(), 'x');
    const maxAsciiCipher = await encryptApiKey(llmContext(), 'a'.repeat(4096));
    // 2,048 two-byte characters are exactly 4,096 UTF-8 bytes.
    const maxUtf8Cipher = await encryptApiKey(llmContext(), 'é'.repeat(2048));

    expect(await decryptApiKey(llmContext(), minCipher)).toBe('x');
    expect(await decryptApiKey(llmContext(), maxAsciiCipher)).toBe('a'.repeat(4096));
    expect(await decryptApiKey(llmContext(), maxUtf8Cipher)).toBe('é'.repeat(2048));
  });

  test('rejects blank and oversized keys by UTF-8 byte length', async () => {
    await expect(encryptApiKey(llmContext(), '   \n\t')).rejects.toThrow(
      'API key must be between 1 and 4,096 bytes',
    );
    await expect(encryptApiKey(llmContext(), 'a'.repeat(4097))).rejects.toThrow(
      'API key must be between 1 and 4,096 bytes',
    );
    // 2,049 two-byte characters are 4,098 UTF-8 bytes despite being fewer JS characters.
    await expect(encryptApiKey(llmContext(), 'é'.repeat(2049))).rejects.toThrow(
      'API key must be between 1 and 4,096 bytes',
    );
  });

  test('rejects missing, too-short, too-long, or non-hex master keys without returning plaintext', async () => {
    const validCiphertext = await encryptApiKey(llmContext(), 'secret-api-key');
    const invalidKeys: Array<string | undefined> = [
      undefined,
      '',
      '   ',
      'ab'.repeat(31),
      'ab'.repeat(33),
      'zz'.repeat(32),
      `0x${'ab'.repeat(31)}`,
      `${'a'.repeat(63)} `,
      `${'a'.repeat(32)} ${'a'.repeat(31)}`,
    ];

    for (const candidate of invalidKeys) {
      if (candidate === undefined) {
        delete process.env.CREDENTIALS_MASTER_KEY;
      } else {
        process.env.CREDENTIALS_MASTER_KEY = candidate;
      }

      await expect(encryptApiKey(llmContext(), 'secret-api-key')).rejects.toBeInstanceOf(
        CredentialConfigError,
      );
      await expect(decryptApiKey(llmContext(), validCiphertext)).rejects.toBeInstanceOf(
        CredentialConfigError,
      );
      try {
        await encryptApiKey(llmContext(), 'secret-api-key');
      } catch (error) {
        expect(sanitizeError(error, 'credential_crypto')).toEqual({
          operation: 'credential_crypto',
          errorName: 'CredentialConfigError',
          category: 'credential_crypto',
        });
      }
    }
  });

  test('trims surrounding whitespace on a valid master key', async () => {
    process.env.CREDENTIALS_MASTER_KEY = `  ${MASTER_KEY_HEX.toUpperCase()}\n`;

    const ciphertext = await encryptApiKey(llmContext(), 'secret-api-key');

    await expect(decryptApiKey(llmContext(), ciphertext)).resolves.toBe('secret-api-key');
  });

  test('resolveLlmApiKey returns null for absent rows and missing ciphertext', async () => {
    mockLlmCredentials.get.mockResolvedValueOnce(undefined);
    await expect(resolveLlmApiKey('test-user-id', 'openai')).resolves.toBeNull();

    mockLlmCredentials.get.mockResolvedValueOnce({
      user_id: 'test-user-id',
      provider: 'openai',
    });
    await expect(resolveLlmApiKey('test-user-id', 'openai')).resolves.toBeNull();

    expect(mockLlmCredentials.get).toHaveBeenCalledTimes(2);
    expect(mockLlmCredentials.get).toHaveBeenNthCalledWith(1, 'test-user-id', 'openai');
    expect(mockLlmCredentials.get).toHaveBeenNthCalledWith(2, 'test-user-id', 'openai');
    expect(mockLlmCredentials.getRevocationGeneration).not.toHaveBeenCalled();
  });

  test('resolveLlmApiKey decrypts binary ciphertext with the Cognito subject context', async () => {
    const ciphertext = await encryptApiKey(llmContext('test-user-id', 'openai'), 'stored-key');
    mockLlmCredentials.get.mockResolvedValueOnce({
      user_id: 'test-user-id',
      provider: 'openai',
      encrypted_api_key: ciphertext,
    });

    await expect(resolveLlmApiKey('test-user-id', 'openai')).resolves.toBe('stored-key');
  });

  test('resolveLlmApiKey treats malformed or empty ciphertext rows as absent', async () => {
    for (const encryptedApiKey of [null, 'stored-ciphertext', new Uint8Array(), 42]) {
      mockLlmCredentials.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'openai',
        encrypted_api_key: encryptedApiKey,
      });
      await expect(resolveLlmApiKey('test-user-id', 'openai')).resolves.toBeNull();
    }

    expect(mockLlmCredentials.get).toHaveBeenCalledTimes(4);
    expect(mockLlmCredentials.getRevocationGeneration).not.toHaveBeenCalled();
  });

  test('resolveLlmApiKey propagates decryption failures without plaintext fallback', async () => {
    mockLlmCredentials.get.mockResolvedValueOnce({
      user_id: 'test-user-id',
      provider: 'openai',
      encrypted_api_key: encoder.encode('not-valid-aes-gcm-ciphertext-value'),
    });

    await expect(resolveLlmApiKey('test-user-id', 'openai')).rejects.toThrow();
  });

  test('resolveLlmApiKey decrypts every resolution and does not cache plaintext', async () => {
    const firstCipher = await encryptApiKey(llmContext('test-user-id', 'openai'), 'first-key');
    const secondCipher = await encryptApiKey(llmContext('test-user-id', 'openai'), 'second-key');
    mockLlmCredentials.get
      .mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'openai',
        encrypted_api_key: firstCipher,
      })
      .mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'openai',
        encrypted_api_key: secondCipher,
      });

    await expect(resolveLlmApiKey('test-user-id', 'openai')).resolves.toBe('first-key');
    await expect(resolveLlmApiKey('test-user-id', 'openai')).resolves.toBe('second-key');
  });

  test('resolveLlmApiKey returns plaintext when the fence is unchanged across decrypt', async () => {
    const ciphertext = await encryptApiKey(llmContext('test-user-id', 'openai'), 'fenced-key');
    mockLlmCredentials.get.mockResolvedValueOnce({
      user_id: 'test-user-id',
      provider: 'openai',
      encrypted_api_key: ciphertext,
      revocation_generation: 3,
    });
    mockLlmCredentials.getRevocationGeneration.mockResolvedValueOnce(3);

    await expect(resolveLlmApiKey('test-user-id', 'openai')).resolves.toBe('fenced-key');
    expect(mockLlmCredentials.getRevocationGeneration).toHaveBeenCalledWith(
      'test-user-id',
      'openai',
    );
  });

  test('resolveLlmApiKey discards plaintext when removal advanced the fence during decrypt', async () => {
    // The record snapshot carries generation 1, but a confirmed removal
    // landed while decrypt ran and the fence now reads 2: the decrypted
    // superseded plaintext must never reach the provider.
    const ciphertext = await encryptApiKey(llmContext('test-user-id', 'openai'), 'superseded-key');
    mockLlmCredentials.get.mockResolvedValueOnce({
      user_id: 'test-user-id',
      provider: 'openai',
      encrypted_api_key: ciphertext,
      revocation_generation: 1,
    });
    mockLlmCredentials.getRevocationGeneration.mockResolvedValueOnce(2);

    await expect(resolveLlmApiKey('test-user-id', 'openai')).resolves.toBeNull();
  });

  test('resolveLlmApiKey treats a fence-only re-read mismatch on absent attributes as equal', async () => {
    // Legacy rows carry no revocation_generation attribute; both the record
    // field and the fence read normalize that absence to null.
    const ciphertext = await encryptApiKey(llmContext('test-user-id', 'openai'), 'legacy-key');
    mockLlmCredentials.get.mockResolvedValueOnce({
      user_id: 'test-user-id',
      provider: 'openai',
      encrypted_api_key: ciphertext,
    });
    mockLlmCredentials.getRevocationGeneration.mockResolvedValueOnce(null);

    await expect(resolveLlmApiKey('test-user-id', 'openai')).resolves.toBe('legacy-key');
  });

  test('resolveLlmApiKey propagates a fence read failure instead of trusting the snapshot', async () => {
    const ciphertext = await encryptApiKey(llmContext('test-user-id', 'openai'), 'guarded-key');
    mockLlmCredentials.get.mockResolvedValueOnce({
      user_id: 'test-user-id',
      provider: 'openai',
      encrypted_api_key: ciphertext,
    });
    mockLlmCredentials.getRevocationGeneration.mockRejectedValueOnce(
      new Error('DynamoDB operation failed'),
    );

    await expect(resolveLlmApiKey('test-user-id', 'openai')).rejects.toThrow(
      'DynamoDB operation failed',
    );
  });
});

describe('shared error sanitization', () => {
  test('redacts secret-bearing error names and messages while preserving the category', () => {
    const SECRET_MARKER = 'sk-secret-bearing-error-XYZ';
    const hostileError = new Error(`upstream body contained ${SECRET_MARKER}`);
    hostileError.name = `HostileError:${SECRET_MARKER}`;

    const sanitized = sanitizeError(hostileError, 'credential_crypto');

    expect(sanitized).toEqual({
      operation: 'credential_crypto',
      errorName: 'UnknownError',
      category: 'credential_crypto',
    });
    expect(JSON.stringify(sanitized)).not.toContain(SECRET_MARKER);
  });

  test('allows CredentialConfigError without exposing its message', () => {
    const SECRET_MARKER = 'sk-config-message-secret-XYZ';
    const error = new CredentialConfigError(`bad key ${SECRET_MARKER}`);

    const sanitized = sanitizeError(error, 'credential_crypto');

    expect(sanitized).toEqual({
      operation: 'credential_crypto',
      errorName: 'CredentialConfigError',
      category: 'credential_crypto',
    });
    expect(JSON.stringify(sanitized)).not.toContain(SECRET_MARKER);
    expect(sanitized).not.toHaveProperty('errorMessage');
  });

  test('redacts removed KMS-only error names', () => {
    for (const name of [
      'DependencyTimeoutException',
      'DisabledException',
      'InvalidArnException',
      'InvalidCiphertextException',
      'InvalidKeyUsageException',
      'KeyUnavailableException',
      'KMSInternalException',
      'KMSInvalidStateException',
      'NotFoundException',
    ]) {
      const error = new Error('details');
      error.name = name;
      expect(sanitizeError(error, 'credential_crypto').errorName).toBe('UnknownError');
    }
  });

  test('allows stable DynamoDB error names without exposing their messages', () => {
    const SECRET_MARKER = 'sk-dynamodb-message-secret-XYZ';
    for (const name of [
      'AccessDeniedException',
      'LimitExceededException',
      'ResourceNotFoundException',
      'ValidationException',
      'ProvisionedThroughputExceededException',
      'TransactionCanceledException',
      'InternalServerError',
      'ServiceUnavailableException',
      'ConditionalCheckFailedException',
    ]) {
      const error = new Error(`DynamoDB response included ${SECRET_MARKER}`);
      error.name = name;
      const sanitized = sanitizeError(error, 'dynamodb');
      expect(sanitized.errorName).toBe(name);
      expect(JSON.stringify(sanitized)).not.toContain(SECRET_MARKER);
    }
  });

  test('extractErrorName reads Error and error-like names but falls back safely', () => {
    expect(extractErrorName(new TypeError('bad'))).toBe('TypeError');
    expect(extractErrorName({ name: 'CustomError' })).toBe('CustomError');
    expect(extractErrorName(null)).toBe('UnknownError');
  });
});
