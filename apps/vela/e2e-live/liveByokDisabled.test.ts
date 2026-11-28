import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../../..');
const app = resolve(__dirname, '..');
const reason = 'live BYOK disabled: ownership of shared state cannot be proven';

const completeSyntheticEnv = {
  E2E_BYOK_LIVE: '1',
  TEST_EMAIL: 'e2e-test@example.invalid',
  E2E_BYOK_DISPOSABLE_ACCOUNT: 'e2e-test@example.invalid',
  TEST_PASSWORD: 'synthetic-password',
  VITE_COGNITO_USER_POOL_ID: 'synthetic-pool',
  VITE_COGNITO_TEST_CLIENT_ID: 'synthetic-client',
  VITE_AWS_REGION: 'us-east-1',
  E2E_LLM_OPENAI_KEY: 'synthetic-llm-key',
  E2E_TTS_OPENAI_KEY: 'synthetic-tts-key',
  AWS_REGION: 'us-east-1',
  LLM_CREDENTIALS_TABLE_NAME: 'synthetic-credentials',
  CREDENTIALS_KMS_KEY_ARN: 'arn:aws:kms:us-east-1:123456789012:key/synthetic',
  PROFILES_TABLE_NAME: 'synthetic-profiles',
  TTS_SETTINGS_TABLE_NAME: 'synthetic-tts',
  TTS_AUDIO_BUCKET_NAME: 'synthetic-audio',
  DYNAMODB_TABLE_NAME: 'synthetic-messages',
  MY_DICTIONARIES_TABLE_NAME: 'synthetic-dictionaries',
  CHAT_THREADS_TABLE_NAME: 'synthetic-threads',
  E2E_BYOK_EXPECTED_ACCOUNT: '123456789012',
  E2E_BYOK_EXPECTED_SUB: '123e4567-e89b-12d3-a456-426614174000',
};

function loadEntry(path: string, env: Record<string, string>) {
  return spawnSync('bun', ['--no-env-file', '--eval', `await import(${JSON.stringify(path)})`], {
    cwd: root,
    env: { PATH: process.env.PATH ?? '', HOME: '/nonexistent', ...env },
    encoding: 'utf8',
    timeout: 15000,
  });
}

describe('live BYOK permanent startup refusal', () => {
  const entries = [
    ['package gate', join(app, 'e2e-live/preflight-gate.ts')],
    ['direct Playwright config', join(app, 'playwright.byok.config.ts')],
    ['direct spec import', join(app, 'e2e-live/byok-live.spec.ts')],
  ] as const;

  for (const [name, path] of entries) {
    it.each([
      ['without configuration', {}],
      ['with a complete attested environment', completeSyntheticEnv],
      [
        'with endpoint overrides',
        {
          ...completeSyntheticEnv,
          AWS_ENDPOINT_URL_COGNITO_IDENTITY_PROVIDER: 'http://example.invalid',
          AWS_CONFIG_FILE: '/nonexistent/custom-config',
        },
      ],
    ])(`${name} refuses %s without launching a suite`, (_label, env) => {
      const result = loadEntry(path, env);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(reason);
      expect(result.stdout + result.stderr).not.toContain('synthetic-llm-key');
      expect(result.stdout + result.stderr).not.toContain('synthetic-tts-key');
    });

    it(`${name} contains no other executable code`, () => {
      const guardImport =
        name === 'direct Playwright config' ? './e2e-live/liveByokDisabled' : './liveByokDisabled';
      expect(readFileSync(path, 'utf8')).toBe(
        `import { refuseLiveByok } from '${guardImport}';\n\nrefuseLiveByok();\n`,
      );
    });
  }

  it('the shared refusal cannot perform any other action', () => {
    expect(readFileSync(join(app, 'e2e-live/liveByokDisabled.ts'), 'utf8')).toBe(
      'export function refuseLiveByok(): never {\n' +
        '  // Attestation and post-write ciphertext cannot prove exclusive ownership.\n' +
        '  throw new Error(\n' +
        "    'live BYOK disabled: ownership of shared state cannot be proven; refusing the live suite',\n" +
        '  );\n' +
        '}\n',
    );
  });

  it('Playwright config loading itself refuses before any server setup', () => {
    const configPath = join(app, 'playwright.byok.config.ts');
    const script = `
      require('playwright/lib/common').configLoader.loadConfigFromFile(${JSON.stringify(configPath)})
        .catch((error) => { console.error(error.message); process.exitCode = 1; });
    `;
    const result = spawnSync(process.execPath, ['-e', script], {
      cwd: root,
      env: { PATH: process.env.PATH ?? '', HOME: '/nonexistent', ...completeSyntheticEnv },
      encoding: 'utf8',
      timeout: 15000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(reason);
    expect(result.stdout + result.stderr).not.toContain('synthetic-llm-key');
    expect(result.stdout + result.stderr).not.toContain('synthetic-tts-key');
  });

  it('keeps the package script gated before Playwright', () => {
    const pkg = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['test:e2e:byok']).toBe(
      'bun e2e-live/preflight-gate.ts && playwright test --config playwright.byok.config.ts',
    );
  });
});
