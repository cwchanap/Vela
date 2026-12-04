import { describe, test, expect, beforeEach, afterEach, vi } from 'bun:test';
import { KMSClient } from '@aws-sdk/client-kms';

const mockLlmCredentials = {
  get: vi.fn(),
  getRevocationGeneration: vi.fn(),
  listConfiguredProviders: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
};

const globalMock = globalThis as typeof globalThis & {
  __kmsMockSend?: ReturnType<typeof vi.fn>;
  __kmsMockEncryptCommand?: ReturnType<typeof vi.fn>;
  __kmsMockDecryptCommand?: ReturnType<typeof vi.fn>;
};

vi.mock('@aws-sdk/client-kms', () => ({
  KMSClient: vi.fn().mockImplementation(() => ({
    send: (...args: unknown[]) => globalMock.__kmsMockSend?.(...args),
  })),
  EncryptCommand: vi.fn().mockImplementation((input: unknown) => {
    globalMock.__kmsMockEncryptCommand?.(input);
    return { input, _type: 'Encrypt' };
  }),
  DecryptCommand: vi.fn().mockImplementation((input: unknown) => {
    globalMock.__kmsMockDecryptCommand?.(input);
    return { input, _type: 'Decrypt' };
  }),
}));

vi.mock('../src/dynamodb', () => ({
  llmCredentials: mockLlmCredentials,
}));

const { encryptApiKey, decryptApiKey, resolveLlmApiKey } = await import('../src/credentials');
const { sanitizeError, extractErrorName } = await import('../src/utils/sanitize-error');

const KMS_ARN = 'arn:aws:kms:us-east-1:123456789012:key/test-credentials-key';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function context(userId = 'test-user-id') {
  return { userId, purpose: 'llm' as const, provider: 'openai' as const };
}

describe('credential encryption helpers', () => {
  const originalKmsArn = process.env.CREDENTIALS_KMS_KEY_ARN;
  let mockSend: ReturnType<typeof vi.fn>;
  let mockEncryptCommand: ReturnType<typeof vi.fn>;
  let mockDecryptCommand: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    process.env.CREDENTIALS_KMS_KEY_ARN = KMS_ARN;
    mockSend = vi.fn().mockImplementation(async (command: { _type: string }) => {
      if (command._type === 'Encrypt') {
        return { CiphertextBlob: encoder.encode('kms-ciphertext') };
      }
      if (command._type === 'Decrypt') {
        return { Plaintext: encoder.encode('decrypted-api-key') };
      }
      throw new Error('unexpected KMS command');
    });
    mockEncryptCommand = vi.fn();
    mockDecryptCommand = vi.fn();
    globalMock.__kmsMockSend = mockSend;
    globalMock.__kmsMockEncryptCommand = mockEncryptCommand;
    globalMock.__kmsMockDecryptCommand = mockDecryptCommand;
    vi.clearAllMocks();
    mockLlmCredentials.get.mockReset();
    mockLlmCredentials.getRevocationGeneration.mockReset();
    // Rows without a stored fence read back as null on both sides.
    mockLlmCredentials.getRevocationGeneration.mockResolvedValue(null);
  });

  afterEach(() => {
    if (originalKmsArn === undefined) {
      delete process.env.CREDENTIALS_KMS_KEY_ARN;
    } else {
      process.env.CREDENTIALS_KMS_KEY_ARN = originalKmsArn;
    }
  });

  test('constructs the KMS client in the key ARN region, not AWS_REGION', async () => {
    const originalRegion = process.env.AWS_REGION;
    process.env.AWS_REGION = 'eu-central-1';
    try {
      await encryptApiKey(context(), 'secret-api-key');
    } finally {
      if (originalRegion === undefined) delete process.env.AWS_REGION;
      else process.env.AWS_REGION = originalRegion;
    }

    expect(KMSClient).toHaveBeenCalledWith({ region: 'us-east-1' });
  });

  test('encryptApiKey trims the submitted key and passes the exact encryption context', async () => {
    const result = await encryptApiKey(context(), '  secret-api-key\n');

    expect(result).toEqual(encoder.encode('kms-ciphertext'));
    expect(mockEncryptCommand).toHaveBeenCalledTimes(1);
    const input = mockEncryptCommand.mock.calls[0][0] as {
      KeyId: string;
      Plaintext: Uint8Array;
      EncryptionContext: Record<string, string>;
    };
    expect(input.KeyId).toBe(KMS_ARN);
    expect(decoder.decode(input.Plaintext)).toBe('secret-api-key');
    expect(input.EncryptionContext).toEqual({
      app: 'vela',
      userId: 'test-user-id',
      purpose: 'llm',
      provider: 'openai',
    });
  });

  test('decryptApiKey passes the exact same encryption context to KMS', async () => {
    const ciphertext = encoder.encode('ciphertext');
    const plaintext = await decryptApiKey(context('test-user-id'), ciphertext);

    expect(plaintext).toBe('decrypted-api-key');
    expect(mockDecryptCommand).toHaveBeenCalledTimes(1);
    const input = mockDecryptCommand.mock.calls[0][0] as {
      KeyId: string;
      CiphertextBlob: Uint8Array;
      EncryptionContext: Record<string, string>;
    };
    expect(input.KeyId).toBe(KMS_ARN);
    expect(input.CiphertextBlob).toBe(ciphertext);
    expect(input.EncryptionContext).toEqual({
      app: 'vela',
      userId: 'test-user-id',
      purpose: 'llm',
      provider: 'openai',
    });
  });

  test('encryptApiKey accepts the inclusive 1 and 4,096 UTF-8 byte boundaries', async () => {
    await encryptApiKey(context(), 'x');
    await encryptApiKey(context(), 'a'.repeat(4096));
    // 2,048 two-byte characters are exactly 4,096 UTF-8 bytes.
    await encryptApiKey(context(), 'é'.repeat(2048));

    expect(mockEncryptCommand).toHaveBeenCalledTimes(3);
  });

  test('encryptApiKey rejects blank and oversized keys by UTF-8 byte length', async () => {
    await expect(encryptApiKey(context(), '   \n\t')).rejects.toThrow(
      'API key must be between 1 and 4,096 bytes',
    );
    await expect(encryptApiKey(context(), 'a'.repeat(4097))).rejects.toThrow(
      'API key must be between 1 and 4,096 bytes',
    );
    // 2,049 two-byte characters are 4,098 UTF-8 bytes despite being fewer JS characters.
    await expect(encryptApiKey(context(), 'é'.repeat(2049))).rejects.toThrow(
      'API key must be between 1 and 4,096 bytes',
    );

    expect(mockSend).not.toHaveBeenCalled();
  });

  test('missing CREDENTIALS_KMS_KEY_ARN fails safely without a KMS request or plaintext fallback', async () => {
    delete process.env.CREDENTIALS_KMS_KEY_ARN;

    await expect(encryptApiKey(context(), 'secret-api-key')).rejects.toThrow(
      'Credential KMS key is not configured',
    );
    await expect(decryptApiKey(context(), encoder.encode('ciphertext'))).rejects.toThrow(
      'Credential KMS key is not configured',
    );
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('resolveLlmApiKey returns null for absent rows and ciphertext without decrypting metadata', async () => {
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
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('resolveLlmApiKey decrypts binary ciphertext with the Cognito subject context', async () => {
    const ciphertext = encoder.encode('stored-ciphertext');
    mockLlmCredentials.get.mockResolvedValueOnce({
      user_id: 'test-user-id',
      provider: 'openai',
      encrypted_api_key: ciphertext,
    });

    await expect(resolveLlmApiKey('test-user-id', 'openai')).resolves.toBe('decrypted-api-key');

    const input = mockDecryptCommand.mock.calls[0][0] as {
      CiphertextBlob: Uint8Array;
      EncryptionContext: Record<string, string>;
    };
    expect(input.CiphertextBlob).toBe(ciphertext);
    expect(input.EncryptionContext).toEqual({
      app: 'vela',
      userId: 'test-user-id',
      purpose: 'llm',
      provider: 'openai',
    });
  });

  test('KMS encrypt/decrypt responses without binary payloads fail closed', async () => {
    mockSend.mockResolvedValueOnce({});
    await expect(encryptApiKey(context(), 'secret-api-key')).rejects.toThrow(
      'KMS encryption did not return ciphertext',
    );

    mockSend.mockResolvedValueOnce({});
    await expect(decryptApiKey(context(), encoder.encode('ciphertext'))).rejects.toThrow(
      'KMS decryption did not return plaintext',
    );
  });

  test('resolveLlmApiKey treats malformed or empty ciphertext rows as absent without KMS', async () => {
    for (const encryptedApiKey of [null, 'stored-ciphertext', new Uint8Array(), 42]) {
      mockLlmCredentials.get.mockResolvedValueOnce({
        user_id: 'test-user-id',
        provider: 'openai',
        encrypted_api_key: encryptedApiKey,
      });
      await expect(resolveLlmApiKey('test-user-id', 'openai')).resolves.toBeNull();
    }

    expect(mockLlmCredentials.get).toHaveBeenCalledTimes(4);
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('KMS resolution failures propagate without plaintext fallback', async () => {
    mockLlmCredentials.get.mockResolvedValueOnce({
      user_id: 'test-user-id',
      provider: 'openai',
      encrypted_api_key: encoder.encode('stored-ciphertext'),
    });
    mockSend.mockRejectedValueOnce(new Error('InvalidCiphertextException'));

    await expect(resolveLlmApiKey('test-user-id', 'openai')).rejects.toThrow(
      'InvalidCiphertextException',
    );
  });
  test('resolveLlmApiKey decrypts every resolution and does not cache plaintext', async () => {
    const ciphertext = encoder.encode('stored-ciphertext');
    mockLlmCredentials.get.mockResolvedValue({
      user_id: 'test-user-id',
      provider: 'openai',
      encrypted_api_key: ciphertext,
    });
    mockSend
      .mockResolvedValueOnce({ Plaintext: encoder.encode('first-key') })
      .mockResolvedValueOnce({ Plaintext: encoder.encode('second-key') });

    await expect(resolveLlmApiKey('test-user-id', 'openai')).resolves.toBe('first-key');
    await expect(resolveLlmApiKey('test-user-id', 'openai')).resolves.toBe('second-key');
    expect(mockDecryptCommand).toHaveBeenCalledTimes(2);
  });

  test('resolveLlmApiKey returns plaintext when the fence is unchanged across decrypt', async () => {
    mockLlmCredentials.get.mockResolvedValueOnce({
      user_id: 'test-user-id',
      provider: 'openai',
      encrypted_api_key: encoder.encode('stored-ciphertext'),
      revocation_generation: 3,
    });
    mockLlmCredentials.getRevocationGeneration.mockResolvedValueOnce(3);

    await expect(resolveLlmApiKey('test-user-id', 'openai')).resolves.toBe('decrypted-api-key');
    expect(mockLlmCredentials.getRevocationGeneration).toHaveBeenCalledWith(
      'test-user-id',
      'openai',
    );
  });

  test('resolveLlmApiKey discards plaintext when removal advanced the fence during decrypt', async () => {
    // The record snapshot carries generation 1, but a confirmed removal
    // landed while KMS ran and the fence now reads 2: the decrypted
    // superseded plaintext must never reach the provider.
    mockLlmCredentials.get.mockResolvedValueOnce({
      user_id: 'test-user-id',
      provider: 'openai',
      encrypted_api_key: encoder.encode('stored-ciphertext'),
      revocation_generation: 1,
    });
    mockLlmCredentials.getRevocationGeneration.mockResolvedValueOnce(2);

    await expect(resolveLlmApiKey('test-user-id', 'openai')).resolves.toBeNull();
    expect(mockDecryptCommand).toHaveBeenCalledTimes(1);
  });

  test('resolveLlmApiKey treats a fence-only re-read mismatch on absent attributes as equal', async () => {
    // Legacy rows carry no revocation_generation attribute; both the record
    // field and the fence read normalize that absence to null.
    mockLlmCredentials.get.mockResolvedValueOnce({
      user_id: 'test-user-id',
      provider: 'openai',
      encrypted_api_key: encoder.encode('stored-ciphertext'),
    });
    mockLlmCredentials.getRevocationGeneration.mockResolvedValueOnce(null);

    await expect(resolveLlmApiKey('test-user-id', 'openai')).resolves.toBe('decrypted-api-key');
  });

  test('resolveLlmApiKey propagates a fence read failure instead of trusting the snapshot', async () => {
    mockLlmCredentials.get.mockResolvedValueOnce({
      user_id: 'test-user-id',
      provider: 'openai',
      encrypted_api_key: encoder.encode('stored-ciphertext'),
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

    const sanitized = sanitizeError(hostileError, 'credential_kms');

    expect(sanitized).toEqual({
      operation: 'credential_kms',
      errorName: 'UnknownError',
      category: 'credential_kms',
    });
    expect(JSON.stringify(sanitized)).not.toContain(SECRET_MARKER);
  });

  test('allows stable KMS error names without exposing their messages', () => {
    const SECRET_MARKER = 'sk-kms-message-secret-XYZ';
    const kmsError = new Error(`KMS response included ${SECRET_MARKER}`);
    kmsError.name = 'InvalidCiphertextException';

    const sanitized = sanitizeError(kmsError, 'credential_kms');

    expect(sanitized.errorName).toBe('InvalidCiphertextException');
    expect(JSON.stringify(sanitized)).not.toContain(SECRET_MARKER);
    expect(sanitized).not.toHaveProperty('errorMessage');
  });

  test('allows stable DynamoDB error names without exposing their messages', () => {
    const SECRET_MARKER = 'sk-dynamodb-message-secret-XYZ';
    for (const name of [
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
