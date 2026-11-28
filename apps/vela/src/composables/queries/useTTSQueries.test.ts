import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { ref } from 'vue';
import { withQueryClient } from '@/test-utils/withQueryClient';

const mockGetTTSSettings = vi.fn();

vi.mock('@/services/ttsService', () => ({
  getTTSSettings: mockGetTTSSettings,
}));

const mockUser = ref<{ id: string } | null>(null);

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    user: mockUser,
  }),
}));

vi.mock('pinia', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pinia')>();
  return {
    ...actual,
    storeToRefs: (store: any) => {
      return { user: store.user };
    },
  };
});

vi.mock('@vela/common', () => ({
  ttsKeys: {
    settings: (userId: string | null) => ['tts', 'settings', userId],
  },
}));

describe('useTTSQueries', () => {
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    mockUser.value = null;
  });

  afterEach(() => {
    if (cleanup) {
      cleanup();
      cleanup = undefined;
    }
  });

  describe('useTTSSettingsQuery', () => {
    it('is disabled when user is null', async () => {
      mockUser.value = null;
      const { useTTSSettingsQuery } = await import('./useTTSQueries');
      const { result, cleanup: qcCleanup } = withQueryClient(() => useTTSSettingsQuery());
      cleanup = qcCleanup;
      expect(result).toBeDefined();
      expect(mockGetTTSSettings).not.toHaveBeenCalled();
    });

    it('returns a query object', async () => {
      mockUser.value = { id: 'user-123' };
      mockGetTTSSettings.mockResolvedValue({ provider: 'elevenlabs', apiKey: 'key' });
      const { useTTSSettingsQuery } = await import('./useTTSQueries');
      const { result, cleanup: qcCleanup } = withQueryClient(() => useTTSSettingsQuery());
      cleanup = qcCleanup;
      expect(result).toBeDefined();
    });

    it('calls getTTSSettings when user is set', async () => {
      mockUser.value = { id: 'user-123' };
      mockGetTTSSettings.mockResolvedValue({ provider: 'elevenlabs', apiKey: 'key' });
      const { useTTSSettingsQuery } = await import('./useTTSQueries');
      const { cleanup: qcCleanup } = withQueryClient(() => useTTSSettingsQuery());
      cleanup = qcCleanup;
      await flushPromises();
      expect(mockGetTTSSettings).toHaveBeenCalled();
    });
  });

  // Mutation state lives in TtsSection; saves call ttsService directly so the
  // captured session generation cannot write into a different account.
});
