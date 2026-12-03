import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { ref } from 'vue';
import type { LlmCredentialStatus, LlmProvider } from '@vela/common';
import { withQueryClient } from '@/test-utils/withQueryClient';

const mockCapabilities = vi.fn();

vi.mock('@/services/llm', () => ({
  llmClient: {
    credentialStatus: mockCapabilities,
  },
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

const credentialStatusFixture = (configuredProviders: LlmProvider[]): LlmCredentialStatus => ({
  configuredProviders,
  revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
});

describe('useLlmCredentialStatusQuery', () => {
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

  it('is disabled and does not fetch when user is null', async () => {
    mockUser.value = null;
    const { useLlmCredentialStatusQuery } = await import('./useLlmCredentialStatusQuery');
    const { result, cleanup: qcCleanup } = withQueryClient(() => useLlmCredentialStatusQuery());
    cleanup = qcCleanup;
    await flushPromises();
    expect(result).toBeDefined();
    expect(mockCapabilities).not.toHaveBeenCalled();
  });

  it('fetches credential status scoped to the authenticated user', async () => {
    mockUser.value = { id: 'user-123' };
    mockCapabilities.mockResolvedValue(credentialStatusFixture(['google', 'openrouter']));
    const { useLlmCredentialStatusQuery } = await import('./useLlmCredentialStatusQuery');
    const { result, cleanup: qcCleanup } = withQueryClient(() => useLlmCredentialStatusQuery());
    cleanup = qcCleanup;
    await flushPromises();
    expect(mockCapabilities).toHaveBeenCalledWith('user-123');
    expect(result.data.value).toEqual(credentialStatusFixture(['google', 'openrouter']));
  });

  it('leaves data undefined when the fetch fails instead of assuming availability', async () => {
    mockUser.value = { id: 'user-123' };
    mockCapabilities.mockRejectedValue(new Error('Unauthorized'));
    const { useLlmCredentialStatusQuery } = await import('./useLlmCredentialStatusQuery');
    const { result, cleanup: qcCleanup } = withQueryClient(() => useLlmCredentialStatusQuery());
    cleanup = qcCleanup;
    await flushPromises();
    expect(result.isError.value).toBe(true);
    expect(result.data.value).toBeUndefined();
  });

  it('flags error while retaining stale data after a failed refetch', async () => {
    mockUser.value = { id: 'user-123' };
    mockCapabilities.mockResolvedValue(credentialStatusFixture(['google']));
    const { useLlmCredentialStatusQuery } = await import('./useLlmCredentialStatusQuery');
    const {
      result,
      queryClient,
      cleanup: qcCleanup,
    } = withQueryClient(() => useLlmCredentialStatusQuery());
    cleanup = qcCleanup;
    await flushPromises();
    expect(result.data.value).toEqual(credentialStatusFixture(['google']));

    mockCapabilities.mockRejectedValue(new Error('Unauthorized'));
    await queryClient.invalidateQueries({ queryKey: ['llm', 'credentials', 'user-123'] });
    await flushPromises();

    expect(result.isError.value).toBe(true);
    expect(result.data.value).toEqual(credentialStatusFixture(['google']));
  });
});
