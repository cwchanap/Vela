import { useQuery } from '@tanstack/vue-query';
import { getTTSSettings } from '@/services/ttsService';
import { ttsKeys } from '@vela/common';
import { useAuthStore } from '@/stores/auth';
import { storeToRefs } from 'pinia';
import { computed } from 'vue';

/** Hook to fetch TTS settings for the current user. */
export function useTTSSettingsQuery() {
  const authStore = useAuthStore();
  const { user } = storeToRefs(authStore);

  const queryKey = computed(() => ttsKeys.settings(user.value?.id ?? null));
  const enabled = computed(() => !!user.value?.id);

  return useQuery({
    queryKey,
    queryFn: ({ queryKey }) => {
      const expectedUserId = queryKey[1];
      if (typeof expectedUserId !== 'string') {
        throw new Error('Authentication required. Please sign in.');
      }
      return getTTSSettings(expectedUserId);
    },
    staleTime: 5 * 60 * 1000,
    gcTime: 10 * 60 * 1000,
    enabled,
  });
}
