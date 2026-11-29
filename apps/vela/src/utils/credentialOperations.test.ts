import { afterEach, describe, expect, it, vi } from 'vitest';

describe('TTS retention operation reload', () => {
  afterEach(() => {
    sessionStorage.clear();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('restores a pending retention as unknown for its subject and provider after reload', async () => {
    const first = await import('./credentialOperations');
    const key = first.ttsCredentialOperationKey('reload-subject');
    expect(first.beginCredentialOperation(key, 'save', true, 'elevenlabs')).not.toBeNull();
    expect(sessionStorage.getItem('vela:tts-retention:reload-subject')).toBe('elevenlabs');

    vi.resetModules();
    const reloaded = await import('./credentialOperations');
    expect(reloaded.ttsRetentionOperations(key)).toEqual([
      { provider: 'elevenlabs', operation: 'uncertain' },
    ]);
    expect(reloaded.beginCredentialOperation(key, 'save', false, 'elevenlabs')).toBeNull();
    const replacement = reloaded.beginCredentialOperation(key, 'save', false, 'openai');
    expect(replacement).not.toBeNull();
    reloaded.endCredentialOperation(key, replacement!);
    const removal = reloaded.beginCredentialOperation(key, 'remove');
    expect(removal).not.toBeNull();
    reloaded.confirmCredentialRemoval(key, removal!);
    // The confirmed removal retires the restored uncertain retention: its
    // generation is fenced server-side, so the provider is no longer blocked
    // and the reload marker is cleared.
    expect(sessionStorage.getItem('vela:tts-retention:reload-subject')).toBeNull();
    reloaded.endCredentialOperation(key, removal!);
    const settled = reloaded.beginCredentialOperation(key, 'save', false, 'elevenlabs');
    expect(settled).not.toBeNull();
    reloaded.endCredentialOperation(key, settled!);
    expect(reloaded.ttsRetentionOperations(reloaded.ttsCredentialOperationKey('other'))).toEqual(
      [],
    );
  });

  it('does not restore a definitively settled retention', async () => {
    const first = await import('./credentialOperations');
    const key = first.ttsCredentialOperationKey('settled-subject');
    const token = first.beginCredentialOperation(key, 'save', true, 'elevenlabs');
    expect(token).not.toBeNull();
    first.endCredentialOperation(key, token!);
    vi.resetModules();
    const reloaded = await import('./credentialOperations');
    expect(reloaded.ttsRetentionOperations(key)).toEqual([]);
  });

  it('fails closed for TTS saves when session storage cannot be read or written', async () => {
    const operations = await import('./credentialOperations');
    const key = operations.ttsCredentialOperationKey('unavailable-storage');
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    expect(operations.beginCredentialOperation(key, 'save', false, 'openai')).toBeNull();
    getItem.mockRestore();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    expect(operations.beginCredentialOperation(key, 'save', true, 'elevenlabs')).toBeNull();
  });

  it('fails closed for a corrupt retention marker', async () => {
    const operations = await import('./credentialOperations');
    const key = operations.ttsCredentialOperationKey('corrupt-marker');
    sessionStorage.setItem('vela:tts-retention:corrupt-marker', '');
    expect(operations.ttsCredentialStateAvailable(key)).toBe(false);
    expect(operations.beginCredentialOperation(key, 'save', false, 'openai')).toBeNull();
    expect(operations.beginCredentialOperation(key, 'remove')).not.toBeNull();
  });
});
