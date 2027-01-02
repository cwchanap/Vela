import { readFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import { parseEnv } from 'node:util';

function readEnvFile(path: string): Record<string, string> {
  const parsed = parseEnv(readFileSync(path, 'utf-8'));
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

// Imported first in src/index.ts so development .env values exist before
// src/dynamodb.ts captures DDB_ENDPOINT and table names at module load time.
if (process.env.NODE_ENV === 'development') {
  try {
    const apiEnvPath = resolve(process.cwd(), 'apps/vela-api/.env');
    const rootEnvPath = resolve(process.cwd(), '.env');
    const usingApiEnv = existsSync(apiEnvPath);
    const envPath = usingApiEnv ? apiEnvPath : rootEnvPath;
    const fileEnv = readEnvFile(envPath);
    // Bun auto-loads <cwd>/.env before JS executes. When running from the repo
    // root with apps/vela-api/.env present, allow app-specific values to
    // override keys that still match the root .env default so a local master
    // key is not paired with a root-file table name or endpoint. Explicit shell
    // overrides that differ from the root file (or are absent from it) are
    // preserved; a shell value identical to the root .env value cannot be
    // distinguished from auto-loading after Bun has merged it.
    const rootEnv =
      usingApiEnv && apiEnvPath !== rootEnvPath && existsSync(rootEnvPath)
        ? readEnvFile(rootEnvPath)
        : {};

    for (const [key, value] of Object.entries(fileEnv)) {
      const fromRootDefault = Object.hasOwn(rootEnv, key) && process.env[key] === rootEnv[key];
      if (!Object.hasOwn(process.env, key) || fromRootDefault) {
        process.env[key] = value;
      }
    }
    console.log(`✅ Loaded .env file from: ${envPath}`);
  } catch (error) {
    console.log(
      '⚠️ Could not load .env file:',
      error instanceof Error ? error.message : String(error),
    );
  }
}
