import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

test('runs BYOK composition and cleanup identity mocks in an isolated test process', () => {
  // Bun module mocks persist across files, so these route mocks need their own runner.
  const result = spawnSync(
    process.execPath,
    ['--no-env-file', 'test', join(import.meta.dir, 'byok-purpose-isolation.scenario.ts')],
    { cwd: join(import.meta.dir, '..', '..'), encoding: 'utf8', timeout: 30000 },
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.stderr).toMatch(/^\s*3 pass$/m);
  expect(result.stderr).toMatch(/^\s*0 fail$/m);
}, 35000);
