import { computed } from 'vue';
import type { LlmProvider } from '@vela/common';
import { useAuthStore } from '@/stores/auth';
import { confirmedConfiguredProviders } from '@/utils/llmModelOptions';
import { useLlmCredentialStatusQuery } from './useLlmCredentialStatusQuery';

export function useConfiguredLlmProviders() {
  const authStore = useAuthStore();
  const credentialStatusQuery = useLlmCredentialStatusQuery();

  const configuredProviders = computed<LlmProvider[]>(() =>
    confirmedConfiguredProviders(credentialStatusQuery.data.value, {
      isAuthenticated: authStore.isAuthenticated || !!authStore.session?.user?.id,
      isError: credentialStatusQuery.isError.value,
    }),
  );
  const isReady = computed(
    () => credentialStatusQuery.isSuccess.value && !credentialStatusQuery.isPending.value,
  );

  /**
   * Refresh-on-miss for a possibly-stale snapshot: when a successful status
   * read does not list the provider, fetch once more before the caller
   * declines — the key may have been saved after the cached status was read.
   * Pending/error queries return false without fetching; those states are
   * the caller's concern.
   */
  const ensureProviderConfigured = async (provider: LlmProvider): Promise<boolean> => {
    if (configuredProviders.value.includes(provider)) return true;
    if (!credentialStatusQuery.isSuccess.value) return false;
    await credentialStatusQuery.refetch();
    return configuredProviders.value.includes(provider);
  };

  return {
    credentialStatusQuery,
    configuredProviders,
    ensureProviderConfigured,
    isPending: credentialStatusQuery.isPending,
    isError: credentialStatusQuery.isError,
    isReady,
    refetch: credentialStatusQuery.refetch,
  };
}
