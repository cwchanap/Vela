import { describe, expect, it } from 'vitest';
import {
  parseGeneratePronunciationRequest,
  parseGeneratePronunciationResponse,
  parseTtsApiErrorResponse,
  parseTtsAudioUrlResponse,
  parseTtsSelectionMetadata,
  parseTtsSettings,
  resolveTtsSelection,
  TTS_PROVIDER_REGISTRY,
  TTS_PROVIDERS,
} from './tts';

const HTTPS_AUDIO = 'https://audio.example.test/mizu.mp3';

const ELEVENLABS_DEFAULT_VOICE = 'ErXwobaYiN019PkySvjV';

describe('TTS provider registry', () => {
  it('lists the supported providers', () => {
    expect(TTS_PROVIDERS).toEqual(['elevenlabs', 'openai', 'gemini']);
  });

  it('has a registry entry for every provider', () => {
    expect(Object.keys(TTS_PROVIDER_REGISTRY).sort()).toEqual([...TTS_PROVIDERS].sort());
  });

  it('publishes every default as a selectable model and voice', () => {
    for (const provider of TTS_PROVIDERS) {
      const info = TTS_PROVIDER_REGISTRY[provider];
      expect(info.models.map((model) => model.id)).toContain(info.defaultModel);
      if (info.voices) expect(info.voices).toContain(info.defaultVoice);
      expect(info.apiKeyLabel.length).toBeGreaterThan(0);
      expect(info.apiKeyHint.length).toBeGreaterThan(0);
    }
  });

  it('keeps ElevenLabs on eleven_v4 with multilingual v2 selectable', () => {
    const info = TTS_PROVIDER_REGISTRY.elevenlabs;
    expect(info.defaultModel).toBe('eleven_v4');
    expect(info.models.map((model) => model.id)).toEqual(['eleven_v4', 'eleven_multilingual_v2']);
    expect(info.defaultVoice).toBe(ELEVENLABS_DEFAULT_VOICE);
    expect(info.voices).toBeNull();
  });

  it('lists the ten OpenAI Realtime voices and no Speech API models', () => {
    const info = TTS_PROVIDER_REGISTRY.openai;
    expect(info.defaultModel).toBe('gpt-realtime-2.1-mini');
    expect(info.models.map((model) => model.id)).toEqual(['gpt-realtime-2.1-mini']);
    expect(info.defaultVoice).toBe('alloy');
    expect(info.voices).toEqual([
      'alloy',
      'ash',
      'ballad',
      'coral',
      'echo',
      'sage',
      'shimmer',
      'verse',
      'marin',
      'cedar',
    ]);
  });

  it('copies the official 30 Gemini voices without Iocaste', () => {
    const info = TTS_PROVIDER_REGISTRY.gemini;
    expect(info.defaultModel).toBe('gemini-3.8-flash-tts');
    expect(info.models.map((model) => model.id)).toEqual([
      'gemini-3.8-flash-tts',
      'gemini-3.8-flash-lite-tts',
    ]);
    expect(info.defaultVoice).toBe('Kore');
    expect(info.voices).toHaveLength(30);
    expect(info.voices).toContain('Iapetus');
    expect(info.voices).not.toContain('Iocaste');
  });
});

describe('selection-only metadata', () => {
  it('validates selection and key presence without accepting a fence token', () => {
    const value = {
      provider: 'openai',
      model: 'gpt-realtime-2.1-mini',
      voiceId: 'alloy',
      hasApiKey: true,
    };
    expect(parseTtsSelectionMetadata({ ...value, revocationGeneration: null })).toEqual(value);
    expect(() => parseTtsSelectionMetadata({ ...value, hasApiKey: null })).toThrow();
  });
});

describe('resolveTtsSelection', () => {
  it.each([
    ['elevenlabs', ELEVENLABS_DEFAULT_VOICE, 'eleven_v4'],
    ['openai', 'alloy', 'gpt-realtime-2.1-mini'],
    ['gemini', 'Kore', 'gemini-3.8-flash-tts'],
  ] as const)(
    'resolves null stored settings for %s to its defaults',
    (provider, voiceId, model) => {
      expect(resolveTtsSelection(provider, null, null)).toEqual({ provider, voiceId, model });
    },
  );

  it('keeps supported stored models and voices', () => {
    expect(resolveTtsSelection('gemini', 'gemini-3.8-flash-lite-tts', 'Puck')).toEqual({
      provider: 'gemini',
      voiceId: 'Puck',
      model: 'gemini-3.8-flash-lite-tts',
    });
    expect(resolveTtsSelection('elevenlabs', 'eleven_multilingual_v2', 'custom-voice')).toEqual({
      provider: 'elevenlabs',
      voiceId: 'custom-voice',
      model: 'eleven_multilingual_v2',
    });
  });

  it.each([
    ['elevenlabs', 'eleven_turbo_v2', ELEVENLABS_DEFAULT_VOICE, 'eleven_v4'],
    ['openai', 'tts-1', 'alloy', 'gpt-realtime-2.1-mini'],
    ['gemini', 'gemini-2.5-flash-preview-tts', 'Kore', 'gemini-3.8-flash-tts'],
  ] as const)(
    'resolves a legacy %s model and voice to current defaults',
    (provider, legacyModel, voiceId, model) => {
      expect(resolveTtsSelection(provider, legacyModel, voiceId)).toEqual({
        provider,
        voiceId,
        model,
      });
    },
  );

  it.each([
    ['openai', 'nova', 'alloy'],
    ['openai', 'fable', 'alloy'],
    ['gemini', 'Iocaste', 'Kore'],
  ] as const)(
    'replaces the retired %s voice %s with its default',
    (provider, voiceId, fallback) => {
      expect(
        resolveTtsSelection(provider, TTS_PROVIDER_REGISTRY[provider].defaultModel, voiceId),
      ).toMatchObject({ voiceId: fallback });
    },
  );

  it('keeps an optional custom ElevenLabs voice and trims stored values', () => {
    expect(resolveTtsSelection('elevenlabs', ' eleven_v4 ', ' 21m00Tcm4TlvDq8ikWAM ')).toEqual({
      provider: 'elevenlabs',
      voiceId: '21m00Tcm4TlvDq8ikWAM',
      model: 'eleven_v4',
    });
  });

  it('falls back for blank stored voice and model', () => {
    expect(resolveTtsSelection('gemini', '', '  ')).toEqual({
      provider: 'gemini',
      voiceId: 'Kore',
      model: 'gemini-3.8-flash-tts',
    });
  });

  // DynamoDB returns raw Items, so a malformed row can contain any type.
  it.each([
    ['gemini', 42, {}, 'gemini-3.8-flash-tts', 'Kore'],
    ['openai', { id: 'tts-1' }, true, 'gpt-realtime-2.1-mini', 'alloy'],
    ['elevenlabs', false, 12.5, 'eleven_v4', ELEVENLABS_DEFAULT_VOICE],
  ] as const)(
    'resolves wrong-type stored model and voice for %s to defaults',
    (provider, model, voiceId, resolvedModel, resolvedVoice) => {
      expect(resolveTtsSelection(provider, model, voiceId)).toEqual({
        provider,
        model: resolvedModel,
        voiceId: resolvedVoice,
      });
    },
  );
});

describe('TTS contracts', () => {
  it('parses valid settings and ignores unknown fields', () => {
    expect(
      parseTtsSettings({
        provider: 'openai',
        voiceId: 'alloy',
        model: 'tts-1',
        hasApiKey: true,
        ignored: 'value',
      }),
    ).toEqual({ provider: 'openai', voiceId: 'alloy', model: 'tts-1', hasApiKey: true });
  });

  it.each([null, 0, 1, Number.MAX_SAFE_INTEGER])(
    'preserves valid additive revocation generation %s',
    (generation) => {
      const settings = parseTtsSettings({
        provider: 'openai',
        voiceId: 'alloy',
        model: 'tts-1',
        hasApiKey: true,
        revocationGeneration: generation,
      });
      expect(settings.revocationGeneration).toBe(generation);
    },
  );

  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1', {}, true])(
    'does not turn malformed generation %s into a valid absent precondition',
    (generation) => {
      const settings = parseTtsSettings({
        provider: 'openai',
        voiceId: 'alloy',
        model: 'tts-1',
        hasApiKey: true,
        revocationGeneration: generation,
      });
      expect(settings).not.toHaveProperty('revocationGeneration');
      expect(settings.hasApiKey).toBe(true);
    },
  );

  it.each([
    [
      'unsupported provider',
      { provider: 'other', voiceId: 'alloy', model: 'tts-1', hasApiKey: true },
      'provider',
    ],
    ['missing hasApiKey', { provider: 'openai', voiceId: 'alloy', model: 'tts-1' }, 'hasApiKey'],
    [
      'null voiceId',
      { provider: 'openai', voiceId: null, model: 'tts-1', hasApiKey: true },
      'voiceId',
    ],
    [
      'non-string voiceId',
      { provider: 'openai', voiceId: 1, model: 'tts-1', hasApiKey: true },
      'voiceId',
    ],
    ['null model', { provider: 'openai', voiceId: 'alloy', model: null, hasApiKey: true }, 'model'],
    [
      'non-string model',
      { provider: 'openai', voiceId: 'alloy', model: false, hasApiKey: true },
      'model',
    ],
  ])('rejects settings with %s', (_caseName, value, field) => {
    expect(() => parseTtsSettings(value)).toThrow(`invalid_tts_settings:${field}`);
  });

  it('parses a valid generate response', () => {
    expect(parseGeneratePronunciationResponse({ audioUrl: HTTPS_AUDIO, cached: false })).toEqual({
      audioUrl: HTTPS_AUDIO,
      cached: false,
    });
  });

  it('parses effective settings when the backend includes them', () => {
    expect(
      parseGeneratePronunciationResponse({
        audioUrl: HTTPS_AUDIO,
        cached: false,
        effectiveSettings: { provider: 'openai', voiceId: 'alloy', model: 'tts-1' },
      }),
    ).toEqual({
      audioUrl: HTTPS_AUDIO,
      cached: false,
      effectiveSettings: { provider: 'openai', voiceId: 'alloy', model: 'tts-1' },
    });
  });

  it.each([
    [
      'unsupported provider',
      { provider: 'other', voiceId: 'alloy', model: 'tts-1' },
      'effectiveSettings:provider',
    ],
    ['non-record effectiveSettings', 'openai', 'effectiveSettings'],
    [
      'null voiceId',
      { provider: 'openai', voiceId: null, model: 'tts-1' },
      'effectiveSettings:voiceId',
    ],
    [
      'non-string voiceId',
      { provider: 'openai', voiceId: 1, model: 'tts-1' },
      'effectiveSettings:voiceId',
    ],
    [
      'null model',
      { provider: 'openai', voiceId: 'alloy', model: null },
      'effectiveSettings:model',
    ],
  ])('rejects effective settings with %s', (_caseName, effectiveSettings, field) => {
    expect(() =>
      parseGeneratePronunciationResponse({
        audioUrl: HTTPS_AUDIO,
        cached: false,
        effectiveSettings,
      }),
    ).toThrow(`invalid_tts_generate_response:${field}`);
  });

  it('rejects non-HTTPS audio URLs', () => {
    expect(() =>
      parseGeneratePronunciationResponse({
        audioUrl: 'http://audio.example.test/mizu.mp3',
        cached: false,
      }),
    ).toThrow('invalid_tts_generate_response:audioUrl');
  });

  it('rejects an unparseable audio URL with the stable generate-response code', () => {
    expect(() =>
      parseGeneratePronunciationResponse({ audioUrl: 'not-a-url', cached: false }),
    ).toThrow('invalid_tts_generate_response:audioUrl');
  });

  it('parses a valid GET audio URL response', () => {
    expect(parseTtsAudioUrlResponse({ audioUrl: HTTPS_AUDIO })).toEqual({
      audioUrl: HTTPS_AUDIO,
    });
  });

  it('parses effective settings in a GET audio URL response', () => {
    expect(
      parseTtsAudioUrlResponse({
        audioUrl: HTTPS_AUDIO,
        effectiveSettings: { provider: 'openai', voiceId: 'alloy', model: 'tts-1' },
      }),
    ).toEqual({
      audioUrl: HTTPS_AUDIO,
      effectiveSettings: { provider: 'openai', voiceId: 'alloy', model: 'tts-1' },
    });
  });

  it.each([
    [
      'unsupported provider',
      { provider: 'other', voiceId: 'alloy', model: 'tts-1' },
      'effectiveSettings:provider',
    ],
    ['non-record effectiveSettings', 'openai', 'effectiveSettings'],
    [
      'null voiceId',
      { provider: 'openai', voiceId: null, model: 'tts-1' },
      'effectiveSettings:voiceId',
    ],
    [
      'non-string voiceId',
      { provider: 'openai', voiceId: 1, model: 'tts-1' },
      'effectiveSettings:voiceId',
    ],
    [
      'null model',
      { provider: 'openai', voiceId: 'alloy', model: null },
      'effectiveSettings:model',
    ],
  ])(
    'rejects a GET audio response effectiveSettings with %s',
    (_caseName, effectiveSettings, field) => {
      expect(() => parseTtsAudioUrlResponse({ audioUrl: HTTPS_AUDIO, effectiveSettings })).toThrow(
        `invalid_tts_audio_response:${field}`,
      );
    },
  );

  it.each([
    ['non-HTTPS audio URL', { audioUrl: 'http://audio.example.test/mizu.mp3' }],
    ['unparseable audio URL', { audioUrl: 'not-a-url' }],
    ['missing audio URL', {}],
    ['non-string audio URL', { audioUrl: 1 }],
  ])('rejects a GET audio response with %s', (_caseName, value) => {
    expect(() => parseTtsAudioUrlResponse(value)).toThrow('invalid_tts_audio_response:audioUrl');
  });

  it('trims generation input', () => {
    expect(parseGeneratePronunciationRequest({ vocabularyId: ' 水:ミズ ', text: ' 水 ' })).toEqual({
      vocabularyId: '水:ミズ',
      text: '水',
    });
  });

  it.each([
    ['blank vocabularyId', { vocabularyId: ' ', text: '水' }, 'vocabularyId'],
    ['blank text', { vocabularyId: '水:ミズ', text: '\t' }, 'text'],
  ])('rejects generation input with %s', (_caseName, value, field) => {
    expect(() => parseGeneratePronunciationRequest(value)).toThrow(
      `invalid_tts_generate_request:${field}`,
    );
  });

  it('accepts an uncoded legacy error body', () => {
    expect(parseTtsApiErrorResponse({ error: 'Failed to generate TTS audio' })).toEqual({
      error: 'Failed to generate TTS audio',
    });
  });

  it.each([
    'tts_not_configured',
    'tts_invalid_provider_configuration',
    'tts_settings_conflict',
    'tts_credential_service_unavailable',
    'tts_audio_service_unavailable',
    'tts_generation_timeout',
    'tts_generation_failed',
    'tts_audio_storage_failed',
    'tts_audio_access_failed',
    'tts_audio_bucket_not_configured',
    'tts_unexpected_error',
  ])('parses the supported coded error %s', (code) => {
    expect(parseTtsApiErrorResponse({ error: 'TTS failed', code })).toEqual({
      error: 'TTS failed',
      code,
    });
  });

  it.each([
    ['missing error', {}],
    ['non-string error', { error: 1 }],
    ['non-string code', { error: 'TTS failed', code: 1 }],
    ['unknown code', { error: 'TTS failed', code: 'tts_unknown' }],
  ])('rejects malformed error bodies with %s', (_caseName, value) => {
    expect(() => parseTtsApiErrorResponse(value)).toThrow('invalid_tts_api_error');
  });
});
