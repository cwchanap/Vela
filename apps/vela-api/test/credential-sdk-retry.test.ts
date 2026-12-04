import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

test('credential updates make a single real SDK wire attempt', () => {
  // SDK module mocks in other Bun tests are process-wide.
  const packageRoot = join(import.meta.dir, '..');
  const result = spawnSync(
    process.execPath,
    ['--no-env-file', 'test', join(import.meta.dir, 'credential-sdk-retry.scenario.ts')],
    {
      cwd: packageRoot,
      encoding: 'utf8',
      timeout: 30000,
      env: {
        ...process.env,
        AWS_ACCESS_KEY_ID: 'synthetic',
        AWS_SECRET_ACCESS_KEY: 'synthetic',
        AWS_EC2_METADATA_DISABLED: 'true',
        AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
        AWS_CONFIG_FILE: '/dev/null',
        DDB_ENDPOINT: 'http://127.0.0.1:1',
        DDB_REGION: 'us-east-1',
        LLM_CREDENTIALS_TABLE_NAME: 'vela-llm-credentials',
        TTS_SETTINGS_TABLE_NAME: 'vela-tts-settings',
      },
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.stderr).toMatch(/^\s*28 pass$/m);
  expect(result.stderr).toMatch(/^\s*0 fail$/m);
  expect(result.status).toBe(0);
}, 35000);
