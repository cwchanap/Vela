import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { parseCredentialGeneration } from '../../../vela-api/src/validation';
import { TTS_PROVIDERS } from '@vela/common/contracts/tts';
import { SYNTHETIC_USER_A, SYNTHETIC_USER_B } from './syntheticEnv';

type Purpose = 'llm' | 'tts';
type Slot = { generation: number | null; key: string | null };
const providers = ['google', 'openai', 'anthropic', 'openrouter'] as const;
const users = [SYNTHETIC_USER_A.userId, SYNTHETIC_USER_B.userId];

/** Local endpoint keeps processing held work after browser cancellation. */
export async function startFenceServer(purpose: Purpose, initialKey: string | null = null) {
  const slots = new Map<string, Slot>();
  // TTS credentials are one row per user; retention is valid only for the
  // provider that owns the stored key. New rows default to the same provider
  // the read contract uses before settings are saved.
  const ttsProviders = new Map<string, string>();
  const ttsProviderFor = (subject: string) => ttsProviders.get(subject) ?? 'elevenlabs';
  const slot = (subject: string, provider = 'google'): Slot => {
    const key = `${subject}:${purpose === 'tts' ? 'tts' : provider}`;
    let value = slots.get(key);
    if (!value) {
      value = {
        generation: null,
        key: subject === SYNTHETIC_USER_A.userId && provider === 'google' ? initialKey : null,
      };
      slots.set(key, value);
    }
    return value;
  };
  const requests: Array<{ subject: string; provider: string; method: string }> = [];
  let start!: () => void;
  let release!: () => void;
  let finish!: (_status: number) => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const finished = new Promise<number>((resolve) => {
    finish = resolve;
  });
  let holdMode: 'save-before' | 'save-after' | 'read' | null = null;
  const send = (res: ServerResponse, status: number, value: unknown, heldRead = false) => {
    res.writeHead(status, {
      'content-type': 'application/json',
      ...(heldRead ? { 'x-fence-held-read': 'true' } : {}),
    });
    res.end(JSON.stringify(value));
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const subject = req.headers['x-synthetic-subject'];
      if (typeof subject !== 'string' || !users.includes(subject)) {
        return send(res, 401, { error: 'Unauthorized' });
      }
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const provider = purpose === 'llm' ? (pathname.split('/').at(-1) ?? '') : 'google';
      if (
        purpose === 'llm' &&
        req.method !== 'GET' &&
        !providers.includes(provider as (typeof providers)[number])
      ) {
        return send(res, 400, { error: 'Unsupported provider' });
      }
      const current = slot(subject, provider);
      const focused =
        subject === SYNTHETIC_USER_A.userId && (purpose === 'tts' || provider === 'google');
      requests.push({
        subject,
        provider: req.method === 'GET' ? '*' : provider,
        method: req.method ?? '',
      });
      if (req.method === 'GET') {
        const snapshot =
          purpose === 'llm'
            ? {
                configuredProviders: providers.filter((name) => slot(subject, name).key !== null),
                revocationGenerations: Object.fromEntries(
                  providers.map((name) => [name, slot(subject, name).generation]),
                ),
              }
            : {
                provider: ttsProviderFor(subject),
                voiceId: 'ErXwobaYiN019PkySvjV',
                model: 'eleven_v4',
                hasApiKey: current.key !== null,
                revocationGeneration: current.generation,
              };
        const held = subject === SYNTHETIC_USER_A.userId && holdMode === 'read';
        if (held) {
          holdMode = null;
          start();
          await released;
          finish(200);
        }
        return send(res, 200, snapshot, held);
      }
      if (req.method === 'DELETE') {
        current.generation = (current.generation ?? 0) + 1;
        current.key = null;
        return send(
          res,
          200,
          purpose === 'llm' ? { provider, configured: false } : { success: true },
        );
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        let text = '';
        for await (const chunk of req) text += chunk;
        const body = JSON.parse(text) as {
          apiKey?: unknown;
          provider?: unknown;
          expectedGeneration: unknown;
        };
        const providerName = typeof body.provider === 'string' ? body.provider : '';
        const providedKey = typeof body.apiKey === 'string' && body.apiKey.trim().length > 0;
        if (purpose === 'tts' && !TTS_PROVIDERS.some((name) => name === providerName)) {
          return send(res, 400, { error: 'Invalid provider' });
        }
        const expected = parseCredentialGeneration(body.expectedGeneration);
        if (expected === undefined) return send(res, 400, { error: 'Invalid generation' });
        if (focused && holdMode === 'save-before') {
          holdMode = null;
          start();
          await released;
        }
        if (expected !== current.generation) {
          if (focused) finish(409);
          const error =
            purpose === 'llm'
              ? 'Credential changed. Refresh and try again.'
              : providedKey
                ? 'TTS settings changed. Refresh and try again.'
                : 'TTS settings changed while saving. Please reload and try again.';
          return send(res, 409, { error });
        }
        if (purpose === 'tts') {
          if (!providedKey && (current.key === null || ttsProviderFor(subject) !== providerName)) {
            if (focused) finish(400);
            return send(res, 400, {
              error: 'TTS API key required. Enter a key for this provider.',
              code: 'tts_not_configured',
            });
          }
          if (providedKey) {
            current.key = (body.apiKey as string).trim();
            ttsProviders.set(subject, providerName);
          }
        } else {
          current.key = typeof body.apiKey === 'string' ? body.apiKey : null;
        }
        if (focused && holdMode === 'save-after') {
          holdMode = null;
          start();
          await released;
        }
        if (focused) finish(200);
        return send(
          res,
          200,
          purpose === 'llm' ? { provider, configured: true } : { success: true },
        );
      }
      return send(res, 404, {});
    })().catch(() => send(res, 500, {}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Local server did not bind');
  return {
    url: `http://127.0.0.1:${address.port}`,
    hold(mode: 'save-before' | 'save-after' | 'read' = 'save-before') {
      holdMode = mode;
    },
    started,
    release,
    finished,
    requests,
    slot(subject: string, provider = 'google') {
      return { ...slot(subject, provider) };
    },
    get key() {
      return slot(SYNTHETIC_USER_A.userId).key;
    },
    get generation() {
      return slot(SYNTHETIC_USER_A.userId).generation;
    },
    async close() {
      server.close();
      await once(server, 'close');
    },
  };
}
