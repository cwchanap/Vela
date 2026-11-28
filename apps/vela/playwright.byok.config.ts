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

// Env merged over process.env for every child process: keys blanked, SDK
// routing pins blanked so Hono cannot prefer DDB_REGION/DDB_ENDPOINT over the
// preflight-verified AWS_REGION resources.
const childSafeEnv: Record<string, string> = {
  ...(stripKeysFromEnv({}) as Record<string, string>),
  DDB_ENDPOINT: '',
  DDB_REGION: '',
};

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
