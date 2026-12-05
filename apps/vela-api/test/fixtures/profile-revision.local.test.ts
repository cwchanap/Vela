import { describe, test, expect, beforeAll, afterAll, mock } from 'bun:test';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, NumberValue } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'node:crypto';

// Opt-in real-API test against DynamoDB Local:
//   docker compose -f packages/cdk/docker-compose.yml up -d dynamodb
//   RUN_PROFILE_REVISION_LOCAL=1 DDB_ENDPOINT=http://127.0.0.1:8000 \
//   DDB_REGION=us-east-1 bun test --isolate test/fixtures/profile-revision.local.test.ts
//
// The endpoint must be an explicit loopback HTTP URL whose hostname is exactly
// 127.0.0.1 or localhost — the same hosts src/dynamodb.ts treats as local, so
// its own client also applies the dummy credentials. Anything else (including
// http://[::1]:8001) is rejected before any AWS call is possible. With
// RUN_PROFILE_REVISION_LOCAL unset this file registers nothing and has zero
// side effects: no validation, no client construction, no module mocks.
if (process.env.RUN_PROFILE_REVISION_LOCAL === '1') {
  runLocalFixture();
}

function runLocalFixture() {
  // Explicit loopback endpoint only: refuse to touch anything else. The
  // allowlist is exactly what src/dynamodb.ts treats as local (hostname
  // 127.0.0.1 or localhost), so a rejected URL can never reach AWS and an
  // accepted URL also gets the SUT's own dummy credentials.
  const DDB_ENDPOINT = process.env.DDB_ENDPOINT;
  if (!DDB_ENDPOINT) {
    throw new Error('DDB_ENDPOINT is required when RUN_PROFILE_REVISION_LOCAL=1');
  }
  const url = new URL(DDB_ENDPOINT);
  const loopback = ['127.0.0.1', 'localhost'].includes(url.hostname.toLowerCase());
  if (url.protocol !== 'http:' || !loopback) {
    throw new Error(
      `fixture endpoint must be an explicit loopback HTTP URL with hostname 127.0.0.1 or localhost; got: ${DDB_ENDPOINT}`,
    );
  }
  const DDB_REGION = process.env.DDB_REGION ?? 'us-east-1';

  // Unique disposable table: random suffix so concurrent runs cannot collide.
  const TABLE_NAME = `vela-profiles-revision-local-${randomUUID()}`;
  const USER_ID = 'revision-e2e-user';
  const CORRUPT_USER_ID = 'revision-e2e-corrupt';
  const NONNUMERIC_USER_ID = 'revision-e2e-nonnumeric';

  // Make the dummy credentials win for ANY accepted endpoint. The installed
  // SDK's default credential provider checks AWS_PROFILE first and skips the
  // env provider entirely when it is set (node_modules/@aws-sdk/
  // credential-provider-node/dist-cjs/index.js:99-119: "AWS_PROFILE is set,
  // skipping fromEnv provider." with tryNextLink), so ambient profile vars
  // must be deleted, not merely outranked. EC2 metadata lookups are disabled
  // and a session token is kept unset so the chain lands on the static dummy
  // keys. The fixture's own clients get explicit constructor credentials
  // regardless, and the SUT module's client (which reads env at import time,
  // hence the dynamic import below) sees the same dummy keys.
  // Pre-run values of the SUT env vars, asserted restored in afterAll so the
  // restoration itself stays covered.
  const sutEnvBefore = {
    PROFILES_TABLE_NAME: process.env.PROFILES_TABLE_NAME,
    DDB_ENDPOINT: process.env.DDB_ENDPOINT,
    DDB_REGION: process.env.DDB_REGION,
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
  const docClient = DynamoDBDocumentClient.from(rawClient);

  // The auth seam authorizes the user the scenario is currently exercising;
  // tests switch it explicitly (e.g. the corrupt-revision row's owner).
  let currentUser = USER_ID;

  // Real SDK pointed at the loopback endpoint; only the auth seam is mocked.
  mock.module('../../src/middleware/auth', () => ({
    requireAuth: async (c: any, next: any) => {
      c.set('userId', currentUser);
      c.set('userEmail', 'revision-e2e@example.com');
      await next();
    },
    AuthContext: {},
  }));

  type ProfilesModule = typeof import('../../src/dynamodb').profiles;
  type ProfilesRoute = typeof import('../../src/routes/profiles').profiles;

  let profilesDb: ProfilesModule;
  let profilesRoute: ProfilesRoute;
  // Set only after CreateTable succeeds: cleanup deletes only the owned table.
  let created = false;

  // eslint-disable-next-line no-undef -- RequestInit is a DOM type; vela-api lint globals are node-only.
  const request = async (path: string, init?: RequestInit) => {
    const { Hono } = await import('hono');
    const app = new Hono();
    app.route('/', profilesRoute({}));
    return app.request(path, init);
  };

  const storedRow = async (): Promise<Record<string, any> | undefined> => {
    const result = await docClient.send(
      new GetCommand({ TableName: TABLE_NAME, Key: { user_id: USER_ID }, ConsistentRead: true }),
    );
    return result.Item;
  };

  // Raw (non-document) read: a document read of a corrupt numeric value would
  // throw in the same unmarshaller the production client uses.
  const rawStoredItem = async (userId: string): Promise<Record<string, any>> => {
    const result = await rawClient.send(
      new GetItemCommand({
        TableName: TABLE_NAME,
        Key: { user_id: { S: userId } },
        ConsistentRead: true,
      }),
    );
    return result.Item ?? {};
  };

  const putJson = async (body: Record<string, unknown>) =>
    request('/update', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  describe('profile revision local E2E', () => {
    beforeAll(async () => {
      // Env must exist before the SUT modules load: TABLE_NAMES and the client
      // config are captured at module scope. mutateEnv (not direct assignment)
      // so afterAll's finally restores these too.
      mutateEnv('PROFILES_TABLE_NAME', TABLE_NAME);
      mutateEnv('DDB_ENDPOINT', DDB_ENDPOINT);
      mutateEnv('DDB_REGION', DDB_REGION);

      await docClient.send(
        new CreateTableCommand({
          TableName: TABLE_NAME,
          AttributeDefinitions: [{ AttributeName: 'user_id', AttributeType: 'S' }],
          KeySchema: [{ AttributeName: 'user_id', KeyType: 'HASH' }],
          BillingMode: 'PAY_PER_REQUEST',
        }),
      );
      created = true;

      // Documented guard (R8): after the env hardening above, no profile
      // credential source may remain before the SUT's module-scope client
      // config captures the environment. A set AWS_PROFILE would make the
      // SDK's default provider skip the dummy env keys entirely.
      expect(process.env.AWS_PROFILE).toBeUndefined();
      expect(process.env.AWS_DEFAULT_PROFILE).toBeUndefined();

      ({ profiles: profilesDb } = await import('../../src/dynamodb'));
      ({ profiles: profilesRoute } = await import('../../src/routes/profiles'));

      // Legacy row: no profile_revision attribute at all.
      await docClient.send(
        new PutCommand({
          TableName: TABLE_NAME,
          Item: {
            user_id: USER_ID,
            email: 'revision-e2e@example.com',
            username: null,
            native_language: 'en',
            current_level: 1,
            total_experience: 0,
            learning_streak: 0,
            created_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-01-01T00:00:00.000Z',
          },
        }),
      );
    });

    afterAll(async () => {
      try {
        // Delete only the table this run actually created.
        if (created) await docClient.send(new DeleteTableCommand({ TableName: TABLE_NAME }));
      } finally {
        rawClient.destroy();
        // Undo the fixture's env mutations: leave the process as found.
        for (const [key, value] of originalEnv) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      // Every env var the fixture mutated must be back to its pre-run state
      // (undefined when unset) — including the three SUT vars.
      expect(process.env.PROFILES_TABLE_NAME).toBe(sutEnvBefore.PROFILES_TABLE_NAME);
      expect(process.env.DDB_ENDPOINT).toBe(sutEnvBefore.DDB_ENDPOINT);
      expect(process.env.DDB_REGION).toBe(sutEnvBefore.DDB_REGION);
    });

    test('first GET returns revision 0 without mutating the stored row', async () => {
      const res = await request(`/?user_id=${USER_ID}`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.profile.profile_revision).toBe(0);
      // Normalization is read-only: the stored attribute must stay absent.
      const row = await storedRow();
      expect(row).not.toHaveProperty('profile_revision');
      expect(row?.preferences).toBeUndefined();
    });

    test('preference PUT advances the revision and rotates the version UUID', async () => {
      const res = await putJson({
        user_id: USER_ID,
        expected_preferences_version: null,
        preferences: { dailyGoal: 30, darkMode: true },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.profile.profile_revision).toBe(1);
      expect(typeof body.profile.preferences_version).toBe('string');
      expect(body.profile.preferences.dailyGoal).toBe(30);

      const row = await storedRow();
      expect(row?.profile_revision).toBe(1);
      expect(row?.preferences_version).toBe(body.profile.preferences_version);
    });

    test('stale-UUID PUT is a 409 that leaves the stored revision unchanged', async () => {
      // When this test runs alone, beforeAll has only seeded the legacy row.
      // Commit one versioned preference write first; the full ordered suite
      // already has that state and skips this branch.
      if ((await storedRow())?.preferences_version === undefined) {
        const seed = await putJson({
          user_id: USER_ID,
          expected_preferences_version: null,
          preferences: { dailyGoal: 30 },
        });
        expect(seed.status).toBe(200);
      }
      const before = await storedRow();
      expect(typeof before?.preferences_version).toBe('string');
      expect(before?.preferences?.dailyGoal).toBeDefined();
      const res = await putJson({
        user_id: USER_ID,
        expected_preferences_version: '00000000-0000-7000-8000-000000000000',
        preferences: { dailyGoal: 45 },
      });
      expect(res.status).toBe(409);
      const after = await storedRow();
      expect(after?.profile_revision).toBe(before?.profile_revision);
      expect(after?.preferences_version).toBe(before?.preferences_version);
      expect(after?.preferences.dailyGoal).toBe(before?.preferences.dailyGoal);
    });

    test('fresh retry with the current UUID advances the revision exactly once', async () => {
      const before = await storedRow();
      const res = await putJson({
        user_id: USER_ID,
        expected_preferences_version: before?.preferences_version,
        preferences: { dailyGoal: 45 },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.profile.profile_revision).toBe(2);
      const after = await storedRow();
      expect(after?.profile_revision).toBe(2);
      // The retry rotated the CAS token again.
      expect(after?.preferences_version).not.toBe(before?.preferences_version);
      expect(after?.preferences.dailyGoal).toBe(45);
    });

    test('scalar-only PUT advances the revision but preserves the preference UUID', async () => {
      const before = await storedRow();
      const res = await putJson({
        user_id: USER_ID,
        native_language: 'ja',
        expected_preferences_version: before?.preferences_version,
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.profile.profile_revision).toBe(3);
      const after = await storedRow();
      expect(after?.profile_revision).toBe(3);
      expect(after?.preferences_version).toBe(before?.preferences_version);
      expect(after?.native_language).toBe('ja');
    });

    test('final GET matches the committed state', async () => {
      const res = await request(`/?user_id=${USER_ID}`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.profile.profile_revision).toBe(3);
      expect(body.profile.native_language).toBe('ja');
      // The retry PUT replaced the whole preferences object (SET semantics), so
      // the earlier darkMode is gone; dailyGoal and normalized defaults remain.
      expect(body.profile.preferences.dailyGoal).toBe(45);
      expect(body.profile.preferences.darkMode).toBeUndefined();
      expect(body.profile.preferences.dailyLessonGoal).toBe(5);
      expect(body.profile.preferences_version).toBe((await storedRow())?.preferences_version);
    });

    test('claimUsername increments the revision through the real conditional write', async () => {
      // Cast narrows away the committed-without-projection sentinel: this
      // scenario must return a usable projection or the assertions below fail.
      const result = (await profilesDb.claimUsername(USER_ID, 'revision-e2e', {
        readCommitted: true,
      })) as Record<string, any> | null;
      expect(result?.username).toBe('revision-e2e');
      expect(result?.profile_revision).toBe(4);
      expect((await storedRow())?.profile_revision).toBe(4);
    });

    test('profiles.update defensively ignores a caller-supplied profile_revision', async () => {
      // Cast narrows away the committed-without-projection sentinel: this
      // scenario must return a usable projection or the assertions below fail.
      const result = (await profilesDb.update(
        USER_ID,
        {
          // Runtime misuse: the reserved field must never become a SET path.
          profile_revision: 999,
          native_language: 'en',
        } as never,
        undefined,
        { readCommitted: true },
      )) as Record<string, any> | null;
      expect(result?.profile_revision).toBe(5);
      expect((await storedRow())?.profile_revision).toBe(5);
      expect((await storedRow())?.native_language).toBe('en');
    });

    test('a committed write survives an undecodable stored revision', async () => {
      // Stored profile_revision is a large fractional N that the installed
      // lib-dynamodb (no wrapNumbers on the profiles client) cannot convert:
      // convertNumber throws "can't be converted to BigInt" while unmarshalling
      // the committed row. The write itself acknowledges with ReturnValues
      // NONE, so only the post-commit consistent read hits the undecodable
      // value — after DynamoDB already accepted the UpdateItem.
      await docClient.send(
        new PutCommand({
          TableName: TABLE_NAME,
          Item: {
            user_id: CORRUPT_USER_ID,
            email: 'revision-e2e@example.com',
            username: null,
            native_language: 'en',
            current_level: 1,
            total_experience: 0,
            learning_streak: 0,
            profile_revision: new NumberValue('9007199254740992.5'),
            created_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-01-01T00:00:00.000Z',
          },
        }),
      );
      const errorLogs: string[] = [];
      const originalConsoleError = console.error;
      console.error = (...args: unknown[]) => {
        errorLogs.push(args.map(String).join(' '));
      };
      let res: Response;
      currentUser = CORRUPT_USER_ID;
      try {
        res = await putJson({ user_id: CORRUPT_USER_ID, native_language: 'ja' });
      } finally {
        currentUser = USER_ID;
        console.error = originalConsoleError;
      }
      // The write committed, so the route must report success — exactly
      // `{ success: true }`, no profile, no raw projection — with exactly the
      // two fixed diagnostics (read-side, then the route's), never a failed
      // save and never the raw stored value.
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true });
      expect(errorLogs).toEqual([
        'Profile projection unreadable after committed update',
        'Committed profile projection is unavailable',
      ]);
      // Verified through the raw client: the scalar write and the revision
      // increment both persisted despite the undecodable projection.
      const stored = await rawStoredItem(CORRUPT_USER_ID);
      expect(stored.native_language?.S).toBe('ja');
      expect(stored.profile_revision?.N).toBe('9007199254740993.5');
    });

    test('a nonnumeric stored revision makes ADD fail pre-commit as a 500', async () => {
      // Empirically established against DynamoDB Local: ADD #profileRevision
      // :one on a non-numeric attribute is rejected with ValidationException
      // ("An operand in the update expression has an incorrect data type")
      // BEFORE the write applies — the row is untouched afterwards. Per spec
      // §1 this is a pre-commit write failure, so the route keeps its
      // existing 500 path.
      const seededItem = {
        user_id: { S: NONNUMERIC_USER_ID },
        email: { S: 'revision-e2e@example.com' },
        username: { NULL: true },
        native_language: { S: 'en' },
        current_level: { N: '1' },
        total_experience: { N: '0' },
        learning_streak: { N: '0' },
        profile_revision: { M: {} },
        created_at: { S: '2026-01-01T00:00:00.000Z' },
        updated_at: { S: '2026-01-01T00:00:00.000Z' },
      };
      await rawClient.send(new PutItemCommand({ TableName: TABLE_NAME, Item: seededItem }));
      const errorLogs: string[] = [];
      const originalConsoleError = console.error;
      console.error = (...args: unknown[]) => {
        errorLogs.push(args.map(String).join(' '));
      };
      let res: Response;
      let body: Record<string, unknown>;
      currentUser = NONNUMERIC_USER_ID;
      try {
        res = await putJson({ user_id: NONNUMERIC_USER_ID, native_language: 'ja' });
        body = (await res.json()) as Record<string, unknown>;
      } finally {
        currentUser = USER_ID;
        console.error = originalConsoleError;
      }
      expect(res.status).toBe(500);
      expect(body).toEqual({ error: 'Failed to update profile' });
      // Sanitized: no raw error details in body or logs.
      expect(JSON.stringify(body)).not.toContain('ValidationException');
      expect(errorLogs.join('\n')).not.toContain('ValidationException');
      // The rejected write never committed: the raw item is exactly as
      // seeded — full deep-equal, so a stray updated_at change is caught.
      expect(await rawStoredItem(NONNUMERIC_USER_ID)).toEqual(seededItem);
    });
  });
}
