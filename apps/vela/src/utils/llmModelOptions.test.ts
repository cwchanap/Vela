import { describe, it, expect } from 'vitest';
import { LLM_PROVIDER_REGISTRY, LLM_PROVIDERS } from '@vela/common';
import {
  OPENROUTER_CUSTOM_VALUE,
  buildLlmModelOptions,
  confirmedConfiguredProviders,
  decodeModelValue,
  effortOptions,
  encodeModelPair,
  isPairAvailable,
  llmPairOption,
  pairToOptionValue,
  registryModel,
  registryModels,
} from './llmModelOptions';

describe('pair encoding', () => {
  it('encodes provider/model pairs with the double-colon separator', () => {
    expect(encodeModelPair('google', 'gemini-3.8-flash')).toBe('google::gemini-3.8-flash');
    expect(pairToOptionValue('google', 'gemini-3.8-flash')).toBe('google::gemini-3.8-flash');
  });

  it('maps every OpenRouter pair to the single custom entry', () => {
    expect(pairToOptionValue('openrouter', 'acme/model:free')).toBe(OPENROUTER_CUSTOM_VALUE);
    expect(OPENROUTER_CUSTOM_VALUE).toBe('openrouter::__custom__');
  });

  it('decodes values back into pairs', () => {
    expect(decodeModelValue('openai::gpt-6.1-sol')).toEqual({
      provider: 'openai',
      model: 'gpt-6.1-sol',
    });
    expect(decodeModelValue('openrouter::__custom__')).toEqual({
      provider: 'openrouter',
      model: '__custom__',
    });
  });

  it('rejects malformed or unknown-provider values', () => {
    expect(decodeModelValue('no-separator')).toBeNull();
    expect(decodeModelValue('::model')).toBeNull();
    expect(decodeModelValue('bogus::model')).toBeNull();
    expect(decodeModelValue('')).toBeNull();
  });

  it('keeps extra separators inside the model id', () => {
    expect(decodeModelValue('anthropic::weird::id')).toEqual({
      provider: 'anthropic',
      model: 'weird::id',
    });
  });
});

describe('registry helpers', () => {
  it('returns the registry model list and empty list for free-form providers', () => {
    expect(registryModels('anthropic')).toEqual(LLM_PROVIDER_REGISTRY.anthropic.models);
    expect(registryModels('openrouter')).toEqual([]);
  });

  it('finds a registry model for a known pair and null otherwise', () => {
    expect(registryModel({ provider: 'google', model: 'gemini-4-argon' })).toEqual(
      LLM_PROVIDER_REGISTRY.google.models?.[1] ?? null,
    );
    expect(registryModel({ provider: 'openrouter', model: 'acme/custom' })).toBeNull();
    expect(registryModel({ provider: 'google', model: 'not-in-registry' })).toBeNull();
    expect(registryModel(null)).toBeNull();
  });

  it('builds Default plus native effort options in provider order', () => {
    const model = LLM_PROVIDER_REGISTRY.anthropic.models![0]!;
    expect(effortOptions(model)).toEqual([
      { label: 'Default', value: '' },
      ...model.efforts.map((effort) => ({ label: effort, value: effort })),
    ]);
  });
});

describe('confirmedConfiguredProviders', () => {
  it('parses valid providers and drops unknown entries', () => {
    expect(
      confirmedConfiguredProviders(
        { configuredProviders: ['google', 'bogus', 'openrouter'] },
        {
          isAuthenticated: true,
          isError: false,
        },
      ),
    ).toEqual(['google', 'openrouter']);
  });

  it('returns nothing when unauthenticated', () => {
    expect(
      confirmedConfiguredProviders(
        { configuredProviders: ['google'] },
        {
          isAuthenticated: false,
          isError: false,
        },
      ),
    ).toEqual([]);
  });

  it('returns nothing when the credential-status lookup failed', () => {
    expect(
      confirmedConfiguredProviders(
        { configuredProviders: ['google'] },
        {
          isAuthenticated: true,
          isError: true,
        },
      ),
    ).toEqual([]);
  });

  it('returns nothing without data', () => {
    expect(
      confirmedConfiguredProviders(undefined, { isAuthenticated: true, isError: false }),
    ).toEqual([]);
  });
});

describe('buildLlmModelOptions', () => {
  it('lists registry models only for configured providers', () => {
    const options = buildLlmModelOptions(['openai']);
    expect(options.map((option) => option.value)).toEqual(
      LLM_PROVIDER_REGISTRY.openai.models!.map((model) => `openai::${model.id}`),
    );
    expect(options.every((option) => !option.label.includes('server key'))).toBe(true);
    expect(options.every((option) => option.provider === 'openai')).toBe(true);
  });

  it('lists configured providers without any server-key suffix', () => {
    const options = buildLlmModelOptions(['google', 'openrouter']);
    expect(options.some((option) => option.value === 'google::gemini-3.8-flash')).toBe(true);
    expect(options.some((option) => option.label.includes('server key'))).toBe(false);
    expect(options.some((option) => option.value === OPENROUTER_CUSTOM_VALUE)).toBe(true);
    expect(options.some((option) => option.value.startsWith('anthropic::'))).toBe(false);
  });

  it('offers a single custom OpenRouter entry when configured', () => {
    const entries = buildLlmModelOptions(['openrouter']).filter(
      (option) => option.provider === 'openrouter',
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]!.value).toBe(OPENROUTER_CUSTOM_VALUE);
    expect(entries[0]!.label).not.toContain('server key');
  });

  it('returns nothing when no provider is configured', () => {
    expect(buildLlmModelOptions([])).toEqual([]);
  });

  it('walks providers in registry order', () => {
    const options = buildLlmModelOptions([...LLM_PROVIDERS]);
    const providersInOrder = [...new Set(options.map((option) => option.provider))];
    expect(providersInOrder).toEqual([...LLM_PROVIDERS]);
  });
});

describe('llmPairOption', () => {
  it('labels registry pairs with the provider display label', () => {
    const option = llmPairOption('anthropic', 'claude-opus-5-5');
    expect(option).toEqual({
      label: 'Anthropic — claude-opus-5-5',
      value: 'anthropic::claude-opus-5-5',
      provider: 'anthropic',
    });
  });

  it('labels OpenRouter pairs as the custom entry', () => {
    const option = llmPairOption('openrouter', 'acme/custom');
    expect(option.label).toBe('OpenRouter (custom ID)');
    expect(option.value).toBe(OPENROUTER_CUSTOM_VALUE);
    expect(option.provider).toBe('openrouter');
  });
});

describe('isPairAvailable', () => {
  it('accepts pairs whose option is present and not disabled', () => {
    const options = buildLlmModelOptions(['google', 'openrouter']);
    expect(isPairAvailable(options, { provider: 'google', model: 'gemini-3.8-flash' })).toBe(true);
    // The free-form OpenRouter custom entry is available like any other.
    expect(isPairAvailable(options, { provider: 'openrouter', model: 'acme/custom' })).toBe(true);
  });

  it('rejects pairs whose only option is the display-only disabled one', () => {
    const options = [
      ...buildLlmModelOptions(['google']),
      { ...llmPairOption('anthropic', 'claude-opus-5-5'), disabled: true },
    ];
    expect(isPairAvailable(options, { provider: 'anthropic', model: 'claude-opus-5-5' })).toBe(
      false,
    );
  });

  it('rejects pairs that are not among the options at all', () => {
    const options = buildLlmModelOptions(['google']);
    expect(isPairAvailable(options, { provider: 'openai', model: 'gpt-6.1-sol' })).toBe(false);
    // A retired/unknown registry id under a keyed provider is unavailable.
    expect(isPairAvailable(options, { provider: 'google', model: 'retired-model' })).toBe(false);
  });
});
