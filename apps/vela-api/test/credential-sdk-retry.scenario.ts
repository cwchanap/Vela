import { beforeEach, describe, expect, test } from 'bun:test';
import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import {
  credentialClient,
  credentialReadClient,
  llmCredentials,
  ttsSettings,
} from '../src/dynamodb';

type Attribute = { S?: string; N?: string; B?: string; NULL?: boolean };
type Item = Record<string, Attribute>;

const rows = new Map<string, Item>();
let updates = 0;
let reads = 0;
let mode: 'success' | 'retryable' | 'timeout' | 'lost-ack' | 'condition' = 'success';
let conflictOnce = false;

function response(statusCode: number, value: unknown) {
  return {
    response: {
      statusCode,
      headers: { 'content-type': 'application/x-amz-json-1.0' },
      body: new TextEncoder().encode(JSON.stringify(value)),
    },
  };
}

function canonicalDecimal(value: string): string | null {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value);
  if (!match) return null;
  let coefficient = BigInt(`${match[1] === '-' ? '-' : ''}${match[2]}${match[3] ?? ''}`);
  let scale = BigInt(match[3]?.length ?? 0) - BigInt(match[4] ?? 0);
  if (coefficient === 0n) return '0/0';
  while (coefficient % 10n === 0n) {
    coefficient /= 10n;
    scale -= 1n;
  }
  return `${coefficient}/${scale}`;
}

function sameDynamoNumber(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined) return false;
  const leftCanonical = canonicalDecimal(left);
  return leftCanonical !== null && leftCanonical === canonicalDecimal(right);
}

function removedAttributes(updateExpression: string | undefined): string[] {
  if (!updateExpression) return [];
  const clause = updateExpression.startsWith('REMOVE ')
    ? updateExpression.slice('REMOVE '.length)
    : updateExpression.split(' REMOVE ')[1];
  return clause ? clause.split(',').map((attribute) => attribute.trim()) : [];
}

const handler = {
  async handle(request: { headers: Record<string, string>; body: string | Uint8Array }) {
    const target = request.headers['x-amz-target'] ?? request.headers['X-Amz-Target'];
    const body = JSON.parse(
      typeof request.body === 'string' ? request.body : new TextDecoder().decode(request.body),
    ) as {
      TableName: string;
      Key: Item;
      UpdateExpression?: string;
      ConditionExpression?: string;
      ExpressionAttributeValues?: Record<string, Attribute>;
      ProjectionExpression?: string;
      ExpressionAttributeNames?: Record<string, string>;
    };
    const key = `${body.TableName}:${JSON.stringify(body.Key)}`;
    if (target?.endsWith('.GetItem')) {
      reads++;
      const item = rows.get(key);
      if (!item) return response(200, {});
      const projected = body.ProjectionExpression
        ? Object.fromEntries(
            body.ProjectionExpression.split(',')
              .map((raw) => {
                const name = raw.trim();
                const field = body.ExpressionAttributeNames?.[name] ?? name;
                return [field, item[field]];
              })
              .filter(([, value]) => value !== undefined),
          )
        : item;
      return response(200, { Item: projected });
    }
    if (!target?.endsWith('.UpdateItem')) throw new Error('Unexpected SDK operation');
    updates++;
    if (mode === 'retryable') {
      return response(500, { __type: 'InternalServerError', message: 'synthetic failure' });
    }
    if (mode === 'timeout')
      throw Object.assign(new Error('synthetic timeout'), { name: 'TimeoutError' });
    if (mode === 'condition') {
      return response(400, { __type: 'ConditionalCheckFailedException', message: 'stale' });
    }
    const current = rows.get(key) ?? { ...body.Key };
    const values = body.ExpressionAttributeValues ?? {};
    const condition = body.ConditionExpression ?? '';
    if (conflictOnce) {
      conflictOnce = false;
      current.revocation_generation = {
        N: String(Number(current.revocation_generation?.N ?? 0) + 1),
      };
      delete current.encrypted_api_key;
      rows.set(key, current);
    }
    const stale =
      (condition.includes('attribute_not_exists(revocation_generation)') &&
        current.revocation_generation !== undefined) ||
      (condition.includes('revocation_generation = :expected_generation') &&
        !sameDynamoNumber(current.revocation_generation?.N, values[':expected_generation']?.N)) ||
      (condition.includes('#provider = :provider') &&
        (current.provider?.S !== values[':provider']?.S || !current.encrypted_api_key));
    if (stale) {
      return response(400, { __type: 'ConditionalCheckFailedException', message: 'stale' });
    }
    if (values[':next_generation']) current.revocation_generation = values[':next_generation'];
    if (values[':encrypted_api_key']) current.encrypted_api_key = values[':encrypted_api_key'];
    if (values[':provider']) current.provider = values[':provider'];
    if (values[':voice_id']) current.voice_id = values[':voice_id'];
    if (values[':model']) current.model = values[':model'];
    const removals = removedAttributes(body.UpdateExpression);
    if (removals.includes('encrypted_api_key')) delete current.encrypted_api_key;
    if (removals.includes('api_key')) delete current.api_key;
    rows.set(key, current);
    if (mode === 'lost-ack')
      throw Object.assign(new Error('synthetic lost acknowledgement'), { name: 'TimeoutError' });
    return response(200, {});
  },
  destroy() {},
};

credentialClient.config.requestHandler = handler as never;
credentialReadClient.config.requestHandler = handler as never;
credentialClient.config.credentials = async () => ({
  accessKeyId: 'synthetic',
  secretAccessKey: 'synthetic',
});
credentialClient.config.region = async () => 'us-east-1';
credentialReadClient.config.credentials = credentialClient.config.credentials;
credentialReadClient.config.region = credentialClient.config.region;

const llmSave = () =>
  llmCredentials.put({
    user_id: 'user-a',
    provider: 'openai',
    encrypted_api_key: new Uint8Array([1]),
    expectedGeneration: null,
  });
const ttsSave = () =>
  ttsSettings.put({
    user_id: 'user-a',
    provider: 'openai',
    encrypted_api_key: new Uint8Array([2]),
    expectedGeneration: null,
    voice_id: 'alloy',
    model: 'model',
  });
const ttsRetain = () =>
  ttsSettings.putRetainingKey({
    user_id: 'user-a',
    provider: 'openai',
    voice_id: 'new-voice',
    model: 'new-model',
    expectedGeneration: null,
  });

beforeEach(() => {
  rows.clear();
  updates = 0;
  reads = 0;
  mode = 'success';
  conflictOnce = false;
});

describe('real SDK credential wire attempts', () => {
  test.each(['retryable', 'timeout'] as const)(
    '%s failure does not replay any conditional write',
    async (failure) => {
      for (const operation of [
        llmSave,
        ttsSave,
        ttsRetain,
        () => llmCredentials.delete('user-a', 'openai'),
        () => ttsSettings.deleteKey('user-a'),
      ]) {
        rows.clear();
        updates = 0;
        mode = failure;
        await expect(operation()).rejects.toThrow();
        expect(updates).toBe(1);
      }
    },
  );

  test('a retry-enabled real SDK control dispatches more than once', async () => {
    mode = 'retryable';
    const client = new DynamoDBClient({
      region: 'us-east-1',
      endpoint: 'http://127.0.0.1:1',
      credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' },
      maxAttempts: 2,
      requestHandler: handler as never,
    });
    await expect(
      client.send(
        new UpdateItemCommand({
          TableName: 'control',
          Key: { user_id: { S: 'user-a' } },
          UpdateExpression: 'SET x = :x',
          ExpressionAttributeValues: { ':x': { N: '1' } },
        }),
      ),
    ).rejects.toThrow();
    expect(updates).toBe(2);
  });

  test.each(['llm', 'tts'] as const)(
    '%s lost save acknowledgement is not replayed and a later removal fences it',
    async (purpose) => {
      mode = 'lost-ack';
      await expect(purpose === 'llm' ? llmSave() : ttsSave()).rejects.toThrow();
      expect(updates).toBe(1);
      mode = 'success';
      await (purpose === 'llm'
        ? llmCredentials.delete('user-a', 'openai')
        : ttsSettings.deleteKey('user-a'));
      const item = [...rows.values()][0];
      expect(item.revocation_generation?.N).toBe('1');
      expect(item.encrypted_api_key).toBeUndefined();
      if (purpose === 'tts') {
        expect(item.provider?.S).toBe('openai');
        expect(item.voice_id?.S).toBe('alloy');
        expect(item.model?.S).toBe('model');
      }
      await expect(purpose === 'llm' ? llmSave() : ttsSave()).rejects.toMatchObject({
        name: 'CredentialConflictError',
      });
      expect(item.encrypted_api_key).toBeUndefined();
    },
  );

  test.each(['llm', 'tts'] as const)(
    '%s lost DELETE acknowledgement is unknown and explicit retry advances again',
    async (purpose) => {
      mode = 'lost-ack';
      const remove = () =>
        purpose === 'llm'
          ? llmCredentials.delete('user-a', 'openai')
          : ttsSettings.deleteKey('user-a');
      await expect(remove()).rejects.toThrow();
      expect(updates).toBe(1);
      mode = 'success';
      await remove();
      expect([...rows.values()][0].revocation_generation?.N).toBe('2');
      expect(updates).toBe(2);
    },
  );

  test.each(['llm', 'tts'] as const)(
    '%s retries only a definitive removal conflict with a fresh read',
    async (purpose) => {
      const remove = () =>
        purpose === 'llm'
          ? llmCredentials.delete('user-a', 'openai')
          : ttsSettings.deleteKey('user-a');
      conflictOnce = true;
      await remove();
      expect(updates).toBe(2);
      expect([...rows.values()][0].revocation_generation?.N).toBe('2');
      await remove();
      expect([...rows.values()][0].revocation_generation?.N).toBe('3');
    },
  );

  test.each(['llm', 'tts'] as const)(
    '%s removal stops after bounded definitive conflicts',
    async (purpose) => {
      mode = 'condition';
      const remove =
        purpose === 'llm'
          ? llmCredentials.delete('user-a', 'openai')
          : ttsSettings.deleteKey('user-a');
      await expect(remove).rejects.toThrow('DynamoDB operation failed');
      expect(updates).toBe(5);
      expect(reads).toBe(5);
      expect(rows.size).toBe(0);
    },
  );

  test.each(['llm', 'tts'] as const)(
    '%s corrupt and overflow generations do not mutate the row',
    async (purpose) => {
      const table = purpose === 'llm' ? 'vela-llm-credentials' : 'vela-tts-settings';
      const itemKey: Item =
        purpose === 'llm'
          ? { user_id: { S: 'user-a' }, provider: { S: 'openai' } }
          : { user_id: { S: 'user-a' } };
      const key = `${table}:${JSON.stringify(itemKey)}`;
      const remove = () =>
        purpose === 'llm'
          ? llmCredentials.delete('user-a', 'openai')
          : ttsSettings.deleteKey('user-a');
      for (const generation of [
        { NULL: true },
        { S: '1' },
        { N: '-1' },
        { N: '0.5' },
        { N: '0.9999999999999999999' },
        { N: '9007199254740991.00000001' },
        { N: '9007199254740992' },
        { N: '9007199254740991' },
      ]) {
        const item = {
          ...itemKey,
          revocation_generation: generation,
          encrypted_api_key: { B: 'AQ==' },
        };
        rows.set(key, item);
        updates = 0;
        await expect(remove()).rejects.toThrow();
        expect(updates).toBe(0);
        expect(rows.get(key)).toEqual(item);
      }
    },
  );

  test('reads exactly represented integral DynamoDB decimal and exponent values', async () => {
    const itemKey: Item = { user_id: { S: 'user-a' } };
    const key = `vela-tts-settings:${JSON.stringify(itemKey)}`;
    for (const [raw, expected] of [
      ['1.0', 1],
      ['1e3', 1000],
      ['9007199254740990', 9007199254740990],
    ] as const) {
      rows.set(key, { ...itemKey, revocation_generation: { N: raw } });
      expect((await ttsSettings.get('user-a'))?.revocation_generation).toBe(expected);
    }
  });

  test('LLM credential reads omit numeric timestamps', async () => {
    const itemKey: Item = { user_id: { S: 'user-a' }, provider: { S: 'openai' } };
    const key = `vela-llm-credentials:${JSON.stringify(itemKey)}`;
    rows.set(key, {
      ...itemKey,
      encrypted_api_key: { B: 'AQ==' },
      revocation_generation: { N: '0' },
      created_at: { N: '111' },
      updated_at: { N: '222' },
    });

    const item = await llmCredentials.get('user-a', 'openai');
    expect(item).toMatchObject({
      user_id: 'user-a',
      provider: 'openai',
      revocation_generation: 0,
    });
    expect(item).not.toHaveProperty('created_at');
    expect(item).not.toHaveProperty('updated_at');
  });

  test('TTS credential reads omit numeric timestamps', async () => {
    const itemKey: Item = { user_id: { S: 'user-a' } };
    const key = `vela-tts-settings:${JSON.stringify(itemKey)}`;
    rows.set(key, {
      ...itemKey,
      provider: { S: 'openai' },
      encrypted_api_key: { B: 'AQ==' },
      voice_id: { S: 'alloy' },
      model: { S: 'model' },
      revocation_generation: { N: '0' },
      created_at: { N: '111' },
      updated_at: { N: '222' },
    });

    const settings = await ttsSettings.getSettings('user-a');
    expect(settings).toMatchObject({
      user_id: 'user-a',
      provider: 'openai',
      voice_id: 'alloy',
      model: 'model',
    });
    expect(settings).not.toHaveProperty('created_at');
    expect(settings).not.toHaveProperty('updated_at');

    const fencedSettings = await ttsSettings.get('user-a');
    expect(fencedSettings).toMatchObject({
      user_id: 'user-a',
      provider: 'openai',
      voice_id: 'alloy',
      model: 'model',
      revocation_generation: 0,
    });
    expect(fencedSettings).not.toHaveProperty('created_at');
    expect(fencedSettings).not.toHaveProperty('updated_at');
  });

  test('LLM credential removal validates user_id before any wire request', async () => {
    reads = 0;
    updates = 0;
    await expect(llmCredentials.delete('', 'openai')).rejects.toThrow('user_id is required');
    expect(reads).toBe(0);
    expect(updates).toBe(0);
  });

  test('wire generation comparison preserves DynamoDB decimal precision', async () => {
    const itemKey: Item = { user_id: { S: 'user-a' }, provider: { S: 'openai' } };
    const key = `vela-llm-credentials:${JSON.stringify(itemKey)}`;
    rows.set(key, {
      ...itemKey,
      revocation_generation: { N: '9007199254740991.00000001' },
      encrypted_api_key: { B: 'AQ==' },
    });

    await expect(
      llmCredentials.put({
        user_id: 'user-a',
        provider: 'openai',
        encrypted_api_key: new Uint8Array([4]),
        expectedGeneration: 9007199254740991,
      }),
    ).rejects.toMatchObject({ name: 'CredentialConflictError' });
    expect(rows.get(key)?.encrypted_api_key?.B).toBe('AQ==');

    rows.set(key, {
      ...itemKey,
      revocation_generation: { N: '9007199254740991' },
      encrypted_api_key: { B: 'AQ==' },
    });
    await llmCredentials.put({
      user_id: 'user-a',
      provider: 'openai',
      encrypted_api_key: new Uint8Array([4]),
      expectedGeneration: 9007199254740991,
    });
    expect(rows.get(key)?.encrypted_api_key?.B).toBe('BA==');
  });

  test('LLM credential reads reject fractional fences without rounding', async () => {
    const itemKey: Item = { user_id: { S: 'user-a' }, provider: { S: 'openai' } };
    const key = `vela-llm-credentials:${JSON.stringify(itemKey)}`;
    rows.set(key, {
      ...itemKey,
      revocation_generation: { N: '0.9999999999999999999' },
      encrypted_api_key: { B: 'AQ==' },
    });
    await expect(llmCredentials.get('user-a', 'openai')).rejects.toThrow();

    rows.set(key, {
      ...itemKey,
      revocation_generation: { N: '9007199254740991' },
      encrypted_api_key: { B: 'AQ==' },
    });
    await expect(llmCredentials.get('user-a', 'openai')).resolves.toMatchObject({
      revocation_generation: 9007199254740991,
    });
  });

  test('TTS replacement removes only the legacy plaintext attribute named by REMOVE', async () => {
    const itemKey: Item = { user_id: { S: 'user-a' } };
    const key = `vela-tts-settings:${JSON.stringify(itemKey)}`;
    rows.set(key, {
      ...itemKey,
      provider: { S: 'openai' },
      revocation_generation: { N: '3' },
      encrypted_api_key: { B: 'AQ==' },
      api_key: { S: 'legacy-plaintext' },
    });

    await ttsSettings.put({
      user_id: 'user-a',
      provider: 'openai',
      encrypted_api_key: new Uint8Array([4]),
      expectedGeneration: 3,
      voice_id: 'alloy',
      model: 'model',
    });

    expect(rows.get(key)?.api_key).toBeUndefined();
    expect(rows.get(key)?.encrypted_api_key?.B).toBe('BA==');
  });

  test('safe TTS settings read excludes corrupt generation while status, DELETE, and retention fail closed', async () => {
    const itemKey: Item = { user_id: { S: 'user-a' } };
    const key = `vela-tts-settings:${JSON.stringify(itemKey)}`;
    rows.set(key, {
      ...itemKey,
      provider: { S: 'openai' },
      encrypted_api_key: { B: 'AQ==' },
      voice_id: { S: 'alloy' },
      model: { S: 'model' },
      revocation_generation: { N: '9007199254740991.00000001' },
    });
    expect(await ttsSettings.getSettings('user-a')).toMatchObject({
      provider: 'openai',
      voice_id: 'alloy',
      model: 'model',
    });
    await expect(ttsSettings.get('user-a')).rejects.toThrow();
    await expect(ttsSettings.deleteKey('user-a')).rejects.toThrow();
    // No representable expectedGeneration can equal the corrupt fence, so the
    // conditional retention write must conflict rather than silently retain.
    expect(await ttsRetain()).toBe('stale');
    expect(rows.get(key)?.revocation_generation).toEqual({ N: '9007199254740991.00000001' });
  });

  test.each(['llm', 'tts'] as const)(
    '%s stale numeric generation is rejected in one actual SDK wire attempt',
    async (purpose) => {
      const remove = () =>
        purpose === 'llm'
          ? llmCredentials.delete('user-a', 'openai')
          : ttsSettings.deleteKey('user-a');
      await remove();
      const captured = 1;
      await remove();
      const before = structuredClone([...rows.values()][0]);
      updates = 0;
      const save =
        purpose === 'llm'
          ? llmCredentials.put({
              user_id: 'user-a',
              provider: 'openai',
              encrypted_api_key: new Uint8Array([4]),
              expectedGeneration: captured,
            })
          : ttsSettings.put({
              user_id: 'user-a',
              provider: 'openai',
              encrypted_api_key: new Uint8Array([4]),
              expectedGeneration: captured,
              voice_id: 'alloy',
              model: 'model',
            });
      await expect(save).rejects.toMatchObject({ name: 'CredentialConflictError' });
      expect(updates).toBe(1);
      expect([...rows.values()][0]).toEqual(before);
    },
  );

  test.each(['llm', 'tts'] as const)(
    '%s saving against a numeric generation preserves it',
    async (purpose) => {
      const table = purpose === 'llm' ? 'vela-llm-credentials' : 'vela-tts-settings';
      const itemKey: Item =
        purpose === 'llm'
          ? { user_id: { S: 'user-a' }, provider: { S: 'openai' } }
          : { user_id: { S: 'user-a' } };
      rows.set(`${table}:${JSON.stringify(itemKey)}`, {
        ...itemKey,
        revocation_generation: { N: '3' },
      });
      if (purpose === 'llm') {
        await llmCredentials.put({
          user_id: 'user-a',
          provider: 'openai',
          encrypted_api_key: new Uint8Array([4]),
          expectedGeneration: 3,
        });
      } else {
        await ttsSettings.put({
          user_id: 'user-a',
          provider: 'openai',
          encrypted_api_key: new Uint8Array([4]),
          expectedGeneration: 3,
          voice_id: 'alloy',
          model: 'model',
        });
      }
      expect([...rows.values()][0].revocation_generation?.N).toBe('3');
      expect([...rows.values()][0].encrypted_api_key?.B).toBe('BA==');
    },
  );

  test.each(['llm', 'tts'] as const)(
    '%s same-generation saves are last-commit-wins',
    async (purpose) => {
      const first = purpose === 'llm' ? llmSave : ttsSave;
      await first();
      const second =
        purpose === 'llm'
          ? () =>
              llmCredentials.put({
                user_id: 'user-a',
                provider: 'openai',
                encrypted_api_key: new Uint8Array([9]),
                expectedGeneration: null,
              })
          : () =>
              ttsSettings.put({
                user_id: 'user-a',
                provider: 'openai',
                encrypted_api_key: new Uint8Array([9]),
                expectedGeneration: null,
                voice_id: 'alloy',
                model: 'model',
              });
      await second();
      expect([...rows.values()][0].encrypted_api_key?.B).toBe('CQ==');
    },
  );

  test('a lost TTS retention acknowledgement keeps settings through a later delete', async () => {
    await ttsSave();
    mode = 'lost-ack';
    updates = 0;
    await expect(ttsRetain()).rejects.toThrow();
    expect(updates).toBe(1);
    mode = 'success';
    await ttsSettings.deleteKey('user-a');
    const item = [...rows.values()][0];
    expect(item.encrypted_api_key).toBeUndefined();
    expect(item.voice_id?.S).toBe('new-voice');
    expect(item.model?.S).toBe('new-model');
  });
});
