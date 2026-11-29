import { reactive } from 'vue';
import { hashKey, type QueryClient, type QueryKey } from '@tanstack/vue-query';

export type CredentialOperation = 'save' | 'remove' | 'uncertain';

type OperationState = {
  operation: CredentialOperation;
  token: symbol;
  previous?: OperationState | undefined;
  retainAfterRemoval: boolean;
  removalConfirmed: boolean;
};

// Keep pending and uncertain operations across component remounts.
const inFlightOperations = reactive(new Map<string, OperationState>());

export const llmCredentialOperationKey = (userId: string, provider: string): string =>
  `llm:${userId}:${provider}`;

// TTS settings are a single per-user record, so the user id is the credential key.
export const ttsCredentialOperationKey = (userId: string): string => `tts:${userId}`;

/** A removal may supersede a save or uncertain operation, never another removal. */
export const beginCredentialOperation = (
  key: string,
  operation: 'save' | 'remove',
  retainAfterRemoval = false,
): symbol | null => {
  const current = inFlightOperations.get(key);
  if (current && (operation === 'save' || current.operation === 'remove')) return null;
  const token = Symbol(operation);
  inFlightOperations.set(key, {
    operation,
    token,
    previous: current,
    retainAfterRemoval,
    removalConfirmed: false,
  });
  return token;
};

export const isCurrentCredentialOperation = (key: string, token: symbol): boolean =>
  inFlightOperations.get(key)?.token === token;

/** Only a confirmed removal can retire a save before its handler finishes. */
export const credentialOperationHasConfirmedRemoval = (key: string, token: symbol): boolean => {
  let current = inFlightOperations.get(key);
  while (current) {
    if (current.token === token) return current.removalConfirmed;
    current = current.previous;
  }
  return true;
};

export const endCredentialOperation = (key: string, token: symbol): void => {
  const current = inFlightOperations.get(key);
  if (!current) return;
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
  let previous = current.previous;
  while (previous && !previous.retainAfterRemoval) previous = previous.previous;
  if (previous) {
    previous.removalConfirmed = true;
    previous.previous = undefined;
  }
  current.previous = previous;
};

export const credentialOperationInFlight = (key: string): CredentialOperation | undefined =>
  inFlightOperations.get(key)?.operation;

const queuedRefreshes = new WeakMap<QueryClient, Map<string, number>>();
const activeRefreshes = new WeakMap<QueryClient, Map<string, Set<Promise<unknown>>>>();

export const credentialMetadataRefreshQueued = (client: QueryClient, key: QueryKey): boolean =>
  (queuedRefreshes.get(client)?.get(hashKey(key)) ?? 0) > 0;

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
  pending.set(hash, (pending.get(hash) ?? 0) + 1);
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
    const remaining = (pending.get(hash) ?? 1) - 1;
    if (remaining) pending.set(hash, remaining);
    else pending.delete(hash);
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
      await client.invalidateQueries({ queryKey });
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
