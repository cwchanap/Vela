import { describe, test, expect, beforeAll, afterAll, mock } from 'bun:test';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';

// Opt-in real-API test against DynamoDB Local:
//   RUN_PROFILE_REVISION_LOCAL=1 DDB_ENDPOINT=http://127.0.0.1:8000 \
//   DDB_REGION=us-east-1 AWS_ACCESS_KEY_ID=local AWS_SECRET_ACCESS_KEY=local \
//   bun test --isolate test/fixtures/profile-revision.local.test.ts
const RUN_LOCAL = process.env.RUN_PROFILE_REVISION_LOCAL === '1';
const DDB_ENDPOINT = process.env.DDB_ENDPOINT ?? 'http://127.0.0.1:8000';
const DDB_REGION = process.env.DDB_REGION ?? 'us-east-1';
// Unique disposable table: never touches a deployed table.
const TABLE_NAME = `vela-profiles-revision-local-${Date.now()}`;
const USER_ID = 'revision-e2e-user';

// Mirrors scripts/remove-legacy-api-keys' loopback guard without importing
// that module (it drags in @aws-sdk/client-sts, not installed for the API).
const assertLoopbackEndpoint = (endpoint: string): void => {
  const url = new URL(endpoint);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname.toLowerCase());
  if (url.protocol !== 'http:' || !loopback) {
    throw new Error('fixture endpoint must be an explicit loopback HTTP URL');
  }
};
const LOCAL_FIXTURE_CREDENTIALS = { accessKeyId: 'local', secretAccessKey: 'local' };

assertLoopbackEndpoint(DDB_ENDPOINT);

// Real SDK pointed at the loopback endpoint; only the auth seam is mocked.
const rawClient = new DynamoDBClient({
  region: DDB_REGION,
  endpoint: DDB_ENDPOINT,
  credentials: { ...LOCAL_FIXTURE_CREDENTIALS },
});
const docClient = DynamoDBDocumentClient.from(rawClient);

mock.module('../../src/middleware/auth', () => ({
  requireAuth: async (c: any, next: any) => {
    c.set('userId', USER_ID);
    c.set('userEmail', 'revision-e2e@example.com');
    await next();
  },
  AuthContext: {},
}));

type ProfilesModule = typeof import('../../src/dynamodb').profiles;
type ProfilesRoute = typeof import('../../src/routes/profiles').profiles;

let profilesDb: ProfilesModule;
let profilesRoute: ProfilesRoute;

// eslint-disable-next-line no-undef -- RequestInit is a DOM type; vela-api lint globals are node-only.
const request = async (path: string, init?: RequestInit) => {
  const { Hono } = await import('hono');
  const app = new Hono();
  app.route('/', profilesRoute({}));
  return app.request(path, init);
};

const storedRow = async (): Promise<Record<string, any> | undefined> => {
  const result = await docClient.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { user_id: USER_ID } }),
  );
  return result.Item;
};

const putJson = async (body: Record<string, unknown>) =>
  request('/update', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

const ddb = RUN_LOCAL ? describe : describe.skip;

ddb('profile revision local E2E', () => {
  beforeAll(async () => {
    // Env must exist before the SUT modules load: TABLE_NAMES and the client
    // config are captured at module scope.
    process.env.PROFILES_TABLE_NAME = TABLE_NAME;
    process.env.DDB_ENDPOINT = DDB_ENDPOINT;
    process.env.DDB_REGION = DDB_REGION;
    process.env.AWS_ACCESS_KEY_ID ||= 'local';
    process.env.AWS_SECRET_ACCESS_KEY ||= 'local';

    await docClient.send(
      new CreateTableCommand({
        TableName: TABLE_NAME,
        AttributeDefinitions: [{ AttributeName: 'user_id', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'user_id', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    );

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
    await docClient.send(new DeleteTableCommand({ TableName: TABLE_NAME }));
    rawClient.destroy();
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
    const before = await storedRow();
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
    const res = await putJson({ user_id: USER_ID, native_language: 'ja' });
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
    const result = await profilesDb.claimUsername(USER_ID, 'revision-e2e');
    expect(result?.username).toBe('revision-e2e');
    expect(result?.profile_revision).toBe(4);
    expect((await storedRow())?.profile_revision).toBe(4);
  });

  test('profiles.update defensively ignores a caller-supplied profile_revision', async () => {
    const result = await profilesDb.update(USER_ID, {
      // Runtime misuse: the reserved field must never become a SET path.
      profile_revision: 999,
      native_language: 'en',
    } as never);
    expect(result?.profile_revision).toBe(5);
    expect((await storedRow())?.profile_revision).toBe(5);
    expect((await storedRow())?.native_language).toBe('en');
  });
});
