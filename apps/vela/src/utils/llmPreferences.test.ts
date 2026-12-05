import { describe, it, expect } from 'vitest';
import { LLM_PROVIDER_REGISTRY } from '@vela/common';
import { cloneLlm, createEmptyLlmPreferences, isLlmPreferences } from './llmPreferences';

describe('llmPreferences utils', () => {
  it('creates the registry-backed Google default pair with an empty thinking map', () => {
    const llm = createEmptyLlmPreferences();
    expect(llm.defaultModel).toEqual({
      provider: 'google',
      model: LLM_PROVIDER_REGISTRY.google.defaultModel,
    });
    expect(llm.thinking).toEqual({});
    expect(isLlmPreferences(llm)).toBe(true);
  });

  it('returns fresh copies whose mutations do not leak across calls', () => {
    const a = createEmptyLlmPreferences();
    a.thinking['model-x'] = 'high';
    a.defaultModel.model = 'changed';
    const b = createEmptyLlmPreferences();
    expect(b.thinking).toEqual({});
    expect(b.defaultModel.model).toBe(LLM_PROVIDER_REGISTRY.google.defaultModel);

    const snapshot = createEmptyLlmPreferences();
    const copy = cloneLlm(snapshot);
    copy.thinking['model-x'] = 'low';
    copy.defaultModel.model = 'changed';
    expect(snapshot.thinking).toEqual({});
    expect(snapshot.defaultModel.model).toBe(LLM_PROVIDER_REGISTRY.google.defaultModel);
  });

  it('rejects values without a valid thinking map or default model pair', () => {
    expect(isLlmPreferences(undefined)).toBe(false);
    expect(isLlmPreferences(null)).toBe(false);
    expect(isLlmPreferences({ thinking: {} })).toBe(false);
    expect(isLlmPreferences({ defaultModel: { provider: 'google', model: 'm' } })).toBe(false);
    expect(isLlmPreferences({ thinking: {}, defaultModel: { provider: 'nope', model: 'm' } })).toBe(
      false,
    );
    expect(
      isLlmPreferences({ thinking: [], defaultModel: { provider: 'google', model: 'm' } }),
    ).toBe(false);
    expect(isLlmPreferences({ thinking: {}, defaultModel: [] })).toBe(false);
  });
});
