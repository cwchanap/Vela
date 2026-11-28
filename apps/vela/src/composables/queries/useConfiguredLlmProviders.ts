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

  return {
    credentialStatusQuery,
    configuredProviders,
    isPending: credentialStatusQuery.isPending,
    isError: credentialStatusQuery.isError,
    isReady,
    refetch: credentialStatusQuery.refetch,
  };
}
