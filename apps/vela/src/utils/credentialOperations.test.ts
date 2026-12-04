import { afterEach, describe, expect, it, vi } from 'vitest';
import { onlineManager, QueryClient, QueryObserver } from '@tanstack/vue-query';
import { refreshCredentialMetadata, settledCredentialMetadata } from './credentialOperations';

const deferred = <T>() => {
  let resolve!: (_value: T | PromiseLike<T>) => void;
  let reject!: (_reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe('refreshCredentialMetadata', () => {
  it('scopes both invalidations to the exact credential key', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = ['credentials', 'user-1'];
    client.setQueryData(key, 'stale');
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    await refreshCredentialMetadata<string>(client, key);

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: key, exact: true, refetchType: 'none' });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: key, exact: true });
    client.clear();
  });
});

describe('settledCredentialMetadata', () => {
  const createClient = () =>
    new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });

  afterEach(() => {
    onlineManager.setOnline(true);
  });

  it('returns the verified snapshot once in-flight work settles', async () => {
    const client = createClient();
    const key = ['credentials', 'user-1'];
    client.setQueryData(key, 'cached');
    await expect(settledCredentialMetadata<string>(client, key)).resolves.toBe('cached');
    client.clear();
  });

  it('never consumes an invalidated snapshot as a confirmed result', async () => {
    const client = createClient();
    const key = ['credentials', 'user-1'];
    client.setQueryData(key, 'stale');
    // Invalidated without a replacement fetch: the cached data may already be
    // superseded, so the read is inconclusive rather than the old value.
    await client.invalidateQueries({ queryKey: key, refetchType: 'none' });
    await expect(settledCredentialMetadata<string>(client, key)).resolves.toBeUndefined();
    client.clear();
  });

  it('waits for a tracked refresh registered during the drain and returns its snapshot', async () => {
    const client = createClient();
    const key = ['credentials', 'user-1'];
    const gates = [deferred<string>(), deferred<string>()];
    let call = 0;
    const queryFn = vi.fn(() => gates[call++]!.promise);
    // An active observer makes invalidateQueries refetch, like the page query.
    const observer = new QueryObserver(client, { queryKey: key, queryFn });
    const unsubscribe = observer.subscribe(() => {});
    try {
      const settled = settledCredentialMetadata<string>(client, key);
      // A Settings-style tracked refresh lands while the drain awaits the
      // first read: it cancels that read and queues a replacement fetch.
      const tracked = refreshCredentialMetadata<string>(client, key);
      gates[0]!.resolve('stale');
      gates[1]!.resolve('fresh');
      await expect(tracked).resolves.toBe('fresh');
      await expect(settled).resolves.toBe('fresh');
    } finally {
      unsubscribe();
      client.clear();
    }
  });

  it('stops waiting at the timeout without cancelling the shared fetch', async () => {
    const client = createClient();
    const key = ['credentials', 'user-1'];
    const gate = deferred<string>();
    const pending = client.fetchQuery({ queryKey: key, queryFn: () => gate.promise });
    void pending.catch(() => {});
    await expect(
      settledCredentialMetadata<string>(client, key, { timeoutMs: 50 }),
    ).resolves.toBeUndefined();
    // The fetch stays owned by the query for its other consumers.
    expect(client.getQueryState(key)?.fetchStatus).toBe('fetching');
    gate.resolve('late');
    await expect(pending).resolves.toBe('late');
    client.clear();
  });

  it('does not hang on an offline-paused fetch and leaves it for reconnect', async () => {
    onlineManager.setOnline(false);
    const client = createClient();
    const key = ['credentials', 'user-1'];
    const gate = deferred<string>();
    const pending = client.fetchQuery({ queryKey: key, queryFn: () => gate.promise });
    void pending.catch(() => {});
    expect(client.getQueryState(key)?.fetchStatus).toBe('paused');
    await expect(
      settledCredentialMetadata<string>(client, key, { timeoutMs: 50 }),
    ).resolves.toBeUndefined();
    // Still paused rather than cancelled back to idle.
    expect(client.getQueryState(key)?.fetchStatus).toBe('paused');
    client.clear();
  });

  it('does not cancel a tracked replacement read when a waiter times out', async () => {
    const client = createClient();
    const key = ['credentials', 'user-1'];
    const gates = [deferred<string>(), deferred<string>()];
    let call = 0;
    const queryFn = vi.fn(() => gates[call++]!.promise);
    // An active observer makes invalidateQueries refetch, like the page query.
    const observer = new QueryObserver(client, { queryKey: key, queryFn });
    const unsubscribe = observer.subscribe(() => {});
    try {
      // The waiter drains the subscribe-triggered read; a Settings-style
      // tracked refresh supersedes it with a replacement fetch.
      const waiter = settledCredentialMetadata<string>(client, key, { timeoutMs: 50 });
      const tracked = refreshCredentialMetadata<string>(client, key);
      await expect(waiter).resolves.toBeUndefined();
      // Only this waiter's own wait ended: the shared replacement fetch must
      // still deliver its result to the tracked refresh.
      gates[1]!.resolve('fresh');
      await expect(tracked).resolves.toBe('fresh');
      gates[0]!.resolve('stale');
    } finally {
      unsubscribe();
      client.clear();
    }
  });

  it('never accepts cancellation-reverted data as a settled snapshot', async () => {
    const client = createClient();
    const key = ['credentials', 'user-1'];
    client.setQueryData(key, 'v1');
    const gate = deferred<string>();
    const observer = new QueryObserver(client, {
      queryKey: key,
      queryFn: () => gate.promise,
      staleTime: Number.POSITIVE_INFINITY,
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      // A plain refetch keeps the last confirmed data underneath: cancelling
      // it with revert would resurrect 'v1' as a clean snapshot for the next
      // waiter. The first waiter must only stop waiting, not cancel.
      void observer.refetch();
      const first = settledCredentialMetadata<string>(client, key, { timeoutMs: 50 });
      await expect(first).resolves.toBeUndefined();
      const second = settledCredentialMetadata<string>(client, key, { timeoutMs: 1_000 });
      gate.resolve('v2');
      await expect(second).resolves.toBe('v2');
    } finally {
      unsubscribe();
      client.clear();
    }
  });
});

describe('TTS retention operation reload', () => {
  afterEach(() => {
    sessionStorage.clear();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('restores a pending retention as unknown for its subject and provider after reload', async () => {
    const first = await import('./credentialOperations');
    const key = first.ttsCredentialOperationKey('reload-subject');
    expect(first.beginCredentialOperation(key, 'save', true, 'elevenlabs')).not.toBeNull();
    expect(sessionStorage.getItem('vela:tts-retention:reload-subject')).toBe('elevenlabs');

    vi.resetModules();
    const reloaded = await import('./credentialOperations');
    expect(reloaded.ttsRetentionOperations(key)).toEqual([
      { provider: 'elevenlabs', operation: 'uncertain' },
    ]);
    expect(reloaded.beginCredentialOperation(key, 'save', false, 'elevenlabs')).toBeNull();
    const replacement = reloaded.beginCredentialOperation(key, 'save', false, 'openai');
    expect(replacement).not.toBeNull();
    reloaded.endCredentialOperation(key, replacement!);
    const removal = reloaded.beginCredentialOperation(key, 'remove');
    expect(removal).not.toBeNull();
    reloaded.confirmCredentialRemoval(key, removal!);
    // The confirmed removal retires the restored uncertain retention: its
    // generation is fenced server-side, so the provider is no longer blocked
    // and the reload marker is cleared.
    expect(sessionStorage.getItem('vela:tts-retention:reload-subject')).toBeNull();
    reloaded.endCredentialOperation(key, removal!);
    const settled = reloaded.beginCredentialOperation(key, 'save', false, 'elevenlabs');
    expect(settled).not.toBeNull();
    reloaded.endCredentialOperation(key, settled!);
    expect(reloaded.ttsRetentionOperations(reloaded.ttsCredentialOperationKey('other'))).toEqual(
      [],
    );
  });

  it('does not restore a definitively settled retention', async () => {
    const first = await import('./credentialOperations');
    const key = first.ttsCredentialOperationKey('settled-subject');
    const token = first.beginCredentialOperation(key, 'save', true, 'elevenlabs');
    expect(token).not.toBeNull();
    first.endCredentialOperation(key, token!);
    vi.resetModules();
    const reloaded = await import('./credentialOperations');
    expect(reloaded.ttsRetentionOperations(key)).toEqual([]);
  });

  it('fails closed for TTS saves when session storage cannot be read or written', async () => {
    const operations = await import('./credentialOperations');
    const key = operations.ttsCredentialOperationKey('unavailable-storage');
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    expect(operations.beginCredentialOperation(key, 'save', false, 'openai')).toBeNull();
    getItem.mockRestore();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    expect(operations.beginCredentialOperation(key, 'save', true, 'elevenlabs')).toBeNull();
  });

  it('fails closed for a corrupt retention marker', async () => {
    const operations = await import('./credentialOperations');
    const key = operations.ttsCredentialOperationKey('corrupt-marker');
    sessionStorage.setItem('vela:tts-retention:corrupt-marker', '');
    expect(operations.ttsCredentialStateAvailable(key)).toBe(false);
    expect(operations.beginCredentialOperation(key, 'save', false, 'openai')).toBeNull();
    expect(operations.beginCredentialOperation(key, 'remove')).not.toBeNull();
  });
});
