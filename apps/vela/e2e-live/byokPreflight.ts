/**
 * Live BYOK preflight: deterministic, secret-free validation of the
 * environment and AWS resources the live suite is about to touch.
 *
 * Importable without Playwright so the failure modes can be verified locally
 * with no AWS access. Preflight failures must name missing variables and
 * resource mismatches only — never values, credentials, or row content.
 */
import { DynamoDBClient, DescribeTableCommand, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { S3Client, HeadBucketCommand, GetBucketLocationCommand } from '@aws-sdk/client-s3';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { KMSClient, DescribeKeyCommand } from '@aws-sdk/client-kms';

export const BYOK_AUTH_ENV = [
  'TEST_EMAIL',
  'TEST_PASSWORD',
  'VITE_COGNITO_USER_POOL_ID',
  'VITE_COGNITO_TEST_CLIENT_ID',
  'VITE_AWS_REGION',
] as const;

export const BYOK_KEY_ENV = ['E2E_LLM_OPENAI_KEY', 'E2E_TTS_OPENAI_KEY'] as const;

export const BYOK_RESOURCE_ENV = [
  'AWS_REGION',
  'LLM_CREDENTIALS_TABLE_NAME',
  'CREDENTIALS_KMS_KEY_ARN',
  'PROFILES_TABLE_NAME',
  'TTS_SETTINGS_TABLE_NAME',
  'TTS_AUDIO_BUCKET_NAME',
  'DYNAMODB_TABLE_NAME',
  'MY_DICTIONARIES_TABLE_NAME',
  'CHAT_THREADS_TABLE_NAME',
] as const;

/**
 * Identity pins: the run must not proceed unless it can prove which AWS
 * account and which Cognito subject it will write as, plus the explicit
 * live-run gate. All three are mandatory — without them a clean preflight
 * read could still precede a write in the wrong place.
 */
export const BYOK_PIN_ENV = [
  'E2E_BYOK_LIVE',
  'E2E_BYOK_EXPECTED_ACCOUNT',
  'E2E_BYOK_EXPECTED_SUB',
] as const;

export const BYOK_REQUIRED_ENV = [
  ...BYOK_AUTH_ENV,
  ...BYOK_KEY_ENV,
  ...BYOK_RESOURCE_ENV,
  ...BYOK_PIN_ENV,
] as const;

export interface PreflightEnv {
  values: Record<string, string>;
  missing: string[];
}

/**
 * Pure env validation: returns variable *names* only. Never include values in
 * the result so failures can be printed safely.
 */
export function collectRequiredEnv(
  env: Record<string, string | undefined> = process.env,
): PreflightEnv {
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of BYOK_REQUIRED_ENV) {
    const value = env[name];
    if (typeof value === 'string' && value.trim().length > 0) {
      values[name] = value;
    } else {
      missing.push(name);
    }
  }
  return { values, missing };
}

export interface DisposableAccountResult {
  ok: boolean;
  problems: string[];
}

/**
 * The live suite writes and deletes real rows for the signed-in account, so
 * the operator must explicitly attest that TEST_EMAIL is a dedicated
 * disposable test account. The attestation is the email itself repeated in a
 * second variable, which cannot happen by accident.
 */
export function checkDisposableAccountAttestation(
  env: Record<string, string | undefined> = process.env,
): DisposableAccountResult {
  const problems: string[] = [];
  const email = env.TEST_EMAIL;
  const attestation = env.E2E_BYOK_DISPOSABLE_ACCOUNT;
  if (!attestation) {
    problems.push(
      'E2E_BYOK_DISPOSABLE_ACCOUNT must be set to the same value as TEST_EMAIL, attesting the account is a dedicated disposable test account',
    );
  } else if (email && attestation !== email) {
    problems.push('E2E_BYOK_DISPOSABLE_ACCOUNT does not match TEST_EMAIL');
  }
  if (email && !/e2e|test|\+/.test(email)) {
    problems.push(
      'TEST_EMAIL does not look like a disposable test address (expected e2e/test/+ in the local part)',
    );
  }
  return { ok: problems.length === 0, problems };
}

/** The two OpenAI keys must be distinct, or purpose independence is untestable. */
export function checkDistinctKeys(env: Record<string, string | undefined> = process.env): string[] {
  const problems: string[] = [];
  const llm = env.E2E_LLM_OPENAI_KEY;
  const tts = env.E2E_TTS_OPENAI_KEY;
  if (llm && tts && llm === tts) {
    problems.push('E2E_LLM_OPENAI_KEY and E2E_TTS_OPENAI_KEY must be distinct keys');
  }
  return problems;
}

export function checkRegionAgreement(values: Record<string, string>): string[] {
  const problems: string[] = [];
  if (values.AWS_REGION && values.VITE_AWS_REGION && values.AWS_REGION !== values.VITE_AWS_REGION) {
    problems.push('AWS_REGION and VITE_AWS_REGION disagree');
  }
  const kmsArn = values.CREDENTIALS_KMS_KEY_ARN;
  if (kmsArn && values.AWS_REGION) {
    const arnRegion = kmsArn.split(':')[3];
    if (arnRegion && arnRegion !== values.AWS_REGION) {
      problems.push('CREDENTIALS_KMS_KEY_ARN region does not match AWS_REGION');
    }
  }
  return problems;
}

/**
 * SDK-routing pins: Hono prefers DDB_REGION over AWS_REGION and honors
 * DDB_ENDPOINT. If either variable is present in the runner environment the
 * API server could write somewhere other than the resources preflight just
 * verified. Fail closed — the live suite only runs against real AWS in the
 * pinned region.
 */
export function checkSdkRoutingPins(
  env: Record<string, string | undefined> = process.env,
  awsRegion: string,
): string[] {
  const problems: string[] = [];
  if (env.DDB_ENDPOINT && env.DDB_ENDPOINT.trim().length > 0) {
    problems.push('DDB_ENDPOINT must not be set for live runs (it reroutes DynamoDB writes)');
  }
  const ddbRegion = env.DDB_REGION;
  if (ddbRegion && ddbRegion.trim().length > 0 && ddbRegion !== awsRegion) {
    problems.push('DDB_REGION must be unset or exactly match AWS_REGION for live runs');
  }
  return problems;
}

export interface ResourceCheckResult {
  ok: boolean;
  problems: string[];
  account: string | null;
}

/**
 * Live AWS preflight: identity, region, resource existence. Boolean/existence
 * checks only — no row content is read here beyond credential-slot presence,
 * and nothing secret is ever returned or logged.
 */
export async function checkAwsResources(
  values: Record<string, string>,
): Promise<ResourceCheckResult> {
  const problems: string[] = [];
  const region = values.AWS_REGION ?? '';
  let account: string | null = null;

  try {
    const sts = new STSClient({ region });
    const identity = await sts.send(new GetCallerIdentityCommand({}));
    account = identity.Account ?? null;
    if (!account) {
      problems.push('STS GetCallerIdentity returned no account');
    }
  } catch {
    problems.push('STS GetCallerIdentity failed (no authorized SDK chain?)');
    return { ok: false, problems, account };
  }

  const expectedAccount = process.env.E2E_BYOK_EXPECTED_ACCOUNT;
  if (!expectedAccount) {
    problems.push('E2E_BYOK_EXPECTED_ACCOUNT is required to pin the target AWS account');
  } else if (account !== expectedAccount) {
    problems.push('AWS account does not match E2E_BYOK_EXPECTED_ACCOUNT');
  }
  const kmsAccount = values.CREDENTIALS_KMS_KEY_ARN?.split(':')[4];
  if (kmsAccount && account && kmsAccount !== account) {
    problems.push(
      'CREDENTIALS_KMS_KEY_ARN belongs to a different AWS account than the SDK identity',
    );
  }

  const ddb = new DynamoDBClient({ region });
  const tables = [
    values.LLM_CREDENTIALS_TABLE_NAME ?? '',
    values.PROFILES_TABLE_NAME ?? '',
    values.TTS_SETTINGS_TABLE_NAME ?? '',
    values.DYNAMODB_TABLE_NAME ?? '',
    values.MY_DICTIONARIES_TABLE_NAME ?? '',
    values.CHAT_THREADS_TABLE_NAME ?? '',
  ];
  // Deployed-identity verification: each table must be ACTIVE AND carry the
  // exact key schema the API code writes with. An ACTIVE table with the wrong
  // schema is the wrong table, however it was named.
  const expectedKeySchemas: Record<string, string[]> = {
    [values.LLM_CREDENTIALS_TABLE_NAME ?? '']: ['user_id', 'provider'],
    [values.PROFILES_TABLE_NAME ?? '']: ['user_id'],
    [values.TTS_SETTINGS_TABLE_NAME ?? '']: ['user_id'],
    [values.DYNAMODB_TABLE_NAME ?? '']: ['ThreadId', 'Timestamp'],
    [values.MY_DICTIONARIES_TABLE_NAME ?? '']: ['user_id', 'sentence_id'],
    [values.CHAT_THREADS_TABLE_NAME ?? '']: ['UserId', 'ThreadId'],
  };
  for (const table of new Set(tables)) {
    try {
      const description = await ddb.send(new DescribeTableCommand({ TableName: table }));
      if (description.Table?.TableStatus !== 'ACTIVE') {
        problems.push(`DynamoDB table not ACTIVE: ${table}`);
        continue;
      }
      const actualKeys = (description.Table?.KeySchema ?? []).map((k) => k.AttributeName ?? '');
      const expected = expectedKeySchemas[table] ?? [];
      if (expected.length > 0 && JSON.stringify(actualKeys) !== JSON.stringify(expected)) {
        problems.push(`DynamoDB table key schema mismatch: ${table}`);
      }
      // Deployed-identity verification: the table ARN must carry the pinned
      // account and region — a same-named table elsewhere is the wrong table.
      const tableArn = description.Table?.TableArn ?? '';
      const arnParts = tableArn.split(':');
      if (arnParts.length < 6 || arnParts[3] !== region || (account && arnParts[4] !== account)) {
        problems.push(`DynamoDB table ARN does not match the pinned account/region: ${table}`);
      }
    } catch {
      problems.push(`DynamoDB table missing or unreadable: ${table}`);
    }
  }

  try {
    const kms = new KMSClient({ region });
    const keyDescription = await kms.send(
      new DescribeKeyCommand({ KeyId: values.CREDENTIALS_KMS_KEY_ARN ?? '' }),
    );
    if (keyDescription.KeyMetadata?.KeyState !== 'Enabled') {
      problems.push('KMS credential key is not in Enabled state');
    }
    if (keyDescription.KeyMetadata?.Enabled !== true) {
      problems.push('KMS credential key is disabled');
    }
    if (keyDescription.KeyMetadata?.Arn !== values.CREDENTIALS_KMS_KEY_ARN) {
      problems.push('KMS DescribeKey ARN does not match the deployment output exactly');
    }
  } catch {
    problems.push('KMS credential key missing or unreadable');
  }

  try {
    const s3 = new S3Client({ region });
    await s3.send(
      new HeadBucketCommand({
        Bucket: values.TTS_AUDIO_BUCKET_NAME ?? '',
        ExpectedBucketOwner: account ?? undefined,
      }),
    );
    const location = await s3.send(
      new GetBucketLocationCommand({ Bucket: values.TTS_AUDIO_BUCKET_NAME ?? '' }),
    );
    // GetBucketLocation returns null/None for us-east-1 legacy buckets.
    const bucketRegion = location.LocationConstraint ?? 'us-east-1';
    if (bucketRegion !== region) {
      problems.push('S3 bucket region does not match AWS_REGION');
    }
  } catch {
    problems.push(`S3 bucket missing or unreadable: ${values.TTS_AUDIO_BUCKET_NAME}`);
  }

  return { ok: problems.length === 0, problems, account };
}

/**
 * Credential-slot cleanliness: the suite only writes slots that are empty
 * before the run, so pre-existing state can never be overwritten. Checks are
 * presence-only booleans keyed by exact item keys.
 */
export async function checkCleanSlots(
  values: Record<string, string>,
  userSub: string,
  providers: string[],
): Promise<string[]> {
  const problems: string[] = [];
  const ddb = new DynamoDBClient({ region: values.AWS_REGION ?? '' });
  for (const provider of providers) {
    const result = await ddb.send(
      new GetItemCommand({
        TableName: values.LLM_CREDENTIALS_TABLE_NAME ?? '',
        Key: {
          user_id: { S: userSub },
          provider: { S: provider },
        },
        ProjectionExpression: 'user_id',
        ConsistentRead: true,
      }),
    );
    if (result.Item) {
      problems.push(`credential slot already occupied: purpose llm, provider ${provider}`);
    }
  }
  const tts = await ddb.send(
    new GetItemCommand({
      TableName: values.TTS_SETTINGS_TABLE_NAME ?? '',
      Key: { user_id: { S: userSub } },
      ProjectionExpression: 'user_id',
      ConsistentRead: true,
    }),
  );
  if (tts.Item) {
    problems.push('TTS settings row already exists for the test account');
  }
  return problems;
}

/**
 * Cognito subject pin: the signed-in user's sub must exactly match the
 * operator-supplied expectation, or cleanup and at-rest reads could target
 * the wrong identity. Boolean comparison — the sub itself is only reported
 * as matching or not.
 */
export function checkSubjectPin(actualSub: string, expectedSub: string | undefined): string[] {
  if (!expectedSub) {
    return ['E2E_BYOK_EXPECTED_SUB is required to pin the Cognito subject'];
  }
  if (actualSub !== expectedSub) {
    return ['signed-in Cognito subject does not match E2E_BYOK_EXPECTED_SUB'];
  }
  return [];
}
