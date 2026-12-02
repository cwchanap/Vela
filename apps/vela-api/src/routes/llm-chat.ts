import { Hono } from 'hono';
import { collectStream, createLlmProvider } from '../llm/factory';
import { normalizeLlmRequest } from '../llm/normalize';
import { CHAT_MAX_TOKENS } from '../llm/types';
import { requireAuth, type AuthContext } from '../middleware/auth';
import type { Env } from '../types';
import { LLMBridgeRequestSchema } from '../validation';
import { resolveLlmApiKey } from '../credentials';
import { sanitizeError } from '../utils/sanitize-error';

const llmChat = new Hono<{ Bindings: Env } & AuthContext>();

// Authentication precedes validation and every upstream call: this endpoint
// spends real provider quota, so anonymous requests must never reach a vendor.
llmChat.use('*', requireAuth);

llmChat.post('/', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON' }, 400);
  }

  const parsed = LLMBridgeRequestSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return c.json(
      { error: issue ? `${issue.path.join('.')}: ${issue.message}` : 'Invalid request' },
      400,
    );
  }

  const normalized = normalizeLlmRequest(parsed.data);
  if (!normalized.ok) {
    return c.json({ error: normalized.error }, 400);
  }
  const { provider, model, effort, system, messages } = normalized.value;

  const userId = c.get('userId');
  if (!userId) {
    return c.json({ error: 'Unauthorized: User ID not found' }, 401);
  }

  let apiKey: string | null;
  try {
    apiKey = await resolveLlmApiKey(userId, provider);
  } catch (error) {
    console.error('Resolve LLM credential failed', sanitizeError(error, 'credential_resolve'));
    return c.json({ error: 'Credential service unavailable' }, 503);
  }
  if (!apiKey) {
    return c.json(
      {
        error: 'LLM API key not configured. Add a key in Settings.',
        code: 'llm_not_configured',
      },
      400,
    );
  }

  try {
    const response = await collectStream(
      createLlmProvider(provider).stream({
        model,
        effort,
        system,
        messages,
        apiKey,
        // Caller values above the chat budget are capped, never forwarded.
        maxTokens: Math.min(parsed.data.maxTokens ?? CHAT_MAX_TOKENS, CHAT_MAX_TOKENS),
        signal: c.req.raw.signal,
        // Previous OpenRouter attribution defaults preserved: request URL and
        // the deployed APP_NAME when the caller omits them.
        referer: parsed.data.referer || c.req.url,
        appName: parsed.data.appName || c.env.APP_NAME,
      }),
    );
    return c.json(response);
  } catch (error) {
    // Adapters sanitize every failure to provider + status before it becomes
    // an error event, so this message carries no vendor data or keys.
    return c.json({ error: error instanceof Error ? error.message : 'LLM request failed' }, 502);
  }
});

// Temporary compatibility for pre-cutover clients: no server-key fallbacks
// exist, so the legacy probe must report an empty list instead of 404ing.
llmChat.get('/capabilities', (c) => c.json({ serverKeyProviders: [] }));

export { llmChat };
