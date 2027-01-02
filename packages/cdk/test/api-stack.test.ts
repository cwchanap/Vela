import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { API_LAMBDA_RUNTIME, ApiStack } from '../lib/api-stack';
import { AuthStack } from '../lib/auth-stack';
import { DatabaseStack } from '../lib/database-stack';
import { StorageStack } from '../lib/storage-stack';

describe('ApiStack', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.ALLOW_LOCAL_OAUTH_PLACEHOLDERS = 'true';
    process.env.COGNITO_DOMAIN_PREFIX = 'vela-test-auth';
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-google-client-id.apps.googleusercontent.com';
    delete process.env.CORS_ALLOWED_ORIGINS;
    delete process.env.CORS_ALLOWED_EXTENSION_IDS;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  function synthesizeTemplate(): Template {
    const app = new App();
    const stackEnv = {
      account: '123456789012',
      region: 'us-east-1',
    };
    const auth = new AuthStack(app, 'TestApiAuthStack', { env: stackEnv });
    const database = new DatabaseStack(app, 'TestApiDatabaseStack', { env: stackEnv });
    const storage = new StorageStack(app, 'TestApiStorageStack', { env: stackEnv });
    const api = new ApiStack(app, 'TestApiStack', {
      env: stackEnv,
      auth,
      database,
      storage,
    });

    return Template.fromStack(api);
  }

  test('passes configured browser extension IDs to Lambda and API Gateway CORS', () => {
    process.env.CORS_ALLOWED_EXTENSION_IDS = 'chrome-prod-id, firefox-prod-id';

    const template = synthesizeTemplate();

    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          CORS_ALLOWED_EXTENSION_IDS: 'chrome-prod-id, firefox-prod-id',
        }),
      },
    });

    template.hasResourceProperties('AWS::ApiGateway::Method', {
      HttpMethod: 'OPTIONS',
      Integration: Match.objectLike({
        IntegrationResponses: Match.arrayWith([
          Match.objectLike({
            ResponseTemplates: Match.objectLike({
              'application/json': Match.stringLikeRegexp('chrome-extension://chrome-prod-id'),
            }),
          }),
        ]),
      }),
    });
  });

  test('includes capacitor://localhost and mobile dev origins in default CORS_ALLOWED_ORIGINS', () => {
    const template = synthesizeTemplate();

    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          CORS_ALLOWED_ORIGINS: Match.stringLikeRegexp('capacitor://localhost'),
        }),
      },
    });

    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          CORS_ALLOWED_ORIGINS: Match.stringLikeRegexp('http://localhost:9100'),
        }),
      },
    });

    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          CORS_ALLOWED_ORIGINS: Match.stringLikeRegexp('http://127.0.0.1:9100'),
        }),
      },
    });

    template.hasResourceProperties('AWS::ApiGateway::Method', {
      HttpMethod: 'OPTIONS',
      Integration: Match.objectLike({
        IntegrationResponses: Match.arrayWith([
          Match.objectLike({
            ResponseTemplates: Match.objectLike({
              'application/json': Match.stringLikeRegexp('capacitor://localhost'),
            }),
          }),
        ]),
      }),
    });

    template.hasResourceProperties('AWS::ApiGateway::Method', {
      HttpMethod: 'OPTIONS',
      Integration: Match.objectLike({
        IntegrationResponses: Match.arrayWith([
          Match.objectLike({
            ResponseTemplates: Match.objectLike({
              'application/json': Match.stringLikeRegexp('http://localhost:9100'),
            }),
          }),
        ]),
      }),
    });

    template.hasResourceProperties('AWS::ApiGateway::Method', {
      HttpMethod: 'OPTIONS',
      Integration: Match.objectLike({
        IntegrationResponses: Match.arrayWith([
          Match.objectLike({
            ResponseTemplates: Match.objectLike({
              'application/json': Match.stringLikeRegexp('http://127.0.0.1:9100'),
            }),
          }),
        ]),
      }),
    });
  });

  test('enables Access-Control-Allow-Credentials in CORS preflight', () => {
    const template = synthesizeTemplate();

    template.hasResourceProperties('AWS::ApiGateway::Method', {
      HttpMethod: 'OPTIONS',
      Integration: Match.objectLike({
        IntegrationResponses: Match.arrayWith([
          Match.objectLike({
            ResponseParameters: Match.objectLike({
              'method.response.header.Access-Control-Allow-Credentials': "'true'",
            }),
          }),
        ]),
      }),
    });
  });

  test('passes capacitor://localhost through when CORS_ALLOWED_ORIGINS is overridden', () => {
    process.env.CORS_ALLOWED_ORIGINS = 'https://staging.example.com,capacitor://localhost';

    const template = synthesizeTemplate();

    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          CORS_ALLOWED_ORIGINS: 'https://staging.example.com,capacitor://localhost',
        }),
      },
    });
  });

  test('passes distinct web and mobile Cognito client IDs to the Lambda', () => {
    const template = synthesizeTemplate();
    const functions = template.findResources('AWS::Lambda::Function');
    const lambda = Object.values(functions).find(
      (resource) => resource.Properties?.FunctionName === 'vela-api',
    );
    const variables = lambda?.Properties?.Environment?.Variables;
    const webClientId = variables?.COGNITO_CLIENT_ID;
    const mobileClientId = variables?.COGNITO_MOBILE_CLIENT_ID;

    expect(Object.keys(webClientId ?? {})).toEqual(['Fn::ImportValue']);
    expect(Object.keys(mobileClientId ?? {})).toEqual(['Fn::ImportValue']);
    expect(mobileClientId).not.toEqual(webClientId);
  });

  test('passes LLM credential storage configuration and master key parameter to the Lambda', () => {
    const template = synthesizeTemplate();
    const lambda = Object.values(template.findResources('AWS::Lambda::Function')).find(
      (resource) => resource.Properties?.FunctionName === 'vela-api',
    );
    const variables = lambda?.Properties?.Environment?.Variables ?? {};

    expect(variables.LLM_CREDENTIALS_TABLE_NAME).toEqual({
      'Fn::ImportValue': expect.stringMatching(/VelaLlmCredentialsTable/),
    });
    expect(variables.CREDENTIALS_MASTER_KEY).toEqual({ Ref: 'CredentialsMasterKey' });
    expect(variables).not.toHaveProperty('CREDENTIALS_KMS_KEY_ARN');
    expect(JSON.stringify(template.toJSON())).not.toContain('VelaCredentialsKmsKey');
  });

  test('configures CredentialsMasterKey without AllowedPattern in local placeholder mode', () => {
    const template = synthesizeTemplate();
    const param = template.toJSON().Parameters?.CredentialsMasterKey;

    expect(param).toBeDefined();
    expect(param.Type).toBe('String');
    expect(param.NoEcho).toBe(true);
    expect(param.Default).toBe('local-synth-only');
    expect(param).not.toHaveProperty('AllowedPattern');
  });

  test('requires a 64-hex CredentialsMasterKey with no default outside local placeholder mode', () => {
    delete process.env.ALLOW_LOCAL_OAUTH_PLACEHOLDERS;
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'deployed-client-id.apps.googleusercontent.com';

    const template = synthesizeTemplate();
    const param = template.toJSON().Parameters?.CredentialsMasterKey;

    expect(param).toBeDefined();
    expect(param.Type).toBe('String');
    expect(param.NoEcho).toBe(true);
    expect(param).not.toHaveProperty('Default');
    expect(param.AllowedPattern).toBe('^[0-9a-fA-F]{64}$');
    expect(param.ConstraintDescription).toBeTruthy();
  });

  test('does not synthesize CREDENTIALS_MASTER_KEY env value into the template', () => {
    process.env.CREDENTIALS_MASTER_KEY = 'ab'.repeat(32);

    const template = synthesizeTemplate();

    expect(JSON.stringify(template.toJSON())).not.toContain('ab'.repeat(32));
  });

  test('attaches scoped LLM and TTS credential statements to the Lambda role with no KMS permissions', () => {
    const template = synthesizeTemplate();
    const lambda = Object.values(template.findResources('AWS::Lambda::Function')).find(
      (resource) => resource.Properties?.FunctionName === 'vela-api',
    );
    const lambdaRoleReference = lambda?.Properties?.Role?.['Fn::GetAtt'];
    const lambdaRoleLogicalId = lambdaRoleReference?.[0];

    expect(lambda).toBeDefined();
    expect(lambdaRoleReference?.[1]).toBe('Arn');
    expect(typeof lambdaRoleLogicalId).toBe('string');
    expect(lambdaRoleLogicalId).toMatch(/^VelaApiFunctionServiceRole/);
    expect(template.findResources('AWS::IAM::Role')[lambdaRoleLogicalId]).toBeDefined();

    const attachedStatements: Array<{
      Action?: string | string[];
      Effect?: string;
      Resource?: unknown;
    }> = Object.values(template.findResources('AWS::IAM::Policy'))
      .filter((policy) => JSON.stringify(policy.Properties?.Roles).includes(lambdaRoleLogicalId))
      .flatMap((policy) => policy.Properties?.PolicyDocument?.Statement ?? []);
    expect(attachedStatements.length).toBeGreaterThan(0);
    const normalizedStatements = attachedStatements.map((statement) => ({
      ...statement,
      Action: Array.isArray(statement.Action) ? [...statement.Action].sort() : [statement.Action],
      Resource: Array.isArray(statement.Resource) ? statement.Resource : [statement.Resource],
    }));
    const tableStatements = normalizedStatements.filter((statement) =>
      JSON.stringify(statement.Resource).includes('VelaLlmCredentialsTable'),
    );
    const kmsStatements = normalizedStatements.filter((statement) =>
      statement.Action.some((action) => typeof action === 'string' && action.startsWith('kms:')),
    );
    const ttsStatements = normalizedStatements.filter((statement) =>
      JSON.stringify(statement.Resource).includes('VelaTTSSettingsTable'),
    );

    expect(tableStatements).toEqual([
      {
        Action: ['dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:UpdateItem'],
        Effect: 'Allow',
        Resource: [
          {
            'Fn::ImportValue': expect.stringMatching(/VelaLlmCredentialsTable/),
          },
        ],
      },
    ]);
    expect(ttsStatements).toEqual([
      {
        Action: ['dynamodb:GetItem', 'dynamodb:UpdateItem'],
        Effect: 'Allow',
        Resource: [{ 'Fn::ImportValue': expect.stringMatching(/VelaTTSSettingsTable/) }],
      },
    ]);
    const allTtsGrants = attachedStatements.filter((statement: { Resource?: unknown }) =>
      JSON.stringify(statement.Resource).includes('VelaTTSSettingsTable'),
    );
    expect(allTtsGrants).toHaveLength(1);
    const ttsGrantActions = allTtsGrants.flatMap((statement: { Action: string | string[] }) =>
      Array.isArray(statement.Action) ? statement.Action : [statement.Action],
    );
    expect(ttsGrantActions.sort()).toEqual(['dynamodb:GetItem', 'dynamodb:UpdateItem']);
    const broadDynamoWrites = attachedStatements.filter(
      (statement: { Effect?: string; Action?: string | string[]; Resource?: unknown }) => {
        const resources = Array.isArray(statement.Resource)
          ? statement.Resource
          : [statement.Resource];
        const coversTts = resources.some(
          (resource) =>
            resource === '*' || JSON.stringify(resource).includes('VelaTTSSettingsTable'),
        );
        const actions = Array.isArray(statement.Action)
          ? statement.Action
          : [statement.Action ?? ''];
        const matchesWrite = actions.some((action) => {
          const pattern = new RegExp(`^${action.replaceAll('*', '.*')}$`, 'i');
          return [
            'dynamodb:PutItem',
            'dynamodb:DeleteItem',
            'dynamodb:BatchWriteItem',
            'dynamodb:TransactWriteItems',
          ].some((write) => pattern.test(write));
        });
        return statement.Effect === 'Allow' && coversTts && matchesWrite;
      },
    );
    expect(broadDynamoWrites).toEqual([]);
    expect(kmsStatements).toEqual([]);
  });

  test('pins the vela-api Lambda runtime to the esbuild target and repo Node pin', () => {
    const template = synthesizeTemplate();
    const lambda = Object.values(template.findResources('AWS::Lambda::Function')).find(
      (resource) => resource.Properties?.FunctionName === 'vela-api',
    );

    expect(lambda).toBeDefined();
    expect(lambda?.Properties?.Runtime).toBe(API_LAMBDA_RUNTIME.name);
    expect(lambda?.Properties?.Handler).toBe('index.handler');

    const runtimeMajorMatch = /^nodejs(\d+)\.x$/.exec(API_LAMBDA_RUNTIME.name);
    expect(runtimeMajorMatch).not.toBeNull();
    const runtimeMajor = runtimeMajorMatch?.[1];
    expect(runtimeMajor).toBeTruthy();

    const cdkPackageJson = JSON.parse(
      readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf8'),
    ) as { scripts?: Record<string, string> };
    const lambdaBuild = cdkPackageJson.scripts?.['lambda:build'];
    expect(lambdaBuild).toBeTruthy();
    // esbuild honors the last --target when the flag repeats, so a prefix
    // regex could pass while an earlier duplicate disagrees — and quotes
    // could hide a second flag from a naive token scan (the script runs via
    // shell). Restrict the grammar: no quote/escape characters, then require
    // exactly one argument mentioning a target, equal to the runtime major.
    expect(lambdaBuild).not.toMatch(/["'`\\]/);
    const args = (lambdaBuild ?? '').split(/\s+/).filter(Boolean);
    const targetArgs = args.filter((arg) => arg.includes('target'));
    expect(targetArgs).toEqual([`--target=node${runtimeMajor}`]);

    const nodeVersion = readFileSync(
      join(import.meta.dir, '..', '..', '..', '.node-version'),
      'utf8',
    ).trim();
    expect(nodeVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(nodeVersion.split('.')[0]).toBe(runtimeMajor);
  });

  test('passes the chat threads table name to the Lambda and grants read/write access', () => {
    const template = synthesizeTemplate();

    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'vela-api',
      Environment: {
        Variables: Match.objectLike({
          CHAT_THREADS_TABLE_NAME: Match.objectLike({
            'Fn::ImportValue': Match.stringLikeRegexp('VelaChatThreadsTable'),
          }),
        }),
      },
    });

    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: Match.arrayWith(['dynamodb:PutItem']),
            Resource: Match.arrayWith([
              Match.objectLike({
                'Fn::ImportValue': Match.stringLikeRegexp('VelaChatThreadsTable'),
              }),
            ]),
          }),
        ]),
      },
    });
  });
});
