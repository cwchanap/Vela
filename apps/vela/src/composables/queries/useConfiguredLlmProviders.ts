import { computed } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import { llmKeys, type LlmProvider } from '@vela/common';
import { useAuthStore } from '@/stores/auth';
import { confirmedConfiguredProviders } from '@/utils/llmModelOptions';
import { settleCredentialMetadata } from '@/utils/credentialOperations';
import { useLlmCredentialStatusQuery } from './useLlmCredentialStatusQuery';

export function useConfiguredLlmProviders() {
  const authStore = useAuthStore();
  const queryClient = useQueryClient();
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
    // A Settings save can cancel this refetch and queue a replacement read;
    // the snapshot is only final once every tracked refresh and in-flight
    // fetch for the query has settled, so a cancelled refresh is never
    // mistaken for a completed check.
    const requestUserId = authStore.user?.id ?? authStore.session?.user?.id ?? null;
    await settleCredentialMetadata(queryClient, llmKeys.credentials(requestUserId ?? 'signed-out'));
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
