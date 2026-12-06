import { defineStore } from 'pinia';
import { ref, computed, watch } from 'vue';
import {
  LLM_PROVIDER_REGISTRY,
  LLM_PROVIDERS,
  MAX_LLM_THINKING_OVERRIDES,
  PREFERENCES_READ_CONTRACT,
  type LlmModelPair,
  type LlmProvider,
  type LlmEffort,
} from '@vela/common';
import { useAuthStore } from './auth';
import type { LlmPreferences } from '../types/shared';
import { cloneLlm, createEmptyLlmPreferences, isLlmPreferences } from '../utils/llmPreferences';

export interface LlmSelection {
  provider: LlmProvider;
  model: string;
  thinking?: LlmEffort | undefined;
}

export type LlmThinkingPatch = Record<string, LlmEffort | null>;

interface LlmSaveOptions {
  captureError?: (_errorMessage: string | null) => void;
}

const REGISTRY_MODEL_IDS = new Set(
  LLM_PROVIDERS.flatMap(
    (provider) => LLM_PROVIDER_REGISTRY[provider].models?.map((model) => model.id) ?? [],
  ),
);

export const useLLMSettingsStore = defineStore('llmSettings', () => {
  const auth = useAuthStore();

  const llm = ref<LlmPreferences>(createEmptyLlmPreferences());

  // Single source of pair → { key, saved effort } lookup; the global selection
  // and thread-specific chat choices both resolve through it.
  const selectionFor = (pair: LlmModelPair): LlmSelection => {
    const { provider, model } = pair;
    return {
      provider,
      model,
      thinking:
        LLM_PROVIDER_REGISTRY[provider].models?.some((entry) => entry.id === model) &&
        Object.hasOwn(llm.value.thinking, model)
          ? llm.value.thinking[model]
          : undefined,
    };
  };

  const selection = computed<LlmSelection>(() => selectionFor(llm.value.defaultModel));

  const syncFromAuth = () => {
    const prefs = auth.user?.preferences?.llm;
    llm.value = isLlmPreferences(prefs) ? cloneLlm(prefs) : createEmptyLlmPreferences();
  };

  watch(() => [auth.user?.id, auth.user?.preferences?.llm], syncFromAuth, {
    deep: true,
    immediate: true,
  });

  // Refuse before enqueueing: a form captured from an unsafe snapshot must not
  // gain authorization from a later unrelated save's refreshed version.
  const canReplaceLlm = () => auth.user?.preferences_read_contract === PREFERENCES_READ_CONTRACT;

  const saveThinking = async (
    provider: LlmProvider,
    thinkingPatch: LlmThinkingPatch = {},
    options: LlmSaveOptions = {},
  ): Promise<boolean> => {
    if (!auth.user || !canReplaceLlm()) return false;
    const allowedModelIds = new Set(
      LLM_PROVIDER_REGISTRY[provider].models?.map((model) => model.id) ?? [],
    );
    return await auth.updatePreferences((current) => {
      const next = isLlmPreferences(current.llm)
        ? cloneLlm(current.llm)
        : createEmptyLlmPreferences();
      for (const [modelId, effort] of Object.entries(thinkingPatch)) {
        if (!allowedModelIds.has(modelId)) continue;
        if (effort) {
          next.thinking[modelId] = effort;
        } else {
          delete next.thinking[modelId];
        }
      }
      // Overrides for models outside this build's registry can't be removed
      // through the UI, and at the API cap they block every save. Drop just
      // enough of them to bring the write under the limit.
      if (Object.keys(next.thinking).length > MAX_LLM_THINKING_OVERRIDES) {
        for (const modelId of Object.keys(next.thinking)) {
          if (REGISTRY_MODEL_IDS.has(modelId)) continue;
          delete next.thinking[modelId];
          if (Object.keys(next.thinking).length <= MAX_LLM_THINKING_OVERRIDES) break;
        }
      }
      return { llm: next };
    }, options);
  };

  const saveDefault = async (
    pair: LlmModelPair,
    options: LlmSaveOptions = {},
  ): Promise<boolean> => {
    if (!auth.user || !canReplaceLlm()) return false;
    return await auth.updatePreferences((current) => {
      const next = isLlmPreferences(current.llm)
        ? cloneLlm(current.llm)
        : createEmptyLlmPreferences();
      next.defaultModel = { provider: pair.provider, model: pair.model };
      return { llm: next };
    }, options);
  };

  return {
    llm,
    selection,
    selectionFor,
    saveThinking,
    saveDefault,
  };
});
