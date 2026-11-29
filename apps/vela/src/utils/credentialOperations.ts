import { reactive } from 'vue';

export type CredentialOperation = 'save' | 'remove' | 'uncertain';

// Keep pending and uncertain operations across component remounts.
const inFlightOperations = reactive(
  new Map<string, { operation: CredentialOperation; token: symbol }>(),
);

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
  inFlightOperations.set(key, { operation, token });
  return token;
};

export const isCurrentCredentialOperation = (key: string, token: symbol): boolean =>
  inFlightOperations.get(key)?.token === token;

export const endCredentialOperation = (key: string, token: symbol): void => {
  if (isCurrentCredentialOperation(key, token)) inFlightOperations.delete(key);
};

export const markCredentialOperationUncertain = (key: string, token: symbol): void => {
  if (isCurrentCredentialOperation(key, token)) {
    inFlightOperations.set(key, { operation: 'uncertain', token });
  }
};

export const credentialOperationInFlight = (key: string): CredentialOperation | undefined =>
  inFlightOperations.get(key)?.operation;
