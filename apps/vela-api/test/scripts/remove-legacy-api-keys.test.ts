import { describe, expect, test, vi } from 'bun:test';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import {
  DynamoDBDocumentClient,
  ScanCommand,
  UpdateCommand,
  type ScanCommandInput,
  type ScanCommandOutput,
  type UpdateCommandInput,
} from '@aws-sdk/lib-dynamodb';
import {
  cleanupLegacyApiKeys,
  createDynamoClientConfig,
  formatCleanupFailure,
  parseArgs,
  type CleanupCommandSender,
} from '../../scripts/remove-legacy-api-keys';
import {
  assertFixtureTableNames,
  assertLoopbackEndpoint,
  buildCleanupChildArguments,
  buildFixtureTableNames,
  formatFixtureFailure,
} from '../fixtures/remove-legacy-api-keys.local-fixture';

const PROFILES_TABLE = 'fixture-profiles-safe-name';
const TTS_TABLE = 'fixture-tts-safe-name';
const DEPLOYED_PROFILES_TABLE = 'vela-profiles';
const DEPLOYED_TTS_TABLE = 'vela-tts-settings';

type Row = Record<string, any>;

function scanOutput(
  rows: Row[],
  scannedCount = rows.length,
  lastEvaluatedKey?: Record<string, string>,
): ScanCommandOutput {
  return {
    $metadata: {},
    Items: rows,
    ScannedCount: scannedCount,
    ...(lastEvaluatedKey ? { LastEvaluatedKey: lastEvaluatedKey } : {}),
  };
}

function createCapturingSender(
  // eslint-disable-next-line no-unused-vars
  responder: (input: ScanCommandInput) => ScanCommandOutput,
) {
  const scanInputs: ScanCommandInput[] = [];
  const updateInputs: UpdateCommandInput[] = [];
  const sender: CleanupCommandSender = {
    sendScan(command) {
      scanInputs.push(command.input);
      return Promise.resolve(responder(command.input));
    },
    sendUpdate(command) {
      updateInputs.push(command.input);
      return Promise.resolve({ $metadata: {} });
    },
  };
  return { sender, scanInputs, updateInputs };
}

function conditionalError() {
  return Object.assign(new Error('condition failed'), {
    name: 'ConditionalCheckFailedException',
  });
}

function hasOwn(value: object, key: string) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function createStatefulSender(profileRows: Row[], ttsRows: Row[]) {
  const state = {
    profiles: structuredClone(profileRows),
    tts: structuredClone(ttsRows),
  };
  const updateInputs: UpdateCommandInput[] = [];

  const sender: CleanupCommandSender = {
    sendScan(command) {
      const rows = command.input.TableName === PROFILES_TABLE ? state.profiles : state.tts;
      return Promise.resolve(scanOutput(structuredClone(rows)));
    },
    sendUpdate(command) {
      updateInputs.push(command.input);
      const rows = command.input.TableName === PROFILES_TABLE ? state.profiles : state.tts;
      const row = rows.find((candidate) => candidate.user_id === command.input.Key?.user_id);
      if (!row) throw conditionalError();

      switch (command.input.UpdateExpression) {
        case 'REMOVE #preferences.#llm.#keys': {
          const llm = row.preferences?.llm;
          if (!llm || typeof llm !== 'object' || !hasOwn(llm, 'keys')) throw conditionalError();
          delete llm.keys;
          break;
        }
        case 'REMOVE #preferences.#llm_keys': {
          if (
            !row.preferences ||
            typeof row.preferences !== 'object' ||
            !hasOwn(row.preferences, 'llm_keys')
          ) {
            throw conditionalError();
          }
          delete row.preferences.llm_keys;
          break;
        }
        case 'REMOVE #api_key': {
          if (!hasOwn(row, 'api_key')) throw conditionalError();
          delete row.api_key;
          break;
        }
        default:
          throw new Error('unexpected update expression in test');
      }

      return Promise.resolve({ $metadata: {} });
    },
  };

  return { sender, state, updateInputs };
}

function captureLog() {
  const lines: string[] = [];
  return {
    lines,
    logger: (line: string) => {
      lines.push(line);
    },
  };
}

const baseOptions = {
  region: 'us-east-1',
  profilesTable: PROFILES_TABLE,
  ttsTable: TTS_TABLE,
  endpoint: 'http://127.0.0.1:8000',
};

describe('remove-legacy-api-keys args', () => {
  test('requires an explicit account for production and defaults to dry-run', () => {
    const parsed = parseArgs([
      '--region',
      'us-east-1',
      '--profiles-table',
      PROFILES_TABLE,
      '--tts-table',
      TTS_TABLE,
      '--expected-account',
      '123456789012',
    ]);

    expect(parsed).toEqual({
      region: 'us-east-1',
      profilesTable: PROFILES_TABLE,
      ttsTable: TTS_TABLE,
      endpoint: undefined,
      expectedAccount: '123456789012',
      apply: false,
    });

    expect(() => parseArgs([])).toThrow('--region');
    expect(() => parseArgs(['--region', 'us-east-1'])).toThrow('--profiles-table');
    expect(() => parseArgs(['--region', 'us-east-1', '--profiles-table', PROFILES_TABLE])).toThrow(
      '--tts-table',
    );
    const flags = [
      '--region',
      'us-east-1',
      '--profiles-table',
      PROFILES_TABLE,
      '--tts-table',
      TTS_TABLE,
    ];
    expect(() => parseArgs(flags)).toThrow('--expected-account');
    expect(() => parseArgs([...flags, '--expected-account', '123'])).toThrow('--expected-account');
  });

  test('parses explicit apply and loopback endpoint without changing required flags', () => {
    const parsed = parseArgs([
      '--region',
      'us-east-1',
      '--profiles-table',
      PROFILES_TABLE,
      '--tts-table',
      TTS_TABLE,
      '--endpoint',
      'http://127.0.0.1:8000',
      '--apply',
    ]);

    expect(parsed.apply).toBe(true);
    expect(parsed.endpoint).toBe('http://127.0.0.1:8000');
    for (const endpoint of [
      'http://user@127.0.0.1:8000',
      'https://dynamodb.us-east-1.amazonaws.com',
      'http://example.com:8000',
      'http://127.0.0.1.evil.example:8000',
      'https://127.0.0.1:8000',
    ]) {
      expect(() =>
        parseArgs([
          '--region',
          'us-east-1',
          '--profiles-table',
          PROFILES_TABLE,
          '--tts-table',
          TTS_TABLE,
          '--endpoint',
          endpoint,
        ]),
      ).toThrow('loopback');
    }
    expect(() =>
      parseArgs([
        '--region',
        'us-east-1',
        '--profiles-table',
        PROFILES_TABLE,
        '--tts-table',
        TTS_TABLE,
        '--unexpected',
      ]),
    ).toThrow('unknown argument');
  });
});

describe('remove-legacy-api-keys sdk client configuration', () => {
  test('resolves credentials once for STS and DynamoDB before applying a production cleanup', async () => {
    const expectedAccount = '123456789012';
    const credentials = { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' };
    const resolveCredentials = vi.fn(async () => credentials);
    const previousIgnoreEndpoints = process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS;
    const stsSend = vi.spyOn(STSClient.prototype, 'send').mockImplementation(async function (
      this: STSClient,
      command: unknown,
    ) {
      expect(command).toBeInstanceOf(GetCallerIdentityCommand);
      expect(await this.config.credentials()).toMatchObject(credentials);
      expect(this.config.ignoreConfiguredEndpointUrls).toBe(true);
      return { Account: expectedAccount };
    } as typeof STSClient.prototype.send);
    const dynamoSend = vi
      .spyOn(DynamoDBDocumentClient.prototype, 'send')
      .mockImplementation(async function (
        this: DynamoDBDocumentClient,
        command: ScanCommand | UpdateCommand,
      ) {
        expect(stsSend).toHaveBeenCalledTimes(1);
        expect(await this.config.credentials()).toMatchObject(credentials);
        expect(this.config.ignoreConfiguredEndpointUrls).toBe(true);
        if (command instanceof ScanCommand && command.input.TableName === DEPLOYED_PROFILES_TABLE) {
          return scanOutput([{ user_id: 'synthetic-user', preferences: { llm_keys: {} } }]);
        }
        return {};
      } as typeof DynamoDBDocumentClient.prototype.send);

    try {
      const summary = await cleanupLegacyApiKeys(
        {
          region: 'us-east-1',
          profilesTable: DEPLOYED_PROFILES_TABLE,
          ttsTable: DEPLOYED_TTS_TABLE,
          expectedAccount,
          apply: true,
        },
        { credentials: resolveCredentials, logger: vi.fn() },
      );

      expect(resolveCredentials).toHaveBeenCalledTimes(1);
      expect(summary).toMatchObject({
        mode: 'apply',
        profiles: { removed: 1 },
        tts: { removed: 0 },
      });
      expect(dynamoSend.mock.calls.map(([command]) => command.constructor)).toEqual([
        ScanCommand,
        UpdateCommand,
        ScanCommand,
      ]);
    } finally {
      dynamoSend.mockRestore();
      stsSend.mockRestore();
      if (previousIgnoreEndpoints === undefined) {
        delete process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS;
      } else {
        process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS = previousIgnoreEndpoints;
      }
    }
  });

  test('ignores configured endpoint URLs and uses direct dummy credentials only for loopback endpoints', () => {
    expect(createDynamoClientConfig({ ...baseOptions, endpoint: undefined, apply: false })).toEqual(
      {
        region: 'us-east-1',
        ignoreConfiguredEndpointUrls: true,
      },
    );

    expect(
      createDynamoClientConfig({
        ...baseOptions,
        endpoint: 'http://127.0.0.1:8000',
        apply: false,
      }),
    ).toEqual({
      region: 'us-east-1',
      ignoreConfiguredEndpointUrls: true,
      endpoint: 'http://127.0.0.1:8000',
      credentials: {
        accessKeyId: 'fixture',
        secretAccessKey: 'fixture',
      },
    });
  });
});

describe('remove-legacy-api-keys cleanup', () => {
  test('rejects an account mismatch before any production scan or update', async () => {
    const { sender, scanInputs, updateInputs } = createCapturingSender(() => scanOutput([]));
    const getAccount = vi.fn().mockResolvedValue('999999999999');
    await expect(
      cleanupLegacyApiKeys(
        {
          ...baseOptions,
          profilesTable: DEPLOYED_PROFILES_TABLE,
          ttsTable: DEPLOYED_TTS_TABLE,
          endpoint: undefined,
          expectedAccount: '123456789012',
          apply: true,
        },
        { sender, getAccount, logger: () => {} },
      ),
    ).rejects.toThrow('account');
    expect(getAccount).toHaveBeenCalledTimes(1);
    expect(scanInputs).toHaveLength(0);
    expect(updateInputs).toHaveLength(0);
  });

  test('scans production only after the effective account matches', async () => {
    const { sender, scanInputs } = createCapturingSender(() => scanOutput([]));
    const getAccount = vi.fn().mockResolvedValue('123456789012');
    await cleanupLegacyApiKeys(
      {
        ...baseOptions,
        profilesTable: DEPLOYED_PROFILES_TABLE,
        ttsTable: DEPLOYED_TTS_TABLE,
        endpoint: undefined,
        expectedAccount: '123456789012',
        apply: false,
      },
      { sender, getAccount, logger: () => {} },
    );
    expect(getAccount).toHaveBeenCalledTimes(1);
    expect(scanInputs).toHaveLength(2);
  });

  test('rejects swapped or non-deployed table names before account check, scan, or update', async () => {
    const { sender, scanInputs, updateInputs } = createCapturingSender(() => scanOutput([]));
    const getAccount = vi.fn().mockResolvedValue('123456789012');
    for (const [profilesTable, ttsTable] of [
      [DEPLOYED_TTS_TABLE, DEPLOYED_PROFILES_TABLE],
      [PROFILES_TABLE, DEPLOYED_TTS_TABLE],
      [DEPLOYED_PROFILES_TABLE, TTS_TABLE],
      [PROFILES_TABLE, TTS_TABLE],
    ]) {
      await expect(
        cleanupLegacyApiKeys(
          {
            region: 'us-east-1',
            profilesTable,
            ttsTable,
            endpoint: undefined,
            expectedAccount: '123456789012',
            apply: true,
          },
          { sender, getAccount, logger: () => {} },
        ),
      ).rejects.toThrow('vela-profiles');
    }
    expect(getAccount).not.toHaveBeenCalled();
    expect(scanInputs).toHaveLength(0);
    expect(updateInputs).toHaveLength(0);
  });
  test('dry-run scans malformed and clean rows without writing and logs only safe counts', async () => {
    const nestedSecret = 'NESTED_SECRET_NEVER_LOGGED';
    const flatSecret = 'FLAT_SECRET_NEVER_LOGGED';
    const ttsSecret = 'TTS_SECRET_NEVER_LOGGED';
    const profileRows: Row[] = [
      {
        user_id: 'profile-user-never-logged',
        preferences: {
          llm: {
            keys: { google: nestedSecret },
            defaultModel: 'gemini-test-model',
          },
          llm_keys: { openrouter: flatSecret },
          theme: 'dark',
        },
        preferences_version: 'version-never-logged',
      },
      {
        user_id: 'profile-clean',
        preferences: {
          llm: { defaultModel: 'gemini-test-model' },
          theme: 'light',
        },
        preferences_version: 'clean-version',
      },
      { user_id: 'profile-malformed-preferences', preferences: 'malformed' },
      {
        user_id: 'profile-malformed-llm',
        preferences: { llm: 'malformed', theme: 'dark' },
      },
      { user_id: 'profile-without-preferences' },
    ];
    const ttsRows: Row[] = [
      {
        user_id: 'tts-user-never-logged',
        api_key: ttsSecret,
        encrypted_api_key: new Uint8Array([1, 2, 3]),
        provider: 'openai',
      },
      {
        user_id: 'tts-clean',
        encrypted_api_key: new Uint8Array([4, 5, 6]),
        provider: 'openai',
      },
    ];
    const { sender, scanInputs, updateInputs } = createCapturingSender((input) => {
      if (input.TableName === PROFILES_TABLE) return scanOutput(profileRows);
      if (input.TableName === TTS_TABLE) return scanOutput(ttsRows);
      throw new Error('unexpected table in test');
    });
    const log = captureLog();

    const summary = await cleanupLegacyApiKeys(
      { ...baseOptions, apply: false },
      { sender, logger: log.logger },
    );

    expect(updateInputs).toHaveLength(0);
    expect(scanInputs).toHaveLength(2);
    const profileScan = scanInputs.find((input) => input.TableName === PROFILES_TABLE);
    const ttsScan = scanInputs.find((input) => input.TableName === TTS_TABLE);
    expect(profileScan?.ConsistentRead).toBe(true);
    expect(profileScan?.ProjectionExpression).toBe('#user_id, #preferences');
    expect(ttsScan?.ConsistentRead).toBe(true);
    expect(ttsScan?.ProjectionExpression).toBe('#user_id, #api_key');
    expect(summary).toEqual({
      mode: 'dry-run',
      profiles: {
        scanned: 5,
        rowsWithLegacyFields: 1,
        fields: {
          'preferences.llm.keys': 1,
          'preferences.llm_keys': 1,
        },
        removed: 0,
        alreadyAbsent: 0,
      },
      tts: {
        scanned: 2,
        rowsWithLegacyFields: 1,
        fields: {
          api_key: 1,
        },
        removed: 0,
        alreadyAbsent: 0,
      },
    });

    expect(log.lines).toHaveLength(1);
    expect(JSON.parse(log.lines[0])).toEqual(summary);
    const logged = log.lines.join('\n');
    for (const sensitive of [
      nestedSecret,
      flatSecret,
      ttsSecret,
      'profile-user-never-logged',
      'tts-user-never-logged',
      'version-never-logged',
      PROFILES_TABLE,
      TTS_TABLE,
    ]) {
      expect(logged).not.toContain(sensitive);
    }
  });

  test('paginates every scan page for both explicitly named tables', async () => {
    const callsByTable: Record<string, number> = {};
    const { sender, scanInputs } = createCapturingSender((input) => {
      const tableName = input.TableName ?? '';
      callsByTable[tableName] = (callsByTable[tableName] ?? 0) + 1;
      const call = callsByTable[tableName];
      const pageKey = { user_id: `${tableName}-page-1` };
      if (call === 1) return scanOutput([], 1, pageKey);
      // Terminal pages carry rows too: a loop that stops after the last
      // LastEvaluatedKey would drop them.
      return tableName === PROFILES_TABLE
        ? scanOutput(
            [{ user_id: 'profile-terminal', preferences: { llm_keys: { google: 'secret' } } }],
            1,
          )
        : scanOutput([{ user_id: 'tts-terminal', api_key: 'secret' }], 1);
    });

    const summary = await cleanupLegacyApiKeys(
      { ...baseOptions, apply: false },
      { sender, logger: () => {} },
    );

    expect(summary.profiles.scanned).toBe(2);
    expect(summary.tts.scanned).toBe(2);
    expect(summary.profiles.rowsWithLegacyFields).toBe(1);
    expect(summary.profiles.fields['preferences.llm_keys']).toBe(1);
    expect(summary.tts.rowsWithLegacyFields).toBe(1);
    expect(summary.tts.fields.api_key).toBe(1);
    const profileScans = scanInputs.filter((input) => input.TableName === PROFILES_TABLE);
    const ttsScans = scanInputs.filter((input) => input.TableName === TTS_TABLE);
    expect(profileScans).toHaveLength(2);
    expect(ttsScans).toHaveLength(2);
    expect(profileScans[1].ExclusiveStartKey).toEqual({
      user_id: `${PROFILES_TABLE}-page-1`,
    });
    expect(ttsScans[1].ExclusiveStartKey).toEqual({ user_id: `${TTS_TABLE}-page-1` });
  });

  test('counts conditional-removal races as already absent without throwing', async () => {
    let updateCount = 0;
    const sender: CleanupCommandSender = {
      sendScan(command) {
        if (command.input.TableName === PROFILES_TABLE) {
          return Promise.resolve(
            scanOutput([
              {
                user_id: 'profile-race',
                preferences: { llm: { keys: { google: 'race-secret' } } },
              },
            ]),
          );
        }
        return Promise.resolve(scanOutput([{ user_id: 'tts-race', api_key: 'race-secret' }]));
      },
      sendUpdate() {
        updateCount += 1;
        return Promise.reject(conditionalError());
      },
    };

    const summary = await cleanupLegacyApiKeys(
      { ...baseOptions, apply: true },
      { sender, logger: () => {} },
    );

    expect(updateCount).toBe(2);
    expect(summary.profiles.rowsWithLegacyFields).toBe(1);
    expect(summary.profiles.removed).toBe(0);
    expect(summary.profiles.alreadyAbsent).toBe(1);
    expect(summary.tts.rowsWithLegacyFields).toBe(1);
    expect(summary.tts.removed).toBe(0);
    expect(summary.tts.alreadyAbsent).toBe(1);
  });

  test('apply uses conditional REMOVE-only writes, preserves data, and a second run changes nothing', async () => {
    const nestedSecret = 'NESTED_SECRET_STATEFUL';
    const flatSecret = 'FLAT_SECRET_STATEFUL';
    const ttsSecret = 'TTS_SECRET_STATEFUL';
    const ciphertext = new Uint8Array([9, 8, 7]);
    const profileRows: Row[] = [
      {
        user_id: 'profile-legacy',
        preferences: {
          llm: {
            keys: { google: nestedSecret },
            defaultModel: 'gemini-test-model',
            thinking: { enabled: true },
          },
          llm_keys: { openrouter: flatSecret },
          theme: 'dark',
        },
        preferences_version: 'version-must-not-change',
        updated_at: 'timestamp-must-not-change',
      },
      {
        user_id: 'profile-clean',
        preferences: {
          llm: { defaultModel: 'gemini-test-model' },
          theme: 'light',
        },
        preferences_version: 'clean-version-must-not-change',
      },
    ];
    const ttsRows: Row[] = [
      {
        user_id: 'tts-legacy',
        api_key: ttsSecret,
        encrypted_api_key: ciphertext,
        provider: 'openai',
        model: 'gpt-4o-mini-tts',
        voice_id: 'voice-must-stay',
        created_at: 111,
        updated_at: 222,
      },
      {
        user_id: 'tts-clean',
        encrypted_api_key: new Uint8Array([6, 5, 4]),
        provider: 'openai',
        model: 'gpt-4o-mini-tts',
        voice_id: 'clean-voice',
        created_at: 333,
        updated_at: 444,
      },
    ];
    const { sender, state, updateInputs } = createStatefulSender(profileRows, ttsRows);

    const first = await cleanupLegacyApiKeys(
      { ...baseOptions, apply: true },
      { sender, logger: () => {} },
    );

    expect(first.mode).toBe('apply');
    expect(first.profiles.rowsWithLegacyFields).toBe(1);
    expect(first.profiles.removed).toBe(2);
    expect(first.tts.rowsWithLegacyFields).toBe(1);
    expect(first.tts.removed).toBe(1);
    expect(updateInputs).toHaveLength(3);
    for (const input of updateInputs) {
      expect(input.UpdateExpression).toStartWith('REMOVE ');
      expect(input.UpdateExpression).not.toContain('SET');
      expect(input.ExpressionAttributeValues).toBeUndefined();
      expect(Object.keys(input.Key ?? {})).toEqual(['user_id']);
    }

    const nestedUpdate = updateInputs.find(
      (input) => input.UpdateExpression === 'REMOVE #preferences.#llm.#keys',
    );
    expect(nestedUpdate).toEqual(
      expect.objectContaining({
        TableName: PROFILES_TABLE,
        Key: { user_id: 'profile-legacy' },
        ConditionExpression: 'attribute_exists(#preferences.#llm.#keys)',
        ExpressionAttributeNames: {
          '#preferences': 'preferences',
          '#llm': 'llm',
          '#keys': 'keys',
        },
      }),
    );
    const flatUpdate = updateInputs.find(
      (input) => input.UpdateExpression === 'REMOVE #preferences.#llm_keys',
    );
    expect(flatUpdate).toEqual(
      expect.objectContaining({
        TableName: PROFILES_TABLE,
        Key: { user_id: 'profile-legacy' },
        ConditionExpression: 'attribute_exists(#preferences.#llm_keys)',
        ExpressionAttributeNames: {
          '#preferences': 'preferences',
          '#llm_keys': 'llm_keys',
        },
      }),
    );
    const ttsUpdate = updateInputs.find((input) => input.UpdateExpression === 'REMOVE #api_key');
    expect(ttsUpdate).toEqual(
      expect.objectContaining({
        TableName: TTS_TABLE,
        Key: { user_id: 'tts-legacy' },
        ConditionExpression: 'attribute_exists(#api_key)',
        ExpressionAttributeNames: {
          '#api_key': 'api_key',
        },
      }),
    );

    expect(state.profiles[0].preferences).toEqual({
      llm: {
        defaultModel: 'gemini-test-model',
        thinking: { enabled: true },
      },
      theme: 'dark',
    });
    expect(state.profiles[0].preferences_version).toBe('version-must-not-change');
    expect(state.profiles[0].updated_at).toBe('timestamp-must-not-change');
    expect(state.profiles[1]).toEqual(profileRows[1]);
    expect(state.tts[0].api_key).toBeUndefined();
    expect(state.tts[0].encrypted_api_key).toEqual(ciphertext);
    expect(state.tts[0].provider).toBe('openai');
    expect(state.tts[0].model).toBe('gpt-4o-mini-tts');
    expect(state.tts[0].voice_id).toBe('voice-must-stay');
    expect(state.tts[0].created_at).toBe(111);
    expect(state.tts[0].updated_at).toBe(222);
    expect(state.tts[1]).toEqual(ttsRows[1]);

    const updateCountAfterFirstRun = updateInputs.length;
    const second = await cleanupLegacyApiKeys(
      { ...baseOptions, apply: true },
      { sender, logger: () => {} },
    );

    expect(second.profiles.rowsWithLegacyFields).toBe(0);
    expect(second.profiles.removed).toBe(0);
    expect(second.tts.rowsWithLegacyFields).toBe(0);
    expect(second.tts.removed).toBe(0);
    expect(updateInputs).toHaveLength(updateCountAfterFirstRun);
  });
});

describe('remove-legacy-api-keys failure output', () => {
  test('maps known SDK failure names to fixed categories', () => {
    const credentialsError = new Error('credentials failure details must not be printed');
    credentialsError.name = 'CredentialsProviderError';
    const networkError = new Error('network failure details must not be printed');
    networkError.name = 'NetworkingError';

    expect(formatCleanupFailure(credentialsError)).toBe('legacy cleanup failed: credentials');
    expect(formatFixtureFailure(credentialsError)).toBe(
      'legacy cleanup fixture failed: credentials',
    );
    expect(formatCleanupFailure(networkError)).toBe('legacy cleanup failed: network');
    expect(formatCleanupFailure({ name: 'AccountMismatchError' })).toBe(
      'legacy cleanup failed: account-mismatch',
    );
    expect(formatFixtureFailure(networkError)).toBe('legacy cleanup fixture failed: network');
    expect(formatCleanupFailure({ name: 'CredentialsProviderError' })).toBe(
      'legacy cleanup failed: credentials',
    );
  });

  test('uses a fixed fallback for service-controlled secret-shaped error names', () => {
    const secretShapedName = 'servicecontrolledsecret123';
    const error = new Error('secret failure details must not be printed');
    error.name = secretShapedName;

    expect(formatCleanupFailure(error)).toBe('legacy cleanup failed: unknown');
    expect(formatFixtureFailure(error)).toBe('legacy cleanup fixture failed: unknown');
    expect(formatCleanupFailure(error)).not.toContain(secretShapedName);
    expect(formatFixtureFailure(error)).not.toContain(secretShapedName);
  });

  test('uses a fixed fallback for inherited object property names', () => {
    for (const inheritedName of ['constructor', 'toString', 'hasOwnProperty']) {
      expect(formatCleanupFailure({ name: inheritedName })).toBe('legacy cleanup failed: unknown');
      expect(formatFixtureFailure({ name: inheritedName })).toBe(
        'legacy cleanup fixture failed: unknown',
      );
    }
  });
});

describe('remove-legacy-api-keys local fixture guards', () => {
  test('accepts only explicit loopback HTTP endpoints', () => {
    for (const endpoint of [
      'http://127.0.0.1:8000',
      'http://localhost:8000',
      'http://[::1]:8000',
    ]) {
      expect(() => assertLoopbackEndpoint(endpoint)).not.toThrow();
    }

    for (const endpoint of [
      'https://dynamodb.us-east-1.amazonaws.com',
      'http://example.com:8000',
      'http://127.0.0.1.evil.example:8000',
      'https://127.0.0.1:8000',
      'not-a-url',
    ]) {
      expect(() => assertLoopbackEndpoint(endpoint)).toThrow('loopback');
    }
  });

  test('builds unique fixture names and rejects deployed table names', () => {
    const names = buildFixtureTableNames();
    expect(names.profilesTable).not.toBe(names.ttsTable);
    expect(() => assertFixtureTableNames(names)).not.toThrow();

    expect(() =>
      assertFixtureTableNames({
        profilesTable: 'vela-profiles',
        ttsTable: names.ttsTable,
      }),
    ).toThrow('fixture');
    expect(() =>
      assertFixtureTableNames({
        profilesTable: names.profilesTable,
        ttsTable: 'vela-tts-settings',
      }),
    ).toThrow('fixture');
    expect(() =>
      assertFixtureTableNames({
        profilesTable: names.ttsTable,
        ttsTable: names.profilesTable,
      }),
    ).toThrow('fixture');
  });

  test('launches the cleanup child with Bun env-file loading disabled', () => {
    const names = buildFixtureTableNames();
    const childArguments = buildCleanupChildArguments(
      { region: 'us-east-1', endpoint: 'http://127.0.0.1:8000' },
      names,
      true,
    );

    expect(childArguments[0]).toBe('--no-env-file');
    expect(childArguments[1]).toBe('apps/vela-api/scripts/remove-legacy-api-keys.ts');
    expect(childArguments).toContain('--endpoint');
    expect(childArguments).toContain('http://127.0.0.1:8000');
    expect(childArguments).toContain('--apply');
  });
});
