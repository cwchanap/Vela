import { Stack, StackProps, Duration, CfnParameter } from 'aws-cdk-lib';
import { Function, Runtime, Code } from 'aws-cdk-lib/aws-lambda';
import { RestApi, LambdaIntegration, Cors } from 'aws-cdk-lib/aws-apigateway';
import { PolicyStatement, Effect } from 'aws-cdk-lib/aws-iam';
import * as path from 'path';
import { Construct } from 'constructs';
import { AuthStack } from './auth-stack';
import { DatabaseStack } from './database-stack';
import { StorageStack } from './storage-stack';
import { getTtsAudioBucketName } from './naming';
import { DEFAULT_WEBSITE_DOMAIN } from './constants';

declare const __dirname: string;
declare const process: any;

export const API_LAMBDA_RUNTIME = Runtime.NODEJS_24_X;

export interface ApiStackProps extends StackProps {
  auth: AuthStack;
  database: DatabaseStack;
  storage: StorageStack;
}

export class ApiStack extends Stack {
  public readonly api: RestApi;
  public readonly apiLambda: Function;

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);

    const { auth, database } = props;

    const allowLocalOAuthPlaceholders = process.env.ALLOW_LOCAL_OAUTH_PLACEHOLDERS === 'true';

    const credentialsMasterKeyParameterProps: {
      type: string;
      noEcho: boolean;
      description: string;
      default?: string;
      allowedPattern?: string;
      constraintDescription?: string;
    } = {
      type: 'String',
      noEcho: true,
      description:
        '64-hex AES-256 master key for credential encryption supplied by GitHub Actions at deploy time.',
    };
    if (allowLocalOAuthPlaceholders) {
      // Deliberately not a valid 64-hex key so any accidental deploy fails closed.
      credentialsMasterKeyParameterProps.default = 'local-synth-only';
    } else {
      credentialsMasterKeyParameterProps.allowedPattern = '^[0-9a-fA-F]{64}$';
      credentialsMasterKeyParameterProps.constraintDescription =
        'CREDENTIALS_MASTER_KEY must be 64 hexadecimal characters.';
    }
    const credentialsMasterKeyParameter = new CfnParameter(
      this,
      'CredentialsMasterKey',
      credentialsMasterKeyParameterProps,
    );

    const ttsAudioBucketName = getTtsAudioBucketName(this);

    // Parse CORS allowed origins from environment or use defaults.
    // VELA_DOMAIN_NAME (same env var StaticWebStack/AuthStack read) keeps the
    // production origin in sync with the deployed custom domain for
    // non-production deployments. Defaults to the production domain.
    const websiteDomain = process.env.VELA_DOMAIN_NAME || DEFAULT_WEBSITE_DOMAIN;
    const defaultAllowedOrigins = `https://${websiteDomain},http://localhost:9000,http://127.0.0.1:9000,http://localhost:9100,http://127.0.0.1:9100,capacitor://localhost`;
    const corsAllowedOrigins = process.env.CORS_ALLOWED_ORIGINS || defaultAllowedOrigins;
    let allowedOriginsList = corsAllowedOrigins
      .split(',')
      .map((o: string) => o.trim())
      .filter((o: string) => o.length > 0);
    const corsAllowedExtensionIds = process.env.CORS_ALLOWED_EXTENSION_IDS || '';
    const allowedExtensionOriginsList = corsAllowedExtensionIds
      .split(',')
      .map((id: string) => id.trim())
      .filter((id: string) => id.length > 0)
      .flatMap((id: string) => [`chrome-extension://${id}`, `moz-extension://${id}`]);

    // Fall back to defaults if parsing results in an empty array
    if (allowedOriginsList.length === 0) {
      console.warn('CORS_ALLOWED_ORIGINS parsed to empty array, falling back to defaults');
      allowedOriginsList = defaultAllowedOrigins
        .split(',')
        .map((o: string) => o.trim())
        .filter((o: string) => o.length > 0);
    }

    const apiLambda = new Function(this, 'VelaApiFunction', {
      functionName: 'vela-api',
      runtime: API_LAMBDA_RUNTIME,
      handler: 'index.handler',
      code: Code.fromAsset(path.join(__dirname, '../dist/lambda')),
      timeout: Duration.seconds(60),
      memorySize: 1024,
      environment: {
        DYNAMODB_TABLE_NAME: database.chatHistoryTable.tableName,
        CHAT_THREADS_TABLE_NAME: database.chatThreadsTable.tableName,
        PROFILES_TABLE_NAME: database.profilesTable.tableName,
        VOCABULARY_TABLE_NAME: database.vocabularyTable.tableName,
        SENTENCES_TABLE_NAME: database.sentencesTable.tableName,
        GAME_SESSIONS_TABLE_NAME: database.gameSessionsTable.tableName,
        DAILY_PROGRESS_TABLE_NAME: database.dailyProgressTable.tableName,
        SAVED_SENTENCES_TABLE_NAME: database.savedSentencesTable.tableName,
        TTS_SETTINGS_TABLE_NAME: database.ttsSettingsTable.tableName,
        USER_VOCABULARY_PROGRESS_TABLE_NAME: database.userVocabularyProgressTable.tableName,
        LLM_CREDENTIALS_TABLE_NAME: database.llmCredentialsTable.tableName,
        CREDENTIALS_MASTER_KEY: credentialsMasterKeyParameter.valueAsString,
        TTS_AUDIO_BUCKET_NAME: ttsAudioBucketName,
        AURORA_DB_CLUSTER_ARN: database.dbClusterArn,
        AURORA_DB_ENDPOINT: database.dbClusterEndpoint,
        AURORA_DB_NAME: 'vela',
        VITE_COGNITO_USER_POOL_ID: auth.userPool.userPoolId,
        VITE_COGNITO_USER_POOL_CLIENT_ID: auth.userPoolClient.userPoolClientId,
        COGNITO_CLIENT_ID: auth.userPoolClient.userPoolClientId,
        COGNITO_MOBILE_CLIENT_ID: auth.mobileUserPoolClient.userPoolClientId,
        DDB_REGION: Stack.of(this).region,
        CORS_ALLOWED_ORIGINS: corsAllowedOrigins,
        ...(corsAllowedExtensionIds ? { CORS_ALLOWED_EXTENSION_IDS: corsAllowedExtensionIds } : {}),
      },
    });

    database.chatHistoryTable.grantReadWriteData(apiLambda);
    database.chatThreadsTable.grantReadWriteData(apiLambda);
    database.profilesTable.grantReadWriteData(apiLambda);
    database.vocabularyTable.grantReadWriteData(apiLambda);
    database.sentencesTable.grantReadWriteData(apiLambda);
    database.gameSessionsTable.grantReadWriteData(apiLambda);
    database.dailyProgressTable.grantReadWriteData(apiLambda);
    database.savedSentencesTable.grantReadWriteData(apiLambda);
    database.userVocabularyProgressTable.grantReadWriteData(apiLambda);

    const apiLambdaRole = apiLambda.role;
    if (!apiLambdaRole) {
      throw new Error('VelaApiFunction must have a role for credential permissions');
    }
    // Keep these statements on the Lambda's existing role policy so the same
    // deploy cannot update the function before the narrower grants attach.
    apiLambda.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem', 'dynamodb:Query'],
        resources: [database.llmCredentialsTable.tableArn],
      }),
    );
    apiLambda.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem'],
        resources: [database.ttsSettingsTable.tableArn],
      }),
    );

    apiLambda.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          's3:GetObject',
          's3:PutObject',
          's3:DeleteObject',
          's3:HeadObject',
          's3:ListBucket',
        ],
        resources: [`arn:aws:s3:::${ttsAudioBucketName}`, `arn:aws:s3:::${ttsAudioBucketName}/*`],
      }),
    );

    apiLambda.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['dsql:DbConnect'],
        resources: [database.dbClusterArn],
      }),
    );

    apiLambda.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          'cognito-idp:AdminConfirmSignUp',
          'cognito-idp:AdminGetUser',
          'cognito-idp:ListUsers',
        ],
        resources: [auth.userPool.userPoolArn],
      }),
    );

    const api = new RestApi(this, 'VelaApi', {
      restApiName: 'Vela API',
      description: 'API for Vela Japanese Learning App',
      defaultCorsPreflightOptions: {
        allowOrigins: [...allowedOriginsList, ...allowedExtensionOriginsList],
        allowMethods: Cors.ALL_METHODS,
        allowHeaders: [
          'Content-Type',
          'X-Amz-Date',
          'Authorization',
          'X-Api-Key',
          'X-Amz-Security-Token',
        ],
        allowCredentials: true,
      },
    });

    const lambdaIntegration = new LambdaIntegration(apiLambda);

    const apiResource = api.root.addResource('api');
    apiResource.addProxy({
      defaultIntegration: lambdaIntegration,
      anyMethod: true,
    });

    this.api = api;
    this.apiLambda = apiLambda;
  }
}
