import { defineConfig, devices } from '@playwright/test';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildE2EWebServerEnv } from './playwright.config';

/**
 * Opt-in live BYOK integration config. This suite drives the real local web
 * and API servers against real AWS resources and real provider keys. It is
 * never part of the ordinary or mocked suites and must only be invoked
 * through `bun run test:e2e:byok` with the full environment documented in
 * e2e/fixtures/byokPreflight.ts.
 *
 * Safety posture: one Chromium worker, no retries, and no automatic capture
 * of traces, videos, screenshots, or HARs — key material must never be
 * written to artifacts by the runner. Explicit curated screenshots taken by
 * the spec itself only ever contain synthetic or empty secret fields.
 */

const runId = `${Date.now().toString(36)}-${process.pid}`;
const configDir = fileURLToPath(new URL('.', import.meta.url));
const artifactsRoot = join(configDir, '..', '..', '.artifacts');
if (!existsSync(artifactsRoot)) {
  mkdirSync(artifactsRoot, { recursive: true });
}
const runDir = join(artifactsRoot, `pw-byok-${runId}`);

export default defineConfig({
  testDir: './e2e',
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
        ...buildE2EWebServerEnv(),
        VITE_DEV_MODE: 'false',
      },
      reuseExistingServer: false,
      timeout: 120 * 1000,
    },
    {
      // Same local Hono startup as the ordinary config: NODE_ENV must be set
      // before the module import so the development env loader runs.
      command:
        "bun --eval \"process.env.NODE_ENV = 'development'; await import('./src/index.ts'); await new Promise(() => {})\"",
      cwd: '../vela-api',
      url: 'http://localhost:9005',
      reuseExistingServer: false,
      timeout: 60 * 1000,
    },
  ],
});
