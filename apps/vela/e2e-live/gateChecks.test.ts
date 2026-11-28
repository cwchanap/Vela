import { describe, it, expect } from 'vitest';
import { runOfflineGate } from './gateChecks';
import { hasAudioMagicBytes, sharedConfigEndpointEntries } from './byokSafety';

const validEnv: Record<string, string> = {
  E2E_BYOK_LIVE: '1',
  TEST_EMAIL: 'e2e-byok-test@example.com',
  E2E_BYOK_DISPOSABLE_ACCOUNT: 'e2e-byok-test@example.com',
  TEST_PASSWORD: 'pw',
  VITE_COGNITO_USER_POOL_ID: 'pool',
  VITE_COGNITO_TEST_CLIENT_ID: 'client',
  VITE_AWS_REGION: 'us-east-1',
  E2E_LLM_OPENAI_KEY: 'sk-live-a',
  E2E_TTS_OPENAI_KEY: 'sk-live-b',
  AWS_REGION: 'us-east-1',
  LLM_CREDENTIALS_TABLE_NAME: 't1',
  CREDENTIALS_KMS_KEY_ARN: 'arn:aws:kms:us-east-1:123456789012:key/abc',
  PROFILES_TABLE_NAME: 't2',
  TTS_SETTINGS_TABLE_NAME: 't3',
  TTS_AUDIO_BUCKET_NAME: 'b',
  DYNAMODB_TABLE_NAME: 't4',
  MY_DICTIONARIES_TABLE_NAME: 't5',
  CHAT_THREADS_TABLE_NAME: 't6',
  E2E_BYOK_EXPECTED_ACCOUNT: '123456789012',
  E2E_BYOK_EXPECTED_SUB: '123e4567-e89b-12d3-a456-426614174000',
};

describe('runOfflineGate — rejects invalid configuration without starting servers', () => {
  it('accepts a fully valid configuration', () => {
    expect(runOfflineGate(validEnv, null).ok).toBe(true);
  });

  it('rejects a missing live gate', () => {
    const env = { ...validEnv, E2E_BYOK_LIVE: undefined };
    expect(runOfflineGate(env, null).ok).toBe(false);
  });

  it('rejects a missing disposable-account attestation', () => {
    const env = { ...validEnv };
    delete (env as Record<string, string>).E2E_BYOK_DISPOSABLE_ACCOUNT;
    const result = runOfflineGate(env, null);
    expect(result.ok).toBe(false);
  });

  it('rejects contradictory routing pins', () => {
    expect(runOfflineGate({ ...validEnv, DDB_ENDPOINT: 'http://localhost:8000' }, null).ok).toBe(
      false,
    );
    expect(runOfflineGate({ ...validEnv, DDB_REGION: 'eu-west-1' }, null).ok).toBe(false);
  });

  it('rejects remote-browser overrides', () => {
    expect(
      runOfflineGate({ ...validEnv, PW_TEST_CONNECT_WS_ENDPOINT: 'ws://remote' }, null).ok,
    ).toBe(false);
  });

  it('rejects malformed identity pins', () => {
    expect(runOfflineGate({ ...validEnv, E2E_BYOK_EXPECTED_ACCOUNT: 'not-digits' }, null).ok).toBe(
      false,
    );
    expect(runOfflineGate({ ...validEnv, E2E_BYOK_EXPECTED_SUB: 'not-a-uuid' }, null).ok).toBe(
      false,
    );
  });

  it('rejects shared-config endpoint overrides', () => {
    const ini = '[profile dev]\nendpoint_url = http://localhost:4566\nregion = us-east-1\n';
    expect(runOfflineGate(validEnv, ini).ok).toBe(false);
    const clean = '[profile dev]\nregion = us-east-1\n';
    expect(runOfflineGate(validEnv, clean).ok).toBe(true);
  });

  it('never includes secret values in problems', () => {
    const result = runOfflineGate({ E2E_BYOK_LIVE: '0' }, null);
    expect(JSON.stringify(result.problems)).not.toContain('sk-live');
  });
});

describe('sharedConfigEndpointEntries', () => {
  it('finds endpoint_url lines and ignores comments', () => {
    expect(sharedConfigEndpointEntries('endpoint_url = http://x').length).toBe(1);
    expect(sharedConfigEndpointEntries('# endpoint_url = http://x').length).toBe(0);
    expect(sharedConfigEndpointEntries('region = us-east-1').length).toBe(0);
  });
});

describe('hasAudioMagicBytes — production WAV format', () => {
  it('accepts RIFF/WAVE (the OpenAI pcm16ToWav output)', () => {
    // Minimal RIFF/WAVE header fixture: 'RIFF' + size + 'WAVE'.
    const wav = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
    ]);
    expect(hasAudioMagicBytes(wav)).toBe(true);
  });

  it('still rejects error payloads and truncated data', () => {
    expect(hasAudioMagicBytes(new Uint8Array([0x7b, 0x22, 0x65]))).toBe(false);
    expect(hasAudioMagicBytes(new Uint8Array([0x52, 0x49, 0x46]))).toBe(false);
    expect(
      hasAudioMagicBytes(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0, 0, 0, 0])),
    ).toBe(false);
  });
});
