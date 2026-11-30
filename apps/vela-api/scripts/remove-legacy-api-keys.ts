import { DynamoDBClient, type DynamoDBClientConfig } from '@aws-sdk/client-dynamodb';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import {
  DynamoDBDocumentClient,
  ScanCommand,
  UpdateCommand,
  type ScanCommandOutput,
  type UpdateCommandOutput,
} from '@aws-sdk/lib-dynamodb';

export interface CleanupOptions {
  region: string;
  profilesTable: string;
  ttsTable: string;
  endpoint?: string;
  expectedAccount?: string;
  apply: boolean;
}

export interface CleanupCommandSender {
  // eslint-disable-next-line no-unused-vars
  sendScan(command: ScanCommand): Promise<ScanCommandOutput>;
  // eslint-disable-next-line no-unused-vars
  sendUpdate(command: UpdateCommand): Promise<UpdateCommandOutput>;
}

export interface CleanupDependencies {
  sender?: CleanupCommandSender;
  getAccount?: () => Promise<string | undefined>;
  credentials?: DynamoDBClientConfig['credentials'];
  // eslint-disable-next-line no-unused-vars
  logger?: (line: string) => void;
}

interface ProfileCleanupSummary {
  scanned: number;
  rowsWithLegacyFields: number;
  fields: {
    'preferences.llm.keys': number;
    'preferences.llm_keys': number;
  };
  removed: number;
  alreadyAbsent: number;
}

interface TtsCleanupSummary {
  scanned: number;
  rowsWithLegacyFields: number;
  fields: {
    api_key: number;
  };
  removed: number;
  alreadyAbsent: number;
}

export interface CleanupSummary {
  mode: 'dry-run' | 'apply';
  profiles: ProfileCleanupSummary;
  tts: TtsCleanupSummary;
}

type ProfileLegacyField = keyof ProfileCleanupSummary['fields'];
type CleanupRow = Record<string, unknown>;

class CleanupUsageError extends Error {}
class AccountMismatchError extends Error {
  name = 'AccountMismatchError';
}

const USAGE =
  'Usage: bun --no-env-file apps/vela-api/scripts/remove-legacy-api-keys.ts --region REGION --profiles-table TABLE --tts-table TABLE [--expected-account ACCOUNT] [--endpoint LOOPBACK_URL] [--apply]';

// Deployed table names from packages/cdk/lib/database-stack.ts. Both tables
// share the same key schema, so only the names distinguish the roles — a
// swapped pair would scan each table for the other role's fields and report
// a clean zero-count run while leaving every legacy key in place.
const DEPLOYED_PROFILES_TABLE = 'vela-profiles';
const DEPLOYED_TTS_TABLE = 'vela-tts-settings';

function readRequiredValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1]?.trim();
  if (!value || value.startsWith('--')) {
    throw new CleanupUsageError(`${flag} requires a nonempty value`);
  }
  return value;
}

function validateTableName(value: string, flag: string): string {
  if (!/^[A-Za-z0-9_.-]{3,255}$/.test(value)) {
    throw new CleanupUsageError(`${flag} must be a valid DynamoDB table name`);
  }
  return value;
}

export function isLoopbackHttpEndpoint(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const hostname = url.hostname.toLowerCase();
  const isLoopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
  return url.protocol === 'http:' && isLoopback && !url.username && !url.password;
}

function validateEndpoint(value: string): string {
  if (!isLoopbackHttpEndpoint(value)) {
    throw new CleanupUsageError('--endpoint must be an explicit loopback HTTP URL');
  }
  return value;
}

export function parseArgs(argv: string[]): CleanupOptions {
  let region: string | undefined;
  let profilesTable: string | undefined;
  let ttsTable: string | undefined;
  let endpoint: string | undefined;
  let expectedAccount: string | undefined;
  let apply = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--apply') {
      apply = true;
      continue;
    }
    if (
      argument === '--region' ||
      argument === '--profiles-table' ||
      argument === '--tts-table' ||
      argument === '--endpoint' ||
      argument === '--expected-account'
    ) {
      const value = readRequiredValue(argv, index, argument);
      index += 1;
      if (argument === '--region') region = value;
      if (argument === '--profiles-table') profilesTable = value;
      if (argument === '--tts-table') ttsTable = value;
      if (argument === '--endpoint') endpoint = validateEndpoint(value);
      if (argument === '--expected-account') expectedAccount = value;
      continue;
    }
    throw new CleanupUsageError(`unknown argument; ${USAGE}`);
  }

  if (!region) throw new CleanupUsageError(`missing required --region; ${USAGE}`);
  if (!profilesTable) throw new CleanupUsageError(`missing required --profiles-table; ${USAGE}`);
  if (!ttsTable) throw new CleanupUsageError(`missing required --tts-table; ${USAGE}`);
  if ((!endpoint && !expectedAccount) || (expectedAccount && !/^\d{12}$/.test(expectedAccount))) {
    throw new CleanupUsageError('--expected-account must be a 12-digit AWS account for production');
  }

  const validatedProfilesTable = validateTableName(profilesTable, '--profiles-table');
  const validatedTtsTable = validateTableName(ttsTable, '--tts-table');
  if (validatedProfilesTable === validatedTtsTable) {
    throw new CleanupUsageError('--profiles-table and --tts-table must be distinct');
  }

  return {
    region,
    profilesTable: validatedProfilesTable,
    ttsTable: validatedTtsTable,
    endpoint,
    expectedAccount,
    apply,
  };
}

export const LOCAL_FIXTURE_CREDENTIALS = {
  accessKeyId: 'fixture',
  secretAccessKey: 'fixture',
};

export function createDynamoClientConfig(options: CleanupOptions): DynamoDBClientConfig {
  const clientConfig: DynamoDBClientConfig = {
    region: options.region,
    ignoreConfiguredEndpointUrls: true,
  };
  if (options.endpoint) {
    clientConfig.endpoint = options.endpoint;
    clientConfig.credentials = { ...LOCAL_FIXTURE_CREDENTIALS };
  }
  return clientConfig;
}

async function createCommandSender(
  options: CleanupOptions,
  credentials?: DynamoDBClientConfig['credentials'],
): Promise<{
  sender: CleanupCommandSender;
  getAccount?: () => Promise<string | undefined>;
  destroy: () => void;
}> {
  const config = createDynamoClientConfig(options);
  if (credentials && !options.endpoint) config.credentials = credentials;
  let sts: STSClient | undefined;
  if (!options.endpoint) {
    // SDK credential providers can construct their own clients before our account check.
    process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS = 'true';
    const resolver = new DynamoDBClient(config);
    try {
      // Pin one resolved credential snapshot for both STS and every DynamoDB call.
      config.credentials = await resolver.config.credentials();
    } finally {
      resolver.destroy();
    }
    sts = new STSClient({
      region: options.region,
      credentials: config.credentials,
      ignoreConfiguredEndpointUrls: true,
    });
  }
  const client = new DynamoDBClient(config);
  const documentClient = DynamoDBDocumentClient.from(client);
  return {
    sender: {
      sendScan: (command) => documentClient.send(command),
      sendUpdate: (command) => documentClient.send(command),
    },
    getAccount: sts
      ? async () => (await sts.send(new GetCallerIdentityCommand({}))).Account
      : undefined,
    destroy: () => {
      client.destroy();
      sts?.destroy();
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function requireUserId(row: CleanupRow): string {
  const userId = row.user_id;
  if (typeof userId !== 'string' || userId.length === 0) {
    throw new Error('encountered a scanned row without a string user_id key');
  }
  return userId;
}

export function findProfileLegacyFields(row: CleanupRow): ProfileLegacyField[] {
  const preferences = row.preferences;
  if (!isRecord(preferences)) return [];

  const fields: ProfileLegacyField[] = [];
  const llm = preferences.llm;
  if (isRecord(llm) && hasOwn(llm, 'keys')) {
    fields.push('preferences.llm.keys');
  }
  if (hasOwn(preferences, 'llm_keys')) {
    fields.push('preferences.llm_keys');
  }
  return fields;
}

async function scanTable(
  sender: CleanupCommandSender,
  tableName: string,
  projectionExpression: string,
  expressionAttributeNames: Record<string, string>,
  // eslint-disable-next-line no-unused-vars
  processRow: (row: CleanupRow) => Promise<void>,
): Promise<number> {
  let scanned = 0;
  let exclusiveStartKey: Record<string, unknown> | undefined;

  do {
    const response = await sender.sendScan(
      new ScanCommand({
        TableName: tableName,
        ConsistentRead: true,
        ProjectionExpression: projectionExpression,
        ExpressionAttributeNames: expressionAttributeNames,
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }),
    );

    scanned +=
      typeof response.ScannedCount === 'number'
        ? response.ScannedCount
        : (response.Items?.length ?? 0);
    for (const row of response.Items ?? []) {
      await processRow(row);
    }
    const lastEvaluatedKey = response.LastEvaluatedKey;
    exclusiveStartKey =
      lastEvaluatedKey && Object.keys(lastEvaluatedKey).length > 0 ? lastEvaluatedKey : undefined;
  } while (exclusiveStartKey);

  return scanned;
}

export function hasLegacyTtsApiKey(row: CleanupRow): boolean {
  return hasOwn(row, 'api_key');
}

function isConditionalCheckFailed(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name: unknown }).name === 'ConditionalCheckFailedException'
  );
}

const PROFILE_UPDATE_INPUTS: Record<
  ProfileLegacyField,
  {
    UpdateExpression: string;
    ConditionExpression: string;
    ExpressionAttributeNames: Record<string, string>;
  }
> = {
  'preferences.llm.keys': {
    UpdateExpression: 'REMOVE #preferences.#llm.#keys',
    ConditionExpression: 'attribute_exists(#preferences.#llm.#keys)',
    ExpressionAttributeNames: {
      '#preferences': 'preferences',
      '#llm': 'llm',
      '#keys': 'keys',
    },
  },
  'preferences.llm_keys': {
    UpdateExpression: 'REMOVE #preferences.#llm_keys',
    ConditionExpression: 'attribute_exists(#preferences.#llm_keys)',
    ExpressionAttributeNames: {
      '#preferences': 'preferences',
      '#llm_keys': 'llm_keys',
    },
  },
};

async function removeProfileField(
  sender: CleanupCommandSender,
  tableName: string,
  userId: string,
  field: ProfileLegacyField,
): Promise<'removed' | 'alreadyAbsent'> {
  try {
    await sender.sendUpdate(
      new UpdateCommand({
        TableName: tableName,
        Key: { user_id: userId },
        ...PROFILE_UPDATE_INPUTS[field],
      }),
    );
    return 'removed';
  } catch (error) {
    if (isConditionalCheckFailed(error)) return 'alreadyAbsent';
    throw error;
  }
}

async function removeTtsApiKey(
  sender: CleanupCommandSender,
  tableName: string,
  userId: string,
): Promise<'removed' | 'alreadyAbsent'> {
  try {
    await sender.sendUpdate(
      new UpdateCommand({
        TableName: tableName,
        Key: { user_id: userId },
        UpdateExpression: 'REMOVE #api_key',
        ConditionExpression: 'attribute_exists(#api_key)',
        ExpressionAttributeNames: {
          '#api_key': 'api_key',
        },
      }),
    );
    return 'removed';
  } catch (error) {
    if (isConditionalCheckFailed(error)) return 'alreadyAbsent';
    throw error;
  }
}

async function cleanupProfiles(
  sender: CleanupCommandSender,
  tableName: string,
  apply: boolean,
): Promise<ProfileCleanupSummary> {
  const summary: ProfileCleanupSummary = {
    scanned: 0,
    rowsWithLegacyFields: 0,
    fields: {
      'preferences.llm.keys': 0,
      'preferences.llm_keys': 0,
    },
    removed: 0,
    alreadyAbsent: 0,
  };

  summary.scanned = await scanTable(
    sender,
    tableName,
    '#user_id, #preferences',
    {
      '#user_id': 'user_id',
      '#preferences': 'preferences',
    },
    async (row) => {
      const userId = requireUserId(row);
      const legacyFields = findProfileLegacyFields(row);
      if (legacyFields.length === 0) return;

      summary.rowsWithLegacyFields += 1;
      for (const field of legacyFields) {
        summary.fields[field] += 1;
        if (!apply) continue;
        const result = await removeProfileField(sender, tableName, userId, field);
        summary[result] += 1;
      }
    },
  );

  return summary;
}

async function cleanupTts(
  sender: CleanupCommandSender,
  tableName: string,
  apply: boolean,
): Promise<TtsCleanupSummary> {
  const summary: TtsCleanupSummary = {
    scanned: 0,
    rowsWithLegacyFields: 0,
    fields: {
      api_key: 0,
    },
    removed: 0,
    alreadyAbsent: 0,
  };

  summary.scanned = await scanTable(
    sender,
    tableName,
    '#user_id, #api_key',
    {
      '#user_id': 'user_id',
      '#api_key': 'api_key',
    },
    async (row) => {
      const userId = requireUserId(row);
      if (!hasLegacyTtsApiKey(row)) return;

      summary.rowsWithLegacyFields += 1;
      summary.fields.api_key += 1;
      if (!apply) return;
      const result = await removeTtsApiKey(sender, tableName, userId);
      summary[result] += 1;
    },
  );

  return summary;
}

export async function cleanupLegacyApiKeys(
  options: CleanupOptions,
  dependencies: CleanupDependencies = {},
): Promise<CleanupSummary> {
  if (options.endpoint) validateEndpoint(options.endpoint);
  if (!options.endpoint && !/^\d{12}$/.test(options.expectedAccount ?? '')) {
    throw new CleanupUsageError('--expected-account must be a 12-digit AWS account for production');
  }
  if (
    !options.endpoint &&
    (options.profilesTable !== DEPLOYED_PROFILES_TABLE || options.ttsTable !== DEPLOYED_TTS_TABLE)
  ) {
    throw new CleanupUsageError(
      `--profiles-table must be ${DEPLOYED_PROFILES_TABLE} and --tts-table must be ${DEPLOYED_TTS_TABLE} outside loopback mode`,
    );
  }
  const createdSender = dependencies.sender
    ? undefined
    : await createCommandSender(options, dependencies.credentials);
  const sender = dependencies.sender ?? createdSender?.sender;
  if (!sender) throw new Error('cleanup command sender was not initialized');
  const logger = dependencies.logger ?? ((line: string) => console.log(line));

  try {
    if (!options.endpoint) {
      const getAccount = dependencies.getAccount ?? createdSender?.getAccount;
      if (!getAccount || (await getAccount()) !== options.expectedAccount) {
        throw new AccountMismatchError('effective AWS account does not match expected account');
      }
    }
    const profiles = await cleanupProfiles(sender, options.profilesTable, options.apply);
    const tts = await cleanupTts(sender, options.ttsTable, options.apply);
    const summary: CleanupSummary = {
      mode: options.apply ? 'apply' : 'dry-run',
      profiles,
      tts,
    };
    logger(JSON.stringify(summary));
    return summary;
  } finally {
    createdSender?.destroy();
  }
}

const ERROR_CATEGORY_BY_NAME: Record<string, string> = {
  AccountMismatchError: 'account-mismatch',
  AccessDeniedException: 'access-denied',
  UnrecognizedClientException: 'access-denied',
  InvalidSignatureException: 'access-denied',
  ExpiredTokenException: 'credentials',
  CredentialsProviderError: 'credentials',
  ResourceNotFoundException: 'table-not-found',
  ProvisionedThroughputExceededException: 'throttled',
  ThrottlingException: 'throttled',
  RequestLimitExceeded: 'throttled',
  InternalServerError: 'service-unavailable',
  ServiceUnavailableException: 'service-unavailable',
  TimeoutError: 'network',
  NetworkingError: 'network',
  ECONNREFUSED: 'network',
  ECONNRESET: 'network',
  ENOTFOUND: 'network',
  ETIMEDOUT: 'network',
  EPIPE: 'network',
  ValidationException: 'request-validation',
  ConditionalCheckFailedException: 'conditional-check-failed',
};

export function safeErrorCategory(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('name' in error)) return 'unknown';
  const name = (error as { name: unknown }).name;
  if (typeof name !== 'string' || !Object.hasOwn(ERROR_CATEGORY_BY_NAME, name)) return 'unknown';
  return ERROR_CATEGORY_BY_NAME[name] ?? 'unknown';
}

export function formatCleanupFailure(error: unknown): string {
  return `legacy cleanup failed: ${safeErrorCategory(error)}`;
}

async function runCli(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  await cleanupLegacyApiKeys(options);
}

if (import.meta.main) {
  runCli().catch((error: unknown) => {
    if (error instanceof CleanupUsageError) {
      console.error(error.message);
    } else {
      console.error(formatCleanupFailure(error));
    }
    process.exitCode = 1;
  });
}
