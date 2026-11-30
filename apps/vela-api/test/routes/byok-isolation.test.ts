import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';

test('runs BYOK composition and cleanup identity mocks in an isolated test process', () => {
  // Bun module mocks persist across files, so these route mocks need their own runner.
  const result = spawnSync(
    process.execPath,
    ['--no-env-file', 'test', './test/routes/byok-purpose-isolation.scenario.ts'],
    { cwd: process.cwd(), encoding: 'utf8', timeout: 30000 },
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.stderr).toContain('3 pass');
});
