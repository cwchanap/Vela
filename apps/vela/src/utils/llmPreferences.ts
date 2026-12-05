import {
  LLM_PROVIDER_REGISTRY,
  LLM_PROVIDERS,
  type LlmPreferences,
  type LlmProvider,
} from '@vela/common';

const DEFAULT_PROVIDER: LlmProvider = 'google';

const isKnownProvider = (p: unknown): p is LlmProvider =>
  typeof p === 'string' && (LLM_PROVIDERS as readonly string[]).includes(p);

/**
 * The effective LLM view for a profile whose stored `preferences.llm` subtree
 * is absent or invalid: the registry-backed Google default pair with no
 * thinking overrides. Both the settings store and the profile write path
 * resolve absent baselines through this factory so a default pair the UI
 * materializes for display never becomes false write intent.
 */
export const createEmptyLlmPreferences = (): LlmPreferences => ({
  thinking: {},
  defaultModel: {
    provider: DEFAULT_PROVIDER,
    model: LLM_PROVIDER_REGISTRY[DEFAULT_PROVIDER].defaultModel,
  },
});

export const isLlmPreferences = (value: unknown): value is LlmPreferences => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<LlmPreferences>;
  // Own-property checks (R19): an inherited-only shape is not a valid
  // subtree — cloning keeps own keys only and would yield an empty record.
  if (!Object.hasOwn(candidate, 'thinking') || !Object.hasOwn(candidate, 'defaultModel')) {
    return false;
  }
  const dm = candidate.defaultModel;
  return (
    !!candidate.thinking &&
    typeof candidate.thinking === 'object' &&
    !Array.isArray(candidate.thinking) &&
    !!dm &&
    typeof dm === 'object' &&
    !Array.isArray(dm) &&
    Object.hasOwn(dm, 'provider') &&
    Object.hasOwn(dm, 'model') &&
    isKnownProvider(dm.provider) &&
    typeof dm.model === 'string'
  );
};

export const cloneLlm = (value: LlmPreferences): LlmPreferences => ({
  thinking: { ...value.thinking },
  defaultModel: { ...value.defaultModel },
});
