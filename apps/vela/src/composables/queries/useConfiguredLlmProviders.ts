import { computed } from 'vue';
import { onlineManager, useQueryClient } from '@tanstack/vue-query';
import { llmKeys, type LlmCredentialStatus, type LlmProvider } from '@vela/common';
import { useAuthStore } from '@/stores/auth';
import { confirmedConfiguredProviders } from '@/utils/llmModelOptions';
import { cachedCredentialMetadata, settledCredentialMetadata } from '@/utils/credentialOperations';
import { useLlmCredentialStatusQuery } from './useLlmCredentialStatusQuery';

/**
 * 'unknown' means the check itself could not be completed — an offline pause,
 * a cancelled or superseded read, or a query that never reached a verified
 * snapshot. It is never a confirmed missing credential.
 */
export type ConfiguredProviderCheck = 'configured' | 'missing' | 'unknown';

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
   * One verified credential-status read for send-time checks: refetch, drain
   * tracked Settings refreshes, then consume only a settled snapshot. Returns
   * the configured provider list, or undefined when the read is inconclusive
   * — callers must treat undefined as "could not check", never as missing.
   */
  const refreshConfiguredProviders = async (): Promise<LlmProvider[] | undefined> => {
    const requestUserId = authStore.user?.id ?? authStore.session?.user?.id ?? null;
    const queryKey = llmKeys.credentials(requestUserId ?? 'signed-out');
    let data: LlmCredentialStatus | undefined;
    if (onlineManager.isOnline()) {
      // cancelRefetch:false joins an in-flight read (e.g. a Settings
      // replacement) instead of superseding it; the library dedupes to the
      // shared fetch promise, and a fresh probe starts only when idle.
      void credentialStatusQuery.refetch({ cancelRefetch: false });
      data = await settledCredentialMetadata<LlmCredentialStatus>(queryClient, queryKey);
    } else {
      // An offline refetch can only pause, and cancelling the shared read
      // would kill other consumers' in-flight work: judge the last confirmed
      // snapshot directly — a paused fetch cannot produce fresher data.
      data = cachedCredentialMetadata<LlmCredentialStatus>(queryClient, queryKey);
    }
    if (data === undefined) return undefined;
    return confirmedConfiguredProviders(data, {
      isAuthenticated: authStore.isAuthenticated || !!authStore.session?.user?.id,
      isError: false,
    });
  };

  /**
   * Refresh-on-miss for a possibly-stale snapshot: when a successful status
   * read does not list the provider, fetch once more before the caller
   * declines — the key may have been saved after the cached status was read.
   * Pending/error queries return 'unknown' without fetching; those states are
   * the caller's concern. The refreshed snapshot is consumed only after every
   * tracked refresh and in-flight fetch has settled, so a Settings save that
   * supersedes this read can never be mistaken for a completed check.
   */
  const ensureProviderConfigured = async (
    provider: LlmProvider,
  ): Promise<ConfiguredProviderCheck> => {
    if (configuredProviders.value.includes(provider)) return 'configured';
    if (!credentialStatusQuery.isSuccess.value) return 'unknown';
    const providers = await refreshConfiguredProviders();
    if (providers === undefined) return 'unknown';
    return providers.includes(provider) ? 'configured' : 'missing';
  };

  return {
    credentialStatusQuery,
    configuredProviders,
    ensureProviderConfigured,
    refreshConfiguredProviders,
    isPending: credentialStatusQuery.isPending,
    isError: credentialStatusQuery.isError,
    isReady,
  };
}
