import { Stack, StackProps, RemovalPolicy, CfnOutput } from 'aws-cdk-lib';
import { Bucket, BlockPublicAccess } from 'aws-cdk-lib/aws-s3';
import { BucketDeployment, Source } from 'aws-cdk-lib/aws-s3-deployment';
import {
  Distribution,
  ViewerProtocolPolicy,
  CachePolicy,
  AllowedMethods,
  OriginRequestPolicy,
  Function as CloudFrontFunction,
  FunctionCode,
  FunctionEventType,
} from 'aws-cdk-lib/aws-cloudfront';
import { RestApiOrigin, S3StaticWebsiteOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import {
  Certificate,
  CertificateValidation,
  ICertificate,
} from 'aws-cdk-lib/aws-certificatemanager';
import { Construct } from 'constructs';
import * as path from 'path';
import { AuthStack } from './auth-stack';
import { DatabaseStack } from './database-stack';
import { StorageStack } from './storage-stack';
import { ApiStack } from './api-stack';
import { getTtsAudioBucketName } from './naming';
import { DEFAULT_WEBSITE_DOMAIN } from './constants';

declare const __dirname: string;
declare const process: any;

export interface StaticWebStackProps extends StackProps {
  auth: AuthStack;
  database: DatabaseStack;
  storage: StorageStack;
  api: ApiStack;
}

export class StaticWebStack extends Stack {
  constructor(scope: Construct, id: string, props: StaticWebStackProps) {
    super(scope, id, props);

    const { auth, database, api } = props;
    // Configurable via env var so the same CDK app can target a non-production
    // domain (staging, temp env, alternate account). Defaults to the
    // production custom domain for backward compatibility.
    const domainName = process.env.VELA_DOMAIN_NAME || DEFAULT_WEBSITE_DOMAIN;

    const certificateArn = process.env.CLOUDFRONT_CERT_ARN || process.env.ACM_CERT_ARN;

    let certificate: ICertificate | undefined;
    if (domainName) {
      if (certificateArn) {
        certificate = Certificate.fromCertificateArn(this, 'VelaCertificate', certificateArn);
      } else {
        certificate = new Certificate(this, 'VelaCertificate', {
          domainName,
          validation: CertificateValidation.fromDns(),
        });
      }
    }

    const websiteBucket = new Bucket(this, 'VelaWebBucket', {
      bucketName: `vela-web-${Stack.of(this).account}`,
      websiteIndexDocument: 'index.html',
      websiteErrorDocument: 'index.html',
      publicReadAccess: true,
      blockPublicAccess: BlockPublicAccess.BLOCK_ACLS,
      removalPolicy: RemovalPolicy.RETAIN,
      autoDeleteObjects: false,
    });

    const apiOrigin = new RestApiOrigin(api.api);
    const spaRewriteFunction = new CloudFrontFunction(this, 'VelaSpaRewriteFunction', {
      code: FunctionCode.fromInline(`
function handler(event) {
  var request = event.request;
  var uri = request.uri;
  var isApiRequest = uri === '/api' || uri.startsWith('/api/');

  if (!isApiRequest && !uri.includes('.')) {
    request.uri = '/index.html';
  }

  return request;
}
`),
    });

    const distribution = new Distribution(this, 'VelaDistributionNew', {
      defaultBehavior: {
        origin: new S3StaticWebsiteOrigin(websiteBucket),
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: CachePolicy.CACHING_OPTIMIZED,
        functionAssociations: [
          {
            function: spaRewriteFunction,
            eventType: FunctionEventType.VIEWER_REQUEST,
          },
        ],
      },
      ...(domainName && certificate
        ? {
            domainNames: [domainName],
            certificate,
          }
        : {}),
    });

    distribution.addBehavior('api/*', apiOrigin, {
      viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      cachePolicy: CachePolicy.CACHING_DISABLED,
      originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      allowedMethods: AllowedMethods.ALLOW_ALL,
    });

    distribution.addBehavior('api', apiOrigin, {
      viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      cachePolicy: CachePolicy.CACHING_DISABLED,
      originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      allowedMethods: AllowedMethods.ALLOW_ALL,
    });

    // Allow the SPA dist path to be overridden for test synth. `Source.asset`
    // stats the directory at construct time, so a fresh checkout without a
    // built SPA (`bun run build` in apps/vela) fails before any test runs.
    // Tests set CDK_SPA_DIST_PATH to a temp directory to break that dependency.
    const spaDistPath =
      process.env.CDK_SPA_DIST_PATH || path.join(__dirname, '../../../apps/vela/dist/spa');

    new BucketDeployment(this, 'VelaWebsiteDeployment', {
      sources: [Source.asset(spaDistPath)],
      destinationBucket: websiteBucket,
      distribution,
      distributionPaths: ['/*'],
    });

    new CfnOutput(this, 'WebsiteURL', {
      value: `https://${distribution.distributionDomainName}`,
      description: 'Website URL',
    });

    new CfnOutput(this, 'ApiURL', {
      value: api.api.url,
      description: 'API Gateway URL',
    });

    // The origin users actually visit: the custom domain when configured, the
    // CloudFront distribution domain otherwise. inject-env.ts derives the web
    // app's Cognito redirect URLs from this so they match the URIs registered
    // in AuthStack (which reads the same VELA_DOMAIN_NAME env var).
    const websiteOrigin = domainName
      ? `https://${domainName}`
      : `https://${distribution.distributionDomainName}`;

    new CfnOutput(this, 'WebsiteOrigin', {
      value: websiteOrigin,
      description: 'Website origin (custom domain when configured, CloudFront domain otherwise)',
    });

    // Native builds cannot use the web app's relative '/api/' path (no web
    // origin in a Capacitor WebView), so inject-env.ts reads this absolute URL
    // when generating apps/vela-mobile/.env.production. Derived from the same
    // origin as the web app's redirect URLs so mobile and web share a backend.
    new CfnOutput(this, 'MobileApiURL', {
      value: `${websiteOrigin}/api/`,
      description:
        'Absolute API URL for the Capacitor mobile app (web app uses relative /api/ behind CloudFront)',
    });

    new CfnOutput(this, 'DynamoDBChatHistoryTableName', {
      value: database.chatHistoryTable.tableName,
      description: 'DynamoDB Chat History Table Name',
    });

    new CfnOutput(this, 'DynamoDBProfilesTableName', {
      value: database.profilesTable.tableName,
      description: 'DynamoDB Profiles Table Name',
    });

    new CfnOutput(this, 'DynamoDBVocabularyTableName', {
      value: database.vocabularyTable.tableName,
      description: 'DynamoDB Vocabulary Table Name',
    });

    new CfnOutput(this, 'DynamoDBSentencesTableName', {
      value: database.sentencesTable.tableName,
      description: 'DynamoDB Sentences Table Name',
    });

    new CfnOutput(this, 'DynamoDBGameSessionsTableName', {
      value: database.gameSessionsTable.tableName,
      description: 'DynamoDB Game Sessions Table Name',
    });

    new CfnOutput(this, 'DynamoDBDailyProgressTableName', {
      value: database.dailyProgressTable.tableName,
      description: 'DynamoDB Daily Progress Table Name',
    });

    new CfnOutput(this, 'DynamoDBSavedSentencesTableName', {
      value: database.savedSentencesTable.tableName,
      description: 'DynamoDB Saved Sentences Table Name',
    });

    new CfnOutput(this, 'CloudFrontDistributionId', {
      value: distribution.distributionId,
      description: 'CloudFront Distribution ID',
    });

    new CfnOutput(this, 'CognitoUserPoolId', {
      value: auth.userPool.userPoolId,
      description: 'Cognito User Pool ID',
    });

    new CfnOutput(this, 'CognitoUserPoolClientId', {
      value: auth.userPoolClient.userPoolClientId,
      description: 'Cognito User Pool Client ID',
    });

    new CfnOutput(this, 'CognitoOAuthDomain', {
      value: auth.oauthDomain,
      description: 'Cognito Hosted UI OAuth domain',
    });

    new CfnOutput(this, 'CognitoTestUserPoolClientId', {
      value: auth.testUserPoolClient.userPoolClientId,
      description: 'Cognito User Pool Client ID for e2e tests (admin auth flow enabled)',
    });

    new CfnOutput(this, 'CognitoMobileUserPoolClientId', {
      value: auth.mobileUserPoolClient.userPoolClientId,
      description: 'Cognito User Pool Client ID for the iOS mobile app (public, no client secret)',
    });

    new CfnOutput(this, 'CognitoRegion', {
      value: Stack.of(this).region,
      description: 'AWS Region for Cognito',
    });

    new CfnOutput(this, 'CloudFrontDomain', {
      value: distribution.distributionDomainName,
      description: 'CloudFront domain name - use this for CNAME record in Cloudflare',
    });

    const ttsAudioBucketName = getTtsAudioBucketName(this);

    new CfnOutput(this, 'TTSAudioBucketName', {
      value: ttsAudioBucketName,
      description: 'S3 bucket for TTS audio files',
    });

    new CfnOutput(this, 'AuroraClusterArn', {
      value: database.dbClusterArn,
      description: 'Aurora DSQL cluster ARN',
    });

    new CfnOutput(this, 'AuroraClusterEndpoint', {
      value: database.dbClusterEndpoint,
      description: 'Aurora DSQL cluster endpoint',
    });
  }
}
