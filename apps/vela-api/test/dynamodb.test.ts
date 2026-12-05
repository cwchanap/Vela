import { describe, test, expect, beforeEach, vi } from 'bun:test';
import type { TranslateConfig } from '@aws-sdk/lib-dynamodb';

let mockSend: ReturnType<typeof vi.fn>;
let mockScanCommand: ReturnType<typeof vi.fn>;
let mockPutCommand: ReturnType<typeof vi.fn>;
let mockQueryCommand: ReturnType<typeof vi.fn>;
let mockBatchWriteCommand: ReturnType<typeof vi.fn>;
let mockGetCommand: ReturnType<typeof vi.fn>;
let mockUpdateCommand: ReturnType<typeof vi.fn>;
let mockDeleteCommand: ReturnType<typeof vi.fn>;
let vocabulary: typeof import('../src/dynamodb').vocabulary;
let sentences: typeof import('../src/dynamodb').sentences;
let savedSentences: typeof import('../src/dynamodb').savedSentences;
let userVocabularyProgress: typeof import('../src/dynamodb').userVocabularyProgress;
let profiles: typeof import('../src/dynamodb').profiles;
let isValidProfileRevision: typeof import('../src/dynamodb').isValidProfileRevision;
let COMMITTED_WITHOUT_PROJECTION: typeof import('../src/dynamodb').COMMITTED_WITHOUT_PROJECTION;
let gameSessions: typeof import('../src/dynamodb').gameSessions;
let dailyProgress: typeof import('../src/dynamodb').dailyProgress;
let myDictionaries: typeof import('../src/dynamodb').myDictionaries;
let ttsSettings: typeof import('../src/dynamodb').ttsSettings;
let llmCredentials: typeof import('../src/dynamodb').llmCredentials;
// eslint-disable-next-line no-unused-vars
let wrapCredentialNumber: (value: string) => unknown;
const globalMock = globalThis as typeof globalThis & {
  __dynamoMockSend?: ReturnType<typeof vi.fn>;
  __dynamoMockPutCommand?: ReturnType<typeof vi.fn>;
  __dynamoMockQueryCommand?: ReturnType<typeof vi.fn>;
  __dynamoMockScanCommand?: ReturnType<typeof vi.fn>;
  __dynamoMockBatchWriteCommand?: ReturnType<typeof vi.fn>;
  __dynamoMockGetCommand?: ReturnType<typeof vi.fn>;
  __dynamoMockUpdateCommand?: ReturnType<typeof vi.fn>;
  __dynamoMockDeleteCommand?: ReturnType<typeof vi.fn>;
  __dynamoDocumentClientBases?: Array<{ client: unknown; config?: TranslateConfig }>;
};
globalMock.__dynamoDocumentClientBases = [];

vi.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: {
    from: vi.fn((_client: unknown, config?: TranslateConfig) => {
      globalMock.__dynamoDocumentClientBases?.push({ client: _client, config });
      const wrapNumbers = config?.unmarshallOptions?.wrapNumbers;
      if (typeof wrapNumbers === 'function') wrapCredentialNumber = wrapNumbers;
      return { send: (...args: any[]) => globalMock.__dynamoMockSend?.(...args) };
    }),
  },
  ScanCommand: vi.fn().mockImplementation((input: any) => {
    if (!globalMock.__dynamoMockScanCommand) {
      globalMock.__dynamoMockScanCommand = vi.fn();
    }
    globalMock.__dynamoMockScanCommand(input);
    return { input };
  }),
  PutCommand: vi.fn().mockImplementation((input: any) => {
    if (!globalMock.__dynamoMockPutCommand) {
      globalMock.__dynamoMockPutCommand = vi.fn();
    }
    globalMock.__dynamoMockPutCommand(input);
    return { input };
  }),
  QueryCommand: vi.fn().mockImplementation((input: any) => {
    if (!globalMock.__dynamoMockQueryCommand) {
      globalMock.__dynamoMockQueryCommand = vi.fn();
    }
    globalMock.__dynamoMockQueryCommand(input);
    return { input };
  }),
  GetCommand: vi.fn().mockImplementation((input: any) => {
    if (!globalMock.__dynamoMockGetCommand) {
      globalMock.__dynamoMockGetCommand = vi.fn();
    }
    globalMock.__dynamoMockGetCommand(input);
    return { input };
  }),
  BatchGetCommand: vi.fn().mockImplementation((input: any) => {
    return { input };
  }),
  BatchWriteCommand: vi.fn().mockImplementation((input: any) => {
    if (!globalMock.__dynamoMockBatchWriteCommand) {
      globalMock.__dynamoMockBatchWriteCommand = vi.fn();
    }
    globalMock.__dynamoMockBatchWriteCommand(input);
    return { input };
  }),
  UpdateCommand: vi.fn().mockImplementation((input: any) => {
    if (!globalMock.__dynamoMockUpdateCommand) {
      globalMock.__dynamoMockUpdateCommand = vi.fn();
    }
    globalMock.__dynamoMockUpdateCommand(input);
    return { input };
  }),
  DeleteCommand: vi.fn().mockImplementation((input: any) => {
    if (!globalMock.__dynamoMockDeleteCommand) {
      globalMock.__dynamoMockDeleteCommand = vi.fn();
    }
    globalMock.__dynamoMockDeleteCommand(input);
    return { input };
  }),
  TransactWriteCommand: vi.fn().mockImplementation((input: any) => {
    return { input, __type: 'TransactWriteCommand' };
  }),
}));

({
  vocabulary,
  sentences,
  savedSentences,
  userVocabularyProgress,
  profiles,
  isValidProfileRevision,
  COMMITTED_WITHOUT_PROJECTION,
  gameSessions,
  dailyProgress,
  myDictionaries,
  ttsSettings,
  llmCredentials,
} = await import('../src/dynamodb'));

describe('DynamoDB Operations', () => {
  const mockUserId = 'test-user-123';

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend = vi.fn();
    mockScanCommand = vi.fn();
    mockPutCommand = vi.fn();
    mockQueryCommand = vi.fn();
    mockBatchWriteCommand = vi.fn();
    mockGetCommand = vi.fn();
    mockUpdateCommand = vi.fn();
    mockDeleteCommand = vi.fn();
    globalMock.__dynamoMockSend = mockSend;
    globalMock.__dynamoMockScanCommand = mockScanCommand;
    globalMock.__dynamoMockPutCommand = mockPutCommand;
    globalMock.__dynamoMockQueryCommand = mockQueryCommand;
    globalMock.__dynamoMockBatchWriteCommand = mockBatchWriteCommand;
    globalMock.__dynamoMockGetCommand = mockGetCommand;
    globalMock.__dynamoMockUpdateCommand = mockUpdateCommand;
    globalMock.__dynamoMockDeleteCommand = mockDeleteCommand;
  });

  test('uses isolated DynamoDB clients for exact-number credential operations', () => {
    const bases = globalMock.__dynamoDocumentClientBases ?? [];
    const ordinary = bases.find((entry) => entry.config === undefined);
    const exactNumberClients = bases.filter(
      (entry) => entry.config?.unmarshallOptions?.wrapNumbers,
    );
    expect(ordinary).toBeDefined();
    expect(exactNumberClients).toHaveLength(2);
    for (const entry of exactNumberClients) {
      expect(entry.client).not.toBe(ordinary?.client);
    }
  });

  describe('Saved Sentences', () => {
    test('should create a saved sentence with all parameters', async () => {
      mockSend.mockResolvedValue({});

      const result = await savedSentences.create(
        mockUserId,
        'これは日本語の文章です。',
        'https://example.com',
        'Test Page Title',
      );

      expect(mockPutCommand).toHaveBeenCalled();
      expect(mockPutCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-saved-sentences',
          Item: expect.objectContaining({
            user_id: mockUserId,
            sentence: 'これは日本語の文章です。',
            source_url: 'https://example.com',
            context: 'Test Page Title',
          }),
        }),
      );
      expect(result).toBeDefined();
      expect(result.user_id).toBe(mockUserId);
      expect(result.sentence).toBe('これは日本語の文章です。');
      expect(result.source_url).toBe('https://example.com');
      expect(result.context).toBe('Test Page Title');
      expect(result.sentence_id).toBeDefined();
      expect(result.created_at).toBeDefined();
      expect(result.updated_at).toBeDefined();
    });

    test('should create a saved sentence with minimal parameters', async () => {
      mockSend.mockResolvedValue({});

      const result = await savedSentences.create(mockUserId, 'mock sentence');

      expect(mockPutCommand).toHaveBeenCalled();
      expect(mockPutCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-saved-sentences',
          Item: expect.objectContaining({
            user_id: mockUserId,
            sentence: 'mock sentence',
            source_url: undefined,
            context: undefined,
          }),
        }),
      );
      expect(result).toBeDefined();
      expect(result.user_id).toBe(mockUserId);
      expect(result.sentence).toBe('mock sentence');
      expect(result.source_url).toBeUndefined();
      expect(result.context).toBeUndefined();
      expect(result.sentence_id).toBeDefined();
    });

    test('should generate time-sortable sentence IDs', async () => {
      mockSend.mockResolvedValue({});
      const timestamp1 = 1_710_000_000_000;
      const timestamp2 = timestamp1 + 1;
      const dateNowSpy = vi.spyOn(Date, 'now');
      dateNowSpy.mockReturnValueOnce(timestamp1).mockReturnValueOnce(timestamp2);

      try {
        const result1 = await myDictionaries.create(mockUserId, 'mock sentence');
        const result2 = await myDictionaries.create(mockUserId, 'another sentence');

        expect(mockPutCommand).toHaveBeenCalledTimes(2);
        expect(result1.sentence_id).toBeDefined();
        expect(result2.sentence_id).toBeDefined();
        // Format: decimal timestamp + hyphen + 8-char random suffix.
        expect(result1.sentence_id).toMatch(/^\d+-[0-9a-f]{8}$/);
        expect(result2.sentence_id).toMatch(/^\d+-[0-9a-f]{8}$/);
        expect(result1.sentence_id).not.toBe(result2.sentence_id);
        expect(result1.sentence_id < result2.sentence_id).toBe(true);
      } finally {
        dateNowSpy.mockRestore();
      }
    });

    test('should generate different sentence IDs across different milliseconds', async () => {
      mockSend.mockResolvedValue({});
      const timestamp1 = 1_710_000_000_100;
      const timestamp2 = timestamp1 + 1;
      const dateNowSpy = vi.spyOn(Date, 'now');
      dateNowSpy.mockReturnValueOnce(timestamp1).mockReturnValueOnce(timestamp2);

      try {
        const result1 = await myDictionaries.create(mockUserId, 'sentence one');
        const result2 = await myDictionaries.create(mockUserId, 'sentence two');

        expect(result1.sentence_id).not.toBe(result2.sentence_id);
        // Timestamp prefixes (before the hyphen) differ across milliseconds
        expect(result1.sentence_id.split('-')[0]).not.toBe(result2.sentence_id.split('-')[0]);
      } finally {
        dateNowSpy.mockRestore();
      }
    });

    test('savedSentences alias should handle idempotent replay via getByKey', async () => {
      const existingItem = {
        user_id: mockUserId,
        sentence_id: expect.stringMatching(/^\d+-[0-9a-f]{8}$/),
        sentence: 'replay sentence',
        source_url: undefined,
        context: undefined,
        created_at: expect.any(Number),
        updated_at: expect.any(Number),
      };

      const conditionalError = Object.assign(new Error('Condition failed'), {
        name: 'ConditionalCheckFailedException',
      });
      // First call: PutCommand throws; second call: GetCommand returns existing item
      mockSend
        .mockRejectedValueOnce(conditionalError)
        .mockResolvedValueOnce({ Item: existingItem });

      const result = await savedSentences.create(mockUserId, 'replay sentence');

      expect(mockGetCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-saved-sentences',
          Key: {
            user_id: mockUserId,
            sentence_id: expect.any(String),
          },
        }),
      );
      expect(result).toEqual(existingItem);
    });
  });

  describe('User Vocabulary Progress', () => {
    test('should call getByUser', async () => {
      const mockItems = [
        { vocabulary_id: 'vocab-1', user_id: mockUserId, interval: 1 },
        { vocabulary_id: 'vocab-2', user_id: mockUserId, interval: 5 },
      ];

      mockSend.mockResolvedValue({
        Items: mockItems,
        Count: mockItems.length,
        LastEvaluatedKey: undefined,
      });

      const result = await userVocabularyProgress.getByUser(mockUserId);

      expect(mockQueryCommand).toHaveBeenCalled();
      expect(mockQueryCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-user-vocabulary-progress',
          KeyConditionExpression: 'user_id = :userId',
          ExpressionAttributeValues: {
            ':userId': mockUserId,
          },
        }),
      );
      expect(result).toHaveLength(2);
      expect(result[0].vocabulary_id).toBe('vocab-1');
      expect(result[1].vocabulary_id).toBe('vocab-2');
    });

    test('should handle empty results gracefully', async () => {
      mockSend.mockResolvedValue({
        Items: [],
        Count: 0,
        LastEvaluatedKey: undefined,
      });

      const result = await userVocabularyProgress.getByUser(mockUserId);

      expect(mockQueryCommand).toHaveBeenCalled();
      expect(result).toEqual([]);
    });
  });

  describe('Vocabulary getByJlptLevel', () => {
    test('should not call database when jlptLevels is empty', async () => {
      const result = await vocabulary.getByJlptLevel([], 10);

      expect(mockSend).not.toHaveBeenCalled();
      expect(result).toEqual([]);
    });

    test('should call getByJlptLevel when jlptLevels has values', async () => {
      const mockItems = [
        { id: 'vocab-1', word: '日本語', jlpt_level: 5 },
        { id: 'vocab-2', word: '勉強', jlpt_level: 5 },
      ];

      mockSend.mockResolvedValueOnce({
        Items: mockItems,
        ScannedCount: mockItems.length,
        LastEvaluatedKey: undefined,
      });

      const result = await vocabulary.getByJlptLevel([5], 10);

      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(result).toHaveLength(2);
    });

    test('should respect hard cap when scanning', async () => {
      mockSend
        .mockResolvedValueOnce({
          Items: [],
          ScannedCount: 600,
          LastEvaluatedKey: { id: 'lek-1' },
        })
        .mockResolvedValueOnce({
          Items: [],
          ScannedCount: 400,
          LastEvaluatedKey: { id: 'lek-2' },
        });

      const result = await vocabulary.getByJlptLevel([1], 10);

      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(result).toEqual([]);
    });
  });

  describe('Sentences getByJlptLevel', () => {
    test('should not call database when jlptLevels is empty', async () => {
      const result = await sentences.getByJlptLevel([], 5);

      expect(mockSend).not.toHaveBeenCalled();
      expect(result).toEqual([]);
    });

    test('should call getByJlptLevel when jlptLevels has values', async () => {
      const mockItems = [
        { id: 'sent-1', sentence: '日本語を勉強します。', jlpt_level: 5 },
        { id: 'sent-2', sentence: 'これは本です。', jlpt_level: 4 },
      ];

      mockSend.mockResolvedValueOnce({
        Items: mockItems,
        ScannedCount: mockItems.length,
        LastEvaluatedKey: undefined,
      });

      const result = await sentences.getByJlptLevel([4], 5);

      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(result).toHaveLength(2);
    });

    test('should respect hard cap when scanning', async () => {
      mockSend
        .mockResolvedValueOnce({
          Items: [],
          ScannedCount: 700,
          LastEvaluatedKey: { id: 'lek-1' },
        })
        .mockResolvedValueOnce({
          Items: [],
          ScannedCount: 300,
          LastEvaluatedKey: { id: 'lek-2' },
        });

      const result = await sentences.getByJlptLevel([1], 5);

      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(result).toEqual([]);
    });
  });

  describe('Profiles', () => {
    test('should get a profile by userId', async () => {
      const mockProfile = { user_id: mockUserId, email: 'test@example.com', username: 'testuser' };
      mockSend.mockResolvedValueOnce({ Item: mockProfile });

      const result = await profiles.get(mockUserId);

      expect(mockGetCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-profiles',
          Key: { user_id: mockUserId },
        }),
      );
      expect(result).toEqual(mockProfile);
    });

    test('should return undefined when profile not found', async () => {
      mockSend.mockResolvedValueOnce({ Item: undefined });

      const result = await profiles.get(mockUserId);
      expect(result).toBeUndefined();
    });

    test('should create a profile', async () => {
      const newProfile = { user_id: mockUserId, email: 'test@example.com' };
      mockSend.mockResolvedValueOnce({});

      const result = await profiles.create(newProfile);

      expect(mockPutCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-profiles',
          Item: newProfile,
        }),
      );
      expect(result).toEqual(newProfile);
      expect(mockPutCommand.mock.calls[0][0].ConditionExpression).toBe(
        'attribute_not_exists(user_id)',
      );
    });

    test('should update a profile', async () => {
      const updatedAttrs = { email: 'new@example.com', username: 'newuser' };
      // First send: the committed UpdateItem acknowledging {} (ReturnValues
      // 'NONE'). Second send: the consistent re-read that rebuilds the
      // projection, returning the row with the revision the write added.
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({
        Item: { user_id: mockUserId, ...updatedAttrs, profile_revision: 1 },
      });

      const result = await profiles.update(mockUserId, updatedAttrs, undefined, {
        readCommitted: true,
      });

      expect(mockUpdateCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-profiles',
          Key: { user_id: mockUserId },
        }),
      );
      expect(result).toEqual({ user_id: mockUserId, ...updatedAttrs, profile_revision: 1 });
      // The post-commit projection comes from a strongly consistent read of
      // the committed row.
      const readCommand = mockGetCommand.mock.calls[0][0];
      expect(readCommand.ConsistentRead).toBe(true);
      expect(readCommand.Key).toEqual({ user_id: mockUserId });
      expect(readCommand.TableName).toBe('vela-profiles');
    });

    test('update does not pay for a committed projection read unless requested', async () => {
      mockSend.mockResolvedValueOnce({});
      await expect(
        profiles.update(mockUserId, { email: 'new@example.com' }),
      ).resolves.toBeUndefined();
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockGetCommand).not.toHaveBeenCalled();
    });

    test('claimUsername does not pay for a committed projection read unless requested', async () => {
      mockSend.mockResolvedValueOnce({});
      await expect(profiles.claimUsername(mockUserId, 'oauth-name')).resolves.toBeUndefined();
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockGetCommand).not.toHaveBeenCalled();
    });

    test('guards preference replacement with its version and rotates the version', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({ Item: { user_id: mockUserId } });
      await profiles.update(mockUserId, { preferences: { darkMode: true } }, 'old-version');
      const command = mockUpdateCommand.mock.calls[0][0];
      expect(command.ConditionExpression).toBe('#preferencesVersion = :expectedPreferencesVersion');
      expect(command.ExpressionAttributeValues[':expectedPreferencesVersion']).toBe('old-version');
      expect(command.ExpressionAttributeValues[':preferences_version']).not.toBe('old-version');
    });

    test('allows a first preference write only when no version exists', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({ Item: { user_id: mockUserId } });
      await profiles.update(mockUserId, { preferences: {} }, null);
      expect(mockUpdateCommand.mock.calls[0][0].ConditionExpression).toBe(
        'attribute_not_exists(#preferencesVersion)',
      );
    });

    test('update increments the profile revision atomically in the same write', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({ Item: { user_id: mockUserId, profile_revision: 1 } });
      await profiles.update(mockUserId, { email: 'new@example.com' });
      const command = mockUpdateCommand.mock.calls[0][0];
      expect(command.UpdateExpression).toBe('SET #email = :email ADD #profileRevision :one');
      expect(command.ExpressionAttributeNames['#profileRevision']).toBe('profile_revision');
      expect(command.ExpressionAttributeValues[':one']).toBe(1);
    });

    test('update strips reserved fields from SET so SET and ADD cannot overlap', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({ Item: { user_id: mockUserId } });
      await profiles.update(mockUserId, {
        email: 'new@example.com',
        profile_revision: 999,
        preferences_read_contract: 'complete-llm-v2',
      } as Partial<Omit<import('../src/dynamodb').Profile, 'user_id' | 'profile_revision'>>);
      const command = mockUpdateCommand.mock.calls[0][0];
      expect(command.ExpressionAttributeNames).toEqual({
        '#email': 'email',
        '#profileRevision': 'profile_revision',
      });
      expect(Object.keys(command.ExpressionAttributeValues).sort()).toEqual([':email', ':one']);
    });

    test('update with only reserved fields still issues a valid ADD-only expression', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({ Item: { user_id: mockUserId } });
      await profiles.update(mockUserId, {
        profile_revision: 999,
        preferences_read_contract: 'complete-llm-v2',
      } as Partial<Omit<import('../src/dynamodb').Profile, 'user_id' | 'profile_revision'>>);
      expect(mockUpdateCommand.mock.calls[0][0].UpdateExpression).toBe('ADD #profileRevision :one');
    });

    test('preference CAS keeps the revision increment in the same conditional command', async () => {
      mockSend.mockResolvedValueOnce({ Attributes: { user_id: mockUserId, profile_revision: 2 } });
      await profiles.update(mockUserId, { preferences: { darkMode: true } }, 'old-version');
      const command = mockUpdateCommand.mock.calls[0][0];
      expect(command.ConditionExpression).toBe('#preferencesVersion = :expectedPreferencesVersion');
      expect(command.UpdateExpression).toContain('ADD #profileRevision :one');
    });

    test('claimUsername only writes while the stored username is absent, null, or empty', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({ Item: { user_id: mockUserId } });
      await profiles.claimUsername(mockUserId, 'oauth-name');
      const command = mockUpdateCommand.mock.calls[0][0];
      expect(command.ConditionExpression).toBe(
        'attribute_not_exists(#username) OR attribute_type(#username, :nullType) OR #username = :empty',
      );
      expect(command.ExpressionAttributeValues[':username']).toBe('oauth-name');
      expect(command.ExpressionAttributeValues[':nullType']).toBe('NULL');
      expect(command.ExpressionAttributeValues[':empty']).toBe('');
    });

    test('claimUsername increments the profile revision in the same conditional write', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({ Item: { user_id: mockUserId, profile_revision: 1 } });
      await profiles.claimUsername(mockUserId, 'oauth-name');
      const command = mockUpdateCommand.mock.calls[0][0];
      expect(command.UpdateExpression).toBe(
        'SET #username = :username, #updated_at = :updated_at ADD #profileRevision :one',
      );
      expect(command.ExpressionAttributeValues[':one']).toBe(1);
    });

    test('a failed conditional claim issues no separate revision increment', async () => {
      mockSend.mockRejectedValueOnce(
        Object.assign(new Error('Condition failed'), {
          name: 'ConditionalCheckFailedException',
        }),
      );
      await expect(profiles.claimUsername(mockUserId, 'oauth-name')).resolves.toBeNull();
      // Condition and increment live in one command, so the failed condition
      // above is the whole write: no second UpdateCommand may have been sent.
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    test('a rejected preference CAS issues no increment and no post-commit re-read', async () => {
      mockSend.mockRejectedValueOnce(
        Object.assign(new Error('Condition failed'), {
          name: 'ConditionalCheckFailedException',
        }),
      );
      await expect(
        profiles.update(mockUserId, { preferences: {} }, 'stale-version'),
      ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
      // One send total: the rejected UpdateItem. No separate increment and no
      // projection re-read may follow a failed condition.
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    test('the committed UpdateItem acknowledges with ReturnValues NONE and keeps ADD + condition', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({ Item: { user_id: mockUserId, profile_revision: 1 } });
      await profiles.update(mockUserId, { preferences: { darkMode: true } }, 'old-version');
      const command = mockUpdateCommand.mock.calls[0][0];
      // NONE keeps the write acknowledgment decoupled from projection
      // decoding: send() cannot throw on a committed row's unreadable data.
      expect(command.ReturnValues).toBe('NONE');
      expect(command.UpdateExpression).toContain('ADD #profileRevision :one');
      expect(command.ConditionExpression).toBe('#preferencesVersion = :expectedPreferencesVersion');
    });

    test('update returns the committed-without-projection sentinel when the post-commit read throws', async () => {
      // The committed UpdateItem resolves ({} for ReturnValues 'NONE'), then
      // the consistent re-read fails — here with a TypeError like the
      // installed SDK's convertNumber decode failures. Every read error maps
      // to the sentinel: no message-pattern classification, and the committed
      // write is never reported as failed.
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(
        new TypeError('9007199254740993.5 is not a number this client can decode'),
      );
      await expect(
        profiles.update(mockUserId, { email: 'new@example.com' }, undefined, {
          readCommitted: true,
        }),
      ).resolves.toBe(COMMITTED_WITHOUT_PROJECTION);
      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    test('claimUsername returns the sentinel, never null, when the post-commit read throws', async () => {
      // null is reserved for a lost conditional claim; a committed claim whose
      // projection is unusable must not look like one.
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(
        new TypeError('9007199254740993.5 is not a number this client can decode'),
      );
      await expect(
        profiles.claimUsername(mockUserId, 'oauth-name', { readCommitted: true }),
      ).resolves.toBe(COMMITTED_WITHOUT_PROJECTION);
    });

    test('a service-side ValidationException from a nonnumeric ADD stays a pre-commit write failure', async () => {
      mockSend.mockRejectedValueOnce(
        Object.assign(new Error('ValidationException: Invalid UpdateExpression operand'), {
          name: 'ValidationException',
          __type: 'com.amazon.coral.validate#ValidationException',
        }),
      );
      await expect(profiles.update(mockUserId, { email: 'new@example.com' })).rejects.toThrow(
        'DynamoDB operation failed',
      );
      // Pre-commit: the write was rejected, so no projection re-read runs.
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    test('isValidProfileRevision accepts only non-negative safe integers', () => {
      expect(isValidProfileRevision(0)).toBe(true);
      expect(isValidProfileRevision(42)).toBe(true);
      expect(isValidProfileRevision(Number.MAX_SAFE_INTEGER)).toBe(true);
      expect(isValidProfileRevision(-1)).toBe(false);
      expect(isValidProfileRevision(1.5)).toBe(false);
      expect(isValidProfileRevision(Number.NaN)).toBe(false);
      expect(isValidProfileRevision(Number.POSITIVE_INFINITY)).toBe(false);
      expect(isValidProfileRevision('0')).toBe(false);
      expect(isValidProfileRevision(null)).toBe(false);
      expect(isValidProfileRevision(undefined)).toBe(false);
    });

    test('claimUsername returns null when a concurrent write already set the username', async () => {
      mockSend.mockRejectedValueOnce(
        Object.assign(new Error('Condition failed'), {
          name: 'ConditionalCheckFailedException',
        }),
      );
      await expect(profiles.claimUsername(mockUserId, 'oauth-name')).resolves.toBeNull();
    });

    test('should throw on DynamoDB error', async () => {
      const err = new Error('DynamoDB error');
      mockSend.mockRejectedValueOnce(err);

      await expect(profiles.get(mockUserId)).rejects.toThrow('DynamoDB operation failed');
    });

    test('should throw on ConditionalCheckFailedException', async () => {
      const err = Object.assign(new Error('Condition failed'), {
        name: 'ConditionalCheckFailedException',
      });
      mockSend.mockRejectedValueOnce(err);

      await expect(profiles.get(mockUserId)).rejects.toThrow('Item not found or condition not met');
    });
  });

  describe('Vocabulary operations', () => {
    test('should get all vocabulary', async () => {
      const mockItems = [
        { id: 'v1', word: '猫' },
        { id: 'v2', word: '犬' },
      ];
      mockSend.mockResolvedValueOnce({ Items: mockItems });

      const result = await vocabulary.getAll(2);

      expect(mockScanCommand).toHaveBeenCalledWith(
        expect.objectContaining({ TableName: 'vela-vocabulary', Limit: 2 }),
      );
      expect(result).toEqual(mockItems);
    });

    test('should get vocabulary by id', async () => {
      const mockItem = { id: 'v1', word: '猫', jlpt_level: 5 };
      mockSend.mockResolvedValueOnce({ Item: mockItem });

      const result = await vocabulary.getById('v1');

      expect(mockGetCommand).toHaveBeenCalledWith(
        expect.objectContaining({ TableName: 'vela-vocabulary', Key: { id: 'v1' } }),
      );
      expect(result).toEqual(mockItem);
    });

    test('getByIds should return empty map for empty ids', async () => {
      const result = await vocabulary.getByIds([]);
      expect(result).toEqual({});
      expect(mockSend).not.toHaveBeenCalled();
    });

    test('getByIds should fetch and map vocabulary by id', async () => {
      const mockItems = [
        { id: 'v1', word: '猫' },
        { id: 'v2', word: '犬' },
      ];
      mockSend.mockResolvedValueOnce({
        Responses: { 'vela-vocabulary': mockItems },
        UnprocessedKeys: {},
      });

      const result = await vocabulary.getByIds(['v1', 'v2']);

      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(result['v1']).toEqual(mockItems[0]);
      expect(result['v2']).toEqual(mockItems[1]);
    });

    test('getRandom should return shuffled items without jlptLevels filter', async () => {
      const mockItems = [
        { id: 'v1', word: '猫' },
        { id: 'v2', word: '犬' },
      ];
      mockSend.mockResolvedValueOnce({ Items: mockItems });

      const result = await vocabulary.getRandom(2);

      expect(mockScanCommand).toHaveBeenCalledWith(
        expect.objectContaining({ TableName: 'vela-vocabulary' }),
      );
      expect(result).toHaveLength(2);
    });

    test('getRandom should filter by jlptLevels when provided', async () => {
      const mockItems = [{ id: 'v1', word: '猫', jlpt_level: 5 }];
      mockSend.mockResolvedValueOnce({
        Items: mockItems,
        ScannedCount: 1,
        LastEvaluatedKey: undefined,
      });

      const result = await vocabulary.getRandom(5, [5]);

      expect(result).toHaveLength(1);
    });

    test('findByWord should paginate until it finds a later-page match', async () => {
      mockSend
        .mockResolvedValueOnce({
          Items: [],
          LastEvaluatedKey: { id: 'page-1' },
        })
        .mockResolvedValueOnce({
          Items: [{ id: 'v2', japanese_word: '食べる', normalized_japanese_word: '食べる' }],
          LastEvaluatedKey: undefined,
        });

      const result = await vocabulary.findByWord('食べる');

      expect(result).toEqual({
        id: 'v2',
        japanese_word: '食べる',
        normalized_japanese_word: '食べる',
      });
      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(mockScanCommand).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          TableName: 'vela-vocabulary',
          FilterExpression: 'normalized_japanese_word = :norm OR japanese_word = :raw',
          ExpressionAttributeValues: { ':norm': '食べる', ':raw': '食べる' },
        }),
      );
      expect(mockScanCommand).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          TableName: 'vela-vocabulary',
          FilterExpression: 'normalized_japanese_word = :norm OR japanese_word = :raw',
          ExpressionAttributeValues: { ':norm': '食べる', ':raw': '食べる' },
          ExclusiveStartKey: { id: 'page-1' },
        }),
      );
    });

    test('findByWord should find legacy rows without normalized_japanese_word', async () => {
      mockSend.mockResolvedValueOnce({
        Items: [{ id: 'legacy-uuid-1', japanese_word: '食べる', english_translation: 'to eat' }],
        LastEvaluatedKey: undefined,
      });

      const result = await vocabulary.findByWord('食べる');

      expect(result).toEqual({
        id: 'legacy-uuid-1',
        japanese_word: '食べる',
        english_translation: 'to eat',
      });
    });

    test('create should preserve uppercase in word id (no toLowerCase)', async () => {
      // findByWord scan returns no match, then PutCommand succeeds
      mockSend.mockResolvedValueOnce({}).mockResolvedValueOnce({});

      const result = await vocabulary.create({
        japanese_word: 'Tシャツ',
        hiragana: 'ティーシャツ',
        english_translation: 'T-shirt',
        created_at: '2026-04-20T00:00:00.000Z',
      });

      expect(result.item.id).toBe('Tシャツ:ティーシャツ');
      expect(result.item.normalized_japanese_word).toBe('Tシャツ');
    });

    test('create should throw when ConditionalCheckFailedException fires and getById returns undefined', async () => {
      const err = Object.assign(new Error('Condition failed'), {
        name: 'ConditionalCheckFailedException',
      });
      // First call: findByWord scan (empty); second call: PutCommand throws; third call: GetCommand returns undefined (Item missing)
      mockSend
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(err)
        .mockResolvedValueOnce({ Item: undefined });

      await expect(
        vocabulary.create({
          japanese_word: 'Tシャツ',
          hiragana: 'ティーシャツ',
          english_translation: 'T-shirt',
          created_at: '2026-04-20T00:00:00.000Z',
        }),
      ).rejects.toThrow(
        "Vocabulary item 'Tシャツ:ティーシャツ' failed conditional check but could not be retrieved",
      );
    });

    test('create should throw when the retrieved existing item is missing a string id', async () => {
      const err = Object.assign(new Error('Condition failed'), {
        name: 'ConditionalCheckFailedException',
      });
      // findByWord scan (empty), then PutCommand throws, then GetCommand returns item without string id
      mockSend
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(err)
        .mockResolvedValueOnce({
          Item: {
            japanese_word: '食べる',
            normalized_japanese_word: '食べる',
            english_translation: 'to eat',
          },
        });

      await expect(
        vocabulary.create({
          japanese_word: '食べる',
          hiragana: 'たべる',
          english_translation: 'to eat',
          created_at: '2026-04-20T00:00:00.000Z',
        }),
      ).rejects.toThrow(
        "Vocabulary item '食べる:タベル' failed conditional check because the existing item is missing a string id",
      );
    });

    test('create should use a normalized id (with reading) and reuse an existing item on conditional failure', async () => {
      const err = Object.assign(new Error('Condition failed'), {
        name: 'ConditionalCheckFailedException',
      });
      // findByWord scan (empty), then PutCommand throws, then GetCommand returns existing item
      mockSend
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(err)
        .mockResolvedValueOnce({
          Item: {
            id: '食べる:タベル',
            japanese_word: '食べる',
            normalized_japanese_word: '食べる',
            english_translation: 'to eat',
          },
        });

      const result = await vocabulary.create({
        japanese_word: ' 食べる ',
        hiragana: 'たべる',
        english_translation: 'to eat',
        created_at: '2026-04-19T00:00:00.000Z',
      });

      expect(mockPutCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-vocabulary',
          ConditionExpression: 'attribute_not_exists(id)',
          Item: expect.objectContaining({
            id: '食べる:タベル',
            normalized_japanese_word: '食べる',
          }),
        }),
      );
      expect(mockGetCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-vocabulary',
          Key: { id: '食べる:タベル' },
        }),
      );
      expect(result).toEqual({
        item: expect.objectContaining({
          id: '食べる:タベル',
          normalized_japanese_word: '食べる',
        }),
        created: false,
      });
    });

    test('create should disambiguate homographs by reading', async () => {
      // First create: findByWord (empty) + PutCommand
      mockSend.mockResolvedValueOnce({}).mockResolvedValueOnce({});

      const result = await vocabulary.create({
        japanese_word: '今日',
        hiragana: 'きょう',
        english_translation: 'today',
        created_at: '2026-04-20T00:00:00.000Z',
      });

      expect(result.item.id).toBe('今日:キョウ');

      // Second create: findByWord (empty) + PutCommand
      mockSend.mockResolvedValueOnce({}).mockResolvedValueOnce({});
      const result2 = await vocabulary.create({
        japanese_word: '今日',
        hiragana: 'こんにち',
        english_translation: 'hello (formal)',
        created_at: '2026-04-20T00:00:00.000Z',
      });

      expect(result2.item.id).toBe('今日:コンニチ');
      expect(result.item.id).not.toBe(result2.item.id);
    });

    test('create should not reuse a different homograph found by findByWord', async () => {
      // Simulate an existing 今日:キョウ row (post-migration, has normalized_japanese_word)
      const existingKyoo = {
        id: '今日:キョウ',
        japanese_word: '今日',
        normalized_japanese_word: '今日',
        hiragana: 'きょう',
        english_translation: 'today',
        created_at: '2026-01-01T00:00:00.000Z',
      };

      // findByWord returns the existing 今日:キョウ row
      mockSend.mockResolvedValueOnce({
        Items: [existingKyoo],
        LastEvaluatedKey: undefined,
      });
      // PutCommand succeeds for 今日:コンニチ
      mockSend.mockResolvedValueOnce({});

      const result = await vocabulary.create({
        japanese_word: '今日',
        hiragana: 'こんにち',
        english_translation: 'hello (formal)',
        created_at: '2026-04-20T00:00:00.000Z',
      });

      // Should NOT reuse 今日:キョウ — must create 今日:コンニチ
      expect(result.item.id).toBe('今日:コンニチ');
      expect(result.created).toBe(true);
      expect(mockPutCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-vocabulary',
          ConditionExpression: 'attribute_not_exists(id)',
          Item: expect.objectContaining({ id: '今日:コンニチ' }),
        }),
      );
    });

    test('create should omit reading from id when hiragana is empty', async () => {
      // findByWord (empty) + PutCommand
      mockSend.mockResolvedValueOnce({}).mockResolvedValueOnce({});

      const result = await vocabulary.create({
        japanese_word: '猫',
        english_translation: 'cat',
        created_at: '2026-04-20T00:00:00.000Z',
      });

      expect(result.item.id).toBe('猫');
    });

    test('create should produce the same id regardless of hiragana vs katakana reading', async () => {
      // First create: findByWord (empty) + PutCommand
      mockSend.mockResolvedValueOnce({}).mockResolvedValueOnce({});

      const result = await vocabulary.create({
        japanese_word: '食べる',
        hiragana: 'たべる', // hiragana input
        english_translation: 'to eat',
        created_at: '2026-04-20T00:00:00.000Z',
      });

      expect(result.item.id).toBe('食べる:タベル');

      // Second create: findByWord (empty) + PutCommand
      mockSend.mockResolvedValueOnce({}).mockResolvedValueOnce({});
      const result2 = await vocabulary.create({
        japanese_word: '食べる',
        hiragana: 'タベル', // katakana input
        english_translation: 'to eat',
        created_at: '2026-04-20T00:00:00.000Z',
      });

      expect(result2.item.id).toBe('食べる:タベル');
      expect(result.item.id).toBe(result2.item.id);
    });

    test('create should return existing legacy row instead of inserting a duplicate', async () => {
      const legacyRow = {
        id: 'random-uuid-legacy',
        japanese_word: '食べる',
        english_translation: 'to eat',
        jlpt_level: 4,
        // No normalized_japanese_word — seeded before the migration
      };

      // findByWord scan returns the legacy row
      mockSend.mockResolvedValueOnce({
        Items: [legacyRow],
        LastEvaluatedKey: undefined,
      });

      const result = await vocabulary.create({
        japanese_word: '食べる',
        hiragana: 'たべる',
        english_translation: 'to eat',
        created_at: '2026-04-20T00:00:00.000Z',
      });

      // Should return the legacy row without inserting
      expect(result).toEqual({ item: legacyRow, created: false });
      // PutCommand should NOT have been called
      expect(mockPutCommand).not.toHaveBeenCalled();
    });
  });

  describe('Sentences operations', () => {
    test('should get all sentences', async () => {
      const mockItems = [{ id: 's1', sentence: '日本語を勉強します。' }];
      mockSend.mockResolvedValueOnce({ Items: mockItems });

      const result = await sentences.getAll(5);

      expect(mockScanCommand).toHaveBeenCalledWith(
        expect.objectContaining({ TableName: 'vela-sentences', Limit: 5 }),
      );
      expect(result).toEqual(mockItems);
    });

    test('should get sentence by id', async () => {
      const mockItem = { id: 's1', sentence: '猫がいます' };
      mockSend.mockResolvedValueOnce({ Item: mockItem });

      const result = await sentences.getById('s1');

      expect(mockGetCommand).toHaveBeenCalledWith(
        expect.objectContaining({ TableName: 'vela-sentences', Key: { id: 's1' } }),
      );
      expect(result).toEqual(mockItem);
    });

    test('getRandom should return shuffled items without filter', async () => {
      const mockItems = [{ id: 's1' }, { id: 's2' }];
      mockSend.mockResolvedValueOnce({ Items: mockItems });

      const result = await sentences.getRandom(5);

      expect(mockScanCommand).toHaveBeenCalledWith(
        expect.objectContaining({ TableName: 'vela-sentences' }),
      );
      expect(result).toHaveLength(2);
    });

    test('getRandom should filter by jlptLevels when provided', async () => {
      const mockItems = [{ id: 's1', jlpt_level: 4 }];
      mockSend.mockResolvedValueOnce({
        Items: mockItems,
        ScannedCount: 1,
        LastEvaluatedKey: undefined,
      });

      const result = await sentences.getRandom(3, [4]);
      expect(result).toHaveLength(1);
    });
  });

  describe('GameSessions', () => {
    test('should create a game session with auto-generated id', async () => {
      mockSend.mockResolvedValueOnce({});
      const session = {
        user_id: mockUserId,
        game_type: 'vocabulary',
        score: 80,
        duration_seconds: 120,
        questions_answered: 10,
        correct_answers: 8,
        experience_gained: 120,
      };

      const result = await gameSessions.create(session);

      expect(mockPutCommand).toHaveBeenCalledWith(
        expect.objectContaining({ TableName: 'vela-game-sessions' }),
      );
      expect(result?.session_id).toBeDefined();
    });

    test('should use provided session_id', async () => {
      mockSend.mockResolvedValueOnce({});
      const session = {
        session_id: 'custom-session-id',
        user_id: mockUserId,
        game_type: 'sentence',
        score: 90,
        duration_seconds: 60,
        questions_answered: 5,
        correct_answers: 5,
        experience_gained: 100,
      };

      const result = await gameSessions.create(session);

      expect(result?.session_id).toBe('custom-session-id');
    });
  });

  describe('DailyProgress', () => {
    test('should get progress by user and date', async () => {
      const mockProgress = { user_id: mockUserId, date: '2024-01-07', experience_gained: 50 };
      mockSend.mockResolvedValueOnce({ Item: mockProgress });

      const result = await dailyProgress.getByUserAndDate(mockUserId, '2024-01-07');

      expect(mockGetCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-daily-progress',
          Key: { user_id: mockUserId, date: '2024-01-07' },
        }),
      );
      expect(result).toEqual(mockProgress);
    });

    test('should create daily progress', async () => {
      mockSend.mockResolvedValueOnce({});
      const progress = {
        user_id: mockUserId,
        date: '2024-01-07',
        vocabulary_studied: 10,
        sentences_completed: 5,
        time_spent_minutes: 20,
        experience_gained: 100,
        games_played: 3,
        accuracy_percentage: 80,
      };

      const result = await dailyProgress.create(progress);

      expect(mockPutCommand).toHaveBeenCalledWith(
        expect.objectContaining({ TableName: 'vela-daily-progress', Item: progress }),
      );
      expect(result).toEqual(progress);
    });

    test('should update daily progress', async () => {
      const updatedAttrs = { vocabulary_studied: 15, experience_gained: 150 };
      mockSend.mockResolvedValueOnce({
        Attributes: { user_id: mockUserId, date: '2024-01-07', ...updatedAttrs },
      });

      const result = await dailyProgress.update(mockUserId, '2024-01-07', updatedAttrs);

      expect(mockUpdateCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-daily-progress',
          Key: { user_id: mockUserId, date: '2024-01-07' },
        }),
      );
      expect(result).toEqual(expect.objectContaining(updatedAttrs));
    });

    test('should return null for empty updates', async () => {
      const result = await dailyProgress.update(mockUserId, '2024-01-07', {});
      expect(result).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('MyDictionaries', () => {
    test('should create a dictionary entry with all fields', async () => {
      mockSend.mockResolvedValueOnce({});

      const result = await myDictionaries.create(
        mockUserId,
        'これは猫です',
        'https://example.com',
        'Page title',
      );

      expect(mockPutCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-saved-sentences',
          Item: expect.objectContaining({
            user_id: mockUserId,
            sentence: 'これは猫です',
            source_url: 'https://example.com',
            context: 'Page title',
          }),
        }),
      );
      expect(result?.user_id).toBe(mockUserId);
      expect(result?.sentence_id).toBeDefined();
    });

    test('should create a dictionary entry with minimal fields', async () => {
      mockSend.mockResolvedValueOnce({});

      const result = await myDictionaries.create(mockUserId, '猫がいる');

      expect(result?.source_url).toBeUndefined();
      expect(result?.context).toBeUndefined();
    });

    test('should use idempotencyKey as part of timestamp-prefixed sentence_id when provided', async () => {
      mockSend.mockResolvedValueOnce({});

      const result = await myDictionaries.create(
        mockUserId,
        'テスト',
        undefined,
        undefined,
        'stable-idempotency-key',
        1710000000000,
      );

      // sentence_id should be timestamp-idempotencyKey for chronological sorting
      expect(result?.sentence_id).toBe('1710000000000-stable-idempotency-key');
      expect(mockPutCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          Item: expect.objectContaining({
            sentence_id: '1710000000000-stable-idempotency-key',
          }),
        }),
      );
    });

    test('should use deterministic 0 prefix for idempotencyKey when no client timestamp', async () => {
      mockSend.mockResolvedValueOnce({});

      const result = await myDictionaries.create(
        mockUserId,
        'テスト',
        undefined,
        undefined,
        'stable-key',
      );

      // Falls back to 0 prefix (deterministic) so retries produce the same sort key
      expect(result?.sentence_id).toBe('0-stable-key');
    });

    test('should produce stable sentence_id across retries when idempotencyKey is provided without clientTimestamp', async () => {
      mockSend.mockResolvedValue({});

      const result1 = await myDictionaries.create(
        mockUserId,
        'テスト',
        undefined,
        undefined,
        'retry-key',
        // No clientTimestamp — simulating API caller without timestamp
      );
      const result2 = await myDictionaries.create(
        mockUserId,
        'テスト',
        undefined,
        undefined,
        'retry-key',
      );

      // Both calls must produce the exact same sentence_id for dedup to work
      expect(result1?.sentence_id).toBe('0-retry-key');
      expect(result2?.sentence_id).toBe('0-retry-key');
      expect(result1?.sentence_id).toBe(result2?.sentence_id);
    });

    test('should generate a timestamp-based sentence_id when no idempotencyKey', async () => {
      mockSend.mockResolvedValueOnce({});

      const result = await myDictionaries.create(mockUserId, 'テスト');

      expect(result?.sentence_id).toMatch(/^\d+-[0-9a-f]{8}$/);
    });

    test('should get entries by user', async () => {
      const mockItems = [{ user_id: mockUserId, sentence_id: 'sent-1', sentence: '猫がいる' }];
      mockSend.mockResolvedValueOnce({ Items: mockItems });

      const result = await myDictionaries.getByUser(mockUserId);

      expect(mockQueryCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-saved-sentences',
          KeyConditionExpression: 'user_id = :userId',
        }),
      );
      expect(result).toHaveLength(1);
    });

    test('should delete a dictionary entry', async () => {
      mockSend.mockResolvedValueOnce({});

      const result = await myDictionaries.delete(mockUserId, 'sent-1');

      expect(mockDeleteCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-saved-sentences',
          Key: { user_id: mockUserId, sentence_id: 'sent-1' },
        }),
      );
      expect(result).toEqual({ success: true });
    });

    test('should return existing item on idempotent replay (ConditionalCheckFailedException)', async () => {
      const existingItem = {
        user_id: mockUserId,
        sentence_id: '1710000000000-idem-key-1',
        sentence: 'テスト文',
        source_url: 'https://example.com',
        context: 'test',
        created_at: 1710000000000,
        updated_at: 1710000000000,
      };

      // First call: PutCommand throws ConditionalCheckFailedException
      // Second call: GetCommand returns the existing item
      const conditionalError = Object.assign(new Error('Condition failed'), {
        name: 'ConditionalCheckFailedException',
      });
      mockSend
        .mockRejectedValueOnce(conditionalError)
        .mockResolvedValueOnce({ Item: existingItem });

      const result = await myDictionaries.create(
        mockUserId,
        'テスト文',
        'https://example.com',
        'test',
        'idem-key-1',
        1710000000000,
      );

      expect(mockPutCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-saved-sentences',
          ConditionExpression: 'attribute_not_exists(sentence_id)',
          Item: expect.objectContaining({
            user_id: mockUserId,
            sentence_id: '1710000000000-idem-key-1',
          }),
        }),
      );
      expect(mockGetCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-saved-sentences',
          Key: { user_id: mockUserId, sentence_id: '1710000000000-idem-key-1' },
        }),
      );
      expect(result).toEqual(existingItem);
    });

    test('should throw on ConditionalCheckFailedException when getByKey returns undefined', async () => {
      const conditionalError = Object.assign(new Error('Condition failed'), {
        name: 'ConditionalCheckFailedException',
      });
      mockSend.mockRejectedValueOnce(conditionalError).mockResolvedValueOnce({ Item: undefined });

      await expect(
        myDictionaries.create(
          mockUserId,
          'テスト',
          undefined,
          undefined,
          'idem-key-2',
          1710000000000,
        ),
      ).rejects.toThrow('Item not found or condition not met');
    });
  });

  describe('LLM Credentials', () => {
    test.each([
      ['0', 0],
      ['2.00', 2],
      ['2e3', 2000],
      ['9007199254740991', Number.MAX_SAFE_INTEGER],
    ] as const)('reads a DynamoDB number %s as an exact generation', async (stored, expected) => {
      mockSend.mockResolvedValueOnce({
        Item: { revocation_generation: wrapCredentialNumber(stored) },
      });

      await expect(llmCredentials.getRevocationGeneration(mockUserId, 'openai')).resolves.toBe(
        expected,
      );
    });

    test.each(['invalid', '-1', '1e1001', '1e16', '1.00000000000000001', '9007199254740992'])(
      'rejects an invalid exact DynamoDB generation %s',
      async (stored) => {
        mockSend.mockResolvedValueOnce({
          Item: { revocation_generation: wrapCredentialNumber(stored) },
        });

        await expect(llmCredentials.getRevocationGeneration(mockUserId, 'openai')).rejects.toThrow(
          'DynamoDB operation failed',
        );
      },
    );

    test('reads an older SDK NumberValue wrapper as an exact generation', async () => {
      mockSend.mockResolvedValueOnce({
        Item: { revocation_generation: { value: '3' } },
      });

      await expect(llmCredentials.getRevocationGeneration(mockUserId, 'openai')).resolves.toBe(3);
    });

    test('llmCredentials.put rejects an empty user_id before touching DynamoDB', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await expect(
        llmCredentials.put({
          user_id: '',
          provider: 'openai',
          encrypted_api_key: new Uint8Array([1]),
          expectedGeneration: null,
        }),
      ).rejects.toThrow('user_id is required');
      expect(errorSpy).not.toHaveBeenCalled();

      errorSpy.mockRestore();
    });

    test('paginates same-image presence and generation without returning ciphertext', async () => {
      mockSend
        .mockResolvedValueOnce({
          Items: [
            {
              provider: 'google',
              revocation_generation: 1,
              encrypted_api_key: new Uint8Array([1]),
            },
          ],
          LastEvaluatedKey: { user_id: mockUserId, provider: 'google' },
        })
        .mockResolvedValueOnce({
          Items: [{ provider: 'openai' }],
          LastEvaluatedKey: undefined,
        });

      const result = await llmCredentials.listMetadata(mockUserId);
      expect(result).toEqual([
        { provider: 'google', generation: 1, configured: true },
        { provider: 'openai', generation: null, configured: false },
      ]);
      expect(mockQueryCommand).toHaveBeenCalledTimes(2);
      expect(mockQueryCommand.mock.calls[1][0]).toEqual(
        expect.objectContaining({
          ExclusiveStartKey: { user_id: mockUserId, provider: 'google' },
          ProjectionExpression: '#provider, revocation_generation, encrypted_api_key',
        }),
      );
      for (const [input] of mockQueryCommand.mock.calls) {
        expect(input).toMatchObject({
          TableName: 'vela-llm-credentials',
          KeyConditionExpression: 'user_id = :userId',
          ExpressionAttributeValues: { ':userId': mockUserId },
          ConsistentRead: true,
        });
      }
      expect(JSON.stringify(result)).not.toContain('encrypted_api_key');
    });

    test('listMetadata reports an empty ciphertext slot as unconfigured but keeps its generation', async () => {
      mockSend.mockResolvedValueOnce({
        Items: [
          {
            provider: 'openai',
            revocation_generation: 2,
            encrypted_api_key: new Uint8Array(),
          },
        ],
      });

      await expect(llmCredentials.listMetadata(mockUserId)).resolves.toEqual([
        { provider: 'openai', generation: 2, configured: false },
      ]);
    });

    test.each([null, '1', -1, 0.5, Number.MAX_SAFE_INTEGER + 1, {}])(
      'fails closed for corrupt persisted LLM generation %s',
      async (generation) => {
        mockSend.mockResolvedValueOnce({
          Items: [{ provider: 'openai', revocation_generation: generation }],
        });
        await expect(llmCredentials.listMetadata(mockUserId)).rejects.toThrow(
          'DynamoDB operation failed',
        );
      },
    );

    test('gets one credential by user and provider with a strongly consistent read', async () => {
      const ciphertext = new Uint8Array([1, 2, 3]);
      mockSend.mockResolvedValueOnce({
        Item: {
          user_id: mockUserId,
          provider: 'openai',
          encrypted_api_key: ciphertext,
          created_at: 1,
          updated_at: 2,
        },
      });

      const result = await llmCredentials.get(mockUserId, 'openai');

      expect(mockGetCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-llm-credentials',
          Key: { user_id: mockUserId, provider: 'openai' },
          ConsistentRead: true,
        }),
      );
      expect(result?.encrypted_api_key).toBe(ciphertext);
    });

    test('get normalizes a stored revocation generation and rejects a corrupt one', async () => {
      mockSend.mockResolvedValueOnce({
        Item: {
          user_id: mockUserId,
          provider: 'openai',
          encrypted_api_key: new Uint8Array([1]),
          revocation_generation: 4,
        },
      });
      const result = await llmCredentials.get(mockUserId, 'openai');
      expect(result?.revocation_generation).toBe(4);

      mockSend.mockResolvedValueOnce({
        Item: {
          user_id: mockUserId,
          provider: 'openai',
          encrypted_api_key: new Uint8Array([1]),
          revocation_generation: 'corrupt',
        },
      });
      await expect(llmCredentials.get(mockUserId, 'openai')).rejects.toThrow(
        'DynamoDB operation failed',
      );
    });

    test('getRevocationGeneration reads only the fence with a consistent read', async () => {
      mockSend.mockResolvedValueOnce({ Item: { revocation_generation: 7 } });
      await expect(llmCredentials.getRevocationGeneration(mockUserId, 'openai')).resolves.toBe(7);
      expect(mockGetCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-llm-credentials',
          Key: { user_id: mockUserId, provider: 'openai' },
          ConsistentRead: true,
          ProjectionExpression: 'revocation_generation',
        }),
      );

      mockSend.mockResolvedValueOnce({ Item: undefined });
      await expect(
        llmCredentials.getRevocationGeneration(mockUserId, 'openai'),
      ).resolves.toBeNull();
      mockSend.mockResolvedValueOnce({ Item: {} });
      await expect(
        llmCredentials.getRevocationGeneration(mockUserId, 'openai'),
      ).resolves.toBeNull();
    });

    test('puts scoped binary ciphertext in one update while preserving created_at', async () => {
      mockSend.mockResolvedValueOnce({});
      const ciphertext = new Uint8Array([9, 8, 7, 6]);

      await llmCredentials.put({
        user_id: mockUserId,
        provider: 'anthropic',
        encrypted_api_key: ciphertext,
        expectedGeneration: null,
      });

      expect(mockUpdateCommand).toHaveBeenCalledTimes(1);
      const input = mockUpdateCommand.mock.calls[0][0];
      expect(input).toEqual(
        expect.objectContaining({
          TableName: 'vela-llm-credentials',
          Key: { user_id: mockUserId, provider: 'anthropic' },
        }),
      );
      expect(input.UpdateExpression).toBe(
        'SET encrypted_api_key = :encrypted_api_key, updated_at = :updated_at, created_at = if_not_exists(created_at, :created_at)',
      );
      expect(input.ExpressionAttributeValues[':encrypted_api_key']).toBe(ciphertext);
      expect(typeof input.ExpressionAttributeValues[':created_at']).toBe('number');
      expect(typeof input.ExpressionAttributeValues[':updated_at']).toBe('number');
      expect(input.ExpressionAttributeValues).not.toHaveProperty(':api_key');
    });

    test('deletes an absent LLM credential by creating a generation tombstone', async () => {
      mockSend.mockResolvedValueOnce({}).mockResolvedValueOnce({});

      await llmCredentials.delete(mockUserId, 'openrouter');

      expect(mockDeleteCommand).not.toHaveBeenCalled();
      expect(mockGetCommand).toHaveBeenCalledWith(
        expect.objectContaining({ ConsistentRead: true }),
      );
      expect(mockUpdateCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-llm-credentials',
          Key: { user_id: mockUserId, provider: 'openrouter' },
          ConditionExpression: 'attribute_not_exists(revocation_generation)',
          UpdateExpression: 'SET revocation_generation = :next_generation REMOVE encrypted_api_key',
          ExpressionAttributeValues: { ':next_generation': 1 },
        }),
      );
    });

    test('re-reads the current generation when a concurrent removal wins the condition', async () => {
      mockSend
        .mockResolvedValueOnce({ Item: { revocation_generation: 4 } })
        .mockRejectedValueOnce(
          Object.assign(new Error(), { name: 'ConditionalCheckFailedException' }),
        )
        .mockResolvedValueOnce({ Item: { revocation_generation: 5 } })
        .mockResolvedValueOnce({});

      await llmCredentials.delete(mockUserId, 'openai');

      expect(mockGetCommand).toHaveBeenCalledTimes(2);
      expect(
        mockUpdateCommand.mock.calls.map(([input]) => input.ExpressionAttributeValues),
      ).toEqual([
        { ':expected_generation': 4, ':next_generation': 5 },
        { ':expected_generation': 5, ':next_generation': 6 },
      ]);
    });

    test('returns a storage error after five concurrent removal conflicts', async () => {
      for (let generation = 1; generation <= 5; generation++) {
        mockSend
          .mockResolvedValueOnce({ Item: { revocation_generation: generation } })
          .mockRejectedValueOnce(
            Object.assign(new Error(), { name: 'ConditionalCheckFailedException' }),
          );
      }

      await expect(llmCredentials.delete(mockUserId, 'openai')).rejects.toThrow(
        'DynamoDB operation failed',
      );
      expect(mockGetCommand).toHaveBeenCalledTimes(5);
      expect(mockUpdateCommand).toHaveBeenCalledTimes(5);
    });

    test('sanitizes secret-bearing DynamoDB error names and messages', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const SECRET_MARKER = 'sk-dynamodb-error-secret-XYZ';
      const storageError = new Error(`storage body contained ${SECRET_MARKER}`);
      storageError.name = `HostileDynamoError:${SECRET_MARKER}`;
      mockSend.mockRejectedValueOnce(storageError);

      await expect(llmCredentials.get(mockUserId, 'openai')).rejects.toThrow(
        'DynamoDB operation failed',
      );

      const serializedLogs = errorSpy.mock.calls
        .flat()
        .map((entry) => (typeof entry === 'string' ? entry : JSON.stringify(entry)))
        .join('\n');
      expect(serializedLogs).not.toContain(SECRET_MARKER);
      errorSpy.mockRestore();
    });
  });

  describe('TTS Settings', () => {
    test('selection read is strongly consistent and carries the revocation fence', async () => {
      mockSend.mockResolvedValueOnce({ Item: undefined });
      await ttsSettings.getSettings(mockUserId);
      expect(mockGetCommand).toHaveBeenCalledTimes(1);
      const command = mockGetCommand.mock.calls[0][0];
      expect(command).toMatchObject({
        TableName: 'vela-tts-settings',
        Key: { user_id: mockUserId },
        ConsistentRead: true,
      });
      // /generate snapshots this fence with the ciphertext so a post-decrypt
      // re-check can detect a removal that landed mid-request.
      expect(command.ProjectionExpression).toContain('revocation_generation');
    });

    test('should get TTS settings by userId with a strongly consistent read', async () => {
      const ciphertext = new Uint8Array([1, 2, 3]);
      const mockTtsSettings = {
        user_id: mockUserId,
        provider: 'elevenlabs',
        encrypted_api_key: ciphertext,
        voice_id: 'voice-1',
        model: null,
      };
      mockSend.mockResolvedValueOnce({ Item: mockTtsSettings });

      const result = await ttsSettings.get(mockUserId);

      expect(mockGetCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-tts-settings',
          Key: { user_id: mockUserId },
          ConsistentRead: true,
        }),
      );
      expect(result).toEqual(mockTtsSettings);
    });

    test('put writes provider, ciphertext, voice, and model in one update and removes legacy api_key', async () => {
      mockSend.mockResolvedValueOnce({});
      const ciphertext = new Uint8Array([9, 8, 7]);

      await ttsSettings.put({
        user_id: mockUserId,
        provider: 'elevenlabs',
        encrypted_api_key: ciphertext,
        expectedGeneration: null,
        voice_id: 'voice-2',
        model: 'eleven_multilingual_v2',
      });

      expect(mockUpdateCommand).toHaveBeenCalledTimes(1);
      const input = mockUpdateCommand.mock.calls[0][0];
      expect(input).toEqual(
        expect.objectContaining({
          TableName: 'vela-tts-settings',
          Key: { user_id: mockUserId },
        }),
      );
      expect(input.UpdateExpression).toBe(
        'SET #provider = :provider, encrypted_api_key = :encrypted_api_key, voice_id = :voice_id, #model = :model, updated_at = :updated_at, created_at = if_not_exists(created_at, :created_at) REMOVE api_key',
      );
      expect(input.ExpressionAttributeValues[':provider']).toBe('elevenlabs');
      expect(input.ExpressionAttributeValues[':encrypted_api_key']).toBe(ciphertext);
      expect(input.ExpressionAttributeValues[':voice_id']).toBe('voice-2');
      expect(input.ExpressionAttributeValues[':model']).toBe('eleven_multilingual_v2');
      expect(input.ExpressionAttributeValues).not.toHaveProperty(':api_key');
    });

    test('should throw when user_id missing', async () => {
      await expect(
        ttsSettings.put({
          user_id: '',
          provider: 'elevenlabs',
          encrypted_api_key: new Uint8Array([1]),
          expectedGeneration: null,
          voice_id: null,
          model: null,
        }),
      ).rejects.toThrow('user_id is required');
    });

    const conditionalCheckFailed = () =>
      Object.assign(new Error('The conditional request failed'), {
        name: 'ConditionalCheckFailedException',
      });

    // Applies the exact conditions and SET/REMOVE clauses emitted by the TTS
    // helpers to an in-memory row, so these tests exercise their atomic race
    // semantics rather than only their return values.
    function useStatefulTtsItem(initial: Record<string, any> | undefined) {
      const state: { item: Record<string, any> | undefined } = {
        item: initial ? { ...initial } : undefined,
      };
      mockSend.mockImplementation(async (command: { input: any }) => {
        const { input } = command;
        if (!input.UpdateExpression) return { Item: state.item };
        const resolveAttr = (raw: string) =>
          raw.startsWith('#') ? input.ExpressionAttributeNames?.[raw] : raw;
        const value = (placeholder: string) => input.ExpressionAttributeValues?.[placeholder];

        if (input.ConditionExpression) {
          const terms = input.ConditionExpression.split(' AND ').map((term: string) => term.trim());
          const holds = terms.every((term: string) => {
            if (term === 'attribute_exists(encrypted_api_key)') {
              return Boolean(state.item && 'encrypted_api_key' in state.item);
            }
            if (term === 'attribute_exists(user_id)') {
              return state.item !== undefined;
            }
            if (term === 'attribute_not_exists(revocation_generation)') {
              return !state.item || !('revocation_generation' in state.item);
            }
            if (!/^[#\w]+\s*=\s*:[\w]+$/.test(term)) {
              throw new Error(`Unsupported test condition: ${term}`);
            }
            const [rawAttribute, placeholder] = term.split(/\s*=\s*/);
            const attribute = resolveAttr(rawAttribute);
            const values = input.ExpressionAttributeValues ?? {};
            if (!Object.hasOwn(values, placeholder)) {
              throw new Error(`Missing test condition value: ${placeholder}`);
            }
            return state.item?.[attribute] === value(placeholder);
          });
          if (!holds) throw conditionalCheckFailed();
        }

        if (!state.item) {
          state.item = { user_id: input.Key.user_id };
        }

        const expression = input.UpdateExpression as string;
        let setClause = '';
        let removeClause = '';
        if (expression.startsWith('REMOVE ')) {
          removeClause = expression.slice('REMOVE '.length);
        } else {
          [setClause, removeClause = ''] = expression.split(' REMOVE ');
        }
        if (setClause) {
          for (const assignment of setClause.replace(/^SET\s+/, '').split(/,\s*(?=[#\w]+\s*=)/)) {
            const [target, valueExpression] = assignment.split(/\s*=\s*/);
            if (valueExpression.startsWith('if_not_exists')) {
              const attribute = target.startsWith('#')
                ? input.ExpressionAttributeNames[target]
                : target;
              const placeholder = valueExpression.match(/,\s*(:[^)]+)\)/)?.[1];
              if (!(attribute in state.item) && placeholder) {
                state.item[attribute] = input.ExpressionAttributeValues[placeholder];
              }
              continue;
            }
            const attribute = target.startsWith('#')
              ? input.ExpressionAttributeNames[target]
              : target;
            state.item[attribute] = input.ExpressionAttributeValues[valueExpression];
          }
        }
        if (removeClause) {
          for (const rawAttribute of removeClause.split(/,\s*/)) {
            delete state.item[resolveAttr(rawAttribute.trim())];
          }
        }
        return {};
      });
      return state;
    }

    test('a corrupt fence blocks key writes, removal, and fenced retention', async () => {
      const ciphertext = new Uint8Array([1]);
      const state = useStatefulTtsItem({
        user_id: mockUserId,
        provider: 'elevenlabs',
        encrypted_api_key: ciphertext,
        voice_id: 'old',
        model: 'eleven_v4',
        revocation_generation: 'corrupt',
      });
      for (const expectedGeneration of [null, 0]) {
        await expect(
          ttsSettings.put({
            user_id: mockUserId,
            provider: 'openai',
            encrypted_api_key: new Uint8Array([2]),
            expectedGeneration,
            voice_id: 'alloy',
            model: 'gpt-realtime-2.1-mini',
          }),
        ).rejects.toMatchObject({ name: 'CredentialConflictError' });
      }
      expect(state.item?.encrypted_api_key).toBe(ciphertext);
      const writesBeforeDelete = mockUpdateCommand.mock.calls.length;
      await expect(ttsSettings.deleteKey(mockUserId)).rejects.toThrow();
      expect(mockUpdateCommand).toHaveBeenCalledTimes(writesBeforeDelete);
      expect(state.item?.encrypted_api_key).toBe(ciphertext);
      // Retention is fenced too: no expectedGeneration can match a corrupt
      // stored value, so the write fails closed instead of retaining blindly.
      expect(
        await ttsSettings.putRetainingKey({
          user_id: mockUserId,
          provider: 'elevenlabs',
          voice_id: 'new',
          model: 'eleven_v4',
          expectedGeneration: null,
        }),
      ).toBe('stale');
      expect(state.item).toMatchObject({
        provider: 'elevenlabs',
        voice_id: 'old',
        revocation_generation: 'corrupt',
      });
      expect(state.item?.encrypted_api_key).toBe(ciphertext);
    });

    test('the stateful TTS double rejects unsupported condition syntax', async () => {
      const state = useStatefulTtsItem({
        user_id: mockUserId,
        provider: 'openai',
        encrypted_api_key: new Uint8Array([1]),
      });

      await expect(
        mockSend({
          input: {
            TableName: 'vela-tts-settings',
            Key: { user_id: mockUserId },
            UpdateExpression: 'SET voice_id = :voice_id',
            ConditionExpression: 'attribute_not_exists(user_id)',
            ExpressionAttributeValues: { ':voice_id': 'new-voice' },
          },
        }),
      ).rejects.toThrow('Unsupported test condition');
      expect(state.item?.encrypted_api_key).toEqual(new Uint8Array([1]));
      expect(state.item).not.toHaveProperty('voice_id');
    });

    test('the stateful TTS double rejects a missing equality binding', async () => {
      const state = useStatefulTtsItem({
        user_id: mockUserId,
        provider: 'openai',
        encrypted_api_key: new Uint8Array([1]),
      });

      await expect(
        mockSend({
          input: {
            TableName: 'vela-tts-settings',
            Key: { user_id: mockUserId },
            UpdateExpression: 'SET voice_id = :voice_id',
            ConditionExpression: 'revocation_generation = :expected_generation',
            ExpressionAttributeValues: { ':voice_id': 'new-voice' },
          },
        }),
      ).rejects.toThrow('Missing test condition value: :expected_generation');
      expect(state.item).not.toHaveProperty('voice_id');
    });

    test('put applies its single update atomically and removes legacy plaintext', async () => {
      const oldCiphertext = new Uint8Array([1]);
      const newCiphertext = new Uint8Array([2]);
      const state = useStatefulTtsItem({
        user_id: mockUserId,
        provider: 'elevenlabs',
        encrypted_api_key: oldCiphertext,
        api_key: 'legacy-plaintext-key',
        voice_id: 'voice-1',
        model: 'eleven_v4',
        created_at: 10,
      });

      await ttsSettings.put({
        user_id: mockUserId,
        provider: 'openai',
        encrypted_api_key: newCiphertext,
        expectedGeneration: null,
        voice_id: 'alloy',
        model: 'gpt-realtime-2.1-mini',
      });

      expect(state.item).toMatchObject({
        provider: 'openai',
        encrypted_api_key: newCiphertext,
        voice_id: 'alloy',
        model: 'gpt-realtime-2.1-mini',
        created_at: 10,
      });
      expect(state.item).not.toHaveProperty('api_key');
      expect(mockUpdateCommand).toHaveBeenCalledTimes(1);
    });

    test('putRetainingKey fences on provider, ciphertext, and revocation generation', async () => {
      mockSend.mockResolvedValueOnce({});

      const result = await ttsSettings.putRetainingKey({
        user_id: mockUserId,
        provider: 'elevenlabs',
        voice_id: 'voice-2',
        model: 'eleven_multilingual_v2',
        expectedGeneration: null,
      });

      expect(result).toBe('retained');
      const input = mockUpdateCommand.mock.calls[0][0];
      expect(input.ConditionExpression).toBe(
        '#provider = :provider AND attribute_exists(encrypted_api_key) AND attribute_not_exists(revocation_generation)',
      );
      expect(input.UpdateExpression).not.toContain('encrypted_api_key');
      expect(input.ExpressionAttributeValues).not.toHaveProperty(':expected_api_key');
      expect(input.ExpressionAttributeValues).not.toHaveProperty(':encrypted_api_key');
    });

    test('putRetainingKey matches a numeric expected generation in the condition', async () => {
      mockSend.mockResolvedValueOnce({});

      const result = await ttsSettings.putRetainingKey({
        user_id: mockUserId,
        provider: 'elevenlabs',
        voice_id: 'voice-2',
        model: 'eleven_multilingual_v2',
        expectedGeneration: 3,
      });

      expect(result).toBe('retained');
      const input = mockUpdateCommand.mock.calls[0][0];
      expect(input.ConditionExpression).toBe(
        '#provider = :provider AND attribute_exists(encrypted_api_key) AND revocation_generation = :expected_generation',
      );
      expect(input.ExpressionAttributeValues[':expected_generation']).toBe(3);
    });

    test('putRetainingKey updates non-secret settings without rewriting ciphertext', async () => {
      const ciphertext = new Uint8Array([1, 2, 3]);
      const state = useStatefulTtsItem({
        user_id: mockUserId,
        provider: 'elevenlabs',
        encrypted_api_key: ciphertext,
        voice_id: 'voice-1',
        model: 'eleven_v4',
      });

      const result = await ttsSettings.putRetainingKey({
        user_id: mockUserId,
        provider: 'elevenlabs',
        voice_id: 'voice-2',
        model: 'eleven_multilingual_v2',
        expectedGeneration: null,
      });

      expect(result).toBe('retained');
      expect(state.item).toMatchObject({
        provider: 'elevenlabs',
        voice_id: 'voice-2',
        model: 'eleven_multilingual_v2',
      });
      expect(state.item?.encrypted_api_key).toBe(ciphertext);
    });

    test('putRetainingKey succeeds after a same-provider rotation and retains the new ciphertext', async () => {
      const rotatedCiphertext = new Uint8Array([9, 9, 9]);
      const state = useStatefulTtsItem({
        user_id: mockUserId,
        provider: 'elevenlabs',
        encrypted_api_key: rotatedCiphertext,
        voice_id: 'voice-1',
        model: 'eleven_v4',
      });

      const result = await ttsSettings.putRetainingKey({
        user_id: mockUserId,
        provider: 'elevenlabs',
        voice_id: 'voice-2',
        model: 'eleven_multilingual_v2',
        expectedGeneration: null,
      });

      expect(result).toBe('retained');
      expect(state.item?.encrypted_api_key).toBe(rotatedCiphertext);
      expect(state.item?.voice_id).toBe('voice-2');
    });

    test('putRetainingKey returns stale when the row switched provider after the read', async () => {
      const ciphertext = new Uint8Array([1]);
      const state = useStatefulTtsItem({
        user_id: mockUserId,
        provider: 'openai',
        encrypted_api_key: ciphertext,
        voice_id: 'alloy',
        model: 'gpt-realtime-2.1-mini',
      });

      const result = await ttsSettings.putRetainingKey({
        user_id: mockUserId,
        provider: 'elevenlabs',
        voice_id: 'voice-2',
        model: 'eleven_multilingual_v2',
        expectedGeneration: null,
      });

      expect(result).toBe('stale');
      expect(state.item).toMatchObject({
        provider: 'openai',
        encrypted_api_key: ciphertext,
        voice_id: 'alloy',
        model: 'gpt-realtime-2.1-mini',
      });
    });

    test('putRetainingKey returns stale when the credential was removed after the read', async () => {
      const state = useStatefulTtsItem({
        user_id: mockUserId,
        provider: 'elevenlabs',
        voice_id: 'voice-1',
        model: 'eleven_v4',
      });

      const result = await ttsSettings.putRetainingKey({
        user_id: mockUserId,
        provider: 'elevenlabs',
        voice_id: 'voice-2',
        model: 'eleven_multilingual_v2',
        expectedGeneration: null,
      });

      expect(result).toBe('stale');
      expect(state.item).toMatchObject({
        provider: 'elevenlabs',
        voice_id: 'voice-1',
        model: 'eleven_v4',
      });
      expect(state.item).not.toHaveProperty('encrypted_api_key');
    });

    test('putRetainingKey returns stale when the revocation generation advanced after the read', async () => {
      const ciphertext = new Uint8Array([1]);
      const state = useStatefulTtsItem({
        user_id: mockUserId,
        provider: 'elevenlabs',
        encrypted_api_key: ciphertext,
        voice_id: 'voice-1',
        model: 'eleven_v4',
        revocation_generation: 2,
      });

      // The caller read generation 1; a removal (and re-save) advanced the
      // fence to 2, so retaining the still-present ciphertext is stale.
      const result = await ttsSettings.putRetainingKey({
        user_id: mockUserId,
        provider: 'elevenlabs',
        voice_id: 'voice-2',
        model: 'eleven_multilingual_v2',
        expectedGeneration: 1,
      });

      expect(result).toBe('stale');
      expect(state.item).toMatchObject({
        provider: 'elevenlabs',
        voice_id: 'voice-1',
        revocation_generation: 2,
      });
      expect(state.item?.encrypted_api_key).toBe(ciphertext);
    });

    test('putRetainingKey returns stale for a row missing provider instead of using a legacy-provider clause', async () => {
      const state = useStatefulTtsItem({
        user_id: mockUserId,
        encrypted_api_key: new Uint8Array([1]),
        voice_id: null,
        model: null,
      });

      const result = await ttsSettings.putRetainingKey({
        user_id: mockUserId,
        provider: 'elevenlabs',
        voice_id: 'voice-2',
        model: 'eleven_multilingual_v2',
        expectedGeneration: null,
      });

      expect(result).toBe('stale');
      expect(state.item).not.toHaveProperty('provider');
    });

    test('putRetainingKey does not log the credential when the condition fails', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      useStatefulTtsItem({
        user_id: mockUserId,
        provider: 'elevenlabs',
        voice_id: null,
        model: null,
      });

      const result = await ttsSettings.putRetainingKey({
        user_id: mockUserId,
        provider: 'elevenlabs',
        voice_id: null,
        model: null,
        expectedGeneration: null,
      });

      expect(result).toBe('stale');
      expect(errorSpy).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    test('putRetainingKey surfaces unexpected storage errors without raw SDK details', async () => {
      const SECRET_MARKER = 'sk-put-retaining-secret-XYZ';
      mockSend.mockRejectedValueOnce(new Error(`boom ${SECRET_MARKER}`));

      let caught: unknown;
      try {
        await ttsSettings.putRetainingKey({
          user_id: mockUserId,
          provider: 'elevenlabs',
          voice_id: null,
          model: null,
          expectedGeneration: null,
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe('DynamoDB operation failed');
      expect((caught as Error).message).not.toContain(SECRET_MARKER);
    });

    test('deleteKey removes ciphertext and residual plaintext while preserving non-secret settings', async () => {
      const state = useStatefulTtsItem({
        user_id: mockUserId,
        provider: 'openai',
        encrypted_api_key: new Uint8Array([1, 2, 3]),
        api_key: 'legacy-plaintext-key',
        voice_id: 'alloy',
        model: 'gpt-realtime-2.1-mini',
      });

      await ttsSettings.deleteKey(mockUserId);

      expect(mockUpdateCommand).toHaveBeenCalledTimes(1);
      const input = mockUpdateCommand.mock.calls[0][0];
      expect(input).toEqual(
        expect.objectContaining({
          TableName: 'vela-tts-settings',
          Key: { user_id: mockUserId },
          UpdateExpression:
            'SET revocation_generation = :next_generation REMOVE encrypted_api_key, api_key',
          ConditionExpression: 'attribute_not_exists(revocation_generation)',
        }),
      );
      expect(state.item).toEqual({
        user_id: mockUserId,
        provider: 'openai',
        voice_id: 'alloy',
        model: 'gpt-realtime-2.1-mini',
        revocation_generation: 1,
      });
    });

    test('deleteKey creates and advances an absent slot tombstone', async () => {
      const state = useStatefulTtsItem(undefined);

      await ttsSettings.deleteKey(mockUserId);

      expect(state.item).toEqual({ user_id: mockUserId, revocation_generation: 1 });
      expect(mockUpdateCommand).toHaveBeenCalledTimes(1);
      expect(mockUpdateCommand.mock.calls[0][0].ConditionExpression).toBe(
        'attribute_not_exists(revocation_generation)',
      );
      await ttsSettings.deleteKey(mockUserId);
      await ttsSettings.deleteKey(mockUserId);
      expect(state.item?.revocation_generation).toBe(3);
    });

    test('getRevocationGeneration reads only the fence with a consistent read', async () => {
      mockSend.mockResolvedValueOnce({ Item: { revocation_generation: 2 } });
      await expect(ttsSettings.getRevocationGeneration(mockUserId)).resolves.toBe(2);
      expect(mockGetCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-tts-settings',
          Key: { user_id: mockUserId },
          ConsistentRead: true,
          ProjectionExpression: 'revocation_generation',
        }),
      );

      mockSend.mockResolvedValueOnce({ Item: undefined });
      await expect(ttsSettings.getRevocationGeneration(mockUserId)).resolves.toBeNull();
      mockSend.mockResolvedValueOnce({ Item: { revocation_generation: 'corrupt' } });
      await expect(ttsSettings.getRevocationGeneration(mockUserId)).rejects.toThrow(
        'DynamoDB operation failed',
      );
    });

    test('deleteKey surfaces unexpected storage errors without raw SDK details', async () => {
      const SECRET_MARKER = 'sk-delete-secret-XYZ';
      mockSend.mockRejectedValueOnce(new Error(`delete failed ${SECRET_MARKER}`));

      await expect(ttsSettings.deleteKey(mockUserId)).rejects.toThrow('DynamoDB operation failed');
    });
  });

  describe('UserVocabularyProgress extended', () => {
    test('should get a specific progress record', async () => {
      const mockItem = {
        user_id: mockUserId,
        vocabulary_id: 'vocab-1',
        next_review_date: '2024-01-14T00:00:00Z',
        ease_factor: 2.5,
        interval: 5,
        repetitions: 2,
        first_learned_at: '2024-01-01T00:00:00Z',
        total_reviews: 3,
        correct_count: 2,
      };
      mockSend.mockResolvedValueOnce({ Item: mockItem });

      const result = await userVocabularyProgress.get(mockUserId, 'vocab-1');

      expect(mockGetCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-user-vocabulary-progress',
          Key: { user_id: mockUserId, vocabulary_id: 'vocab-1' },
        }),
      );
      expect(result).toEqual(mockItem);
    });

    test('should get due items for a user', async () => {
      const mockItems = [
        {
          user_id: mockUserId,
          vocabulary_id: 'vocab-1',
          next_review_date: '2024-01-01T00:00:00Z',
          ease_factor: 2.5,
          interval: 1,
          repetitions: 1,
          first_learned_at: '2024-01-01',
          total_reviews: 1,
          correct_count: 1,
        },
      ];
      mockSend.mockResolvedValueOnce({ Items: mockItems, LastEvaluatedKey: undefined });

      const result = await userVocabularyProgress.getDueItems(mockUserId, new Date('2024-01-07'));

      expect(mockQueryCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-user-vocabulary-progress',
          IndexName: 'NextReviewDateIndex',
        }),
      );
      expect(result).toHaveLength(1);
    });

    test('should put a progress record', async () => {
      mockSend.mockResolvedValueOnce({});
      const progress = {
        user_id: mockUserId,
        vocabulary_id: 'vocab-1',
        next_review_date: '2024-01-14T00:00:00Z',
        ease_factor: 2.5,
        interval: 7,
        repetitions: 2,
        first_learned_at: '2024-01-01T00:00:00Z',
        total_reviews: 2,
        correct_count: 2,
      };

      const result = await userVocabularyProgress.put(progress);

      expect(mockPutCommand).toHaveBeenCalledWith(
        expect.objectContaining({ TableName: 'vela-user-vocabulary-progress', Item: progress }),
      );
      expect(result).toEqual(progress);
    });

    test('should initialize progress for new vocabulary', async () => {
      mockSend.mockResolvedValueOnce({});

      const result = await userVocabularyProgress.initializeProgress(
        mockUserId,
        'vocab-new',
        '2024-01-08T00:00:00Z',
      );

      expect(result.user_id).toBe(mockUserId);
      expect(result.vocabulary_id).toBe('vocab-new');
      expect(result.ease_factor).toBe(2.5);
      expect(result.interval).toBe(0);
      expect(result.repetitions).toBe(0);
      expect(result.total_reviews).toBe(0);
      expect(result.correct_count).toBe(0);
    });

    test('should initialize progress conditionally for new vocabulary', async () => {
      mockSend.mockResolvedValueOnce({});

      const result = await userVocabularyProgress.initializeProgressIfNotExists(
        mockUserId,
        'vocab-new',
        '2024-01-08T00:00:00Z',
      );

      expect(result.user_id).toBe(mockUserId);
      expect(result.vocabulary_id).toBe('vocab-new');
      expect(mockPutCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-user-vocabulary-progress',
          ConditionExpression: 'attribute_not_exists(user_id)',
        }),
      );
    });

    test('initializeProgressIfNotExists should rethrow ConditionalCheckFailedException', async () => {
      const err = Object.assign(new Error('Condition failed'), {
        name: 'ConditionalCheckFailedException',
      });
      mockSend.mockRejectedValueOnce(err);

      await expect(
        userVocabularyProgress.initializeProgressIfNotExists(
          mockUserId,
          'vocab-existing',
          '2024-01-08T00:00:00Z',
        ),
      ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
    });

    test('should delete a progress record', async () => {
      mockSend.mockResolvedValueOnce({});

      await userVocabularyProgress.delete(mockUserId, 'vocab-1');

      expect(mockDeleteCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'vela-user-vocabulary-progress',
          Key: { user_id: mockUserId, vocabulary_id: 'vocab-1' },
        }),
      );
    });

    test('updateAfterReview should return undefined for ConditionalCheckFailedException', async () => {
      const err = Object.assign(new Error('Condition failed'), {
        name: 'ConditionalCheckFailedException',
      });
      mockSend.mockRejectedValueOnce(err);

      const result = await userVocabularyProgress.updateAfterReview(mockUserId, 'vocab-1', {
        next_review_date: '2024-01-14T00:00:00Z',
        ease_factor: 2.6,
        interval: 7,
        repetitions: 2,
        last_quality: 4,
      });

      expect(result).toBeUndefined();
    });

    test('updateAfterReview should update record successfully', async () => {
      const updatedAttrs = {
        user_id: mockUserId,
        vocabulary_id: 'vocab-1',
        next_review_date: '2024-01-21T00:00:00Z',
        ease_factor: 2.7,
        interval: 14,
        repetitions: 3,
        first_learned_at: '2024-01-01T00:00:00Z',
        total_reviews: 4,
        correct_count: 4,
      };
      mockSend.mockResolvedValueOnce({ Attributes: updatedAttrs });

      const result = await userVocabularyProgress.updateAfterReview(mockUserId, 'vocab-1', {
        next_review_date: '2024-01-21T00:00:00Z',
        ease_factor: 2.7,
        interval: 14,
        repetitions: 3,
        last_quality: 5,
      });

      expect(result).toEqual(updatedAttrs);
    });

    test('getStats should return statistics for user', async () => {
      const mockItems = [
        {
          user_id: mockUserId,
          vocabulary_id: 'vocab-1',
          next_review_date: '2024-01-01T00:00:00Z',
          ease_factor: 2.5,
          interval: 0,
          repetitions: 0,
          first_learned_at: '2024-01-01',
          total_reviews: 5,
          correct_count: 4,
        },
        {
          user_id: mockUserId,
          vocabulary_id: 'vocab-2',
          next_review_date: '2024-01-10T00:00:00Z',
          ease_factor: 2.8,
          interval: 21,
          repetitions: 3,
          first_learned_at: '2024-01-01',
          total_reviews: 10,
          correct_count: 9,
        },
        {
          user_id: mockUserId,
          vocabulary_id: 'vocab-3',
          next_review_date: '2024-02-01T00:00:00Z',
          ease_factor: 3.0,
          interval: 60,
          repetitions: 5,
          first_learned_at: '2024-01-01',
          total_reviews: 15,
          correct_count: 14,
        },
      ];
      mockSend.mockResolvedValueOnce({ Items: mockItems, LastEvaluatedKey: undefined });

      const result = await userVocabularyProgress.getStats(mockUserId);

      expect(result.total_items).toBe(3);
      expect(result.total_reviews).toBe(30);
      expect(result.accuracy_rate).toBeGreaterThan(0);
      expect(result.mastery_breakdown).toBeDefined();
      expect(result.mastery_breakdown.new).toBe(1); // interval=0
      expect(result.mastery_breakdown.reviewing).toBe(1); // interval=21
      expect(result.mastery_breakdown.mastered).toBe(1); // interval=60
    });

    test('getByUser should handle pagination', async () => {
      const page1 = [
        {
          vocabulary_id: 'v1',
          user_id: mockUserId,
          interval: 1,
          ease_factor: 2.5,
          repetitions: 1,
          next_review_date: '2024-01-10',
          first_learned_at: '2024-01-01',
          total_reviews: 1,
          correct_count: 1,
        },
      ];
      const page2 = [
        {
          vocabulary_id: 'v2',
          user_id: mockUserId,
          interval: 5,
          ease_factor: 2.5,
          repetitions: 2,
          next_review_date: '2024-01-15',
          first_learned_at: '2024-01-01',
          total_reviews: 2,
          correct_count: 2,
        },
      ];
      mockSend
        .mockResolvedValueOnce({ Items: page1, LastEvaluatedKey: { pk: 'last-key' } })
        .mockResolvedValueOnce({ Items: page2, LastEvaluatedKey: undefined });

      const result = await userVocabularyProgress.getByUser(mockUserId);

      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(result).toHaveLength(2);
    });
  });

  describe('vocabulary.getByIds retry on UnprocessedKeys', () => {
    test('should retry when UnprocessedKeys returned on first attempt', async () => {
      const item1 = { id: 'v1', word: '猫' };
      const item2 = { id: 'v2', word: '犬' };

      mockSend
        .mockResolvedValueOnce({
          Responses: { 'vela-vocabulary': [item1] },
          UnprocessedKeys: {
            'vela-vocabulary': { Keys: [{ id: 'v2' }] },
          },
        })
        .mockResolvedValueOnce({
          Responses: { 'vela-vocabulary': [item2] },
          UnprocessedKeys: {},
        });

      const result = await vocabulary.getByIds(['v1', 'v2']);

      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(result['v1']).toEqual(item1);
      expect(result['v2']).toEqual(item2);
    });

    test('should warn and stop after MAX_RETRY_ATTEMPTS exhausted', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const unprocessedResponse = {
        Responses: { 'vela-vocabulary': [] },
        UnprocessedKeys: {
          'vela-vocabulary': { Keys: [{ id: 'v-missing' }] },
        },
      };

      mockSend.mockResolvedValue(unprocessedResponse);

      try {
        const result = await vocabulary.getByIds(['v-missing']);

        expect(mockSend).toHaveBeenCalledTimes(3);
        expect(result).toEqual({});
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('Failed to process 1 vocabulary items after 3 attempts'),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('userVocabularyProgress.getStats with empty data', () => {
    test('should return zeroed stats when user has no progress items', async () => {
      mockSend.mockResolvedValueOnce({ Items: [], LastEvaluatedKey: undefined });

      const result = await userVocabularyProgress.getStats(mockUserId);

      expect(result).toEqual({
        total_items: 0,
        due_today: 0,
        mastery_breakdown: { new: 0, learning: 0, reviewing: 0, mastered: 0 },
        average_ease_factor: 0,
        total_reviews: 0,
        accuracy_rate: 0,
      });
    });

    test('should classify learning items (1 <= interval < 21)', async () => {
      const mockItems = [
        {
          user_id: mockUserId,
          vocabulary_id: 'v1',
          next_review_date: '2099-01-01T00:00:00Z',
          ease_factor: 2.5,
          interval: 10,
          repetitions: 2,
          first_learned_at: '2024-01-01',
          total_reviews: 5,
          correct_count: 3,
        },
      ];
      mockSend.mockResolvedValueOnce({ Items: mockItems, LastEvaluatedKey: undefined });

      const result = await userVocabularyProgress.getStats(mockUserId);

      expect(result.mastery_breakdown.learning).toBe(1);
      expect(result.mastery_breakdown.new).toBe(0);
      expect(result.mastery_breakdown.reviewing).toBe(0);
      expect(result.mastery_breakdown.mastered).toBe(0);
    });
  });

  describe('scanByJlptLevel warning threshold', () => {
    test('should log warning when scannedCount crosses 800 threshold', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      mockSend
        .mockResolvedValueOnce({
          Items: [],
          ScannedCount: 850,
          LastEvaluatedKey: { id: 'lek' },
        })
        .mockResolvedValueOnce({
          Items: [],
          ScannedCount: 150,
          LastEvaluatedKey: undefined,
        });

      try {
        await vocabulary.getByJlptLevel([3], 10);

        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Approaching hard cap'));
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('handleDynamoError with non-conditional errors', () => {
    test('vocabulary.getById should throw generic DynamoDB error for non-conditional failures', async () => {
      mockSend.mockRejectedValueOnce(new Error('Network error'));

      await expect(vocabulary.getById('v1')).rejects.toThrow('DynamoDB operation failed');
    });

    test('vocabulary.getAll should throw generic DynamoDB error', async () => {
      mockSend.mockRejectedValueOnce(new Error('ServiceUnavailable'));

      await expect(vocabulary.getAll()).rejects.toThrow('DynamoDB operation failed');
    });

    test('sentences.getById should throw generic DynamoDB error', async () => {
      mockSend.mockRejectedValueOnce(new Error('ThrottlingException'));

      await expect(sentences.getById('s1')).rejects.toThrow('DynamoDB operation failed');
    });

    test('dailyProgress.getByUserAndDate should throw generic DynamoDB error', async () => {
      mockSend.mockRejectedValueOnce(new Error('InternalFailure'));

      await expect(dailyProgress.getByUserAndDate(mockUserId, '2024-01-01')).rejects.toThrow(
        'DynamoDB operation failed',
      );
    });

    test('gameSessions.create should throw generic DynamoDB error', async () => {
      mockSend.mockRejectedValueOnce(new Error('ProvisionedThroughputExceededException'));

      await expect(
        gameSessions.create({
          user_id: mockUserId,
          game_type: 'quiz',
          score: 100,
          duration_seconds: 60,
          questions_answered: 10,
          correct_answers: 10,
          experience_gained: 200,
        }),
      ).rejects.toThrow('DynamoDB operation failed');
    });

    test('userVocabularyProgress.updateAfterReview should throw generic DynamoDB error for non-conditional failures', async () => {
      mockSend.mockRejectedValueOnce(new Error('TransactionConflict'));

      await expect(
        userVocabularyProgress.updateAfterReview(mockUserId, 'v1', {
          next_review_date: '2024-01-14T00:00:00Z',
          ease_factor: 2.6,
          interval: 7,
          repetitions: 2,
          last_quality: 4,
        }),
      ).rejects.toThrow('DynamoDB operation failed');
    });

    test('vocabulary.create should throw generic DynamoDB error for non-conditional failures', async () => {
      mockSend
        .mockResolvedValueOnce({ Items: [], LastEvaluatedKey: undefined })
        .mockRejectedValueOnce(new Error('ResourceNotFoundException'));

      await expect(
        vocabulary.create({
          japanese_word: '猫',
          english_translation: 'cat',
          created_at: '2026-01-01T00:00:00Z',
        }),
      ).rejects.toThrow('DynamoDB operation failed');
    });
  });

  describe('vocabulary.getByIds large batch chunking', () => {
    test('should chunk requests when ids exceed batch size of 100', async () => {
      const ids = Array.from({ length: 150 }, (_, i) => `v${i}`);

      mockSend
        .mockResolvedValueOnce({
          Responses: {
            'vela-vocabulary': ids.slice(0, 100).map((id) => ({ id, word: `word-${id}` })),
          },
          UnprocessedKeys: {},
        })
        .mockResolvedValueOnce({
          Responses: {
            'vela-vocabulary': ids.slice(100).map((id) => ({ id, word: `word-${id}` })),
          },
          UnprocessedKeys: {},
        });

      const result = await vocabulary.getByIds(ids);

      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(Object.keys(result)).toHaveLength(150);
    });
  });
});
