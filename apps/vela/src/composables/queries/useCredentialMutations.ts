import { useMutation } from '@tanstack/vue-query';
import { llmClient } from '@/services/llm';
import { deleteTTSSettingsKey, saveTTSSettings } from '@/services/ttsService';

/**
 * Credential mutations keep their service-level offline/error semantics, so
 * they must still dispatch while offline rather than pausing in TanStack,
 * and they must never be retried behind the revocation fence.
 */
const mutationOptions = { networkMode: 'always' as const, retry: false as const };

/** LLM credential mutation hooks for settings components. */
export function useLlmCredentialMutations() {
  const saveMutation = useMutation({
    mutationFn: (args: Parameters<typeof llmClient.saveCredential>) =>
      llmClient.saveCredential(...args),
    ...mutationOptions,
  });
  const removeMutation = useMutation({
    mutationFn: (args: Parameters<typeof llmClient.removeCredential>) =>
      llmClient.removeCredential(...args),
    ...mutationOptions,
  });

  return {
    saveCredential: (...args: Parameters<typeof llmClient.saveCredential>) =>
      saveMutation.mutateAsync(args),
    removeCredential: (...args: Parameters<typeof llmClient.removeCredential>) =>
      removeMutation.mutateAsync(args),
  };
}

/** TTS credential mutation hooks for settings components. */
export function useTtsCredentialMutations() {
  const saveMutation = useMutation({
    mutationFn: (args: Parameters<typeof saveTTSSettings>) => saveTTSSettings(...args),
    ...mutationOptions,
  });
  const deleteMutation = useMutation({
    mutationFn: (args: Parameters<typeof deleteTTSSettingsKey>) => deleteTTSSettingsKey(...args),
    ...mutationOptions,
  });

  return {
    saveTTSSettings: (...args: Parameters<typeof saveTTSSettings>) =>
      saveMutation.mutateAsync(args),
    deleteTTSSettingsKey: (...args: Parameters<typeof deleteTTSSettingsKey>) =>
      deleteMutation.mutateAsync(args),
  };
}
