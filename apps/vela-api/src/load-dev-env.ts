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
    const envPath = existsSync(apiEnvPath) ? apiEnvPath : rootEnvPath;
    const fileEnv = readEnvFile(envPath);

    // Root bunfig.toml sets env = false so Bun does not auto-load root .env,
    // .env.development, or .env.local before this module runs. Preserve any key
    // already present in process.env (explicit shell or test overrides).
    for (const [key, value] of Object.entries(fileEnv)) {
      if (!Object.hasOwn(process.env, key)) {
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
