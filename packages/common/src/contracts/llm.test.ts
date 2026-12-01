import { describe, expect, it } from 'vitest';
import {
  LLM_PROVIDER_REGISTRY,
  LLM_PROVIDERS,
  parseExpectedGeneration,
  parseLlmCredentialMutationResult,
  parseLlmCredentialStatus,
  type LlmCredentialMutationResult,
  type LlmCredentialStatus,
  type LlmEvent,
  type LlmMessage,
  type LlmProvider,
  type LlmResponse,
  type LlmUsage,
} from './llm';
import {
  parseExpectedGeneration as barrelParseExpectedGeneration,
  parseLlmCredentialMutationResult as barrelParseLlmCredentialMutationResult,
  parseLlmCredentialStatus as barrelParseLlmCredentialStatus,
  type LlmCredentialMutationResult as BarrelLlmCredentialMutationResult,
  type LlmCredentialStatus as BarrelLlmCredentialStatus,
} from '../index';

describe('LLM_PROVIDERS', () => {
  it('is the closed provider tuple', () => {
    expect([...LLM_PROVIDERS]).toEqual(['google', 'openai', 'anthropic', 'openrouter']);
  });

  it('derives the LlmProvider type from the tuple', () => {
    const providers: readonly LlmProvider[] = LLM_PROVIDERS;
    expect(providers).toHaveLength(4);
  });
});

describe('LLM_PROVIDER_REGISTRY', () => {
  it('has exactly one entry per provider', () => {
    expect(Object.keys(LLM_PROVIDER_REGISTRY)).toEqual([...LLM_PROVIDERS]);
  });

  describe('google', () => {
    const google = LLM_PROVIDER_REGISTRY.google;

    it('supports exactly the two current Gemini models', () => {
      expect(google.models?.map((m) => m.id)).toEqual(['gemini-3.8-flash', 'gemini-4-argon']);
    });

    it('defaults to gemini-3.8-flash', () => {
      expect(google.defaultModel).toBe('gemini-3.8-flash');
    });

    it('has no server-side cache TTL', () => {
      expect(google.cacheTtlSeconds).toBeNull();
    });

    it('supports low/medium/high thinking with medium default on both models', () => {
      for (const model of google.models ?? []) {
        expect([...model.efforts]).toEqual(['low', 'medium', 'high']);
        expect(model.defaultEffort).toBe('medium');
      }
    });
  });

  describe('openai', () => {
    const openai = LLM_PROVIDER_REGISTRY.openai;

    it('supports exactly the seven current models', () => {
      expect(openai.models?.map((m) => m.id)).toEqual([
        'gpt-6.1-sol',
        'gpt-6.1-terra',
        'gpt-6-luna',
        'gpt-6-astra',
        'gpt-5.6-sol',
        'gpt-5.6-terra',
        'gpt-5.6-luna',
      ]);
    });

    it('defaults to gpt-6.1-sol with a 1800s cache TTL', () => {
      expect(openai.defaultModel).toBe('gpt-6.1-sol');
      expect(openai.cacheTtlSeconds).toBe(1800);
    });

    it.each([
      ['gpt-6.1-sol', ['low', 'medium', 'high', 'xhigh', 'max']],
      ['gpt-6.1-terra', ['none', 'low', 'medium', 'high', 'xhigh', 'max']],
      ['gpt-6-luna', ['none', 'low', 'medium', 'high', 'xhigh', 'max']],
      ['gpt-6-astra', ['low', 'medium', 'high', 'xhigh', 'max']],
      ['gpt-5.6-sol', ['none', 'low', 'medium', 'high', 'xhigh', 'max']],
      ['gpt-5.6-terra', ['none', 'low', 'medium', 'high', 'xhigh', 'max']],
      ['gpt-5.6-luna', ['none', 'low', 'medium', 'high', 'xhigh', 'max']],
    ] as const)(
      '%s supports the verified native effort list defaulting to medium',
      (id, efforts) => {
        const model = openai.models?.find((m) => m.id === id);
        expect(model && [...model.efforts]).toEqual([...efforts]);
        expect(model?.defaultEffort).toBe('medium');
      },
    );
  });

  describe('anthropic', () => {
    const anthropic = LLM_PROVIDER_REGISTRY.anthropic;

    it('supports exactly the three current Claude models', () => {
      expect(anthropic.models?.map((m) => m.id)).toEqual([
        'claude-opus-5-5',
        'claude-sonnet-5-5',
        'claude-haiku-5-5',
      ]);
    });

    it('defaults to claude-opus-5-5 with a 300s cache TTL', () => {
      expect(anthropic.defaultModel).toBe('claude-opus-5-5');
      expect(anthropic.cacheTtlSeconds).toBe(300);
    });

    it.each([
      ['claude-opus-5-5', 'medium'],
      ['claude-sonnet-5-5', 'high'],
      ['claude-haiku-5-5', 'medium'],
    ] as const)('%s supports all five effort levels with %s default', (id, defaultEffort) => {
      const model = anthropic.models?.find((m) => m.id === id);
      expect(model && [...model.efforts]).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
      expect(model?.defaultEffort).toBe(defaultEffort);
    });
  });

  describe('openrouter', () => {
    it('accepts free-form model IDs and keeps the existing initial default', () => {
      const openrouter = LLM_PROVIDER_REGISTRY.openrouter;
      expect(openrouter.models).toBeNull();
      expect(openrouter.defaultModel).toBe('openai/gpt-oss-20b:free');
      expect(openrouter.cacheTtlSeconds).toBeNull();
    });
  });
});

describe('parseExpectedGeneration', () => {
  it.each([
    ['0', 0],
    ['1', 1],
    ['9007199254740991', Number.MAX_SAFE_INTEGER],
  ] as const)('parses canonical generation string %s losslessly', (input, expected) => {
    expect(parseExpectedGeneration(input)).toBe(expected);
  });

  it.each([0, 1, 4, Number.MAX_SAFE_INTEGER])(
    'parses non-negative safe integer %s directly',
    (input) => {
      expect(parseExpectedGeneration(input)).toBe(input);
    },
  );

  it('parses explicit null as an absent precondition', () => {
    expect(parseExpectedGeneration(null)).toBeNull();
  });

  it.each([
    ['an above-safe-integer string', '9007199254740992'],
    ['a numeric string that cannot round-trip through Number', '9007199254740993'],
    ['a negative string', '-1'],
    ['a leading-zero string', '01'],
    ['a decimal string', '1.0'],
    ['a negative number', -1],
    ['a fractional number', 0.5],
    ['an unsafe integer number', Number.MAX_SAFE_INTEGER + 1],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['an undefined input', undefined],
    ['an object input', {}],
  ] as const)('throws TypeError for %s', (_caseName, input) => {
    expect(() => parseExpectedGeneration(input)).toThrow(TypeError);
    expect(() => parseExpectedGeneration(input)).toThrow('invalid_expected_generation');
  });
});

describe('LLM credential contracts', () => {
  it('shapes credential status and mutation results without exposing keys', () => {
    const status: LlmCredentialStatus = {
      configuredProviders: ['google', 'openai'],
      revocationGenerations: { google: null, openai: 4, anthropic: 0, openrouter: null },
    };
    const replacement: LlmCredentialMutationResult = { provider: 'google', configured: true };
    const removal: LlmCredentialMutationResult = { provider: 'openai', configured: false };
    const barrelStatus: BarrelLlmCredentialStatus = status;
    const barrelReplacement: BarrelLlmCredentialMutationResult = replacement;

    expect(barrelStatus.configuredProviders).toEqual(['google', 'openai']);
    expect(barrelStatus.revocationGenerations.openai).toBe(4);
    expect(barrelReplacement).toEqual({ provider: 'google', configured: true });
    expect(removal).toEqual({ provider: 'openai', configured: false });
    expect(status).not.toHaveProperty('apiKey');
    expect(replacement).not.toHaveProperty('apiKey');
    expect(barrelParseExpectedGeneration('4')).toBe(4);
  });

  it('parses valid credential status payloads and strips unknown fields', () => {
    const parsed = barrelParseLlmCredentialStatus({
      configuredProviders: ['google', 'openai'],
      revocationGenerations: {
        google: 2,
        openai: 0,
        anthropic: null,
        openrouter: null,
        extraProvider: 9,
      },
      apiKey: 'should-not-pass-through',
    });

    expect(parsed).toEqual({
      configuredProviders: ['google', 'openai'],
      revocationGenerations: { google: 2, openai: 0, anthropic: null, openrouter: null },
    });
    expect(parsed).not.toHaveProperty('apiKey');
    expect(parsed.revocationGenerations).not.toHaveProperty('extraProvider');
  });

  it.each([
    ['non-record root', null, 'root'],
    [
      'non-array configuredProviders',
      {
        configuredProviders: 'google',
        revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
      },
      'configuredProviders',
    ],
    [
      'unsupported provider in configuredProviders',
      {
        configuredProviders: ['unknown'],
        revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
      },
      'configuredProviders',
    ],
    [
      'duplicate provider in configuredProviders',
      {
        configuredProviders: ['google', 'google'],
        revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
      },
      'configuredProviders',
    ],
    ['missing revocationGenerations', { configuredProviders: ['google'] }, 'revocationGenerations'],
    [
      'invalid generation for a provider',
      {
        configuredProviders: ['google'],
        revocationGenerations: { google: -1, openai: null, anthropic: null, openrouter: null },
      },
      'revocationGenerations:google',
    ],
    [
      'missing generation for a provider',
      {
        configuredProviders: ['google'],
        revocationGenerations: { google: 0, openai: null, anthropic: null },
      },
      'revocationGenerations:openrouter',
    ],
  ])('rejects invalid credential status with %s', (_caseName, value, field) => {
    expect(() => parseLlmCredentialStatus(value)).toThrow(`invalid_llm_credential_status:${field}`);
  });

  it('parses valid credential mutation results and strips unknown fields', () => {
    expect(
      barrelParseLlmCredentialMutationResult({
        provider: 'anthropic',
        configured: true,
        apiKey: 'secret',
      }),
    ).toEqual({ provider: 'anthropic', configured: true });
    expect(parseLlmCredentialMutationResult({ provider: 'openai', configured: false })).toEqual({
      provider: 'openai',
      configured: false,
    });
  });

  it.each([
    ['non-record root', 'google', 'root'],
    ['non-string provider', { provider: 1, configured: true }, 'provider'],
    ['unsupported provider', { provider: 'other', configured: true }, 'provider'],
    ['missing configured boolean', { provider: 'google' }, 'configured'],
    ['non-boolean configured', { provider: 'google', configured: 'true' }, 'configured'],
  ])('rejects invalid credential mutation result with %s', (_caseName, value, field) => {
    expect(() => parseLlmCredentialMutationResult(value)).toThrow(
      `invalid_llm_credential_mutation:${field}`,
    );
  });
});

describe('shared LLM contract types', () => {
  it('shape messages, usage, events, and responses', () => {
    const message: LlmMessage = { role: 'system', content: 'Be helpful' };
    const usage: LlmUsage = {
      inputTokens: 12,
      outputTokens: 5,
      cachedInputTokens: 4,
      cacheWriteTokens: 3,
    };
    const events: LlmEvent[] = [
      { type: 'text', text: 'こんにちは' },
      { type: 'usage', usage },
      { type: 'error', message: 'upstream failed' },
    ];
    const response: LlmResponse = { text: 'こんにちは', usage };

    expect(message.role).toBe('system');
    expect(events.map((e) => e.type)).toEqual(['text', 'usage', 'error']);
    expect(response.usage.inputTokens).toBe(12);
  });
});
