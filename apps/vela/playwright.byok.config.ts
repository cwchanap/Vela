import { defineConfig, devices } from '@playwright/test';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildE2EWebServerEnv } from './playwright.config';
import { stripKeysFromEnv } from './e2e-live/byokSafety';

/**
 * Opt-in live BYOK integration config. This suite drives the real local web
 * and API servers against real AWS resources and real provider keys. It is
 * never part of the ordinary or mocked suites: the spec lives in e2e-live/,
 * outside every shared testDir, and additionally requires the E2E_BYOK_LIVE
 * gate before any setup or write. It must only be invoked through
 * `bun run test:e2e:byok` with the full environment documented in
 * e2e-live/byokPreflight.ts.
 *
 * Safety posture: one Chromium worker, no retries, and no automatic capture
 * of traces, videos, screenshots, or HARs — key material must never be
 * written to artifacts by the runner. Explicit curated screenshots taken by
 * the spec itself are gated on a rendered-surface scan first.
 *
 * Key material is runner-only: both server child processes and the browser
 * are launched with the key variables blanked so an inherited environment
 * can never carry them. The web servers also get DDB_ENDPOINT/DDB_REGION
 * blanked and VITE_API_URL pinned so a clean preflight read cannot precede
 * a write somewhere else.
 */

const runId = `${Date.now().toString(36)}-${process.pid}`;
const configDir = fileURLToPath(new URL('.', import.meta.url));
const artifactsRoot = join(configDir, '..', '..', '.artifacts');
if (!existsSync(artifactsRoot)) {
  mkdirSync(artifactsRoot, { recursive: true });
}
const runDir = join(artifactsRoot, `pw-byok-${runId}`);

// GATE BEFORE SERVER STARTUP: the config module loads in the runner before
// Playwright launches either web server. The explicit live gate and the full
// required environment are validated here so a missing gate or variable
// prevents server startup entirely — the spec-level preflight then re-checks
// everything with live AWS reads.
if (process.env.E2E_BYOK_LIVE !== '1') {
  throw new Error('live BYOK suite requires E2E_BYOK_LIVE=1 — refusing to start any server');
}
const GATE_REQUIRED_ENV = [
  'TEST_EMAIL',
  'TEST_PASSWORD',
  'VITE_COGNITO_USER_POOL_ID',
  'VITE_COGNITO_TEST_CLIENT_ID',
  'VITE_AWS_REGION',
  'E2E_LLM_OPENAI_KEY',
  'E2E_TTS_OPENAI_KEY',
  'AWS_REGION',
  'LLM_CREDENTIALS_TABLE_NAME',
  'CREDENTIALS_KMS_KEY_ARN',
  'PROFILES_TABLE_NAME',
  'TTS_SETTINGS_TABLE_NAME',
  'TTS_AUDIO_BUCKET_NAME',
  'DYNAMODB_TABLE_NAME',
  'MY_DICTIONARIES_TABLE_NAME',
  'CHAT_THREADS_TABLE_NAME',
  'E2E_BYOK_EXPECTED_ACCOUNT',
  'E2E_BYOK_EXPECTED_SUB',
];
const gateMissing = GATE_REQUIRED_ENV.filter((name) => !process.env[name]?.trim());
if (gateMissing.length > 0) {
  throw new Error(
    `live BYOK suite missing required env vars: ${gateMissing.join(', ')} — refusing to start any server`,
  );
}

// Never write failure DOM snapshots: even with screenshots/tracing off,
// Playwright writes an error-context.md aria snapshot of the page on any
// failure, bypassing the spec's surface scan. Set in the runner before
// workers fork so every worker inherits it.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';

// Env merged over process.env for every child process: keys blanked, SDK
// routing pins blanked so Hono cannot prefer DDB_REGION/DDB_ENDPOINT over the
// preflight-verified AWS_REGION resources, AWS endpoint-override variables
// blanked so neither child can reroute service calls independently, and
// AWS_REGION pinned to the runner value.
const childSafeEnv: Record<string, string> = {
  ...(stripKeysFromEnv({}) as Record<string, string>),
  DDB_ENDPOINT: '',
  DDB_REGION: '',
  AWS_REGION: process.env.AWS_REGION ?? '',
};
// Blank EVERY AWS endpoint-override variable by prefix — a partial denylist
// misses service-specific overrides (including Cognito).
for (const key of Object.keys(process.env)) {
  if (/^AWS_ENDPOINT_URL/.test(key)) {
    childSafeEnv[key] = '';
  }
}

export default defineConfig({
  testDir: './e2e-live',
  testMatch: ['byok-live.spec.ts'],
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  outputDir: join(runDir, 'results'),
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:9000',
    // No trace, video, HAR, or automatic screenshots: artifacts must never be
    // able to capture credential-bearing traffic.
    trace: 'off',
    video: 'off',
    screenshot: 'off',
    serviceWorkers: 'block',
    launchOptions: {
      env: childSafeEnv,
    },
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  // Never reuse unrelated running servers: the live suite must know exactly
  // which processes — and which environment — it is talking to.
  webServer: [
    {
      command: 'bun run dev',
      url: 'http://localhost:9000',
      env: {
        ...childSafeEnv,
        ...buildE2EWebServerEnv(),
        VITE_DEV_MODE: 'false',
        // Pin the SPA API origin: without this, VITE_API_URL from the
        // operator shell could silently redirect browser traffic elsewhere.
        VITE_API_URL: '/api/',
      },
      reuseExistingServer: false,
      timeout: 120 * 1000,
    },
    {
      // Same local Hono startup as the ordinary config: NODE_ENV must be set
      // before the module import so the development env loader runs. The
      // Cognito test-client override applies to BOTH servers — Hono verifies
      // the client ID from its own environment.
      command:
        "bun --eval \"process.env.NODE_ENV = 'development'; await import('./src/index.ts'); await new Promise(() => {})\"",
      cwd: '../vela-api',
      url: 'http://localhost:9005',
      env: {
        ...childSafeEnv,
        ...buildE2EWebServerEnv(),
      },
      reuseExistingServer: false,
      timeout: 60 * 1000,
    },
  ],
});
