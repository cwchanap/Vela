import { reactive } from 'vue';
import { hashKey, type QueryClient, type QueryKey } from '@tanstack/vue-query';
import { TTS_PROVIDERS } from '@vela/common';

export type CredentialOperation = 'save' | 'remove' | 'uncertain';

type OperationState = {
  operation: CredentialOperation;
  token: symbol;
  previous?: OperationState | undefined;
  retainAfterRemoval: boolean;
  retentionProvider?: string | undefined;
};

// Keep pending and uncertain operations across component remounts.
const inFlightOperations = reactive(new Map<string, OperationState>());

export const llmCredentialOperationKey = (userId: string, provider: string): string =>
  `llm:${userId}:${provider}`;

// TTS settings are a single per-user record, so the user id is the credential key.
export const ttsCredentialOperationKey = (userId: string): string => `tts:${userId}`;

const retentionStorageKey = (key: string) => `vela:tts-retention:${key.slice(4)}`;

// A reload cannot prove that a dispatched settings-only write has settled.
export const ttsCredentialStateAvailable = (key: string): boolean => {
  try {
    const provider = sessionStorage.getItem(retentionStorageKey(key));
    if (provider !== null && !TTS_PROVIDERS.some((candidate) => candidate === provider))
      return false;
    if (provider !== null && !inFlightOperations.has(key)) {
      inFlightOperations.set(key, {
        operation: 'uncertain',
        token: Symbol('restored retention'),
        retainAfterRemoval: true,
        retentionProvider: provider,
      });
    }
    return true;
  } catch {
    return false;
  }
};

export const ttsRetentionOperations = (key: string) => {
  ttsCredentialStateAvailable(key);
  const retentions: { provider: string; operation: CredentialOperation }[] = [];
  let current = inFlightOperations.get(key);
  while (current) {
    if (current.retainAfterRemoval && current.retentionProvider) {
      retentions.push({ provider: current.retentionProvider, operation: current.operation });
    }
    current = current.previous;
  }
  return retentions;
};

export const canReplaceTtsCredential = (key: string, provider: string): boolean => {
  if (!ttsCredentialStateAvailable(key)) return false;
  let current = inFlightOperations.get(key);
  if (!current) return true;
  while (current) {
    if (
      !current.retainAfterRemoval ||
      !current.retentionProvider ||
      current.retentionProvider === provider ||
      current.operation === 'remove'
    )
      return false;
    current = current.previous;
  }
  return true;
};

/** A removal may supersede a save or uncertain operation, never another removal. */
export const beginCredentialOperation = (
  key: string,
  operation: 'save' | 'remove',
  retainAfterRemoval = false,
  provider?: string,
): symbol | null => {
  if (key.startsWith('tts:') && !ttsCredentialStateAvailable(key) && operation === 'save')
    return null;
  const current = inFlightOperations.get(key);
  if (
    current &&
    (current.operation === 'remove' ||
      (operation === 'save' &&
        (retainAfterRemoval || !provider || !canReplaceTtsCredential(key, provider))))
  )
    return null;
  if (retainAfterRemoval && provider && key.startsWith('tts:')) {
    try {
      sessionStorage.setItem(retentionStorageKey(key), provider);
    } catch {
      return null;
    }
  }
  const token = Symbol(operation);
  inFlightOperations.set(key, {
    operation,
    token,
    previous: current,
    retainAfterRemoval,
    retentionProvider: retainAfterRemoval ? provider : undefined,
  });
  return token;
};

export const isCurrentCredentialOperation = (key: string, token: symbol): boolean =>
  inFlightOperations.get(key)?.token === token;

/** Only a confirmed removal can retire a save before its handler finishes. */
export const credentialOperationHasConfirmedRemoval = (key: string, token: symbol): boolean => {
  let current = inFlightOperations.get(key);
  while (current) {
    if (current.token === token) return false;
    current = current.previous;
  }
  return true;
};

export const endCredentialOperation = (key: string, token: symbol): void => {
  const current = inFlightOperations.get(key);
  if (!current) return;
  let ending: OperationState | undefined = current;
  while (ending && ending.token !== token) ending = ending.previous;
  if (ending?.retainAfterRemoval && ending.retentionProvider && key.startsWith('tts:')) {
    try {
      sessionStorage.removeItem(retentionStorageKey(key));
    } catch {
      // A stale marker blocks the same provider rather than claiming settlement.
    }
  }
  if (current.token === token) {
    if (current.previous) inFlightOperations.set(key, current.previous);
    else inFlightOperations.delete(key);
    return;
  }
  let parent = current;
  while (parent.previous) {
    if (parent.previous.token === token) {
      parent.previous = parent.previous.previous;
      return;
    }
    parent = parent.previous;
  }
};

export const markCredentialOperationUncertain = (key: string, token: symbol): void => {
  let current = inFlightOperations.get(key);
  while (current) {
    if (current.token === token) {
      current.operation = 'uncertain';
      return;
    }
    current = current.previous;
  }
};

export const confirmCredentialRemoval = (key: string, token: symbol): void => {
  const current = inFlightOperations.get(key);
  if (current?.token !== token) return;
  // A confirmed removal advances the revocation fence, so every save still
  // tracked below it carries a generation the server now rejects: retire the
  // whole tail — including settings-only retention ops and their reload
  // markers — instead of preserving warnings for writes that cannot commit.
  current.previous = undefined;
  if (key.startsWith('tts:')) {
    try {
      sessionStorage.removeItem(retentionStorageKey(key));
    } catch {
      // Best-effort: a stale marker only re-blocks the same provider.
    }
  }
};

export const credentialOperationInFlight = (key: string): CredentialOperation | undefined => {
  if (key.startsWith('tts:')) ttsCredentialStateAvailable(key);
  return inFlightOperations.get(key)?.operation;
};

/** Reset process-local credential operation state; tests use this between independent sessions. */
export const resetCredentialOperations = (): void => {
  inFlightOperations.clear();
};

type QueuedRefresh = { count: number; settled: Promise<void>; resolve: () => void };
const queuedRefreshes = new WeakMap<QueryClient, Map<string, QueuedRefresh>>();
const activeRefreshes = new WeakMap<QueryClient, Map<string, Set<Promise<unknown>>>>();

export const credentialMetadataRefreshQueued = (client: QueryClient, key: QueryKey): boolean =>
  queuedRefreshes.get(client)?.has(hashKey(key)) ?? false;

/** Wait outside a tracked refresh: queued reads themselves wait for that refresh. */
export async function reconcileQueuedCredentialMetadata<T>(
  client: QueryClient,
  queryKey: QueryKey,
  refreshed: T | undefined,
): Promise<T | undefined> {
  const hash = hashKey(queryKey);
  let queued = queuedRefreshes.get(client)?.get(hash);
  if (!queued) return refreshed;
  while (queued) {
    await queued.settled;
    queued = queuedRefreshes.get(client)?.get(hash);
  }
  const state = client.getQueryState<T>(queryKey);
  return state?.status === 'success' && !state.isInvalidated && state.fetchStatus === 'idle'
    ? state.data
    : undefined;
}

const CREDENTIAL_METADATA_SETTLE_TIMEOUT_MS = 30_000;

/** Tracked refreshes or an in-flight fetch still owed for the query key. */
const credentialMetadataPending = (client: QueryClient, queryKey: QueryKey): boolean => {
  const hash = hashKey(queryKey);
  if (queuedRefreshes.get(client)?.has(hash)) return true;
  if (activeRefreshes.get(client)?.get(hash)?.size) return true;
  const query = client.getQueryCache().find({ queryKey, exact: true });
  return !!query && query.state.fetchStatus !== 'idle';
};

/**
 * A snapshot is consumable only while it is a successful, non-invalidated
 * result with no fetch in flight; anything else may still be superseded, so
 * undefined means inconclusive rather than confirmed data. Offline callers
 * may also accept a paused fetch: it cannot produce fresher data until
 * reconnect, so the last confirmed result is still the best available.
 */
const credentialMetadataSnapshot = <T>(
  client: QueryClient,
  queryKey: QueryKey,
  allowPausedFetch = false,
): T | undefined => {
  const state = client.getQueryState<T>(queryKey);
  if (state?.status !== 'success' || state.isInvalidated) return undefined;
  if (state.fetchStatus === 'idle') return state.data;
  return allowPausedFetch && state.fetchStatus === 'paused' ? state.data : undefined;
};

/**
 * The last confirmed snapshot without draining pending work. Use instead of
 * a refetch that could only pause while offline; never waits and never
 * cancels shared fetches.
 */
export const cachedCredentialMetadata = <T>(
  client: QueryClient,
  queryKey: QueryKey,
): T | undefined => credentialMetadataSnapshot<T>(client, queryKey, true);

/**
 * Wait until every tracked refresh and in-flight fetch for the query has
 * settled, including reads still queued behind an earlier refresh. A caller
 * awaiting its own refetch can treat a cancelled refresh as final only after
 * this returns. Never call from inside a tracked refresh: awaiting its own
 * promise would deadlock.
 */
export async function settleCredentialMetadata(
  client: QueryClient,
  queryKey: QueryKey,
): Promise<void> {
  const hash = hashKey(queryKey);
  for (;;) {
    const queued = queuedRefreshes.get(client)?.get(hash);
    if (queued) {
      await queued.settled;
      continue;
    }
    const refreshes = activeRefreshes.get(client)?.get(hash);
    if (refreshes?.size) {
      await Promise.all([...refreshes]);
      continue;
    }
    const query = client.getQueryCache().find({ queryKey, exact: true });
    if (!query || query.state.fetchStatus === 'idle' || !query.promise) return;
    await query.promise.catch(() => {});
  }
}

/**
 * Drain tracked refreshes and in-flight fetches for `queryKey`, then return
 * the query's data only from a consumable snapshot: successful,
 * non-invalidated and idle. Work registering during the drain — for example
 * a Settings save superseding the caller's own refetch — is awaited too, and
 * the state is rechecked at consume time so a mid-drain invalidation can
 * never hand back pre-invalidation data. A snapshot that never becomes
 * consumable yields undefined: inconclusive, never a confirmed miss.
 *
 * Bounded by `timeoutMs`: a fetch that cannot settle (an offline pause or a
 * wedged request) leaves this caller inconclusive rather than stale. The
 * shared fetch is never cancelled — it belongs to every consumer, and a
 * revert would resurrect pre-fetch data as a clean snapshot for the next
 * waiter.
 */
export async function settledCredentialMetadata<T>(
  client: QueryClient,
  queryKey: QueryKey,
  options?: { timeoutMs?: number },
): Promise<T | undefined> {
  const timeoutMs = options?.timeoutMs ?? CREDENTIAL_METADATA_SETTLE_TIMEOUT_MS;
  let stopped = false;
  const consume = (async (): Promise<T | undefined> => {
    try {
      for (;;) {
        if (stopped) return undefined;
        await settleCredentialMetadata(client, queryKey);
        const data = credentialMetadataSnapshot<T>(client, queryKey);
        if (data !== undefined) return data;
        if (!credentialMetadataPending(client, queryKey)) return undefined;
      }
    } catch {
      return undefined;
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  const result = await Promise.race([
    consume.then((data) => ({ kind: 'data' as const, data })),
    expired.then(() => ({ kind: 'timeout' as const })),
  ]);
  clearTimeout(timer);
  if (result.kind === 'data') return result.data;
  // Per-waiter bound only: stop waiting and report inconclusive. The in-
  // flight fetch stays owned by the query for its other consumers.
  stopped = true;
  return undefined;
}

/** Retention can commit after DELETE, so wait for its newer read before refetching. */
export async function refreshCredentialMetadataAfterCurrent<T>(
  client: QueryClient,
  queryKey: QueryKey,
): Promise<T | undefined> {
  let pending = queuedRefreshes.get(client);
  if (!pending) {
    pending = new Map();
    queuedRefreshes.set(client, pending);
  }
  const hash = hashKey(queryKey);
  let queued = pending.get(hash);
  if (!queued) {
    let resolve!: () => void;
    const settled = new Promise<void>((done) => (resolve = done));
    queued = { count: 0, settled, resolve };
    pending.set(hash, queued);
  }
  queued.count++;
  // An earlier read may succeed while a later retention refresh is still owed.
  const unsubscribe = client.getQueryCache().subscribe((event) => {
    if (
      event.type === 'updated' &&
      event.action.type === 'success' &&
      event.query.queryHash === hash
    ) {
      event.query.invalidate();
    }
  });
  try {
    void client.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
    while (true) {
      const refreshes = activeRefreshes.get(client)?.get(hash);
      if (refreshes?.size) {
        await Promise.all([...refreshes]);
        continue;
      }
      const query = client.getQueryCache().find({ queryKey, exact: true });
      if (!query || query.state.fetchStatus === 'idle' || !query.promise) break;
      await query.promise.catch(() => {});
    }
    unsubscribe();
    return await refreshCredentialMetadata<T>(client, queryKey);
  } finally {
    unsubscribe();
    queued.count--;
    if (!queued.count) {
      pending.delete(hash);
      queued.resolve();
    }
  }
}

/** Invalidate before cancel so a reverted snapshot cannot become write-ready. */
export function refreshCredentialMetadata<T>(
  client: QueryClient,
  queryKey: QueryKey,
): Promise<T | undefined> {
  let byKey = activeRefreshes.get(client);
  if (!byKey) {
    byKey = new Map();
    activeRefreshes.set(client, byKey);
  }
  const hash = hashKey(queryKey);
  let refreshes = byKey.get(hash);
  if (!refreshes) {
    refreshes = new Set();
    byKey.set(hash, refreshes);
  }
  const tracked = refreshes;
  const promise = (async () => {
    try {
      void client.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
      await client.cancelQueries({ queryKey, exact: true }, { revert: false });
      await client.invalidateQueries({ queryKey, exact: true });
      const state = client.getQueryState<T>(queryKey);
      if (state?.status !== 'success' || state.isInvalidated || state.fetchStatus !== 'idle') {
        return undefined;
      }
      return state.data;
    } catch {
      return undefined;
    }
  })();
  tracked.add(promise);
  void promise.then(() => {
    tracked.delete(promise);
    if (!tracked.size) byKey.delete(hash);
  });
  return promise;
}
