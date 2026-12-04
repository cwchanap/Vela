import { KMSClient, EncryptCommand, DecryptCommand } from '@aws-sdk/client-kms';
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

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MAX_API_KEY_BYTES = 4096;

let kmsClient: KMSClient | null = null;

function kmsRegionFromArn(keyArn: string): string | undefined {
  const match = /^arn:[^:]+:kms:([^:]+):/.exec(keyArn);
  return match?.[1];
}

function getKmsClient(): KMSClient {
  // Constructing the client lazily keeps module import side-effect free and
  // allows tests/Lambda to supply AWS configuration before first use.
  if (!kmsClient) {
    // The key ARN is authoritative for the local .env that sets DDB_REGION but
    // leaves AWS_REGION unset; a mismatched default region would fail every
    // credential save.
    const region = kmsRegionFromArn(getKmsKeyArn()) ?? process.env.AWS_REGION ?? 'us-east-1';
    kmsClient = new KMSClient({ region });
  }
  return kmsClient;
}

function getKmsKeyArn(): string {
  // Read at call time: local development loads .env after static imports, and
  // Lambda supplies the value in the execution environment. Never fall back to
  // plaintext when the key identity is absent.
  const keyArn = process.env.CREDENTIALS_KMS_KEY_ARN?.trim();
  if (!keyArn) {
    throw new Error('Credential KMS key is not configured');
  }
  return keyArn;
}

function encryptionContext(context: CredentialContext): Record<string, string> {
  return {
    app: 'vela',
    userId: context.userId,
    purpose: context.purpose,
    provider: context.provider,
  };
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
  const keyArn = getKmsKeyArn();
  const response = await getKmsClient().send(
    new EncryptCommand({
      KeyId: keyArn,
      Plaintext: plaintext,
      EncryptionContext: encryptionContext(context),
    }),
  );
  if (!response.CiphertextBlob || response.CiphertextBlob.byteLength === 0) {
    throw new Error('KMS encryption did not return ciphertext');
  }
  return response.CiphertextBlob;
}

export async function decryptApiKey(
  context: CredentialContext,
  ciphertext: Uint8Array,
): Promise<string> {
  const keyArn = getKmsKeyArn();
  const response = await getKmsClient().send(
    new DecryptCommand({
      KeyId: keyArn,
      CiphertextBlob: ciphertext,
      EncryptionContext: encryptionContext(context),
    }),
  );
  if (!response.Plaintext || response.Plaintext.byteLength === 0) {
    throw new Error('KMS decryption did not return plaintext');
  }
  return decoder.decode(response.Plaintext);
}

function isBinaryCiphertext(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array && value.byteLength > 0;
}

/**
 * Resolve a stored LLM credential to plaintext, re-checking the revocation
 * fence after KMS decrypt. A confirmed removal that lands between the record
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
