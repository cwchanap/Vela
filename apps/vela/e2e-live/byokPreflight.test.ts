import { describe, it, expect } from 'vitest';
import {
  collectRequiredEnv,
  checkDisposableAccountAttestation,
  checkDistinctKeys,
  checkRegionAgreement,
  checkSdkRoutingPins,
  checkSubjectPin,
  BYOK_REQUIRED_ENV,
} from './byokPreflight';

const fullEnv: Record<string, string> = {
  TEST_EMAIL: 'e2e-byok-test@example.com',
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
  E2E_BYOK_LIVE: '1',
  E2E_BYOK_EXPECTED_ACCOUNT: '123456789012',
  E2E_BYOK_EXPECTED_SUB: 'sub-123',
};

describe('collectRequiredEnv', () => {
  it('requires the live gate and both identity pins', () => {
    expect(BYOK_REQUIRED_ENV).toContain('E2E_BYOK_LIVE');
    expect(BYOK_REQUIRED_ENV).toContain('E2E_BYOK_EXPECTED_ACCOUNT');
    expect(BYOK_REQUIRED_ENV).toContain('E2E_BYOK_EXPECTED_SUB');
  });

  it('reports only missing names, never values', () => {
    const result = collectRequiredEnv({});
    expect(result.missing.length).toBe(BYOK_REQUIRED_ENV.length);
    expect(result.missing.join(' ')).not.toContain('sk-live');
    const complete = collectRequiredEnv(fullEnv);
    expect(complete.missing).toEqual([]);
  });

  it('treats blank values as missing', () => {
    const blanked = { ...fullEnv, E2E_BYOK_LIVE: '   ' };
    expect(collectRequiredEnv(blanked).missing).toContain('E2E_BYOK_LIVE');
  });
});

describe('checkDisposableAccountAttestation', () => {
  it('requires the attestation echoing TEST_EMAIL', () => {
    const env = { TEST_EMAIL: 'e2e-x@example.com' };
    expect(checkDisposableAccountAttestation(env).ok).toBe(false);
    const attested = {
      TEST_EMAIL: 'e2e-x@example.com',
      E2E_BYOK_DISPOSABLE_ACCOUNT: 'e2e-x@example.com',
    };
    expect(checkDisposableAccountAttestation(attested).ok).toBe(true);
    const mismatched = { ...attested, E2E_BYOK_DISPOSABLE_ACCOUNT: 'other@example.com' };
    expect(checkDisposableAccountAttestation(mismatched).ok).toBe(false);
  });

  it('rejects ordinary-looking emails', () => {
    const env = {
      TEST_EMAIL: 'realuser@gmail.com',
      E2E_BYOK_DISPOSABLE_ACCOUNT: 'realuser@gmail.com',
    };
    expect(checkDisposableAccountAttestation(env).ok).toBe(false);
  });
});

describe('checkDistinctKeys', () => {
  it('rejects identical keys', () => {
    expect(checkDistinctKeys({ E2E_LLM_OPENAI_KEY: 'x', E2E_TTS_OPENAI_KEY: 'x' }).length).toBe(1);
    expect(checkDistinctKeys({ E2E_LLM_OPENAI_KEY: 'x', E2E_TTS_OPENAI_KEY: 'y' }).length).toBe(0);
  });
});

describe('checkRegionAgreement', () => {
  it('catches region and KMS ARN mismatches', () => {
    expect(
      checkRegionAgreement({ AWS_REGION: 'us-east-1', VITE_AWS_REGION: 'eu-west-1' }).length,
    ).toBe(1);
    expect(
      checkRegionAgreement({
        AWS_REGION: 'us-east-1',
        CREDENTIALS_KMS_KEY_ARN: 'arn:aws:kms:eu-west-1:1:key/x',
      }).length,
    ).toBe(1);
    expect(
      checkRegionAgreement({
        AWS_REGION: 'us-east-1',
        VITE_AWS_REGION: 'us-east-1',
        CREDENTIALS_KMS_KEY_ARN: 'arn:aws:kms:us-east-1:1:key/x',
      }).length,
    ).toBe(0);
  });
});

describe('checkSdkRoutingPins', () => {
  it('fails closed when DDB_ENDPOINT is set', () => {
    expect(checkSdkRoutingPins({ DDB_ENDPOINT: 'http://localhost:8000' }, 'us-east-1').length).toBe(
      1,
    );
  });

  it('fails closed when DDB_REGION disagrees with AWS_REGION', () => {
    expect(checkSdkRoutingPins({ DDB_REGION: 'eu-west-1' }, 'us-east-1').length).toBe(1);
  });

  it('accepts unset or exactly matching routing', () => {
    expect(checkSdkRoutingPins({}, 'us-east-1').length).toBe(0);
    expect(checkSdkRoutingPins({ DDB_REGION: 'us-east-1' }, 'us-east-1').length).toBe(0);
    expect(checkSdkRoutingPins({ DDB_ENDPOINT: '', DDB_REGION: '' }, 'us-east-1').length).toBe(0);
  });
});

describe('checkSubjectPin', () => {
  it('requires the pin and exact subject match', () => {
    expect(checkSubjectPin('sub-123', undefined).length).toBe(1);
    expect(checkSubjectPin('sub-123', 'sub-999').length).toBe(1);
    expect(checkSubjectPin('sub-123', 'sub-123').length).toBe(0);
  });
});
