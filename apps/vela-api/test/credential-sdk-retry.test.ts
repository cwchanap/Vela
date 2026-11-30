import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';

test('credential updates make a single real SDK wire attempt', () => {
  // SDK module mocks in other Bun tests are process-wide.
  const result = spawnSync(
    process.execPath,
    ['--no-env-file', 'test', './test/credential-sdk-retry.scenario.ts'],
    {
      cwd: process.cwd(),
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
      },
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.stderr).toContain('pass');
  expect(result.status).toBe(0);
});
