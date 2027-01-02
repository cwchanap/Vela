import { readFileSync, existsSync } from 'fs';
import { resolve } from 'path';

// Imported first in src/index.ts so development .env values exist before
// src/dynamodb.ts captures DDB_ENDPOINT and table names at module load time.
if (process.env.NODE_ENV === 'development') {
  try {
    const apiEnvPath = resolve(process.cwd(), 'apps/vela-api/.env');
    const rootEnvPath = resolve(process.cwd(), '.env');
    const envPath = existsSync(apiEnvPath) ? apiEnvPath : rootEnvPath;
    const envContent = readFileSync(envPath, 'utf-8');
    const envLines = envContent.split('\n');

    for (const line of envLines) {
      const [key, ...valueParts] = line.split('=');
      if (key && valueParts.length > 0) {
        const trimmedKey = key.trim();
        if (!trimmedKey || trimmedKey.startsWith('#')) continue;
        // Preserve values already set in the environment (e.g. by Playwright's
        // webServer env) so that test overrides are not clobbered by .env.
        if (!(trimmedKey in process.env)) {
          process.env[trimmedKey] = valueParts.join('=').trim();
        }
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
