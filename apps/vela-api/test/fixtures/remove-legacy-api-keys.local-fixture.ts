import { deepStrictEqual } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
// Namespace import tolerates the API unit suite's partial client-dynamodb mock.
import * as dynamodb from '@aws-sdk/client-dynamodb';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import {
  findProfileLegacyFields,
  hasLegacyTtsApiKey,
  isLoopbackHttpEndpoint,
  LOCAL_FIXTURE_CREDENTIALS,
  safeErrorCategory,
  type CleanupSummary,
} from '../../scripts/remove-legacy-api-keys';

const FIXTURE_PROFILES_PREFIX = 'hpa1323-cleanup-fixture-profiles-';
const FIXTURE_TTS_PREFIX = 'hpa1323-cleanup-fixture-tts-';
const DEPLOYED_TABLE_NAMES = new Set(['vela-profiles', 'vela-tts-settings']);
const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const CLEANUP_SCRIPT = 'apps/vela-api/scripts/remove-legacy-api-keys.ts';

interface FixtureOptions {
  region: string;
  endpoint: string;
}

interface FixtureTableNames {
  profilesTable: string;
  ttsTable: string;
}

type FixtureRow = Record<string, any>;

class FixtureError extends Error {}

function assertCondition(condition: boolean, message: string): asserts condition {
  if (!condition) throw new FixtureError(message);
}

export function assertLoopbackEndpoint(endpoint: string): string {
  if (!isLoopbackHttpEndpoint(endpoint)) {
    throw new FixtureError('fixture endpoint must be an explicit loopback HTTP URL');
  }
  return endpoint;
}

function hasFixtureSuffix(name: string, prefix: string): boolean {
  const suffix = name.slice(prefix.length);
  return name.startsWith(prefix) && /^[a-z0-9-]{8,80}$/.test(suffix);
}

export function assertFixtureTableNames(names: FixtureTableNames): void {
  const valid =
    hasFixtureSuffix(names.profilesTable, FIXTURE_PROFILES_PREFIX) &&
    hasFixtureSuffix(names.ttsTable, FIXTURE_TTS_PREFIX) &&
    names.profilesTable !== names.ttsTable &&
    !DEPLOYED_TABLE_NAMES.has(names.profilesTable) &&
    !DEPLOYED_TABLE_NAMES.has(names.ttsTable);
  if (!valid) {
    throw new FixtureError('fixture table names must be generated hpa1323 fixture names');
  }
}

export function buildFixtureTableNames(): FixtureTableNames {
  const suffix = `${Date.now().toString(36)}-${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  return {
    profilesTable: `${FIXTURE_PROFILES_PREFIX}${suffix}`,
    ttsTable: `${FIXTURE_TTS_PREFIX}${suffix}`,
  };
}

function parseFixtureArgs(argv: string[]): FixtureOptions {
  let region: string | undefined;
  let endpoint: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument !== '--region' && argument !== '--endpoint') {
      throw new FixtureError(
        'unknown fixture argument; usage: bun apps/vela-api/test/fixtures/remove-legacy-api-keys.local-fixture.ts --region REGION --endpoint LOOPBACK_URL',
      );
    }
    const value = argv[index + 1]?.trim();
    if (!value || value.startsWith('--')) {
      throw new FixtureError(`${argument} requires a nonempty value`);
    }
    index += 1;
    if (argument === '--region') region = value;
    if (argument === '--endpoint') endpoint = assertLoopbackEndpoint(value);
  }

  if (!region) throw new FixtureError('missing required --region');
  if (!endpoint) throw new FixtureError('missing required loopback --endpoint');
  return { region, endpoint };
}

async function waitForTableActive(client: DynamoDBClient, tableName: string): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const response = await client.send(
        new dynamodb.DescribeTableCommand({ TableName: tableName }),
      );
      if (response.Table?.TableStatus === 'ACTIVE') return;
    } catch (error) {
      const errorName = error instanceof Error ? error.name : '';
      if (errorName !== 'ResourceNotFoundException') throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new FixtureError('fixture table did not become active');
}

async function createFixtureTable(client: DynamoDBClient, tableName: string): Promise<void> {
  await client.send(
    new dynamodb.CreateTableCommand({
      TableName: tableName,
      AttributeDefinitions: [{ AttributeName: 'user_id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'user_id', KeyType: 'HASH' }],
      BillingMode: 'PAY_PER_REQUEST',
    }),
  );
}

function buildFixtureRows(): { profileRows: FixtureRow[]; ttsRows: FixtureRow[] } {
  const profileRows: FixtureRow[] = [
    {
      user_id: 'fixture-profile-legacy-both',
      preferences: {
        llm: {
          keys: { google: 'fixture-nested-key' },
          defaultModel: 'gemini-fixture-model',
          thinking: { enabled: true },
        },
        llm_keys: { openrouter: 'fixture-flat-key' },
        theme: 'dark',
      },
      preferences_version: 'fixture-profile-version-1',
      updated_at: 'fixture-profile-timestamp-1',
    },
    {
      user_id: 'fixture-profile-malformed-llm-flat-key',
      preferences: {
        llm: 'malformed-parent',
        llm_keys: { openai: 'fixture-flat-key-malformed-parent' },
        theme: 'light',
      },
      preferences_version: 'fixture-profile-version-2',
    },
    {
      user_id: 'fixture-profile-clean',
      preferences: {
        llm: { defaultModel: 'gemini-fixture-model' },
        theme: 'light',
      },
      preferences_version: 'fixture-clean-version',
      updated_at: 'fixture-clean-timestamp',
    },
    {
      user_id: 'fixture-profile-malformed-preferences',
      preferences: 'malformed-parent',
    },
    {
      user_id: 'fixture-profile-no-preferences',
    },
  ];

  const ttsRows: FixtureRow[] = [
    {
      user_id: 'fixture-tts-legacy-with-ciphertext',
      api_key: 'fixture-tts-key-with-ciphertext',
      encrypted_api_key: new Uint8Array([9, 8, 7, 6]),
      provider: 'openai',
      model: 'gpt-4o-mini-tts',
      voice_id: 'fixture-voice-1',
      created_at: 111,
      updated_at: 222,
    },
    {
      user_id: 'fixture-tts-legacy-only',
      api_key: 'fixture-tts-key-legacy-only',
      provider: 'openai',
      model: 'gpt-4o-mini-tts',
      voice_id: 'fixture-voice-2',
      created_at: 333,
      updated_at: 444,
    },
    {
      user_id: 'fixture-tts-clean',
      encrypted_api_key: new Uint8Array([5, 4, 3, 2]),
      provider: 'openai',
      model: 'gpt-4o-mini-tts',
      voice_id: 'fixture-voice-3',
      created_at: 555,
      updated_at: 666,
    },
  ];

  return { profileRows, ttsRows };
}

async function seedRows(
  documentClient: DynamoDBDocumentClient,
  tableName: string,
  rows: FixtureRow[],
): Promise<void> {
  for (const row of rows) {
    await documentClient.send(new PutCommand({ TableName: tableName, Item: row }));
  }
}

async function scanAllRows(
  documentClient: DynamoDBDocumentClient,
  tableName: string,
): Promise<FixtureRow[]> {
  const rows: FixtureRow[] = [];
  let exclusiveStartKey: Record<string, any> | undefined;
  do {
    const response = await documentClient.send(
      new ScanCommand({
        TableName: tableName,
        ConsistentRead: true,
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }),
    );
    rows.push(...(response.Items ?? []));
    exclusiveStartKey = response.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return rows;
}

function sortByUserId(rows: FixtureRow[]): FixtureRow[] {
  return [...rows].sort((left, right) => String(left.user_id).localeCompare(String(right.user_id)));
}

function expectedProfilesAfterCleanup(rows: FixtureRow[]): FixtureRow[] {
  const expected = structuredClone(rows);
  for (const row of expected) {
    const preferences = row.preferences;
    if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)) continue;
    if (preferences.llm && typeof preferences.llm === 'object' && !Array.isArray(preferences.llm)) {
      delete preferences.llm.keys;
    }
    delete preferences.llm_keys;
  }
  return expected;
}

function expectedTtsAfterCleanup(rows: FixtureRow[]): FixtureRow[] {
  const expected = structuredClone(rows);
  for (const row of expected) {
    delete row.api_key;
  }
  return expected;
}

function remainingLegacyCounts(profileRows: FixtureRow[], ttsRows: FixtureRow[]) {
  return {
    profiles: profileRows.filter((row) => findProfileLegacyFields(row).length > 0).length,
    tts: ttsRows.filter((row) => hasLegacyTtsApiKey(row)).length,
  };
}

function runCleanupProcess(arguments_: string[]): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, arguments_, {
      cwd: REPO_ROOT,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        AWS_ACCESS_KEY_ID: LOCAL_FIXTURE_CREDENTIALS.accessKeyId,
        AWS_SECRET_ACCESS_KEY: LOCAL_FIXTURE_CREDENTIALS.secretAccessKey,
        AWS_EC2_METADATA_DISABLED: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

function parseCleanupSummary(stdout: string): CleanupSummary {
  const lines = stdout
    .trim()
    .split('\n')
    .filter((line) => line.length > 0);
  if (lines.length !== 1) {
    throw new FixtureError('cleanup script emitted an unexpected output shape');
  }
  return JSON.parse(lines[0]) as CleanupSummary;
}

export function buildCleanupChildArguments(
  options: FixtureOptions,
  tableNames: FixtureTableNames,
  apply: boolean,
): string[] {
  return [
    '--no-env-file',
    CLEANUP_SCRIPT,
    '--region',
    options.region,
    '--profiles-table',
    tableNames.profilesTable,
    '--tts-table',
    tableNames.ttsTable,
    '--endpoint',
    options.endpoint,
    ...(apply ? ['--apply'] : []),
  ];
}

async function invokeCleanup(
  options: FixtureOptions,
  tableNames: FixtureTableNames,
  apply: boolean,
): Promise<CleanupSummary> {
  const result = await runCleanupProcess(buildCleanupChildArguments(options, tableNames, apply));
  if (result.code !== 0) {
    throw new FixtureError('cleanup script fixture invocation failed');
  }
  return parseCleanupSummary(result.stdout);
}

async function deleteCreatedTables(client: DynamoDBClient, tableNames: string[]): Promise<void> {
  let firstError: unknown;
  for (const tableName of tableNames) {
    try {
      await client.send(new dynamodb.DeleteTableCommand({ TableName: tableName }));
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstError) throw firstError;
}

async function runFixture(): Promise<void> {
  const options = parseFixtureArgs(process.argv.slice(2));
  const tableNames = buildFixtureTableNames();
  assertFixtureTableNames(tableNames);

  const client = new dynamodb.DynamoDBClient({
    region: options.region,
    endpoint: options.endpoint,
    credentials: { ...LOCAL_FIXTURE_CREDENTIALS },
  });
  const documentClient = DynamoDBDocumentClient.from(client);
  const createdTables: string[] = [];
  let successPayload: unknown;

  try {
    await createFixtureTable(client, tableNames.profilesTable);
    createdTables.push(tableNames.profilesTable);
    await waitForTableActive(client, tableNames.profilesTable);
    await createFixtureTable(client, tableNames.ttsTable);
    createdTables.push(tableNames.ttsTable);
    await waitForTableActive(client, tableNames.ttsTable);

    const { profileRows, ttsRows } = buildFixtureRows();
    await seedRows(documentClient, tableNames.profilesTable, profileRows);
    await seedRows(documentClient, tableNames.ttsTable, ttsRows);

    const firstDryRun = await invokeCleanup(options, tableNames, false);
    assertCondition(
      firstDryRun.profiles.rowsWithLegacyFields === 2,
      'unexpected profile dry-run count',
    );
    assertCondition(
      firstDryRun.profiles.fields['preferences.llm.keys'] === 1,
      'unexpected nested key count',
    );
    assertCondition(
      firstDryRun.profiles.fields['preferences.llm_keys'] === 2,
      'unexpected flat key count',
    );
    assertCondition(firstDryRun.tts.rowsWithLegacyFields === 2, 'unexpected tts dry-run count');
    assertCondition(firstDryRun.profiles.removed === 0, 'dry-run changed profile data');
    assertCondition(firstDryRun.tts.removed === 0, 'dry-run changed tts data');
    deepStrictEqual(
      sortByUserId(await scanAllRows(documentClient, tableNames.profilesTable)),
      sortByUserId(profileRows),
    );
    deepStrictEqual(
      sortByUserId(await scanAllRows(documentClient, tableNames.ttsTable)),
      sortByUserId(ttsRows),
    );

    const apply = await invokeCleanup(options, tableNames, true);
    assertCondition(apply.profiles.removed === 3, 'unexpected profile removal count');
    assertCondition(apply.tts.removed === 2, 'unexpected tts removal count');
    assertCondition(
      apply.profiles.alreadyAbsent === 0,
      'unexpected profile conditional skip count',
    );
    assertCondition(apply.tts.alreadyAbsent === 0, 'unexpected tts conditional skip count');

    const secondDryRun = await invokeCleanup(options, tableNames, false);
    assertCondition(
      secondDryRun.profiles.rowsWithLegacyFields === 0,
      'profile legacy fields remain',
    );
    assertCondition(secondDryRun.tts.rowsWithLegacyFields === 0, 'tts legacy fields remain');

    const actualProfiles = await scanAllRows(documentClient, tableNames.profilesTable);
    const actualTts = await scanAllRows(documentClient, tableNames.ttsTable);
    const remaining = remainingLegacyCounts(actualProfiles, actualTts);
    assertCondition(remaining.profiles === 0, 'profile legacy fields remain in fixture rows');
    assertCondition(remaining.tts === 0, 'tts legacy fields remain in fixture rows');
    deepStrictEqual(
      sortByUserId(actualProfiles),
      sortByUserId(expectedProfilesAfterCleanup(profileRows)),
    );
    deepStrictEqual(sortByUserId(actualTts), sortByUserId(expectedTtsAfterCleanup(ttsRows)));
    successPayload = {
      fixture: 'remove-legacy-api-keys',
      result: 'ok',
      firstDryRun,
      apply,
      secondDryRun,
      remainingLegacyRows: remaining,
    };
  } finally {
    try {
      if (createdTables.length > 0) {
        assertFixtureTableNames(tableNames);
        await deleteCreatedTables(client, createdTables);
      }
    } finally {
      client.destroy();
    }
  }

  console.log(JSON.stringify(successPayload));
}

export function formatFixtureFailure(error: unknown): string {
  if (error instanceof FixtureError) {
    return `legacy cleanup fixture failed: ${error.message}`;
  }
  return `legacy cleanup fixture failed: ${safeErrorCategory(error)}`;
}

if (import.meta.main) {
  runFixture().catch((error: unknown) => {
    console.error(formatFixtureFailure(error));
    process.exitCode = 1;
  });
}
