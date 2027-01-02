import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { DatabaseStack } from '../lib/database-stack';

describe('DatabaseStack', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.DSQL_DELETION_PROTECTION = 'false';
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  function synthesizeTemplate() {
    const app = new App();
    const stack = new DatabaseStack(app, 'TestDatabaseStack', {
      env: {
        account: '123456789012',
        region: 'us-east-1',
      },
    });

    return { template: Template.fromStack(stack), stack };
  }

  test('creates chat history table with composite key', () => {
    const { template } = synthesizeTemplate();

    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'vela-chat-history',
      KeySchema: [
        { AttributeName: 'ThreadId', KeyType: 'HASH' },
        { AttributeName: 'Timestamp', KeyType: 'RANGE' },
      ],
      AttributeDefinitions: Match.arrayWith([
        { AttributeName: 'ThreadId', AttributeType: 'S' },
        { AttributeName: 'Timestamp', AttributeType: 'N' },
      ]),
    });
  });

  test('does not create the unused UserIdIndex GSI on the chat history table', () => {
    const { template } = synthesizeTemplate();

    const tables = template.findResources('AWS::DynamoDB::Table');
    const chatHistory = Object.values(tables).find(
      (table) => table.Properties?.TableName === 'vela-chat-history',
    );

    expect(chatHistory).toBeDefined();
    const indexNames = (chatHistory?.Properties?.GlobalSecondaryIndexes ?? []).map(
      (index: { IndexName?: string }) => index.IndexName,
    );
    expect(indexNames).not.toContain('UserIdIndex');
  });

  test('creates chat threads table with composite key and no secondary index', () => {
    const { template } = synthesizeTemplate();

    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'vela-chat-threads',
      KeySchema: [
        { AttributeName: 'UserId', KeyType: 'HASH' },
        { AttributeName: 'ThreadId', KeyType: 'RANGE' },
      ],
      AttributeDefinitions: Match.arrayWith([
        { AttributeName: 'UserId', AttributeType: 'S' },
        { AttributeName: 'ThreadId', AttributeType: 'S' },
      ]),
    });

    const tables = template.findResources('AWS::DynamoDB::Table');
    const chatThreads = Object.values(tables).find(
      (table) => table.Properties?.TableName === 'vela-chat-threads',
    );

    expect(chatThreads).toBeDefined();
    expect(chatThreads?.Properties?.GlobalSecondaryIndexes).toBeUndefined();
  });

  test('creates profiles table with user_id partition key', () => {
    const { template } = synthesizeTemplate();

    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'vela-profiles',
      KeySchema: [{ AttributeName: 'user_id', KeyType: 'HASH' }],
      AttributeDefinitions: [{ AttributeName: 'user_id', AttributeType: 'S' }],
    });
  });

  test('creates vocabulary table with id partition key', () => {
    const { template } = synthesizeTemplate();

    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'vela-vocabulary',
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
    });
  });

  test('creates sentences table with id partition key', () => {
    const { template } = synthesizeTemplate();

    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'vela-sentences',
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
    });
  });

  test('creates game sessions table with composite key', () => {
    const { template } = synthesizeTemplate();

    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'vela-game-sessions',
      KeySchema: [
        { AttributeName: 'user_id', KeyType: 'HASH' },
        { AttributeName: 'session_id', KeyType: 'RANGE' },
      ],
    });
  });

  test('creates daily progress table with composite key', () => {
    const { template } = synthesizeTemplate();

    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'vela-daily-progress',
      KeySchema: [
        { AttributeName: 'user_id', KeyType: 'HASH' },
        { AttributeName: 'date', KeyType: 'RANGE' },
      ],
    });
  });

  test('creates saved sentences table with composite key', () => {
    const { template } = synthesizeTemplate();

    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'vela-saved-sentences',
      KeySchema: [
        { AttributeName: 'user_id', KeyType: 'HASH' },
        { AttributeName: 'sentence_id', KeyType: 'RANGE' },
      ],
    });
  });

  test('creates TTS settings table with user_id partition key', () => {
    const { template } = synthesizeTemplate();

    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'vela-tts-settings',
      KeySchema: [{ AttributeName: 'user_id', KeyType: 'HASH' }],
      AttributeDefinitions: [{ AttributeName: 'user_id', AttributeType: 'S' }],
    });
  });

  test('creates the on-demand LLM credentials table with user/provider composite key', () => {
    const { template } = synthesizeTemplate();

    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'vela-llm-credentials',
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [
        { AttributeName: 'user_id', KeyType: 'HASH' },
        { AttributeName: 'provider', KeyType: 'RANGE' },
      ],
      AttributeDefinitions: [
        { AttributeName: 'user_id', AttributeType: 'S' },
        { AttributeName: 'provider', AttributeType: 'S' },
      ],
    });
  });

  test('LLM credentials table follows existing backup and removal conventions', () => {
    const { template } = synthesizeTemplate();

    const tables = template.findResources('AWS::DynamoDB::Table');
    const table = Object.values(tables).find(
      (resource) => resource.Properties?.TableName === 'vela-llm-credentials',
    );

    expect(table).toBeDefined();
    expect(table?.Properties.PointInTimeRecoverySpecification).toEqual({
      PointInTimeRecoveryEnabled: true,
    });
    expect(table?.DeletionPolicy).toBe('Delete');
    expect(table?.UpdateReplacePolicy).toBe('Delete');
  });

  test('creates exactly one retained symmetric credentials KMS key', () => {
    const { template } = synthesizeTemplate();

    const keys = template.findResources('AWS::KMS::Key');
    const entries = Object.entries(keys);

    expect(entries).toHaveLength(1);
    const [logicalId, key] = entries[0]!;
    expect(logicalId).toMatch(/^VelaCredentialsKmsKey/);
    expect(key.DeletionPolicy).toBe('Retain');
    expect(key.UpdateReplacePolicy).toBe('Retain');
    expect(key.Properties.KeySpec ?? 'SYMMETRIC_DEFAULT').toBe('SYMMETRIC_DEFAULT');
    expect(key.Properties.KeyUsage ?? 'ENCRYPT_DECRYPT').toBe('ENCRYPT_DECRYPT');
    expect(key.Properties.EnableKeyRotation).toBe(true);
  });

  test('pins the KMS key export while removing the named CredentialsKmsKeyArn output', () => {
    const { template } = synthesizeTemplate();
    const outputs = template.toJSON().Outputs ?? {};

    expect(outputs).not.toHaveProperty('CredentialsKmsKeyArn');
    template.hasOutput('DynamoDBLlmCredentialsTableName', {
      Value: {
        Ref: Match.stringLikeRegexp('^VelaLlmCredentialsTable'),
      },
    });
    expect(outputs.ExportsOutputFnGetAttVelaCredentialsKmsKeyB9339F73ArnB79AE508).toEqual({
      Value: {
        'Fn::GetAtt': ['VelaCredentialsKmsKeyB9339F73', 'Arn'],
      },
      Export: {
        Name: 'TestDatabaseStack:ExportsOutputFnGetAttVelaCredentialsKmsKeyB9339F73ArnB79AE508',
      },
    });
  });

  test('creates user vocabulary progress table with composite key', () => {
    const { template } = synthesizeTemplate();

    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'vela-user-vocabulary-progress',
      KeySchema: [
        { AttributeName: 'user_id', KeyType: 'HASH' },
        { AttributeName: 'vocabulary_id', KeyType: 'RANGE' },
      ],
    });
  });

  test('creates NextReviewDateIndex GSI on user vocabulary progress table', () => {
    const { template } = synthesizeTemplate();

    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'vela-user-vocabulary-progress',
      GlobalSecondaryIndexes: Match.arrayWith([
        Match.objectLike({
          IndexName: 'NextReviewDateIndex',
          KeySchema: [
            { AttributeName: 'user_id', KeyType: 'HASH' },
            { AttributeName: 'next_review_date', KeyType: 'RANGE' },
          ],
        }),
      ]),
    });
  });

  test('creates Aurora DSQL cluster resource', () => {
    const { template } = synthesizeTemplate();

    template.hasResource('AWS::DSQL::Cluster', {
      Properties: {
        DeletionProtectionEnabled: false,
        Tags: [
          {
            Key: 'Name',
            Value: 'vela-aurora-dsql-cluster',
          },
        ],
      },
    });
  });

  test('creates exactly 11 DynamoDB tables', () => {
    const { template } = synthesizeTemplate();

    template.resourceCountIs('AWS::DynamoDB::Table', 11);
  });

  test('all tables use PAY_PER_REQUEST billing', () => {
    const { template } = synthesizeTemplate();

    const tables = template.findResources('AWS::DynamoDB::Table');
    const allTables = Object.values(tables);

    for (const table of allTables) {
      expect(table.Properties.BillingMode).toBe('PAY_PER_REQUEST');
    }
  });

  test('all tables have point-in-time recovery enabled', () => {
    const { template } = synthesizeTemplate();

    const tables = template.findResources('AWS::DynamoDB::Table');
    const allTables = Object.values(tables);

    for (const table of allTables) {
      expect(table.Properties.PointInTimeRecoverySpecification).toEqual({
        PointInTimeRecoveryEnabled: true,
      });
    }
  });

  test('enables deletion protection on DSQL cluster when env var is true', () => {
    process.env.DSQL_DELETION_PROTECTION = 'true';

    const { template } = synthesizeTemplate();

    template.hasResource('AWS::DSQL::Cluster', {
      Properties: {
        DeletionProtectionEnabled: true,
      },
    });
  });

  test('exposes table references as public properties', () => {
    const { stack } = synthesizeTemplate();

    expect(stack.chatHistoryTable).toBeDefined();
    expect(stack.chatThreadsTable).toBeDefined();
    expect(stack.profilesTable).toBeDefined();
    expect(stack.vocabularyTable).toBeDefined();
    expect(stack.sentencesTable).toBeDefined();
    expect(stack.gameSessionsTable).toBeDefined();
    expect(stack.dailyProgressTable).toBeDefined();
    expect(stack.savedSentencesTable).toBeDefined();
    expect(stack.ttsSettingsTable).toBeDefined();
    expect(stack.userVocabularyProgressTable).toBeDefined();
    expect(stack.llmCredentialsTable).toBeDefined();
    expect(stack).not.toHaveProperty('credentialsKmsKey');
    expect(stack.dbClusterArn).toBeDefined();
    expect(stack.dbClusterEndpoint).toBeDefined();
  });
});
