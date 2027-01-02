import { describe, test, expect, beforeAll, afterAll, mock } from 'bun:test';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  GetItemCommand,
} from '@aws-sdk/client-dynamodb';
import { randomUUID } from 'node:crypto';

// Opt-in real-API test against DynamoDB Local:
//   docker compose -f packages/cdk/docker-compose.yml up -d dynamodb
//   RUN_CREDENTIALS_LOCAL=1 DDB_ENDPOINT=http://127.0.0.1:8000 \
//   DDB_REGION=us-east-1 bun test --isolate test/fixtures/credentials.local.test.ts
//
// The endpoint must be an explicit loopback HTTP URL whose hostname is exactly
// 127.0.0.1 or localhost — the same hosts src/dynamodb.ts treats as local, so
// its own client also applies the dummy credentials. With RUN_CREDENTIALS_LOCAL
// unset this file registers nothing and has zero side effects.
if (process.env.RUN_CREDENTIALS_LOCAL === '1') {
  runLocalFixture();
}

function runLocalFixture() {
  const DDB_ENDPOINT = process.env.DDB_ENDPOINT;
  if (!DDB_ENDPOINT) {
    throw new Error('DDB_ENDPOINT is required when RUN_CREDENTIALS_LOCAL=1');
  }
  const url = new URL(DDB_ENDPOINT);
  const loopback = ['127.0.0.1', 'localhost'].includes(url.hostname.toLowerCase());
  if (url.protocol !== 'http:' || !loopback) {
    throw new Error(
      `fixture endpoint must be an explicit loopback HTTP URL with hostname 127.0.0.1 or localhost; got: ${DDB_ENDPOINT}`,
    );
  }
  const DDB_REGION = process.env.DDB_REGION ?? 'us-east-1';

  const LLM_TABLE_NAME = `vela-llm-credentials-local-${randomUUID()}`;
  const TTS_TABLE_NAME = `vela-tts-settings-local-${randomUUID()}`;
  const MASTER_KEY_HEX = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
  const LLM_SECRET = 'synthetic-local-llm-key-value';
  const TTS_SECRET = 'synthetic-local-tts-key-value';

  const sutEnvBefore = {
    LLM_CREDENTIALS_TABLE_NAME: process.env.LLM_CREDENTIALS_TABLE_NAME,
    TTS_SETTINGS_TABLE_NAME: process.env.TTS_SETTINGS_TABLE_NAME,
    DDB_ENDPOINT: process.env.DDB_ENDPOINT,
    DDB_REGION: process.env.DDB_REGION,
    CREDENTIALS_MASTER_KEY: process.env.CREDENTIALS_MASTER_KEY,
  };
  const originalEnv: Array<[string, string | undefined]> = [];
  const mutateEnv = (key: string, value: string | undefined) => {
    originalEnv.push([key, process.env[key]]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  mutateEnv('AWS_PROFILE', undefined);
  mutateEnv('AWS_DEFAULT_PROFILE', undefined);
  mutateEnv('AWS_SESSION_TOKEN', undefined);
  mutateEnv('AWS_EC2_METADATA_DISABLED', 'true');
  mutateEnv('AWS_ACCESS_KEY_ID', 'local');
  mutateEnv('AWS_SECRET_ACCESS_KEY', 'local');

  const rawClient = new DynamoDBClient({
    region: DDB_REGION,
    endpoint: DDB_ENDPOINT,
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });

  let currentUser = 'creds-local-user-a';

  mock.module('../../src/middleware/auth', () => ({
    requireAuth: async (c: any, next: any) => {
      c.set('userId', currentUser);
      c.set('userEmail', 'creds-local@example.com');
      await next();
    },
    AuthContext: {},
  }));

  let decryptApiKeyFn: typeof import('../../src/credentials').decryptApiKey;
  let credentialsRoute: typeof import('../../src/routes/credentials').credentials;
  let createTTSRoute: typeof import('../../src/routes/tts').default;
  let llmTableCreated = false;
  let ttsTableCreated = false;

  const request = async (path: string, method: string, body?: unknown) => {
    const { Hono } = await import('hono');
    const app = new Hono();
    app.route('/credentials', credentialsRoute);
    app.route('/tts', createTTSRoute({}));
    return app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };

  const rawLlmItem = async (userId: string, provider: string) =>
    (
      await rawClient.send(
        new GetItemCommand({
          TableName: LLM_TABLE_NAME,
          Key: { user_id: { S: userId }, provider: { S: provider } },
          ConsistentRead: true,
        }),
      )
    ).Item;

  const rawTtsItem = async (userId: string) =>
    (
      await rawClient.send(
        new GetItemCommand({
          TableName: TTS_TABLE_NAME,
          Key: { user_id: { S: userId } },
          ConsistentRead: true,
        }),
      )
    ).Item;

  describe('credentials local DynamoDB E2E', () => {
    beforeAll(async () => {
      mutateEnv('LLM_CREDENTIALS_TABLE_NAME', LLM_TABLE_NAME);
      mutateEnv('TTS_SETTINGS_TABLE_NAME', TTS_TABLE_NAME);
      mutateEnv('DDB_ENDPOINT', DDB_ENDPOINT);
      mutateEnv('DDB_REGION', DDB_REGION);
      mutateEnv('CREDENTIALS_MASTER_KEY', MASTER_KEY_HEX);

      await rawClient.send(
        new CreateTableCommand({
          TableName: LLM_TABLE_NAME,
          AttributeDefinitions: [
            { AttributeName: 'user_id', AttributeType: 'S' },
            { AttributeName: 'provider', AttributeType: 'S' },
          ],
          KeySchema: [
            { AttributeName: 'user_id', KeyType: 'HASH' },
            { AttributeName: 'provider', KeyType: 'RANGE' },
          ],
          BillingMode: 'PAY_PER_REQUEST',
        }),
      );
      llmTableCreated = true;

      await rawClient.send(
        new CreateTableCommand({
          TableName: TTS_TABLE_NAME,
          AttributeDefinitions: [{ AttributeName: 'user_id', AttributeType: 'S' }],
          KeySchema: [{ AttributeName: 'user_id', KeyType: 'HASH' }],
          BillingMode: 'PAY_PER_REQUEST',
        }),
      );
      ttsTableCreated = true;

      expect(process.env.AWS_PROFILE).toBeUndefined();
      expect(process.env.AWS_DEFAULT_PROFILE).toBeUndefined();

      ({ decryptApiKey: decryptApiKeyFn } = await import('../../src/credentials'));
      ({ credentials: credentialsRoute } = await import('../../src/routes/credentials'));
      ({ default: createTTSRoute } = await import('../../src/routes/tts'));
    });

    afterAll(async () => {
      try {
        const deletions: Promise<unknown>[] = [];
        if (llmTableCreated) {
          deletions.push(rawClient.send(new DeleteTableCommand({ TableName: LLM_TABLE_NAME })));
        }
        if (ttsTableCreated) {
          deletions.push(rawClient.send(new DeleteTableCommand({ TableName: TTS_TABLE_NAME })));
        }
        const results = await Promise.allSettled(deletions);
        const failures = results.filter(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        );
        if (failures.length > 0) {
          throw new AggregateError(
            failures.map((failure) => failure.reason),
            'Failed to delete one or more disposable local DynamoDB tables',
          );
        }
      } finally {
        rawClient.destroy();
        for (const [key, value] of [...originalEnv].reverse()) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      expect(process.env.LLM_CREDENTIALS_TABLE_NAME).toBe(sutEnvBefore.LLM_CREDENTIALS_TABLE_NAME);
      expect(process.env.TTS_SETTINGS_TABLE_NAME).toBe(sutEnvBefore.TTS_SETTINGS_TABLE_NAME);
      expect(process.env.DDB_ENDPOINT).toBe(sutEnvBefore.DDB_ENDPOINT);
      expect(process.env.DDB_REGION).toBe(sutEnvBefore.DDB_REGION);
      expect(process.env.CREDENTIALS_MASTER_KEY).toBe(sutEnvBefore.CREDENTIALS_MASTER_KEY);
    });

    test('saves encrypted binary LLM and TTS keys without plaintext and decrypts both', async () => {
      currentUser = 'creds-local-user-a';

      const llmRes = await request('/credentials/llm/openai', 'PUT', {
        apiKey: LLM_SECRET,
        expectedGeneration: null,
      });
      expect(llmRes.status).toBe(200);

      const ttsRes = await request('/tts/settings', 'POST', {
        provider: 'openai',
        apiKey: TTS_SECRET,
        expectedGeneration: null,
      });
      expect(ttsRes.status).toBe(200);

      const llmRow = await rawLlmItem('creds-local-user-a', 'openai');
      const ttsRow = await rawTtsItem('creds-local-user-a');

      const llmBinary = llmRow?.encrypted_api_key?.B;
      const ttsBinary = ttsRow?.encrypted_api_key?.B;
      expect(llmBinary).toBeInstanceOf(Uint8Array);
      expect(ttsBinary).toBeInstanceOf(Uint8Array);
      expect(llmBinary!.byteLength).toBeGreaterThanOrEqual(29);
      expect(ttsBinary!.byteLength).toBeGreaterThanOrEqual(29);
      expect(
        Buffer.from(llmBinary!.buffer, llmBinary!.byteOffset, llmBinary!.byteLength).includes(
          LLM_SECRET,
        ),
      ).toBe(false);
      expect(
        Buffer.from(ttsBinary!.buffer, ttsBinary!.byteOffset, ttsBinary!.byteLength).includes(
          TTS_SECRET,
        ),
      ).toBe(false);
      expect(llmRow).not.toHaveProperty('api_key');
      expect(ttsRow).not.toHaveProperty('api_key');

      expect(
        await decryptApiKeyFn(
          { userId: 'creds-local-user-a', purpose: 'llm', provider: 'openai' },
          llmBinary!,
        ),
      ).toBe(LLM_SECRET);
      expect(
        await decryptApiKeyFn(
          { userId: 'creds-local-user-a', purpose: 'tts', provider: 'openai' },
          ttsBinary!,
        ),
      ).toBe(TTS_SECRET);
    });

    test('missing master key returns 503 and stores nothing for LLM or TTS saves', async () => {
      const errorSpy = console.error;
      console.error = () => {};
      delete process.env.CREDENTIALS_MASTER_KEY;
      try {
        currentUser = 'creds-local-user-b';

        const llmRes = await request('/credentials/llm/google', 'PUT', {
          apiKey: 'should-not-store-llm',
          expectedGeneration: null,
        });
        expect(llmRes.status).toBe(503);
        expect(await llmRes.json()).toMatchObject({ mutationOutcome: 'not_started' });

        const ttsRes = await request('/tts/settings', 'POST', {
          provider: 'openai',
          apiKey: 'should-not-store-tts',
          expectedGeneration: null,
        });
        expect(ttsRes.status).toBe(503);
        expect(await ttsRes.json()).toMatchObject({ mutationOutcome: 'not_started' });

        expect(await rawLlmItem('creds-local-user-b', 'google')).toBeUndefined();
        expect(await rawTtsItem('creds-local-user-b')).toBeUndefined();
      } finally {
        process.env.CREDENTIALS_MASTER_KEY = MASTER_KEY_HEX;
        console.error = errorSpy;
      }
    });
  });
}
