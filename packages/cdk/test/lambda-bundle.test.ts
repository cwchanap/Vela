import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { API_LAMBDA_RUNTIME } from '../lib/api-stack';

/**
 * Real-Node smoke test for the actual deployed artifact: packages/cdk's
 * lambda:build output (dist/lambda/index.js) copied into an isolated temp
 * directory and invoked through its exported Lambda handler by a real `node`
 * child process. Bun's Node compatibility layer is never involved — the
 * child is the Node executable resolved from PATH (the .node-version pin in
 * CI), so module init, the auth verifier and the hono/aws-lambda adapter all
 * run under the same major as API_LAMBDA_RUNTIME. The env is an explicit
 * synthetic allowlist: production-like Lambda config plus a valid-format
 * Cognito pool ID, with no inherited AWS credentials, NODE_PATH or
 * NODE_OPTIONS. The malformed Bearer token fails JWT parsing inside
 * verifier.verify() before any JWKS fetch, so no network or providers are
 * touched.
 */

const DRIVER = `
const { handler } = require('./index.js');

const event = (httpMethod, path, headers) => ({
  httpMethod,
  path,
  headers: headers || { host: 'lambda.test' },
  body: null,
  isBase64Encoded: false,
  queryStringParameters: null,
  multiValueQueryStringParameters: null,
  stageVariables: null,
  requestContext: { domainName: 'lambda.test', stage: 'prod' },
});

const resultFor = (res) => ({ statusCode: res.statusCode, body: res.body });

(async () => {
  const out = { nodeVersion: process.versions.node, bunVersion: process.versions.bun ?? null };
  out.root = resultFor(await handler(event('GET', '/'), {}));
  out.noAuth = resultFor(await handler(event('GET', '/api/chat-history/threads'), {}));
  out.badJwt = resultFor(
    await handler(
      event('GET', '/api/chat-history/threads', {
        host: 'lambda.test',
        authorization: 'Bearer not-a-jwt',
      }),
      {},
    ),
  );
  console.log('RESULT:' + JSON.stringify(out));
})().catch((error) => {
  console.error('DRIVER_ERROR:' + (error && error.stack ? error.stack : String(error)));
  process.exit(1);
});
`.trimStart();

// Mirrors the production Lambda environment in api-stack.ts with synthetic
// values; the allowlist deliberately omits credentials, NODE_PATH and
// NODE_OPTIONS so nothing leaks in from the test runner's environment.
const CHILD_ENV: Record<string, string> = {
  AWS_REGION: 'us-east-1',
  AWS_EC2_METADATA_DISABLED: 'true',
  VITE_COGNITO_USER_POOL_ID: 'us-east-1_TestPool1',
  VITE_COGNITO_USER_POOL_CLIENT_ID: 'testwebclientid00000000000',
  COGNITO_CLIENT_ID: 'testwebclientid00000000000',
  COGNITO_MOBILE_CLIENT_ID: 'testmobileclientid00000000',
  DDB_REGION: 'us-east-1',
  DYNAMODB_TABLE_NAME: 'vela-chat-history',
  CHAT_THREADS_TABLE_NAME: 'vela-chat-threads',
  PROFILES_TABLE_NAME: 'vela-profiles',
  VOCABULARY_TABLE_NAME: 'vela-vocabulary',
  SENTENCES_TABLE_NAME: 'vela-sentences',
  GAME_SESSIONS_TABLE_NAME: 'vela-game-sessions',
  DAILY_PROGRESS_TABLE_NAME: 'vela-daily-progress',
  SAVED_SENTENCES_TABLE_NAME: 'vela-saved-sentences',
  TTS_SETTINGS_TABLE_NAME: 'vela-tts-settings',
  USER_VOCABULARY_PROGRESS_TABLE_NAME: 'vela-user-vocabulary-progress',
  LLM_CREDENTIALS_TABLE_NAME: 'vela-llm-credentials',
  CREDENTIALS_KMS_KEY_ARN:
    'arn:aws:kms:us-east-1:123456789012:key/00000000-0000-0000-0000-000000000000',
  TTS_AUDIO_BUCKET_NAME: 'vela-tts-audio-test',
  AURORA_DB_CLUSTER_ARN: 'arn:aws:dsql:us-east-1:123456789012:cluster/vela-test',
  AURORA_DB_ENDPOINT: 'cluster-test.dsql.us-east-1.on.aws',
  AURORA_DB_NAME: 'vela',
  CORS_ALLOWED_ORIGINS: 'https://vela.example.com',
};

// The copied asset must resolve modules exactly like the deployed Lambda:
// files inside the temp dir only, never the checkout's node_modules or a
// global path. os.tmpdir() honors TMPDIR, which can point inside the
// workspace, and Node walks every ancestor of the script for node_modules —
// either would let a require() inside the bundle silently resolve a repo
// dependency the deployment asset does not contain. Prove the selected temp
// dir is outside the checkout and has no ancestor node_modules, failing
// loudly when the platform cannot provide that isolation.
function assertIsolatedWorkDir(workDir: string): void {
  const repoRoot = realpathSync(join(import.meta.dir, '..', '..', '..'));
  const realWorkDir = realpathSync(workDir);
  const rel = relative(repoRoot, realWorkDir);
  // Compare whole leading components: '..' or '../x' means outside, but a
  // first component like '..tmp' is just a name and still inside.
  const outside = rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  if (rel === '' || !outside) {
    throw new Error(
      `Lambda bundle test temp dir ${realWorkDir} is inside the checkout ${repoRoot}; ` +
        'refusing to run with resolvable workspace node_modules',
    );
  }
  for (let dir = realWorkDir; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'node_modules'))) {
      throw new Error(
        `Lambda bundle test temp dir ancestor ${dir} contains node_modules; ` +
          'module resolution could mask a dependency missing from the deployment asset',
      );
    }
    if (dirname(dir) === dir) break;
  }
}

// Try each portable temp parent in turn and keep the first dir that proves
// isolation; throw with every rejection when none qualifies.
function createIsolatedWorkDir(): string {
  const failures: string[] = [];
  for (const parent of [...new Set([tmpdir(), homedir()])]) {
    let candidate: string;
    try {
      candidate = mkdtempSync(join(parent, 'vela-lambda-bundle-'));
    } catch (error) {
      failures.push(`${parent}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    try {
      assertIsolatedWorkDir(candidate);
      return candidate;
    } catch (error) {
      failures.push(`${candidate}: ${error instanceof Error ? error.message : String(error)}`);
      rmSync(candidate, { recursive: true, force: true });
    }
  }
  throw new Error(
    `no isolated temp dir available for the Lambda bundle test:\n${failures.join('\n')}`,
  );
}

// Version-manager shims need PATH/HOME to locate their real Node. Probe with
// the parent env, then run the reported binary under CHILD_ENV.
function resolveNodeExecutable(): string {
  // eslint-disable-next-line no-undef -- Bun global provided by the bun test runner
  const shimPath = Bun.which('node');
  if (!shimPath) {
    throw new Error('node executable not found on PATH; required for the Lambda bundle test');
  }

  const probe = spawnSync(shimPath, ['-p', 'process.execPath'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (probe.error || probe.status !== 0) {
    throw new Error(
      `node preflight failed (error=${probe.error ? String(probe.error) : 'none'} ` +
        `status=${probe.status} signal=${probe.signal}):\n${probe.stdout}\n${probe.stderr}`,
    );
  }

  const executable = probe.stdout.trim();
  if (!isAbsolute(executable)) {
    throw new Error(
      `node preflight did not print an absolute executable path: ${JSON.stringify(probe.stdout)}`,
    );
  }
  return executable;
}

describe('vela-api Lambda bundle', () => {
  test('dist/lambda/index.js boots and serves auth-gated routes under real Node', () => {
    const assetPath = join(import.meta.dir, '..', 'dist', 'lambda', 'index.js');
    expect(existsSync(assetPath)).toBe(true);

    const nodePath = resolveNodeExecutable();

    const workDir = createIsolatedWorkDir();
    try {
      // Pin the CommonJS boundary: without a local package.json an ancestor
      // package.json with "type": "module" could reinterpret index.js, and
      // Node 24 can require() ESM — masking the CJS artifact under test.
      writeFileSync(join(workDir, 'package.json'), '{"type":"commonjs"}\n');
      copyFileSync(assetPath, join(workDir, 'index.js'));
      const driverPath = join(workDir, 'driver.cjs');
      writeFileSync(driverPath, DRIVER);

      const run = spawnSync(nodePath, ['--no-global-search-paths', driverPath], {
        cwd: workDir,
        env: CHILD_ENV,
        encoding: 'utf8',
        timeout: 60_000,
      });
      if (run.error || run.status !== 0) {
        throw new Error(
          `node driver failed (error=${run.error ? String(run.error) : 'none'} ` +
            `status=${run.status} signal=${run.signal}):\n${run.stdout}\n${run.stderr}`,
        );
      }

      const combinedOutput = `${run.stdout}\n${run.stderr}`;
      expect(combinedOutput).toContain('Auth verifier initialized');
      expect(combinedOutput).not.toContain('Auth verifier not initialized');

      const line = run.stdout.split('\n').find((l) => l.startsWith('RESULT:'));
      expect(line).toBeTruthy();
      const result = JSON.parse(line!.slice('RESULT:'.length)) as {
        nodeVersion: string;
        bunVersion: string | null;
        root: { statusCode: number; body: string };
        noAuth: { statusCode: number; body: string };
        badJwt: { statusCode: number; body: string };
      };

      if (result.bunVersion !== null) {
        throw new Error(
          `Lambda bundle test requires real Node, but ${nodePath} ran Bun ${result.bunVersion}; ` +
            'install/activate the .node-version Node so the Bun node shim is not used',
        );
      }

      const runtimeMajorMatch = /^nodejs(\d+)\.x$/.exec(API_LAMBDA_RUNTIME.name);
      expect(runtimeMajorMatch).not.toBeNull();
      const runtimeMajor = runtimeMajorMatch?.[1];
      const nodeMajor = result.nodeVersion.split('.')[0];
      if (nodeMajor !== runtimeMajor) {
        throw new Error(
          `Lambda bundle test requires Node ${runtimeMajor}.x from .node-version, ` +
            `but ${nodePath} ran Node ${result.nodeVersion}`,
        );
      }

      expect(result.root.statusCode).toBe(200);
      expect(result.root.body).toBe('Vela API - Hello Hono!');

      expect(result.noAuth.statusCode).toBe(401);
      expect(JSON.parse(result.noAuth.body)).toEqual({
        error: 'Unauthorized: Missing or invalid Authorization header',
      });

      expect(result.badJwt.statusCode).toBe(401);
      expect(JSON.parse(result.badJwt.body)).toEqual({
        error: 'Unauthorized: Invalid or expired token',
      });
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 90_000);
});
