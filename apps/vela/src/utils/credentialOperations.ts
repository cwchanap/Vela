import { reactive } from 'vue';

export type CredentialOperation = 'save' | 'remove' | 'uncertain';

// Module-level on purpose: a settings component's local loading flags die with
// the component, but the underlying credential PUT/DELETE keeps running after
// the user leaves Settings. Keying the in-flight operation by subject and
// credential here lets a remounted form observe the still-running operation,
// to prevent overlapping actions within this running page. Other tabs, devices,
// and a full page reload are not coordinated by this in-memory guard.
// shortcut: this is not cross-device serialization; upgrade to a proven server-side protocol.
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
 * Release only after a known outcome; an ambiguous write may still commit.
 */
export const endCredentialOperation = (key: string): void => {
  inFlightOperations.delete(key);
};

export const markCredentialOperationUncertain = (key: string): void => {
  inFlightOperations.set(key, 'uncertain');
};

export const credentialOperationInFlight = (key: string): CredentialOperation | undefined =>
  inFlightOperations.get(key);
