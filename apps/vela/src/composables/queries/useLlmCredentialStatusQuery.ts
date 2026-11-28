import { useQuery } from '@tanstack/vue-query';
import { llmKeys } from '@vela/common';
import { llmClient } from '@/services/llm';
import { useAuthStore } from '@/stores/auth';
import { storeToRefs } from 'pinia';
import { computed } from 'vue';

export function useLlmCredentialStatusQuery() {
  const authStore = useAuthStore();
  const { user } = storeToRefs(authStore);
  const requestUserId = computed(() => user.value?.id ?? authStore.session?.user?.id ?? null);
  const queryKey = computed(() => llmKeys.credentials(requestUserId.value ?? 'signed-out'));
  const enabled = computed(() => !!requestUserId.value);

  return useQuery({
    queryKey,
    queryFn: async ({ queryKey }) => {
      const expectedUserId = queryKey[2];
      if (typeof expectedUserId !== 'string' || expectedUserId === 'signed-out') {
        throw new Error('Authentication required. Please sign in.');
      }
      try {
        return await llmClient.credentialStatus(expectedUserId);
      } catch (error) {
        const status =
          typeof error === 'object' && error !== null && 'status' in error
            ? error.status
            : 'network';
        console.warn('LLM credential status request failed', { status });
        throw error;
      }
    },
    staleTime: 5 * 60 * 1000,
    gcTime: 10 * 60 * 1000,
    enabled,
  });
}
