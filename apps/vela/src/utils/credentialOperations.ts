import { reactive } from 'vue';

export type CredentialOperation = 'save' | 'remove';

// Module-level on purpose: a settings component's local loading flags die with
// the component, but the underlying credential PUT/DELETE keeps running after
// the user leaves Settings. Keying the in-flight operation by subject and
// credential here lets a remounted form observe the still-running operation,
// so a replacement save and a remove can never overlap for the same
// credential — the pending PUT would otherwise resurrect a removed key.
const inFlightOperations = reactive(new Map<string, CredentialOperation>());

export const llmCredentialOperationKey = (userId: string, provider: string): string =>
  `llm:${userId}:${provider}`;

// TTS settings are a single per-user record, so the user id is the credential key.
export const ttsCredentialOperationKey = (userId: string): string => `tts:${userId}`;

/**
 * Claim the credential for an operation. Returns false — without starting —
 * when any operation is already in flight for this subject and credential.
 */
export const beginCredentialOperation = (key: string, operation: CredentialOperation): boolean => {
  if (inFlightOperations.has(key)) return false;
  inFlightOperations.set(key, operation);
  return true;
};

/**
 * Release the claim. Must run unconditionally when the request settles: the
 * operation is finished no matter which session observes the completion, and
 * a wedged key would block the same user after an A→B→A round trip.
 */
export const endCredentialOperation = (key: string): void => {
  inFlightOperations.delete(key);
};

export const credentialOperationInFlight = (key: string): CredentialOperation | undefined =>
  inFlightOperations.get(key);
