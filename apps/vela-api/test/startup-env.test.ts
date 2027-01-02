import { describe, test, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const apiSrcDir = resolve(import.meta.dir, '..', 'src');
const indexEntry = join(apiSrcDir, 'index.ts');
const dynamodbEntry = join(apiSrcDir, 'dynamodb.ts');
const credentialsEntry = join(apiSrcDir, 'credentials.ts');
const libDynamodbEntry = require.resolve('@aws-sdk/lib-dynamodb');

const MASTER_KEY_HEX = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const LLM_TABLE = 'local-root-startup-llm-creds';
const TTS_TABLE = 'local-root-startup-tts-settings';
const LOOPBACK_ENDPOINT = 'http://127.0.0.1:18999';

const DRIVER = `
import { DynamoDBDocumentClient } from ${JSON.stringify(libDynamodbEntry)};

const seen = [];
const originalSend = DynamoDBDocumentClient.prototype.send;
DynamoDBDocumentClient.prototype.send = async function (command) {
  const endpointProvider = this.config.endpoint;
  const endpoint = endpointProvider ? await endpointProvider() : null;
  seen.push({
    command: command?.constructor?.name ?? 'unknown',
    tableName: command?.input?.TableName ?? null,
    endpoint: endpoint ? \`\${endpoint.protocol}//\${endpoint.hostname}\${endpoint.port ? ':' + endpoint.port : ''}\` : 'aws-default',
  });
  return {};
};

let exitCode = 0;
try {
  await import(${JSON.stringify(indexEntry)});
  const { llmCredentials, ttsSettings } = await import(${JSON.stringify(dynamodbEntry)});
  const { encryptApiKey } = await import(${JSON.stringify(credentialsEntry)});

  const llmCipher = await encryptApiKey(
    { userId: 'user-a', purpose: 'llm', provider: 'openai' },
    'synthetic-llm-key',
  );
  const ttsCipher = await encryptApiKey(
    { userId: 'user-a', purpose: 'tts', provider: 'openai' },
    'synthetic-tts-key',
  );

  await llmCredentials.put({
    user_id: 'user-a',
    provider: 'openai',
    encrypted_api_key: llmCipher,
    expectedGeneration: null,
  });
  await ttsSettings.put({
    user_id: 'user-a',
    provider: 'openai',
    encrypted_api_key: ttsCipher,
    voice_id: null,
    model: null,
    expectedGeneration: null,
  });

  console.log('CAPTURED:' + JSON.stringify({
    seen,
    masterKeyLoaded: Boolean(process.env.CREDENTIALS_MASTER_KEY),
  }));
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  DynamoDBDocumentClient.prototype.send = originalSend;
  process.exit(exitCode);
}
`.trimStart();

describe('API root startup env loading', () => {
  test('loads apps/vela-api/.env before dynamodb.ts captures endpoint and table names', () => {
    const fakeRoot = mkdtempSync(join(tmpdir(), 'vela-api-root-env-'));
    const appDir = join(fakeRoot, 'apps', 'vela-api');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, '.env'),
      [
        `DDB_ENDPOINT=${LOOPBACK_ENDPOINT}`,
        'DDB_REGION=us-east-1',
        `LLM_CREDENTIALS_TABLE_NAME=${LLM_TABLE}`,
        `TTS_SETTINGS_TABLE_NAME=${TTS_TABLE}`,
        `CREDENTIALS_MASTER_KEY=${MASTER_KEY_HEX}`,
      ].join('\n') + '\n',
    );
    const driverPath = join(fakeRoot, 'driver.ts');
    writeFileSync(driverPath, DRIVER);

    try {
      const result = spawnSync(process.execPath, ['--no-env-file', driverPath], {
        cwd: fakeRoot,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: '/nonexistent',
          NODE_ENV: 'development',
          PORT: '19095',
          AWS_ACCESS_KEY_ID: 'local',
          AWS_SECRET_ACCESS_KEY: 'local',
          AWS_EC2_METADATA_DISABLED: 'true',
          AWS_MAX_ATTEMPTS: '1',
        },
        encoding: 'utf8',
        timeout: 15000,
      });

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      const line = result.stdout.split('\n').find((entry) => entry.startsWith('CAPTURED:'));
      expect(line).toBeTruthy();

      const captured = JSON.parse(line!.slice('CAPTURED:'.length)) as {
        seen: Array<{ command: string; tableName: string | null; endpoint: string }>;
        masterKeyLoaded: boolean;
      };

      expect(captured.masterKeyLoaded).toBe(true);
      expect(captured.seen).toEqual([
        { command: 'UpdateCommand', tableName: LLM_TABLE, endpoint: LOOPBACK_ENDPOINT },
        { command: 'UpdateCommand', tableName: TTS_TABLE, endpoint: LOOPBACK_ENDPOINT },
      ]);
    } finally {
      rmSync(fakeRoot, { recursive: true, force: true });
    }
  });

  test('prefers apps/vela-api/.env over auto-loaded root .env while preserving shell overrides', () => {
    const fakeRoot = mkdtempSync(join(tmpdir(), 'vela-api-two-env-'));
    const appDir = join(fakeRoot, 'apps', 'vela-api');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(fakeRoot, '.env'),
      [
        'LLM_CREDENTIALS_TABLE_NAME="vela-llm-credentials"',
        'BOTH_SHELL_OVERRIDE=root-default',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(appDir, '.env'),
      [
        `CREDENTIALS_MASTER_KEY=${MASTER_KEY_HEX}`,
        'LLM_CREDENTIALS_TABLE_NAME=local-llm-test',
        'TTS_SETTINGS_TABLE_NAME=local-tts-test',
        'BOTH_SHELL_OVERRIDE=app-override',
        'APP_SHELL_OVERRIDE=app-override',
      ].join('\n') + '\n',
    );
    const driverPath = join(fakeRoot, 'driver.ts');
    writeFileSync(
      driverPath,
      DRIVER.replace(
        'masterKeyLoaded: Boolean(process.env.CREDENTIALS_MASTER_KEY),',
        [
          'masterKeyLoaded: Boolean(process.env.CREDENTIALS_MASTER_KEY),',
          'bothShellOverride: process.env.BOTH_SHELL_OVERRIDE ?? null,',
          'appShellOverride: process.env.APP_SHELL_OVERRIDE ?? null,',
        ].join('\n    '),
      ),
    );

    try {
      // Normal Bun startup (no --no-env-file): Bun auto-loads <cwd>/.env before JS runs.
      const result = spawnSync(process.execPath, [driverPath], {
        cwd: fakeRoot,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: '/nonexistent',
          NODE_ENV: 'development',
          PORT: '19096',
          BOTH_SHELL_OVERRIDE: 'explicit-shell-value',
          APP_SHELL_OVERRIDE: 'explicit-shell-value',
          AWS_ACCESS_KEY_ID: 'local',
          AWS_SECRET_ACCESS_KEY: 'local',
          AWS_EC2_METADATA_DISABLED: 'true',
          AWS_MAX_ATTEMPTS: '1',
        },
        encoding: 'utf8',
        timeout: 15000,
      });

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      const line = result.stdout.split('\n').find((entry) => entry.startsWith('CAPTURED:'));
      expect(line).toBeTruthy();

      const captured = JSON.parse(line!.slice('CAPTURED:'.length)) as {
        seen: Array<{ command: string; tableName: string | null; endpoint: string }>;
        masterKeyLoaded: boolean;
        bothShellOverride: string | null;
        appShellOverride: string | null;
      };

      expect(captured.masterKeyLoaded).toBe(true);
      expect(captured.bothShellOverride).toBe('explicit-shell-value');
      expect(captured.appShellOverride).toBe('explicit-shell-value');
      expect(captured.seen).toEqual([
        { command: 'UpdateCommand', tableName: 'local-llm-test', endpoint: 'aws-default' },
        { command: 'UpdateCommand', tableName: 'local-tts-test', endpoint: 'aws-default' },
      ]);
    } finally {
      rmSync(fakeRoot, { recursive: true, force: true });
    }
  });
});
