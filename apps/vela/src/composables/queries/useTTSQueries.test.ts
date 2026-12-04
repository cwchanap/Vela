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
      mockGetTTSSettings.mockResolvedValue({
        provider: 'elevenlabs',
        model: 'eleven_v4',
        voiceId: 'ErXwobaYiN019PkySvjV',
        hasApiKey: true,
      });
      const { useTTSSettingsQuery } = await import('./useTTSQueries');
      const { result, cleanup: qcCleanup } = withQueryClient(() => useTTSSettingsQuery());
      cleanup = qcCleanup;
      expect(result).toBeDefined();
    });

    it('calls getTTSSettings when user is set', async () => {
      mockUser.value = { id: 'user-123' };
      mockGetTTSSettings.mockResolvedValue({
        provider: 'elevenlabs',
        model: 'eleven_v4',
        voiceId: 'ErXwobaYiN019PkySvjV',
        hasApiKey: true,
      });
      const { useTTSSettingsQuery } = await import('./useTTSQueries');
      const { cleanup: qcCleanup } = withQueryClient(() => useTTSSettingsQuery());
      cleanup = qcCleanup;
      await flushPromises();
      expect(mockGetTTSSettings).toHaveBeenCalled();
    });

    // Regression: the expected user id must come from the user-id segment of
    // the real ttsKeys.settings key, never from a fixed position that drifts
    // when the key shape changes. With the indexing bug this argument was the
    // literal string 'settings', so getTTSSettings threw on the
    // session-mismatch guard before any network request and TTS settings
    // could never load.
    it('passes the authenticated user id — not another key segment — as the expected user', async () => {
      mockUser.value = { id: 'user-123' };
      mockGetTTSSettings.mockResolvedValue({
        provider: 'elevenlabs',
        model: 'eleven_v4',
        voiceId: 'ErXwobaYiN019PkySvjV',
        hasApiKey: true,
      });
      const { useTTSSettingsQuery } = await import('./useTTSQueries');
      const { cleanup: qcCleanup } = withQueryClient(() => useTTSSettingsQuery());
      cleanup = qcCleanup;
      await flushPromises();
      expect(mockGetTTSSettings).toHaveBeenCalledTimes(1);
      expect(mockGetTTSSettings).toHaveBeenCalledWith('user-123');
      expect(mockGetTTSSettings).not.toHaveBeenCalledWith('settings');
    });
  });

  // Mutation state lives in TtsSection; saves call ttsService directly so the
  // captured session generation cannot write into a different account.
});
