import { randomUUID } from 'crypto';
import { DynamoDBClient, type DynamoDBClientConfig } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  BatchGetCommand,
  PutCommand,
  UpdateCommand,
  QueryCommand,
  ScanCommand,
  DeleteCommand,
} from '@aws-sdk/lib-dynamodb';
import { sanitizeError } from './utils/sanitize-error';
import { isRevocationGeneration, type RevocationGeneration } from '@vela/common/contracts/llm';

export interface Profile {
  user_id: string;
  email?: string | null;
  username?: string | null;
  avatar_url?: string | null;
  native_language?: string;
  current_level?: number;
  total_experience?: number;
  learning_streak?: number;
  preferences?: Record<string, unknown>;
  preferences_version?: string;
  // Server-owned monotonic snapshot counter. Managed by ADD on every profile
  // update; never a SET target and never client-supplied.
  profile_revision?: number;
  // Response-only rollout metadata. Never written to DynamoDB.
  preferences_read_contract?: string;
  last_activity?: string;
  created_at?: string;
  updated_at?: string;
}

/** A profile_revision is valid only as a non-negative safe integer. Absent is
 *  normalized to 0 by readers; anything else stored is corrupt. */
export const isValidProfileRevision = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Returned by profiles.update/claimUsername when the write itself committed
 *  but the post-commit consistent read could not produce a usable projection
 *  (missing row, invalid revision metadata, or a read-side decode failure).
 *  The write is durable: callers must report success with unusable metadata,
 *  never a failed save. */
export const COMMITTED_WITHOUT_PROJECTION = Symbol('committed-without-profile');

export interface GameSession {
  session_id?: string;
  user_id: string;
  game_type: string;
  score: number;
  duration_seconds: number;
  questions_answered: number;
  correct_answers: number;
  experience_gained: number;
  created_at?: string;
}

export interface DailyProgress {
  user_id: string;
  date: string;
  vocabulary_studied: number;
  sentences_completed: number;
  time_spent_minutes: number;
  experience_gained: number;
  games_played: number;
  accuracy_percentage: number;
}

export type VocabularyCreateItem = Record<string, unknown> & {
  id: string;
};

export interface VocabularyCreateResult {
  item: VocabularyCreateItem;
  created: boolean;
}

// Create DynamoDB client
const sanitize = (v?: string) => {
  if (!v) return undefined;
  const s = v.trim();
  if (!s || s === 'undefined' || s === 'null') return undefined;
  return s;
};

export const normalizeJapaneseWord = (word: string): string => word.trim().normalize('NFKC');

/** Convert hiragana to katakana so readings from different sources (kuromoji vs Jisho)
 *  produce the same deterministic vocabulary key. */
export const toKatakana = (str: string): string =>
  str.replace(/[\u3041-\u3096]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0x60));

const endpointSanitized = sanitize(process.env.DDB_ENDPOINT);
const isLocalDdb =
  !!endpointSanitized &&
  (endpointSanitized.includes('localhost') ||
    endpointSanitized.includes('127.0.0.1') ||
    endpointSanitized.includes(':8000'));

const clientConfig: DynamoDBClientConfig = {
  region: sanitize(process.env.DDB_REGION) || process.env.AWS_REGION || 'us-east-1',
};

if (endpointSanitized) {
  // Only set endpoint when a valid value exists
  (clientConfig as Record<string, unknown>).endpoint = endpointSanitized;
}

// When using DynamoDB local, any credentials will do, but SDK still requires them
if (isLocalDdb) {
  clientConfig.credentials = {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID || 'local',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || 'local',
  };
}

const client = new DynamoDBClient(clientConfig);

// Create DynamoDB document client
const docClient = DynamoDBDocumentClient.from(client);

class ExactDynamoNumber {
  readonly value: string;

  constructor(value: string) {
    this.value = value;
  }
}

const exactNumberReadOptions = {
  unmarshallOptions: { wrapNumbers: (value: string) => new ExactDynamoNumber(value) },
};

// DynamoDBDocumentClient mutates client.config.translateConfig, so exact-number
// reads need an isolated low-level client. Reads keep the default retry policy.
export const credentialReadClient = DynamoDBDocumentClient.from(
  new DynamoDBClient(clientConfig),
  exactNumberReadOptions,
);

// Conditional credential writes must not be replayed after an ambiguous result.
export const credentialClient = DynamoDBDocumentClient.from(
  new DynamoDBClient({ ...clientConfig, maxAttempts: 1 }),
  exactNumberReadOptions,
);

export class CredentialConflictError extends Error {
  constructor() {
    super('Credential changed');
    this.name = 'CredentialConflictError';
  }
}

function exactGeneration(value: string): number {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value);
  if (!match) throw new Error('Invalid credential generation');
  const digits = `${match[2]}${match[3] ?? ''}`;
  if (/^0+$/.test(digits)) return 0;
  if (match[1] === '-') throw new Error('Invalid credential generation');
  const exponent = Number(match[4] ?? 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000) {
    throw new Error('Invalid credential generation');
  }
  const scale = exponent - (match[3]?.length ?? 0);
  let integer = digits.replace(/^0+/, '');
  if (scale < 0) {
    const count = -scale;
    if (count >= integer.length || !/^0+$/.test(integer.slice(-count))) {
      throw new Error('Invalid credential generation');
    }
    integer = integer.slice(0, -count);
  } else {
    if (integer.length + scale > 16) throw new Error('Invalid credential generation');
    integer += '0'.repeat(scale);
  }
  const number = Number(integer);
  if (!Number.isSafeInteger(number)) throw new Error('Invalid credential generation');
  return number;
}

export function storedRevocationGeneration(
  item: { revocation_generation?: unknown } | undefined,
): RevocationGeneration {
  if (!item || !Object.hasOwn(item, 'revocation_generation')) return null;
  const value = item.revocation_generation;
  if (value instanceof ExactDynamoNumber) return exactGeneration(value.value);
  // Older Lambda-runtime SDKs may only accept a boolean wrapNumbers flag and
  // return their own { value: string } wrapper instead of our exact class.
  if (
    typeof value === 'object' &&
    value !== null &&
    'value' in value &&
    typeof (value as { value: unknown }).value === 'string'
  ) {
    return exactGeneration((value as { value: string }).value);
  }
  if (typeof value === 'number' && isRevocationGeneration(value)) return value;
  throw new Error('Invalid credential generation');
}

function generationCondition(generation: RevocationGeneration) {
  return generation === null
    ? { ConditionExpression: 'attribute_not_exists(revocation_generation)', values: {} }
    : {
        ConditionExpression: 'revocation_generation = :expected_generation',
        values: { ':expected_generation': generation },
      };
}

async function removeCredential(
  table: string,
  key: Record<string, string>,
  attributes: string,
): Promise<void> {
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const read = await credentialReadClient.send(
        new GetCommand({
          TableName: table,
          Key: key,
          ConsistentRead: true,
          ProjectionExpression: 'revocation_generation',
        }),
      );
      const generation = storedRevocationGeneration(read.Item);
      if (generation === Number.MAX_SAFE_INTEGER) throw new Error('Credential generation overflow');
      const condition = generationCondition(generation);
      try {
        await credentialClient.send(
          new UpdateCommand({
            TableName: table,
            Key: key,
            UpdateExpression: `SET revocation_generation = :next_generation REMOVE ${attributes}`,
            ConditionExpression: condition.ConditionExpression,
            ExpressionAttributeValues: {
              ...condition.values,
              ':next_generation': (generation ?? 0) + 1,
            },
          }),
        );
        return;
      } catch (error) {
        if (!isConditionalCheckFailedError(error)) throw error;
      }
    }
    throw new Error('Credential removal contention');
  } catch (error) {
    handleDynamoError(error);
  }
}

/**
 * Fresh consistent read of only the revocation fence. Credential consumers
 * re-check this after decrypt so a removal that landed mid-decrypt cannot
 * hand plaintext acquired under a superseded generation to a provider.
 */
async function readRevocationGeneration(
  table: string,
  key: Record<string, string>,
): Promise<RevocationGeneration> {
  try {
    const read = await credentialReadClient.send(
      new GetCommand({
        TableName: table,
        Key: key,
        ConsistentRead: true,
        ProjectionExpression: 'revocation_generation',
      }),
    );
    return storedRevocationGeneration(read.Item);
  } catch (error) {
    handleDynamoError(error);
  }
}

// Debug: show resolved config in development
if (process.env.NODE_ENV === 'development') {
  console.log('[DynamoDB] Resolved config', {
    endpoint: endpointSanitized || 'AWS default',
    region: clientConfig.region,
    isLocal: isLocalDdb,
  });
}

// Table names from environment variables
const TABLE_NAMES = {
  PROFILES: process.env.PROFILES_TABLE_NAME || 'vela-profiles',
  VOCABULARY: process.env.VOCABULARY_TABLE_NAME || 'vela-vocabulary',
  SENTENCES: process.env.SENTENCES_TABLE_NAME || 'vela-sentences',
  GAME_SESSIONS: process.env.GAME_SESSIONS_TABLE_NAME || 'vela-game-sessions',
  DAILY_PROGRESS: process.env.DAILY_PROGRESS_TABLE_NAME || 'vela-daily-progress',
  CHAT_HISTORY: process.env.DYNAMODB_TABLE_NAME || process.env.DDB_TABLE || 'vela-chat-history',
  CHAT_THREADS: process.env.CHAT_THREADS_TABLE_NAME || 'vela-chat-threads',
  MY_DICTIONARIES:
    process.env.MY_DICTIONARIES_TABLE_NAME ||
    process.env.SAVED_SENTENCES_TABLE_NAME ||
    'vela-saved-sentences',
  TTS_SETTINGS: process.env.TTS_SETTINGS_TABLE_NAME || 'vela-tts-settings',
  LLM_CREDENTIALS: process.env.LLM_CREDENTIALS_TABLE_NAME || 'vela-llm-credentials',
  USER_VOCABULARY_PROGRESS:
    process.env.USER_VOCABULARY_PROGRESS_TABLE_NAME || 'vela-user-vocabulary-progress',
};

// Helper function to handle DynamoDB errors. SDK failures can contain sensitive
// request details in their names/messages, so logs and propagated errors use
// fixed safe shapes rather than raw service exceptions.
function handleDynamoError(error: unknown): never {
  console.error('DynamoDB Error:', sanitizeError(error, 'dynamodb'));
  if (isConditionalCheckFailedError(error)) {
    throw new Error('Item not found or condition not met');
  }
  throw new Error('DynamoDB operation failed');
}

function isConditionalCheckFailedError(error: unknown): error is { name: string } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'ConditionalCheckFailedException'
  );
}

function hasVocabularyItemId(item: unknown): item is VocabularyCreateItem {
  return typeof item === 'object' && item !== null && 'id' in item && typeof item.id === 'string';
}

// Fisher-Yates shuffle algorithm for uniform random shuffling
function shuffleArray<T>(array: T[]): T[] {
  const result = [...array];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/**
 * Shared helper: scan a table filtered by JLPT level(s) with pagination and hard cap.
 * Returns up to `limit` shuffled items matching the given JLPT levels.
 */
async function scanByJlptLevel(tableName: string, jlptLevels: number[], limit: number) {
  // Guard clause: return empty array if no levels specified
  if (jlptLevels.length === 0) {
    return [];
  }

  // Build filter expression for multiple JLPT levels
  const filterParts = jlptLevels.map((_, i) => `jlpt_level = :level${i}`);
  const filterExpression = filterParts.join(' OR ');
  const expressionAttributeValues = jlptLevels.reduce(
    (acc, level, i) => {
      acc[`:level${i}`] = level;
      return acc;
    },
    {} as Record<string, number>,
  );

  const allItems: any[] = [];
  let lastEvaluatedKey: any = undefined;
  let scannedCount = 0;
  // Hard cap to prevent excessive scanning - log warning when approaching limit
  const hardCap = 1000;
  const warningThreshold = 800; // Warn when we're close to cap

  // Paginate scan until we have enough matching items or reach hard cap
  while (allItems.length < limit && scannedCount < hardCap) {
    const remainingScanBudget = hardCap - scannedCount;
    const command = new ScanCommand({
      TableName: tableName,
      FilterExpression: filterExpression,
      ExpressionAttributeValues: expressionAttributeValues,
      ExclusiveStartKey: lastEvaluatedKey,
      Limit: remainingScanBudget,
    });

    const response = await docClient.send(command);
    const items = response.Items || [];
    const scannedThisPageRaw =
      typeof response.ScannedCount === 'number' ? response.ScannedCount : items.length;
    const scannedThisPage = Math.min(scannedThisPageRaw, remainingScanBudget);

    // Collect all matching items from this page
    allItems.push(...items);

    scannedCount += scannedThisPage;

    // Log warning if approaching hard cap
    if (scannedCount >= warningThreshold && scannedCount - scannedThisPage < warningThreshold) {
      console.warn(
        `[scanByJlptLevel] Approaching hard cap: scanned ${scannedCount} items in ${tableName} for JLPT levels [${jlptLevels.join(', ')}]. Consider increasing hardCap or implementing GSI for more efficient querying.`,
      );
    }

    // Check if we have more items to scan
    lastEvaluatedKey = response.LastEvaluatedKey;
    if (!lastEvaluatedKey) {
      break;
    }
  }

  // Shuffle all collected items and return up to limit
  return shuffleArray(allItems).slice(0, limit);
}

/**
 * Rebuild the projection after a committed profile write. Acknowledgment and
 * decoding are structurally separated: the committed UpdateItem uses
 * ReturnValues 'NONE' (send resolving ⇒ durable), and this strongly consistent
 * read is the only place the stored revision is decoded. Any unusable outcome
 * — missing row, invalid revision metadata, or a thrown decode error — becomes
 * the sentinel instead of a failed write. The raw error is never logged:
 * DynamoDB decode failures can echo stored attribute values.
 */
async function readCommittedProfile(
  userId: string,
): Promise<Profile | typeof COMMITTED_WITHOUT_PROJECTION> {
  let item: Profile | undefined;
  try {
    const response = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAMES.PROFILES,
        Key: { user_id: userId },
        ConsistentRead: true,
      }),
    );
    item = response.Item as Profile | undefined;
  } catch {
    console.error('Profile projection unreadable after committed update');
    return COMMITTED_WITHOUT_PROJECTION;
  }
  if (!item || !isValidProfileRevision(item.profile_revision)) {
    return COMMITTED_WITHOUT_PROJECTION;
  }
  return item;
}

// Profiles operations
export const profiles = {
  async get(userId: string) {
    try {
      const command = new GetCommand({
        TableName: TABLE_NAMES.PROFILES,
        Key: { user_id: userId },
        ConsistentRead: true,
      });
      const response = await docClient.send(command);
      return response.Item;
    } catch (error) {
      handleDynamoError(error);
    }
  },

  async create(profile: Profile) {
    try {
      const command = new PutCommand({
        TableName: TABLE_NAMES.PROFILES,
        Item: profile,
        ConditionExpression: 'attribute_not_exists(user_id)',
      });
      await docClient.send(command);
      return profile;
    } catch (error) {
      if (isConditionalCheckFailedError(error)) throw error;
      handleDynamoError(error);
    }
  },

  async update(
    userId: string,
    updates: Partial<Omit<Profile, 'user_id' | 'profile_revision'>>,
    expectedPreferencesVersion?: string | null,
    options: { readCommitted?: boolean } = {},
  ): Promise<Profile | typeof COMMITTED_WITHOUT_PROJECTION | undefined> {
    try {
      if (expectedPreferencesVersion !== undefined) {
        updates = { ...updates, preferences_version: randomUUID() };
      }
      // Reserved fields are managed below by ADD (or are response-only), so
      // strip them defensively: SET and ADD must never touch profile_revision.
      const settable = { ...updates } as Record<string, unknown>;
      delete settable.profile_revision;
      delete settable.preferences_read_contract;
      const setKeys = Object.keys(settable);
      const updateExpression = setKeys.length
        ? 'SET ' +
          setKeys.map((key) => `#${key} = :${key}`).join(', ') +
          ' ADD #profileRevision :one'
        : 'ADD #profileRevision :one';
      const expressionAttributeNames = setKeys.reduce(
        (acc, key) => {
          acc[`#${key}`] = key;
          return acc;
        },
        { '#profileRevision': 'profile_revision' } as Record<string, string>,
      );
      const expressionAttributeValues = setKeys.reduce(
        (acc, key) => {
          acc[`:${key}`] = (settable as Record<string, unknown>)[key];
          return acc;
        },
        { ':one': 1 } as Record<string, unknown>,
      );

      if (expectedPreferencesVersion !== undefined) {
        expressionAttributeNames['#preferencesVersion'] = 'preferences_version';
        if (expectedPreferencesVersion !== null) {
          expressionAttributeValues[':expectedPreferencesVersion'] = expectedPreferencesVersion;
        }
      }

      const command = new UpdateCommand({
        TableName: TABLE_NAMES.PROFILES,
        Key: { user_id: userId },
        UpdateExpression: updateExpression,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
        ...(expectedPreferencesVersion !== undefined && {
          ConditionExpression:
            expectedPreferencesVersion === null
              ? 'attribute_not_exists(#preferencesVersion)'
              : '#preferencesVersion = :expectedPreferencesVersion',
        }),
        ReturnValues: 'NONE',
      });
      // Resolving ⇒ the write committed. Callers that need the projection opt
      // into the consistent read below, so a corrupt stored revision can never
      // make that committed write look failed.
      await docClient.send(command);
      if (!options.readCommitted) return undefined;
      return await readCommittedProfile(userId);
    } catch (error) {
      if (expectedPreferencesVersion !== undefined && isConditionalCheckFailedError(error)) {
        throw error;
      }
      handleDynamoError(error);
    }
  },

  // Fills an unset username atomically. With readCommitted, returns the re-read
  // committed profile or the sentinel when that read is unusable; null stays
  // reserved for the lost claim.
  async claimUsername(
    userId: string,
    username: string,
    options: { readCommitted?: boolean } = {},
  ): Promise<Profile | typeof COMMITTED_WITHOUT_PROJECTION | null | undefined> {
    try {
      const command = new UpdateCommand({
        TableName: TABLE_NAMES.PROFILES,
        Key: { user_id: userId },
        UpdateExpression:
          'SET #username = :username, #updated_at = :updated_at ADD #profileRevision :one',
        ConditionExpression:
          'attribute_not_exists(#username) OR attribute_type(#username, :nullType) OR #username = :empty',
        ExpressionAttributeNames: {
          '#username': 'username',
          '#updated_at': 'updated_at',
          '#profileRevision': 'profile_revision',
        },
        ExpressionAttributeValues: {
          ':username': username,
          ':updated_at': new Date().toISOString(),
          ':nullType': 'NULL',
          ':empty': '',
          ':one': 1,
        },
        ReturnValues: 'NONE',
      });
      await docClient.send(command);
      if (!options.readCommitted) return undefined;
      return await readCommittedProfile(userId);
    } catch (error) {
      if (isConditionalCheckFailedError(error)) return null;
      handleDynamoError(error);
    }
  },
};

// Vocabulary operations
export const vocabulary = {
  async getAll(limit: number = 10) {
    try {
      const command = new ScanCommand({
        TableName: TABLE_NAMES.VOCABULARY,
        Limit: limit,
      });
      const response = await docClient.send(command);
      return response.Items || [];
    } catch (error) {
      handleDynamoError(error);
    }
  },

  async getById(id: string) {
    try {
      const command = new GetCommand({
        TableName: TABLE_NAMES.VOCABULARY,
        Key: { id },
      });
      const response = await docClient.send(command);
      return response.Item;
    } catch (error) {
      handleDynamoError(error);
    }
  },

  /**
   * Get multiple vocabulary items by IDs with automatic chunking and retry for UnprocessedKeys
   * @param ids - Array of vocabulary IDs to fetch
   * @returns Map of vocabulary items keyed by ID (undefined for missing items)
   */
  async getByIds(ids: string[]): Promise<Record<string, Record<string, unknown>>> {
    try {
      if (ids.length === 0) {
        return {};
      }

      // BatchGetCommand can handle up to 100 items in one request
      const BATCH_SIZE = 100;
      const MAX_RETRY_ATTEMPTS = 3;
      const INITIAL_RETRY_DELAY_MS = 100;

      // Aggregate all items across all batch requests
      const allItems: any[] = [];

      // Helper function to process a single batch with retry logic for UnprocessedKeys
      const processBatchWithRetry = async (keys: any[]): Promise<void> => {
        let remainingKeys = [...keys];
        let attempt = 0;

        while (remainingKeys.length > 0 && attempt < MAX_RETRY_ATTEMPTS) {
          const command = new BatchGetCommand({
            RequestItems: {
              [TABLE_NAMES.VOCABULARY]: {
                Keys: remainingKeys.slice(0, BATCH_SIZE),
              },
            },
          });

          const response = await docClient.send(command);
          const items = response.Responses?.[TABLE_NAMES.VOCABULARY] || [];
          allItems.push(...items);

          // Check for UnprocessedKeys and retry them
          if (response.UnprocessedKeys && response.UnprocessedKeys[TABLE_NAMES.VOCABULARY]) {
            remainingKeys = response.UnprocessedKeys[TABLE_NAMES.VOCABULARY].Keys || [];

            if (remainingKeys.length > 0) {
              attempt++;
              if (attempt < MAX_RETRY_ATTEMPTS) {
                // Exponential backoff
                const delay = INITIAL_RETRY_DELAY_MS * Math.pow(2, attempt - 1);
                await new Promise((resolve) => setTimeout(resolve, delay));
              }
            }
          } else {
            // No unprocessed keys, we're done with this batch
            remainingKeys = [];
          }
        }

        if (remainingKeys.length > 0) {
          console.warn(
            `Failed to process ${remainingKeys.length} vocabulary items after ${MAX_RETRY_ATTEMPTS} attempts`,
          );
        }
      };

      // Process all IDs in chunks
      for (let i = 0; i < ids.length; i += BATCH_SIZE) {
        const chunk = ids.slice(i, i + BATCH_SIZE);
        const keys = chunk.map((id) => ({ id }));
        await processBatchWithRetry(keys);
      }

      // Convert array of items to a map keyed by ID
      const vocabMap: Record<string, Record<string, unknown>> = {};
      for (const item of allItems) {
        if (item && item.id) {
          vocabMap[item.id] = item;
        }
      }

      return vocabMap;
    } catch (error) {
      handleDynamoError(error);
    }
    return {};
  },

  /**
   * Get vocabulary items filtered by JLPT level(s)
   * @param jlptLevels - Array of JLPT levels to filter (1-5, where 5=N5 easiest)
   * @param limit - Maximum number of items to return
   */
  async getByJlptLevel(jlptLevels: number[], limit: number = 10) {
    try {
      return await scanByJlptLevel(TABLE_NAMES.VOCABULARY, jlptLevels, limit);
    } catch (error) {
      handleDynamoError(error);
    }
    return [];
  },

  /**
   * Get random vocabulary items, optionally filtered by JLPT level
   * @param limit - Number of items to return
   * @param jlptLevels - Optional array of JLPT levels to filter
   */
  async getRandom(limit: number = 10, jlptLevels?: number[]) {
    try {
      let items: any[];

      if (jlptLevels && jlptLevels.length > 0) {
        items = (await this.getByJlptLevel(jlptLevels, limit)) || [];
      } else {
        const command = new ScanCommand({
          TableName: TABLE_NAMES.VOCABULARY,
          Limit: limit * 3,
        });
        const response = await docClient.send(command);
        items = response.Items || [];
      }

      // Shuffle and return requested limit
      return shuffleArray(items).slice(0, limit);
    } catch (error) {
      handleDynamoError(error);
    }
    return [];
  },

  /**
   * Find a vocabulary item by its Japanese word (full scan with filter).
   * Returns the first matching item, or undefined if not found.
   */
  async findByWord(japaneseWord: string): Promise<Record<string, unknown> | undefined> {
    try {
      const normalizedWord = normalizeJapaneseWord(japaneseWord);
      let lastEvaluatedKey: Record<string, unknown> | undefined;

      do {
        // Match rows with the new normalized_japanese_word field OR legacy
        // rows that only have japanese_word (seeded before the migration).
        const command = new ScanCommand({
          TableName: TABLE_NAMES.VOCABULARY,
          FilterExpression: 'normalized_japanese_word = :norm OR japanese_word = :raw',
          ExpressionAttributeValues: { ':norm': normalizedWord, ':raw': japaneseWord.trim() },
          ...(lastEvaluatedKey ? { ExclusiveStartKey: lastEvaluatedKey } : {}),
        });
        const response = await docClient.send(command);
        const match = response.Items?.find((item) => {
          const word = item?.japanese_word;
          return typeof word === 'string' && normalizeJapaneseWord(word) === normalizedWord;
        });

        if (match) {
          return match as Record<string, unknown>;
        }

        lastEvaluatedKey = response.LastEvaluatedKey as Record<string, unknown> | undefined;
      } while (lastEvaluatedKey);
    } catch (error) {
      handleDynamoError(error);
    }
  },

  /**
   * Create a new vocabulary entry.
   */
  async create(item: {
    id?: string;
    japanese_word: string;
    hiragana?: string;
    english_translation: string;
    example_sentence_jp?: string;
    source_url?: string;
    jlpt_level?: number;
    created_at: string;
    normalized_japanese_word?: string;
  }): Promise<VocabularyCreateResult> {
    const normalizedJapaneseWord =
      item.normalized_japanese_word ?? normalizeJapaneseWord(item.japanese_word);
    // Include hiragana in the key to disambiguate homographs
    // (e.g. 今日 きょう vs こんにち).
    // Convert to katakana so kuromoji (カタカナ) and Jisho (ひらがな) readings
    // produce the same key.
    const normalizedReading = toKatakana(item.hiragana?.trim().normalize('NFKC') ?? '');
    const defaultId = normalizedReading
      ? `${normalizedJapaneseWord}:${normalizedReading}`
      : normalizedJapaneseWord;
    const vocabularyItem: VocabularyCreateItem = {
      ...item,
      id: item.id ?? defaultId,
      japanese_word: item.japanese_word.trim(),
      normalized_japanese_word: normalizedJapaneseWord,
    };

    // Fallback: check for legacy rows seeded before the deterministic-id
    // migration.  Those rows have a random UUID `id` and no
    // `normalized_japanese_word`, so the conditional-put below would miss
    // them and create a duplicate.
    // Only return true legacy rows (missing normalized_japanese_word).
    // Post-migration rows with deterministic word:reading ids are handled
    // by the conditional put below, which correctly disambiguates homographs.
    const legacy = await this.findByWord(item.japanese_word.trim());
    if (legacy && hasVocabularyItemId(legacy) && !('normalized_japanese_word' in legacy)) {
      return { item: legacy, created: false };
    }

    try {
      const command = new PutCommand({
        TableName: TABLE_NAMES.VOCABULARY,
        Item: vocabularyItem,
        ConditionExpression: 'attribute_not_exists(id)',
      });
      await docClient.send(command);
      return { item: vocabularyItem, created: true };
    } catch (error) {
      if (isConditionalCheckFailedError(error)) {
        const existing = await this.getById(vocabularyItem.id);
        if (existing) {
          if (!hasVocabularyItemId(existing)) {
            throw new Error(
              `Vocabulary item '${vocabularyItem.id}' failed conditional check because the existing item is missing a string id`,
              { cause: error },
            );
          }
          return { item: existing, created: false };
        }
        throw new Error(
          `Vocabulary item '${vocabularyItem.id}' failed conditional check but could not be retrieved`,
          { cause: error },
        );
      }
      handleDynamoError(error);
    }
  },
};

// Sentences operations
export const sentences = {
  async getAll(limit: number = 5) {
    try {
      const command = new ScanCommand({
        TableName: TABLE_NAMES.SENTENCES,
        Limit: limit,
      });
      const response = await docClient.send(command);
      return response.Items || [];
    } catch (error) {
      handleDynamoError(error);
    }
  },

  async getById(id: string) {
    try {
      const command = new GetCommand({
        TableName: TABLE_NAMES.SENTENCES,
        Key: { id },
      });
      const response = await docClient.send(command);
      return response.Item;
    } catch (error) {
      handleDynamoError(error);
    }
  },

  /**
   * Get sentences filtered by JLPT level(s)
   * @param jlptLevels - Array of JLPT levels to filter (1-5, where 5=N5 easiest)
   * @param limit - Maximum number of items to return
   */
  async getByJlptLevel(jlptLevels: number[], limit: number = 5) {
    try {
      return await scanByJlptLevel(TABLE_NAMES.SENTENCES, jlptLevels, limit);
    } catch (error) {
      handleDynamoError(error);
    }
    return [];
  },

  /**
   * Get random sentences, optionally filtered by JLPT level
   */
  async getRandom(limit: number = 5, jlptLevels?: number[]) {
    try {
      let items: any[];

      if (jlptLevels && jlptLevels.length > 0) {
        items = (await this.getByJlptLevel(jlptLevels, limit)) || [];
      } else {
        const command = new ScanCommand({
          TableName: TABLE_NAMES.SENTENCES,
          Limit: limit * 3,
        });
        const response = await docClient.send(command);
        items = response.Items || [];
      }

      return shuffleArray(items).slice(0, limit);
    } catch (error) {
      handleDynamoError(error);
    }
    return [];
  },
};

// Game sessions operations
export const gameSessions = {
  async create(session: GameSession) {
    try {
      // Generate a session ID if not provided
      const sessionId =
        session.session_id || `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

      const command = new PutCommand({
        TableName: TABLE_NAMES.GAME_SESSIONS,
        Item: {
          ...session,
          session_id: sessionId,
        },
      });
      await docClient.send(command);
      return { ...session, session_id: sessionId };
    } catch (error) {
      handleDynamoError(error);
    }
  },
};

// Daily progress operations
export const dailyProgress = {
  async getByUserAndDate(userId: string, date: string) {
    try {
      const command = new GetCommand({
        TableName: TABLE_NAMES.DAILY_PROGRESS,
        Key: {
          user_id: userId,
          date: date,
        },
      });
      const response = await docClient.send(command);
      return response.Item;
    } catch (error) {
      handleDynamoError(error);
    }
  },

  async create(progress: DailyProgress) {
    try {
      const command = new PutCommand({
        TableName: TABLE_NAMES.DAILY_PROGRESS,
        Item: progress,
      });
      await docClient.send(command);
      return progress;
    } catch (error) {
      handleDynamoError(error);
    }
  },

  async update(
    userId: string,
    date: string,
    updates: Partial<Omit<DailyProgress, 'user_id' | 'date'>>,
  ) {
    // Guard against empty updates to prevent invalid UpdateExpression
    if (Object.keys(updates).length === 0) {
      return null;
    }

    try {
      const updateExpression =
        'SET ' +
        Object.keys(updates)
          .map((key) => `#${key} = :${key}`)
          .join(', ');
      const expressionAttributeNames = Object.keys(updates).reduce(
        (acc, key) => {
          acc[`#${key}`] = key;
          return acc;
        },
        {} as Record<string, string>,
      );
      const expressionAttributeValues = Object.keys(updates).reduce(
        (acc, key) => {
          acc[`:${key}`] = (updates as Record<string, unknown>)[key];
          return acc;
        },
        {} as Record<string, unknown>,
      );

      const command = new UpdateCommand({
        TableName: TABLE_NAMES.DAILY_PROGRESS,
        Key: {
          user_id: userId,
          date: date,
        },
        UpdateExpression: updateExpression,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
        ReturnValues: 'ALL_NEW',
      });
      const response = await docClient.send(command);
      return response.Attributes;
    } catch (error) {
      handleDynamoError(error);
    }
  },
};

// My dictionaries operations
export const myDictionaries = {
  async create(
    userId: string,
    sentence: string,
    sourceUrl?: string,
    context?: string,
    idempotencyKey?: string,
    clientTimestamp?: number,
  ) {
    const timestamp = Date.now();
    // When the client provides an idempotency key, include a timestamp prefix
    // in the sort key so getByUser() returns entries in chronological order.
    // Use the client-provided timestamp when available (so retries with the
    // same idempotency key produce the same sort key) otherwise use 0 as a
    // stable fallback — Date.now() would differ on each retry, breaking
    // the conditional-check dedup.
    const sentenceId = idempotencyKey
      ? `${clientTimestamp ?? 0}-${idempotencyKey}`
      : `${timestamp}-${randomUUID().slice(0, 8)}`;
    const item = {
      user_id: userId,
      sentence_id: sentenceId,
      sentence,
      source_url: sourceUrl,
      context,
      created_at: timestamp,
      updated_at: timestamp,
    };

    try {
      const command = new PutCommand({
        TableName: TABLE_NAMES.MY_DICTIONARIES,
        Item: item,
        ConditionExpression: 'attribute_not_exists(sentence_id)',
      });
      await docClient.send(command);
      return item;
    } catch (error) {
      if (isConditionalCheckFailedError(error)) {
        // Idempotent replay: the item already exists. Read and return it.
        const existing = await myDictionaries.getByKey(userId, sentenceId);
        if (existing) {
          return existing;
        }
        // Should not happen, but fall through to generic handler.
      }
      handleDynamoError(error);
    }
  },

  async getByKey(userId: string, sentenceId: string) {
    try {
      const command = new GetCommand({
        TableName: TABLE_NAMES.MY_DICTIONARIES,
        Key: { user_id: userId, sentence_id: sentenceId },
      });
      const response = await docClient.send(command);
      return response.Item;
    } catch (error) {
      handleDynamoError(error);
    }
  },

  async getByUser(userId: string, limit: number = 50) {
    try {
      const command = new QueryCommand({
        TableName: TABLE_NAMES.MY_DICTIONARIES,
        KeyConditionExpression: 'user_id = :userId',
        ExpressionAttributeValues: {
          ':userId': userId,
        },
        Limit: limit,
        ScanIndexForward: false, // Return most recent first
      });
      const response = await docClient.send(command);
      return response.Items || [];
    } catch (error) {
      handleDynamoError(error);
    }
  },

  async delete(userId: string, sentenceId: string) {
    try {
      const command = new DeleteCommand({
        TableName: TABLE_NAMES.MY_DICTIONARIES,
        Key: {
          user_id: userId,
          sentence_id: sentenceId,
        },
      });
      await docClient.send(command);
      return { success: true };
    } catch (error) {
      handleDynamoError(error);
    }
  },
};

// Legacy alias for saved sentences (browser extension compatibility)
export const savedSentences = {
  create: myDictionaries.create,
};

// LLM credential operations. These records contain only encrypted ciphertext and
// timestamps; plaintext keys never enter this repository.
export interface LlmCredentialRecord {
  user_id: string;
  provider: string;
  encrypted_api_key: Uint8Array;
  revocation_generation?: RevocationGeneration;
}

export const llmCredentials = {
  async listMetadata(
    userId: string,
  ): Promise<Array<{ provider: string; generation: RevocationGeneration; configured: boolean }>> {
    try {
      const rows: Array<{
        provider: string;
        generation: RevocationGeneration;
        configured: boolean;
      }> = [];
      let lastEvaluatedKey: Record<string, unknown> | undefined;
      do {
        const response = await credentialReadClient.send(
          new QueryCommand({
            TableName: TABLE_NAMES.LLM_CREDENTIALS,
            KeyConditionExpression: 'user_id = :userId',
            ProjectionExpression: '#provider, revocation_generation, encrypted_api_key',
            ExpressionAttributeNames: { '#provider': 'provider' },
            ExpressionAttributeValues: { ':userId': userId },
            ConsistentRead: true,
            ExclusiveStartKey: lastEvaluatedKey,
          }),
        );
        for (const item of response.Items ?? []) {
          if (typeof item.provider !== 'string') continue;
          rows.push({
            provider: item.provider,
            generation: storedRevocationGeneration(item),
            configured:
              item.encrypted_api_key instanceof Uint8Array && item.encrypted_api_key.byteLength > 0,
          });
        }
        lastEvaluatedKey = response.LastEvaluatedKey as Record<string, unknown> | undefined;
      } while (lastEvaluatedKey);
      return rows;
    } catch (error) {
      handleDynamoError(error);
    }
  },

  async get(userId: string, provider: string): Promise<LlmCredentialRecord | undefined> {
    try {
      const command = new GetCommand({
        TableName: TABLE_NAMES.LLM_CREDENTIALS,
        Key: { user_id: userId, provider },
        ConsistentRead: true,
        ProjectionExpression: 'user_id, #provider, encrypted_api_key, revocation_generation',
        ExpressionAttributeNames: { '#provider': 'provider' },
      });
      const response = await credentialReadClient.send(command);
      const item = response.Item as LlmCredentialRecord | undefined;
      if (item && Object.hasOwn(item, 'revocation_generation')) {
        item.revocation_generation = storedRevocationGeneration(item);
      }
      return item;
    } catch (error) {
      handleDynamoError(error);
    }
  },

  /** Fresh consistent read of only the revocation fence for this slot. */
  async getRevocationGeneration(userId: string, provider: string): Promise<RevocationGeneration> {
    return readRevocationGeneration(TABLE_NAMES.LLM_CREDENTIALS, {
      user_id: userId,
      provider,
    });
  },

  async put(credential: {
    user_id: string;
    provider: string;
    encrypted_api_key: Uint8Array;
    expectedGeneration: RevocationGeneration;
  }): Promise<void> {
    // Validate required user_id before the storage catch so caller input errors
    // are not misclassified as DynamoDB failures.
    if (!credential.user_id || typeof credential.user_id !== 'string') {
      throw new Error('user_id is required and must be a string');
    }
    try {
      const now = Date.now();
      const condition = generationCondition(credential.expectedGeneration);
      const command = new UpdateCommand({
        TableName: TABLE_NAMES.LLM_CREDENTIALS,
        Key: { user_id: credential.user_id, provider: credential.provider },
        UpdateExpression:
          'SET encrypted_api_key = :encrypted_api_key, updated_at = :updated_at, created_at = if_not_exists(created_at, :created_at)',
        ConditionExpression: condition.ConditionExpression,
        ExpressionAttributeValues: {
          ...condition.values,
          ':encrypted_api_key': credential.encrypted_api_key,
          ':updated_at': now,
          ':created_at': now,
        },
      });
      await credentialClient.send(command);
    } catch (error) {
      if (isConditionalCheckFailedError(error)) throw new CredentialConflictError();
      handleDynamoError(error);
    }
  },

  async delete(userId: string, provider: string): Promise<void> {
    if (!userId || typeof userId !== 'string') {
      throw new Error('user_id is required and must be a string');
    }
    await removeCredential(
      TABLE_NAMES.LLM_CREDENTIALS,
      { user_id: userId, provider },
      'encrypted_api_key',
    );
  },
};

// TTS Settings operations
interface TTSSSettings {
  user_id: string;
  provider: string;
  encrypted_api_key: Uint8Array;
  voice_id: string | null;
  model: string | null;
  created_at?: number;
  updated_at?: number;
}

/** Result of retaining a stored key without rewriting it. */
export type TtsKeyRetentionResult = 'retained' | 'stale';

const TTS_SETTINGS_READ_PROJECTION = {
  ProjectionExpression:
    'user_id, #provider, encrypted_api_key, api_key, voice_id, #model, revocation_generation',
  ExpressionAttributeNames: { '#provider': 'provider', '#model': 'model' },
};

export const ttsSettings = {
  async getSettings(userId: string) {
    try {
      const response = await credentialReadClient.send(
        new GetCommand({
          TableName: TABLE_NAMES.TTS_SETTINGS,
          Key: { user_id: userId },
          ConsistentRead: true,
          ...TTS_SETTINGS_READ_PROJECTION,
        }),
      );
      return response.Item;
    } catch (error) {
      handleDynamoError(error);
    }
  },

  async get(userId: string) {
    try {
      const command = new GetCommand({
        TableName: TABLE_NAMES.TTS_SETTINGS,
        Key: { user_id: userId },
        ConsistentRead: true,
        ...TTS_SETTINGS_READ_PROJECTION,
      });
      const response = await credentialReadClient.send(command);
      if (response.Item && Object.hasOwn(response.Item, 'revocation_generation')) {
        response.Item.revocation_generation = storedRevocationGeneration(response.Item);
      }
      return response.Item;
    } catch (error) {
      handleDynamoError(error);
    }
  },

  async put(
    settings: Omit<TTSSSettings, 'created_at' | 'updated_at'> & {
      expectedGeneration: RevocationGeneration;
    },
  ) {
    // Validate required user_id before the storage catch so caller input errors
    // are not misclassified as DynamoDB failures.
    if (!settings.user_id || typeof settings.user_id !== 'string') {
      throw new Error('user_id is required and must be a string');
    }
    try {
      const now = Date.now();
      const condition = generationCondition(settings.expectedGeneration);

      // One atomic write replaces the ciphertext and non-secret settings while
      // removing any residual legacy plaintext field.
      const command = new UpdateCommand({
        TableName: TABLE_NAMES.TTS_SETTINGS,
        Key: { user_id: settings.user_id },
        UpdateExpression:
          'SET #provider = :provider, encrypted_api_key = :encrypted_api_key, voice_id = :voice_id, #model = :model, updated_at = :updated_at, created_at = if_not_exists(created_at, :created_at) REMOVE api_key',
        ConditionExpression: condition.ConditionExpression,
        ExpressionAttributeNames: {
          '#provider': 'provider',
          '#model': 'model',
        },
        ExpressionAttributeValues: {
          ...condition.values,
          ':provider': settings.provider,
          ':encrypted_api_key': settings.encrypted_api_key,
          ':voice_id': settings.voice_id,
          ':model': settings.model,
          ':updated_at': now,
          ':created_at': now,
        },
      });
      await credentialClient.send(command);
    } catch (error) {
      if (isConditionalCheckFailedError(error)) throw new CredentialConflictError();
      handleDynamoError(error);
    }
  },

  /** Fresh consistent read of only the revocation fence for this row. */
  async getRevocationGeneration(userId: string): Promise<RevocationGeneration> {
    return readRevocationGeneration(TABLE_NAMES.TTS_SETTINGS, { user_id: userId });
  },

  /**
   * Save provider/voice/model without rewriting the credential, only while the
   * row still carries the selected provider, some ciphertext, and the
   * revocation generation the caller read. DynamoDB evaluates the condition
   * atomically; ciphertext equality is deliberately absent so same-provider
   * rotation does not conflict with a metadata save.
   */
  async putRetainingKey(settings: {
    user_id: string;
    provider: string;
    voice_id: string | null;
    model: string | null;
    expectedGeneration: RevocationGeneration;
  }): Promise<TtsKeyRetentionResult> {
    if (!settings.user_id || typeof settings.user_id !== 'string') {
      throw new Error('user_id is required and must be a string');
    }
    try {
      const now = Date.now();
      const condition = generationCondition(settings.expectedGeneration);
      const command = new UpdateCommand({
        TableName: TABLE_NAMES.TTS_SETTINGS,
        Key: { user_id: settings.user_id },
        UpdateExpression:
          'SET #provider = :provider, voice_id = :voice_id, #model = :model, updated_at = :updated_at, created_at = if_not_exists(created_at, :created_at)',
        ConditionExpression: `#provider = :provider AND attribute_exists(encrypted_api_key) AND ${condition.ConditionExpression}`,
        ExpressionAttributeNames: {
          '#provider': 'provider',
          '#model': 'model',
        },
        ExpressionAttributeValues: {
          ...condition.values,
          ':provider': settings.provider,
          ':voice_id': settings.voice_id,
          ':model': settings.model,
          ':updated_at': now,
          ':created_at': now,
        },
      });
      await credentialClient.send(command);
      return 'retained';
    } catch (error) {
      if (isConditionalCheckFailedError(error)) return 'stale';
      handleDynamoError(error);
    }
  },

  /** Remove credential material and advance the per-user fence. */
  async deleteKey(userId: string): Promise<void> {
    if (!userId || typeof userId !== 'string') {
      throw new Error('user_id is required and must be a string');
    }
    await removeCredential(
      TABLE_NAMES.TTS_SETTINGS,
      { user_id: userId },
      'encrypted_api_key, api_key',
    );
  },
};

// Types for User Vocabulary Progress (SRS tracking)
export interface UserVocabularyProgress {
  user_id: string;
  vocabulary_id: string;
  next_review_date: string;
  ease_factor: number;
  interval: number;
  repetitions: number;
  last_quality?: number;
  last_reviewed_at?: string;
  first_learned_at: string;
  total_reviews: number;
  correct_count: number;
}

// User Vocabulary Progress operations (SRS)
export const userVocabularyProgress = {
  /**
   * Get a specific progress record for a user-vocabulary pair
   */
  async get(userId: string, vocabularyId: string): Promise<UserVocabularyProgress | undefined> {
    try {
      const command = new GetCommand({
        TableName: TABLE_NAMES.USER_VOCABULARY_PROGRESS,
        Key: { user_id: userId, vocabulary_id: vocabularyId },
      });
      const response = await docClient.send(command);
      return response.Item as UserVocabularyProgress | undefined;
    } catch (error) {
      handleDynamoError(error);
    }
  },

  /**
   * Get all progress records for a user
   */
  async getByUser(userId: string): Promise<UserVocabularyProgress[]> {
    try {
      let items: UserVocabularyProgress[] = [];
      let lastEvaluatedKey: any = undefined;

      do {
        const command = new QueryCommand({
          TableName: TABLE_NAMES.USER_VOCABULARY_PROGRESS,
          KeyConditionExpression: 'user_id = :userId',
          ExpressionAttributeValues: { ':userId': userId },
          ExclusiveStartKey: lastEvaluatedKey,
        });

        const response = await docClient.send(command);
        if (response.Items) {
          items.push(...(response.Items as UserVocabularyProgress[]));
        }
        lastEvaluatedKey = response.LastEvaluatedKey;
      } while (lastEvaluatedKey);

      return items;
    } catch (error) {
      handleDynamoError(error);
    }
    return [];
  },

  /**
   * Get due items for a user (items where next_review_date <= now)
   * Uses the NextReviewDateIndex GSI for efficient querying
   */
  async getDueItems(userId: string, now?: Date): Promise<UserVocabularyProgress[]> {
    try {
      const currentDate = now ?? new Date();
      const currentTimestamp = currentDate.toISOString();

      let items: UserVocabularyProgress[] = [];
      let lastEvaluatedKey: any = undefined;

      do {
        const command = new QueryCommand({
          TableName: TABLE_NAMES.USER_VOCABULARY_PROGRESS,
          IndexName: 'NextReviewDateIndex',
          KeyConditionExpression: 'user_id = :userId AND next_review_date <= :now',
          ExpressionAttributeValues: {
            ':userId': userId,
            ':now': currentTimestamp,
          },
          ExclusiveStartKey: lastEvaluatedKey,
        });

        const response = await docClient.send(command);
        if (response.Items) {
          items.push(...(response.Items as UserVocabularyProgress[]));
        }
        lastEvaluatedKey = response.LastEvaluatedKey;
      } while (lastEvaluatedKey);

      // Sort by next_review_date (most overdue first)
      return items.sort(
        (a, b) => new Date(a.next_review_date).getTime() - new Date(b.next_review_date).getTime(),
      );
    } catch (error) {
      handleDynamoError(error);
    }
    return [];
  },

  /**
   * Create or update a progress record
   */
  async put(progress: UserVocabularyProgress): Promise<UserVocabularyProgress> {
    try {
      const command = new PutCommand({
        TableName: TABLE_NAMES.USER_VOCABULARY_PROGRESS,
        Item: progress,
      });
      await docClient.send(command);
      return progress;
    } catch (error) {
      handleDynamoError(error);
    }
    return progress;
  },

  /**
   * Update progress after a review
   * Returns undefined if the item doesn't exist (condition check fails)
   */
  async updateAfterReview(
    userId: string,
    vocabularyId: string,
    updates: {
      next_review_date: string;
      ease_factor: number;
      interval: number;
      repetitions: number;
      last_quality: number;
    },
  ): Promise<UserVocabularyProgress | undefined> {
    try {
      const command = new UpdateCommand({
        TableName: TABLE_NAMES.USER_VOCABULARY_PROGRESS,
        Key: { user_id: userId, vocabulary_id: vocabularyId },
        ConditionExpression: 'attribute_exists(user_id)',
        UpdateExpression:
          'SET next_review_date = :nrd, ease_factor = :ef, #interval = :i, repetitions = :r, ' +
          'last_quality = :lq, last_reviewed_at = :lra, total_reviews = if_not_exists(total_reviews, :zero) + :one, ' +
          'correct_count = if_not_exists(correct_count, :zero) + :correct',
        ExpressionAttributeNames: {
          '#interval': 'interval', // interval is a reserved word
        },
        ExpressionAttributeValues: {
          ':nrd': updates.next_review_date,
          ':ef': updates.ease_factor,
          ':i': updates.interval,
          ':r': updates.repetitions,
          ':lq': updates.last_quality,
          ':lra': new Date().toISOString(),
          ':zero': 0,
          ':one': 1,
          ':correct': updates.last_quality >= 3 ? 1 : 0,
        },
        ReturnValues: 'ALL_NEW',
      });
      const response = await docClient.send(command);
      return response.Attributes as UserVocabularyProgress | undefined;
    } catch (error: any) {
      // Return undefined for conditional check failures (item doesn't exist)
      if (error.name === 'ConditionalCheckFailedException') {
        return undefined;
      }
      // For other errors, handle them as before
      handleDynamoError(error);
    }
  },

  /**
   * Initialize progress for a new vocabulary item
   */
  async initializeProgress(
    userId: string,
    vocabularyId: string,
    nextReviewDate: string,
  ): Promise<UserVocabularyProgress> {
    const progress: UserVocabularyProgress = {
      user_id: userId,
      vocabulary_id: vocabularyId,
      next_review_date: nextReviewDate,
      ease_factor: 2.5, // SM-2 default
      interval: 0,
      repetitions: 0,
      first_learned_at: new Date().toISOString(),
      total_reviews: 0,
      correct_count: 0,
    };
    return this.put(progress);
  },

  /**
   * Initialize progress for a new vocabulary item only if it does not already exist
   */
  async initializeProgressIfNotExists(
    userId: string,
    vocabularyId: string,
    nextReviewDate: string,
  ): Promise<UserVocabularyProgress> {
    const progress: UserVocabularyProgress = {
      user_id: userId,
      vocabulary_id: vocabularyId,
      next_review_date: nextReviewDate,
      ease_factor: 2.5, // SM-2 default
      interval: 0,
      repetitions: 0,
      first_learned_at: new Date().toISOString(),
      total_reviews: 0,
      correct_count: 0,
    };

    try {
      const command = new PutCommand({
        TableName: TABLE_NAMES.USER_VOCABULARY_PROGRESS,
        Item: progress,
        ConditionExpression: 'attribute_not_exists(user_id)',
      });
      await docClient.send(command);
      return progress;
    } catch (error) {
      if (isConditionalCheckFailedError(error)) {
        throw error;
      }
      handleDynamoError(error);
    }
  },

  /**
   * Delete a progress record
   */
  async delete(userId: string, vocabularyId: string): Promise<void> {
    try {
      const command = new DeleteCommand({
        TableName: TABLE_NAMES.USER_VOCABULARY_PROGRESS,
        Key: { user_id: userId, vocabulary_id: vocabularyId },
      });
      await docClient.send(command);
    } catch (error) {
      handleDynamoError(error);
    }
  },

  /**
   * Get statistics for a user's SRS progress
   */
  async getStats(userId: string): Promise<{
    total_items: number;
    due_today: number;
    mastery_breakdown: {
      new: number;
      learning: number;
      reviewing: number;
      mastered: number;
    };
    average_ease_factor: number;
    total_reviews: number;
    accuracy_rate: number;
  }> {
    try {
      const items = await this.getByUser(userId);
      const now = new Date();
      const dueItems = items.filter((item) => new Date(item.next_review_date) <= now);

      // Calculate mastery breakdown
      const newItems = items.filter((item) => item.interval === 0);
      const learningItems = items.filter((item) => item.interval > 0 && item.interval < 21);
      const reviewingItems = items.filter((item) => item.interval >= 21 && item.interval < 60);
      const masteredItems = items.filter((item) => item.interval >= 60);

      const avgEaseFactor =
        items.length > 0
          ? items.reduce((sum, item) => sum + item.ease_factor, 0) / items.length
          : 0;

      const totalReviews = items.reduce((sum, item) => sum + item.total_reviews, 0);
      const correctCount = items.reduce((sum, item) => sum + item.correct_count, 0);
      const accuracyRate = totalReviews > 0 ? Math.round((correctCount / totalReviews) * 100) : 0;

      return {
        total_items: items.length,
        due_today: dueItems.length,
        mastery_breakdown: {
          new: newItems.length,
          learning: learningItems.length,
          reviewing: reviewingItems.length,
          mastered: masteredItems.length,
        },
        average_ease_factor: Math.round(avgEaseFactor * 100) / 100,
        total_reviews: totalReviews,
        accuracy_rate: accuracyRate,
      };
    } catch (error) {
      handleDynamoError(error);
    }
    return {
      total_items: 0,
      due_today: 0,
      mastery_breakdown: {
        new: 0,
        learning: 0,
        reviewing: 0,
        mastered: 0,
      },
      average_ease_factor: 0,
      total_reviews: 0,
      accuracy_rate: 0,
    };
  },
};
export { docClient, TABLE_NAMES };
