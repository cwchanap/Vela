import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';

type Purpose = 'llm' | 'tts';

/** Local HTTP endpoint keeps processing a held save after browser cancellation. */
export async function startFenceServer(purpose: Purpose, initialKey: string | null = null) {
  let generation: number | null = null;
  let key: string | null = initialKey;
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
  const send = (res: ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      if (req.method === 'GET') {
        const snapshot =
          purpose === 'llm'
            ? {
                configuredProviders: key ? ['google'] : [],
                revocationGenerations: {
                  google: generation,
                  openai: null,
                  anthropic: null,
                  openrouter: null,
                },
              }
            : {
                provider: 'elevenlabs',
                voiceId: 'ErXwobaYiN019PkySvjV',
                model: 'eleven_v4',
                hasApiKey: key !== null,
                revocationGeneration: generation,
              };
        if (holdMode === 'read') {
          holdMode = null;
          start();
          await released;
          finish(200);
        }
        return send(res, 200, snapshot);
      }
      if (req.method === 'DELETE') {
        generation = (generation ?? 0) + 1;
        key = null;
        return send(
          res,
          200,
          purpose === 'llm' ? { provider: 'google', configured: false } : { success: true },
        );
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        let text = '';
        for await (const chunk of req) text += chunk;
        const body = JSON.parse(text) as { apiKey: string; expectedGeneration: number | null };
        if (holdMode === 'save-before') {
          holdMode = null;
          start();
          await released;
        }
        if (body.expectedGeneration !== generation) {
          finish(409);
          return send(res, 409, { error: 'Credential changed. Refresh and try again.' });
        }
        key = body.apiKey;
        if (holdMode === 'save-after') {
          holdMode = null;
          start();
          await released;
        }
        finish(200);
        return send(
          res,
          200,
          purpose === 'llm' ? { provider: 'google', configured: true } : { success: true },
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
    get key() {
      return key;
    },
    get generation() {
      return generation;
    },
    async close() {
      server.close();
      await once(server, 'close');
    },
  };
}
