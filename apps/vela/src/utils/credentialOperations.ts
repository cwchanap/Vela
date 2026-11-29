import { reactive } from 'vue';
import type { QueryClient, QueryKey } from '@tanstack/vue-query';

export type CredentialOperation = 'save' | 'remove' | 'uncertain';

type OperationState = {
  operation: CredentialOperation;
  token: symbol;
  previous?: OperationState | undefined;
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
): symbol | null => {
  const current = inFlightOperations.get(key);
  if (current && (operation === 'save' || current.operation === 'remove')) return null;
  const token = Symbol(operation);
  inFlightOperations.set(key, { operation, token, previous: current });
  return token;
};

export const isCurrentCredentialOperation = (key: string, token: symbol): boolean =>
  inFlightOperations.get(key)?.token === token;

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
  if (current?.token === token) current.previous = undefined;
};

export const credentialOperationInFlight = (key: string): CredentialOperation | undefined =>
  inFlightOperations.get(key)?.operation;

/** Invalidate before cancel so a reverted snapshot cannot become write-ready. */
export async function refreshCredentialMetadata<T>(
  client: QueryClient,
  queryKey: QueryKey,
): Promise<T | undefined> {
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
}
