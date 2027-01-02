import { Hono } from 'hono';
import {
  LLM_PROVIDERS,
  type LlmProvider,
  type RevocationGeneration,
} from '@vela/common/contracts/llm';
import { encryptApiKey, CredentialValidationError } from '../credentials';
import { llmCredentials as llmCredentialsDB } from '../dynamodb';
import { requireAuth, type AuthContext } from '../middleware/auth';
import { extractErrorName, sanitizeError } from '../utils/sanitize-error';
import { parseCredentialGeneration } from '../validation';

const credentials = new Hono<AuthContext>();

credentials.use('*', requireAuth);

function parseProvider(value: string): LlmProvider | null {
  return (LLM_PROVIDERS as readonly string[]).includes(value) ? (value as LlmProvider) : null;
}

function logCredentialError(message: string, error: unknown, category: string) {
  console.error(message, sanitizeError(error, category));
}

credentials.get('/llm', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const userId = c.get('userId');
  if (!userId) {
    return c.json({ error: 'Unauthorized: User ID not found' }, 401);
  }

  try {
    const rows = await llmCredentialsDB.listMetadata(userId);
    const revocationGenerations = Object.fromEntries(
      LLM_PROVIDERS.map((provider) => [
        provider,
        rows.find((row) => row.provider === provider)?.generation ?? null,
      ]),
    ) as Record<LlmProvider, RevocationGeneration>;
    const configuredProviders = LLM_PROVIDERS.filter((provider) =>
      rows.some((row) => row.provider === provider && row.configured),
    );
    return c.json({ configuredProviders, revocationGenerations });
  } catch (error) {
    logCredentialError('List LLM credentials failed', error, 'credential_store');
    return c.json({ error: 'Credential service unavailable' }, 503);
  }
});

credentials.put('/llm/:provider', async (c) => {
  const userId = c.get('userId');
  if (!userId) {
    return c.json({ error: 'Unauthorized: User ID not found' }, 401);
  }

  const provider = parseProvider(c.req.param('provider'));
  if (!provider) {
    return c.json({ error: 'Unsupported LLM provider' }, 400);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid API key' }, 400);
  }
  const apiKey =
    typeof body === 'object' && body !== null && 'apiKey' in body
      ? (body as { apiKey: unknown }).apiKey
      : undefined;
  if (typeof apiKey !== 'string') {
    return c.json({ error: 'Invalid API key' }, 400);
  }
  const expectedGeneration = parseCredentialGeneration(
    typeof body === 'object' && body !== null && 'expectedGeneration' in body
      ? body.expectedGeneration
      : undefined,
  );
  if (expectedGeneration === undefined) {
    return c.json({ error: 'Invalid credential generation' }, 400);
  }

  let ciphertext: Uint8Array;
  try {
    ciphertext = await encryptApiKey({ userId, purpose: 'llm', provider }, apiKey);
  } catch (error) {
    if (error instanceof CredentialValidationError) {
      return c.json({ error: 'Invalid API key' }, 400);
    }
    logCredentialError('Encrypt LLM credential failed', error, 'credential_crypto');
    return c.json({ error: 'Credential service unavailable', mutationOutcome: 'not_started' }, 503);
  }

  try {
    await llmCredentialsDB.put({
      user_id: userId,
      provider,
      encrypted_api_key: ciphertext,
      expectedGeneration,
    });
  } catch (error) {
    if (
      ['CredentialConflictError', 'ConditionalCheckFailedException'].includes(
        extractErrorName(error),
      )
    ) {
      return c.json({ error: 'Credential changed. Refresh and try again.' }, 409);
    }
    logCredentialError('Store LLM credential failed', error, 'credential_store');
    return c.json({ error: 'Credential service unavailable', mutationOutcome: 'unknown' }, 503);
  }

  return c.json({ provider, configured: true });
});

credentials.delete('/llm/:provider', async (c) => {
  const userId = c.get('userId');
  if (!userId) {
    return c.json({ error: 'Unauthorized: User ID not found' }, 401);
  }

  const provider = parseProvider(c.req.param('provider'));
  if (!provider) {
    return c.json({ error: 'Unsupported LLM provider' }, 400);
  }

  try {
    await llmCredentialsDB.delete(userId, provider);
  } catch (error) {
    logCredentialError('Delete LLM credential failed', error, 'credential_store');
    return c.json({ error: 'Credential service unavailable', mutationOutcome: 'unknown' }, 503);
  }

  return c.json({ provider, configured: false });
});

export { credentials };
