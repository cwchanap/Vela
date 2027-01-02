import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { LlmProvider } from '@vela/common/contracts/llm';
import type { TtsProvider } from '@vela/common/contracts/tts';
import { llmCredentials } from './dynamodb';

export type CredentialContext =
  | { userId: string; purpose: 'llm'; provider: LlmProvider }
  | { userId: string; purpose: 'tts'; provider: TtsProvider };

export class CredentialValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialValidationError';
  }
}

export class CredentialConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialConfigError';
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MAX_API_KEY_BYTES = 4096;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MIN_STORED_BYTES = NONCE_BYTES + TAG_BYTES + 1;
const MASTER_KEY_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;

function getMasterKey(): Buffer {
  // Read at call time so tests and direct module imports can override env vars
  // after import, and Lambda supplies the value in the execution environment.
  // Validate strictly before decoding because Node silently truncates invalid hex.
  const raw = process.env.CREDENTIALS_MASTER_KEY?.trim();
  if (!raw) {
    throw new CredentialConfigError('Credential master key is not configured');
  }
  if (!MASTER_KEY_HEX_PATTERN.test(raw)) {
    throw new CredentialConfigError('Credential master key must be 64 hexadecimal characters');
  }
  return Buffer.from(raw, 'hex');
}

function associatedData(context: CredentialContext): Buffer {
  return Buffer.from(
    JSON.stringify(['vela', context.userId, context.purpose, context.provider]),
    'utf8',
  );
}

function validateAndEncodeApiKey(apiKey: string): Uint8Array {
  const trimmed = apiKey.trim();
  const plaintext = encoder.encode(trimmed);
  if (plaintext.byteLength < 1 || plaintext.byteLength > MAX_API_KEY_BYTES) {
    throw new CredentialValidationError('API key must be between 1 and 4,096 bytes');
  }
  return plaintext;
}

export async function encryptApiKey(
  context: CredentialContext,
  apiKey: string,
): Promise<Uint8Array> {
  const plaintext = validateAndEncodeApiKey(apiKey);
  const key = getMasterKey();
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(associatedData(context));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const stored = new Uint8Array(NONCE_BYTES + TAG_BYTES + ciphertext.byteLength);
  stored.set(nonce, 0);
  stored.set(tag, NONCE_BYTES);
  stored.set(ciphertext, NONCE_BYTES + TAG_BYTES);
  return stored;
}

export async function decryptApiKey(
  context: CredentialContext,
  stored: Uint8Array,
): Promise<string> {
  const key = getMasterKey();
  if (stored.byteLength < MIN_STORED_BYTES) {
    throw new Error('Stored credential ciphertext is too short');
  }
  const nonce = stored.subarray(0, NONCE_BYTES);
  const tag = stored.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES);
  const ciphertext = stored.subarray(NONCE_BYTES + TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(associatedData(context));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decoder.decode(plaintext);
}

function isBinaryCiphertext(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array && value.byteLength > 0;
}

/**
 * Resolve a stored LLM credential to plaintext, re-checking the revocation
 * fence after decrypt. A confirmed removal that lands between the record
 * read and decrypt must not hand out the superseded plaintext.
 */
export async function resolveLlmApiKey(
  userId: string,
  provider: LlmProvider,
): Promise<string | null> {
  const credential = await llmCredentials.get(userId, provider);
  if (!isBinaryCiphertext(credential?.encrypted_api_key)) {
    return null;
  }
  const plaintext = await decryptApiKey(
    { userId, purpose: 'llm', provider },
    credential.encrypted_api_key,
  );
  const currentGeneration = await llmCredentials.getRevocationGeneration(userId, provider);
  // Records predating the fence carry no attribute; both sides normalize to null.
  if (currentGeneration !== (credential.revocation_generation ?? null)) {
    return null;
  }
  return plaintext;
}
