import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { reactive } from 'vue';
import { LLM_PROVIDER_REGISTRY } from '@vela/common';
import type { LlmPreferences, UserPreferences } from '../types/shared';

const GOOGLE_DEFAULT = LLM_PROVIDER_REGISTRY.google.defaultModel;

interface MockUser {
  id: string;
  preferences?: Record<string, unknown>;
  preferences_read_contract?: string | null;
}

const mockAuthStore = reactive({
  user: null as MockUser | null,
  updatePreferences: vi.fn(),
});

vi.mock('./auth', () => ({
  useAuthStore: () => mockAuthStore,
}));

const makeLlm = (overrides: Partial<LlmPreferences> = {}): LlmPreferences => ({
  thinking: {},
  defaultModel: { provider: 'google', model: GOOGLE_DEFAULT },
  ...overrides,
});

const makeUser = (id: string, llm?: LlmPreferences): MockUser => ({
  id,
  preferences: llm ? { llm } : {},
  preferences_read_contract: 'complete-llm-v1',
});

const resolvePatch = (partial: unknown): Partial<UserPreferences> =>
  typeof partial === 'function'
    ? (partial as (_current: UserPreferences) => Partial<UserPreferences>)(
        (mockAuthStore.user?.preferences ?? {}) as UserPreferences,
      )
    : (partial as Partial<UserPreferences>);

const lastPatch = () => resolvePatch(mockAuthStore.updatePreferences.mock.calls.at(-1)![0]);

const mockUpdateSuccess = () => {
  mockAuthStore.updatePreferences.mockImplementation(async (partial: unknown) => {
    if (!mockAuthStore.user) return false;
    mockAuthStore.user.preferences = {
      ...(mockAuthStore.user.preferences ?? {}),
      ...resolvePatch(partial),
    };
    return true;
  });
};

describe('useLLMSettingsStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    mockAuthStore.user = null;
    mockUpdateSuccess();
  });

  it('starts from the registry Google default with no client-held keys', async () => {
    const { useLLMSettingsStore } = await import('./llmSettings');
    const store = useLLMSettingsStore();
    expect(store.llm).toEqual({
      thinking: {},
      defaultModel: { provider: 'google', model: GOOGLE_DEFAULT },
    });
    expect(store.selection).toEqual({
      provider: 'google',
      model: GOOGLE_DEFAULT,
      thinking: undefined,
    });
    expect(store.selection).not.toHaveProperty('apiKey');
  });

  it('hydrates non-secret llm preferences and ignores a retired keys subtree', async () => {
    mockAuthStore.user = makeUser(
      'user-1',
      makeLlm({
        thinking: { 'gemini-3.8-flash': 'high' },
        defaultModel: { provider: 'openai', model: 'gpt-6.1-sol' },
      }),
    );
    (mockAuthStore.user.preferences!.llm as Record<string, unknown>).keys = {
      google: 'legacy-secret',
    };
    const { useLLMSettingsStore } = await import('./llmSettings');
    const store = useLLMSettingsStore();

    expect(store.llm.defaultModel).toEqual({ provider: 'openai', model: 'gpt-6.1-sol' });
    expect(store.llm.thinking).toEqual({ 'gemini-3.8-flash': 'high' });
    expect(store.llm).not.toHaveProperty('keys');
  });

  it('resets state on sign-out instead of retaining the prior user settings', async () => {
    mockAuthStore.user = makeUser(
      'user-1',
      makeLlm({ defaultModel: { provider: 'openai', model: 'gpt-6.1-sol' } }),
    );
    const { useLLMSettingsStore } = await import('./llmSettings');
    const store = useLLMSettingsStore();
    expect(store.llm.defaultModel.provider).toBe('openai');

    mockAuthStore.user = null;
    await vi.waitFor(() => {
      expect(store.llm.defaultModel).toEqual({ provider: 'google', model: GOOGLE_DEFAULT });
    });
  });

  it('refuses thinking and default saves before enqueueing on an unsafe snapshot', async () => {
    mockAuthStore.user = makeUser('user-1', makeLlm());
    mockAuthStore.user.preferences_read_contract = null;
    const { useLLMSettingsStore } = await import('./llmSettings');
    const store = useLLMSettingsStore();

    expect(await store.saveThinking('google', { 'gemini-3.8-flash': 'high' })).toBe(false);
    expect(await store.saveDefault({ provider: 'openai', model: 'gpt-6.1-sol' })).toBe(false);
    expect(mockAuthStore.updatePreferences).not.toHaveBeenCalled();
  });

  it('saves thinking overrides without any credential field', async () => {
    mockAuthStore.user = makeUser('user-1', makeLlm());
    const { useLLMSettingsStore } = await import('./llmSettings');
    const store = useLLMSettingsStore();

    expect(await store.saveThinking('google', { 'gemini-3.8-flash': 'high' })).toBe(true);
    const patch = lastPatch();
    expect(patch.llm?.thinking).toEqual({ 'gemini-3.8-flash': 'high' });
    expect(patch.llm).not.toHaveProperty('keys');
    expect(JSON.stringify(patch)).not.toContain('apiKey');
  });

  it('deletes a thinking override when the patch entry is null', async () => {
    mockAuthStore.user = makeUser(
      'user-1',
      makeLlm({ thinking: { 'gemini-3.8-flash': 'high', 'gemini-4-argon': 'low' } }),
    );
    const { useLLMSettingsStore } = await import('./llmSettings');
    expect(await useLLMSettingsStore().saveThinking('google', { 'gemini-3.8-flash': null })).toBe(
      true,
    );
    expect(lastPatch().llm?.thinking).toEqual({ 'gemini-4-argon': 'low' });
  });

  it('ignores thinking patch entries for models owned by other providers', async () => {
    mockAuthStore.user = makeUser('user-1', makeLlm());
    const { useLLMSettingsStore } = await import('./llmSettings');
    expect(
      await useLLMSettingsStore().saveThinking('google', {
        'gemini-3.8-flash': 'high',
        'gpt-6.1-sol': 'low',
      }),
    ).toBe(true);
    expect(lastPatch().llm?.thinking).toEqual({ 'gemini-3.8-flash': 'high' });
  });

  it('persists only the provider/model pair for a default save', async () => {
    mockAuthStore.user = makeUser('user-1', makeLlm({ thinking: { 'gemini-3.8-flash': 'high' } }));
    const { useLLMSettingsStore } = await import('./llmSettings');
    expect(
      await useLLMSettingsStore().saveDefault({ provider: 'openai', model: 'gpt-6.1-sol' }),
    ).toBe(true);
    expect(lastPatch().llm).toEqual({
      thinking: { 'gemini-3.8-flash': 'high' },
      defaultModel: { provider: 'openai', model: 'gpt-6.1-sol' },
    });
  });

  it('selectionFor returns the pair and saved effort but never a credential', async () => {
    mockAuthStore.user = makeUser('user-1', makeLlm({ thinking: { 'gpt-6.1-sol': 'low' } }));
    const { useLLMSettingsStore } = await import('./llmSettings');
    const selection = useLLMSettingsStore().selectionFor({
      provider: 'openai',
      model: 'gpt-6.1-sol',
    });
    expect(selection).toEqual({ provider: 'openai', model: 'gpt-6.1-sol', thinking: 'low' });
    expect(selection).not.toHaveProperty('apiKey');
  });
  it('preserves non-registry thinking overrides while under the cap', async () => {
    mockAuthStore.user = makeUser(
      'user-1',
      makeLlm({ thinking: { 'removed-model': 'low' } as LlmPreferences['thinking'] }),
    );
    const { useLLMSettingsStore } = await import('./llmSettings');
    expect(await useLLMSettingsStore().saveThinking('openai', { 'gpt-6.1-sol': 'high' })).toBe(
      true,
    );

    expect(lastPatch().llm?.thinking).toEqual({
      'removed-model': 'low',
      'gpt-6.1-sol': 'high',
    });
  });

  it('drops only enough non-registry overrides when a save would exceed the cap', async () => {
    const thinking = Object.fromEntries(
      Array.from({ length: 128 }, (_, i) => [`removed-model-${i}`, 'low' as const]),
    );
    mockAuthStore.user = makeUser(
      'user-1',
      makeLlm({ thinking: thinking as LlmPreferences['thinking'] }),
    );
    const { useLLMSettingsStore } = await import('./llmSettings');
    expect(await useLLMSettingsStore().saveThinking('openai', { 'gpt-6.1-sol': 'high' })).toBe(
      true,
    );

    const patched = lastPatch().llm!.thinking!;
    expect(Object.keys(patched)).toHaveLength(128);
    expect(patched['gpt-6.1-sol']).toBe('high');
    expect(Object.keys(patched).filter((id) => id.startsWith('removed-model-'))).toHaveLength(127);
  });

  it('keeps every registry-known override when pruning non-registry entries for the cap', async () => {
    const thinking = Object.fromEntries(
      Array.from({ length: 127 }, (_, i) => [`removed-model-${i}`, 'low' as const]),
    ) as Record<string, 'low' | 'max'>;
    thinking['claude-opus-5-5'] = 'max';
    mockAuthStore.user = makeUser(
      'user-1',
      makeLlm({ thinking: thinking as LlmPreferences['thinking'] }),
    );
    const { useLLMSettingsStore } = await import('./llmSettings');
    expect(await useLLMSettingsStore().saveThinking('openai', { 'gpt-6.1-sol': 'high' })).toBe(
      true,
    );

    const patched = lastPatch().llm!.thinking!;
    expect(Object.keys(patched)).toHaveLength(128);
    expect(patched['claude-opus-5-5']).toBe('max');
    expect(patched['gpt-6.1-sol']).toBe('high');
  });
});
