import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, VueWrapper, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { Quasar, Notify } from 'quasar';
import { QueryClient, QueryObserver, VueQueryPlugin } from '@tanstack/vue-query';
import LlmProviderCard from './LlmProviderCard.vue';
import { useAuthStore } from '@/stores/auth';
import { useLLMSettingsStore } from '@/stores/llmSettings';
import { llmKeys, type LlmProvider } from '@vela/common';
import { llmClient } from '@/services/llm';
import { CredentialMutationOutcomeUnknown, CredentialMutationRejected } from '@/utils/httpClient';
import { refreshCredentialMetadata } from '@/utils/credentialOperations';
import { fetchAuthSession } from 'aws-amplify/auth';

vi.mock('aws-amplify/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('aws-amplify/auth')>()),
  fetchAuthSession: vi.fn(),
}));

vi.mock('@/services/llm', () => ({
  llmClient: {
    saveCredential: vi.fn(),
    removeCredential: vi.fn(),
  },
}));

const stubs = {
  'q-expansion-item': {
    template: '<div><div>{{ label }}</div><slot /></div>',
    props: ['modelValue', 'label'],
  },
  'q-input': {
    inheritAttrs: false,
    template:
      '<span><input v-bind="$attrs" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" /><slot name="append" /></span>',
    props: ['modelValue'],
    emits: ['update:modelValue'],
  },
  'q-select': {
    template:
      '<select :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><option v-for="o in options" :key="o.value" :value="o.value">{{ o.label }}</option></select>',
    props: ['modelValue', 'options'],
    emits: ['update:modelValue'],
  },
  'q-btn': {
    template: '<button :disabled="disable" @click="$emit(\'click\')"><slot /></button>',
    props: ['disable', 'loading'],
    emits: ['click'],
  },
  'q-badge': { template: '<span><slot /></span>' },
  'q-icon': true,
};

describe('LlmProviderCard', () => {
  let wrapper: VueWrapper | null;
  let queryClient: QueryClient;
  let authStore: ReturnType<typeof useAuthStore>;

  const mountCard = (
    provider: LlmProvider = 'google',
    credentialState: 'unknown' | 'saved' | 'missing' = 'missing',
  ) =>
    mount(LlmProviderCard, {
      props: {
        provider,
        credentialState,
        credentialGeneration: null,
        credentialMetadataReady: true,
      },
      global: { plugins: [Quasar, [VueQueryPlugin, { queryClient }]], stubs },
    });

  const signIn = (id = 'user-1') => {
    authStore.user = {
      id,
      email: `${id}@example.com`,
      preferences: {},
      preferences_read_contract: 'complete-llm-v1',
    } as never;
    authStore.setSession({ user: { id, email: `${id}@example.com` }, provider: 'cognito' });
  };

  beforeEach(() => {
    setActivePinia(createPinia());
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    authStore = useAuthStore();
    vi.clearAllMocks();
    Notify.create = vi.fn() as never;
    vi.mocked(llmClient.saveCredential).mockResolvedValue({ provider: 'google', configured: true });
    vi.mocked(llmClient.removeCredential).mockResolvedValue({
      provider: 'google',
      configured: false,
    });
    signIn();
    wrapper = null;
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.unstubAllGlobals();
  });

  it('renders saved, missing, and unknown credential states from metadata', async () => {
    wrapper = mountCard('google', 'saved');
    expect(wrapper.text()).toContain('Key saved');
    wrapper.unmount();
    wrapper = mountCard('google', 'missing');
    expect(wrapper.text()).toContain('No key saved');
    wrapper.unmount();
    wrapper = mountCard('google', 'unknown');
    expect(wrapper.text()).toContain('Key status unknown');
  });

  it('does not make a credential request for a blank replacement', async () => {
    wrapper = mountCard();
    await wrapper.vm.saveKey();
    expect(llmClient.saveCredential).not.toHaveBeenCalled();
    expect(Notify.create).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'negative', message: 'Enter an API key before saving' }),
    );
  });

  it.each([undefined, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1', {}])(
    'does not save with missing or malformed LLM generation %s',
    async (generation) => {
      wrapper = mountCard();
      await wrapper.setProps({ credentialGeneration: generation });
      wrapper.vm.draftKey = 'synthetic-key';
      const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
      await wrapper.vm.saveKey();
      expect(llmClient.saveCredential).not.toHaveBeenCalled();
      expect(wrapper.vm.draftKey).toBe('synthetic-key');
      expect(invalidate).toHaveBeenCalledWith({ queryKey: llmKeys.credentials('user-1') });
      await wrapper.setProps({ credentialGeneration: 2 });
      expect(llmClient.saveCredential).not.toHaveBeenCalled();
      await wrapper.vm.saveKey();
      expect(llmClient.saveCredential).toHaveBeenCalledWith(
        'google',
        'synthetic-key',
        2,
        'user-1',
        expect.any(Function),
      );
    },
  );

  it('does not start a key save while metadata is refreshing', async () => {
    wrapper = mountCard();
    await wrapper.setProps({ credentialMetadataReady: false });
    wrapper.vm.draftKey = 'synthetic-key';
    await wrapper.vm.saveKey();
    expect(llmClient.saveCredential).not.toHaveBeenCalled();
    expect(wrapper.vm.draftKey).toBe('synthetic-key');
  });

  it('saves a typed credential for the captured user and clears only an unchanged draft', async () => {
    wrapper = mountCard();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    wrapper.vm.draftKey = 'sk-test-credential';
    await wrapper.vm.saveKey();
    await flushPromises();

    expect(llmClient.saveCredential).toHaveBeenCalledWith(
      'google',
      'sk-test-credential',
      null,
      'user-1',
      expect.any(Function),
    );
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: llmKeys.credentials('user-1'),
      exact: true,
    });
    expect(wrapper.vm.draftKey).toBe('sk-test-credential');
    expect(Notify.create).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'warning',
        message: expect.stringContaining('acknowledged'),
      }),
    );
  });

  it('preserves the first draft when overlapping provider acknowledgements replace its read', async () => {
    const key = llmKeys.credentials('user-1');
    const before = {
      configuredProviders: [] as string[],
      revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
    };
    const after = {
      configuredProviders: ['openai'],
      revocationGenerations: { google: 1, openai: null, anthropic: null, openrouter: null },
    };
    queryClient.setQueryData(key, before);
    let resolveOld!: (_value: typeof before) => void;
    let resolveNew!: (_value: typeof after) => void;
    const fetchStatus = vi
      .fn()
      .mockImplementationOnce(() => new Promise((resolve) => (resolveOld = resolve)))
      .mockImplementationOnce(() => new Promise((resolve) => (resolveNew = resolve)));
    const observer = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: fetchStatus,
      staleTime: Infinity,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    let finishGoogle!: (_value: { provider: 'google'; configured: true }) => void;
    let finishOpenai!: (_value: { provider: 'openai'; configured: true }) => void;
    vi.mocked(llmClient.saveCredential)
      .mockImplementationOnce(() => new Promise((resolve) => (finishGoogle = resolve)))
      .mockImplementationOnce(() => new Promise((resolve) => (finishOpenai = resolve)));
    wrapper = mountCard('google', 'missing');
    const openai = mountCard('openai', 'missing');
    try {
      wrapper.vm.draftKey = 'google-draft';
      openai.vm.draftKey = 'openai-draft';
      const googleSave = wrapper.vm.saveKey();
      const openaiSave = openai.vm.saveKey();
      await flushPromises();
      finishGoogle({ provider: 'google', configured: true });
      await flushPromises();
      expect(fetchStatus).toHaveBeenCalledTimes(1);
      // Another client removed Google before OpenAI's acknowledgement.
      finishOpenai({ provider: 'openai', configured: true });
      await flushPromises();
      expect(fetchStatus).toHaveBeenCalledTimes(2);
      resolveOld({
        configuredProviders: ['google'],
        revocationGenerations: before.revocationGenerations,
      });
      await flushPromises();
      resolveNew(after);
      await Promise.all([googleSave, openaiSave]);
      expect(queryClient.getQueryData(key)).toEqual(after);
      expect(wrapper.vm.draftKey).toBe('google-draft');
      expect(openai.vm.draftKey).toBe('');
      expect(Notify.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'positive', message: 'Google API key saved' }),
      );
    } finally {
      unsubscribe();
      openai.unmount();
    }
  });

  it('cancels a pre-save metadata GET before refetching a first save', async () => {
    const before = {
      configuredProviders: [] as LlmProvider[],
      revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
    };
    const after = {
      configuredProviders: ['google'] as LlmProvider[],
      revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
    };
    let resolveOld!: (_value: typeof before) => void;
    const old = new Promise<typeof before>((resolve) => (resolveOld = resolve));
    const fetchStatus = vi.fn().mockReturnValueOnce(old).mockResolvedValue(after);
    queryClient.setQueryData(llmKeys.credentials('user-1'), before);
    const observer = new QueryObserver(queryClient, {
      queryKey: llmKeys.credentials('user-1'),
      queryFn: fetchStatus,
      staleTime: Infinity,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    let acknowledge!: (_value: { provider: 'google'; configured: true }) => void;
    vi.mocked(llmClient.saveCredential).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          acknowledge = resolve;
        }),
    );
    wrapper = mountCard();
    wrapper.vm.draftKey = 'replacement';
    const save = wrapper.vm.saveKey();
    await flushPromises();
    void observer.refetch();
    await flushPromises();
    acknowledge({ provider: 'google', configured: true });
    await save;
    resolveOld(before);
    await flushPromises();
    expect(fetchStatus).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryData(llmKeys.credentials('user-1'))).toEqual(after);
    unsubscribe();
  });

  it('captures the LLM generation on click before delayed auth resolves', async () => {
    const userId = 'llm-captured-generation';
    signIn(userId);
    const actual = await vi.importActual<typeof import('@/services/llm')>('@/services/llm');
    vi.mocked(llmClient.saveCredential).mockImplementationOnce(actual.llmClient.saveCredential);
    let resolveAuth!: (_value: Awaited<ReturnType<typeof fetchAuthSession>>) => void;
    vi.mocked(fetchAuthSession).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAuth = resolve;
        }),
    );
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ provider: 'google', configured: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    wrapper = mountCard('google', 'saved');
    await wrapper.setProps({ credentialGeneration: 7 });
    wrapper.vm.draftKey = 'synthetic-key';
    const saving = wrapper.vm.saveKey();
    await flushPromises();
    await wrapper.setProps({ credentialGeneration: 8 });
    resolveAuth({
      tokens: { idToken: { toString: () => 'synthetic-token', payload: { sub: userId } } },
    } as never);
    await saving;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      apiKey: 'synthetic-key',
      expectedGeneration: '7',
    });
  });

  it.each(['save', 'remove'])(
    'does not dispatch an LLM %s for a provider changed after the click',
    async (operation) => {
      wrapper = mountCard('google', 'saved');
      wrapper.vm.draftKey = 'synthetic-key';
      const pending = operation === 'save' ? wrapper.vm.saveKey() : wrapper.vm.removeKey();
      await wrapper.setProps({ provider: 'openai', credentialGeneration: 8 });
      await pending;
      expect(llmClient.saveCredential).not.toHaveBeenCalled();
      expect(llmClient.removeCredential).not.toHaveBeenCalled();
      expect(wrapper.vm.draftKey).toBe('synthetic-key');
      expect(Notify.create).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'positive' }));
    },
  );

  it.each(['save', 'remove'])(
    'does not dispatch an LLM %s when its provider changes during token acquisition',
    async (operation) => {
      const userId = `llm-provider-switch-${operation}`;
      signIn(userId);
      const actual = await vi.importActual<typeof import('@/services/llm')>('@/services/llm');
      let resolveAuth!: (_value: Awaited<ReturnType<typeof fetchAuthSession>>) => void;
      vi.mocked(fetchAuthSession).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAuth = resolve;
          }),
      );
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      wrapper = mountCard('google', 'saved');
      wrapper.vm.draftKey = 'synthetic-key';
      if (operation === 'save') {
        vi.mocked(llmClient.saveCredential).mockImplementationOnce(actual.llmClient.saveCredential);
      } else {
        vi.mocked(llmClient.removeCredential).mockImplementationOnce(
          actual.llmClient.removeCredential,
        );
      }
      const pending = operation === 'save' ? wrapper.vm.saveKey() : wrapper.vm.removeKey();
      await flushPromises();
      expect(fetchAuthSession).toHaveBeenCalledTimes(1);
      await wrapper.setProps({ provider: 'openai', credentialGeneration: 8 });
      resolveAuth({
        tokens: { idToken: { toString: () => 'synthetic-token', payload: { sub: userId } } },
      } as never);
      await pending;
      expect(fetchMock).not.toHaveBeenCalled();
      expect(wrapper.vm.draftKey).toBe('synthetic-key');
      expect(Notify.create).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'positive' }));
    },
  );

  it('an acknowledgement from an earlier LLM provider cannot clear a new provider draft', async () => {
    let resolveSave!: (_value: { provider: 'google'; configured: true }) => void;
    vi.mocked(llmClient.saveCredential).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );
    wrapper = mountCard('google', 'saved');
    wrapper.vm.draftKey = 'synthetic-key';
    const pending = wrapper.vm.saveKey();
    await flushPromises();
    await wrapper.setProps({ provider: 'openai', credentialGeneration: 8 });
    resolveSave({ provider: 'google', configured: true });
    await pending;
    expect(wrapper.vm.draftKey).toBe('synthetic-key');
    expect(Notify.create).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'positive' }));
  });

  it('does not clear an LLM draft edited only in whitespace while save is pending', async () => {
    let resolveSave!: (_value: { provider: 'google'; configured: true }) => void;
    vi.mocked(llmClient.saveCredential).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );
    wrapper = mountCard('google', 'saved');
    wrapper.vm.draftKey = ' synthetic-key ';
    const pending = wrapper.vm.saveKey();
    await flushPromises();
    wrapper.vm.draftKey = 'synthetic-key';
    resolveSave({ provider: 'google', configured: true });
    await pending;
    expect(wrapper.vm.draftKey).toBe('synthetic-key');
  });

  it('a stale LLM save keeps the draft, refreshes status, and never retries itself', async () => {
    vi.mocked(llmClient.saveCredential).mockRejectedValueOnce(new CredentialMutationRejected(409));
    wrapper = mountCard();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    wrapper.vm.draftKey = 'synthetic-draft';
    await wrapper.vm.saveKey();
    expect(llmClient.saveCredential).toHaveBeenCalledTimes(1);
    expect(wrapper.vm.draftKey).toBe('synthetic-draft');
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: llmKeys.credentials('user-1'),
      exact: true,
    });
  });

  it.each(['rejected', 'not-dispatched'] as const)(
    'preserves ambiguous LLM save across a %s remove and remount',
    async (removeResult) => {
      const userId = `llm-unresolved-${removeResult}`;
      signIn(userId);
      wrapper = mountCard('google', 'saved');
      vi.mocked(llmClient.saveCredential).mockRejectedValueOnce(
        new CredentialMutationOutcomeUnknown(),
      );
      wrapper.vm.draftKey = 'synthetic-key';
      await wrapper.vm.saveKey();
      if (removeResult === 'rejected') {
        vi.mocked(llmClient.removeCredential).mockRejectedValueOnce(
          new CredentialMutationRejected(409),
        );
      } else {
        const actual = await vi.importActual<typeof import('@/services/llm')>('@/services/llm');
        vi.mocked(llmClient.removeCredential).mockImplementationOnce(
          actual.llmClient.removeCredential,
        );
        vi.mocked(fetchAuthSession).mockResolvedValueOnce({
          tokens: { idToken: { toString: () => 'synthetic', payload: { sub: 'another-user' } } },
        } as never);
        vi.stubGlobal('fetch', vi.fn());
      }
      await wrapper.vm.removeKey();
      wrapper.unmount();
      wrapper = mountCard('google', 'saved');
      expect(wrapper.vm.uncertainKey).toBe(true);
      wrapper.vm.draftKey = 'another-key';
      await wrapper.vm.saveKey();
      expect(llmClient.saveCredential).toHaveBeenCalledTimes(1);
      if (removeResult === 'not-dispatched') expect(fetch).not.toHaveBeenCalled();
      await wrapper.vm.removeKey();
    },
  );

  it.each(['unknown', 'committed', 'rejected'] as const)(
    'records pending LLM save outcome %s during a rejected remove',
    async (saveOutcome) => {
      signIn(`llm-overlap-${saveOutcome}`);
      wrapper = mountCard('google', 'saved');
      let finishSave!: (_value: { provider: 'google'; configured: true }) => void;
      let failSave!: (_error: Error) => void;
      vi.mocked(llmClient.saveCredential).mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finishSave = resolve;
            failSave = reject;
          }),
      );
      let failRemove!: (_error: Error) => void;
      vi.mocked(llmClient.removeCredential).mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            failRemove = reject;
          }),
      );
      wrapper.vm.draftKey = 'synthetic-key';
      const save = wrapper.vm.saveKey();
      await flushPromises();
      const remove = wrapper.vm.removeKey();
      await flushPromises();
      if (saveOutcome === 'committed') finishSave({ provider: 'google', configured: true });
      else
        failSave(
          saveOutcome === 'unknown'
            ? new CredentialMutationOutcomeUnknown()
            : new CredentialMutationRejected(409),
        );
      await save;
      expect(wrapper.vm.removingKey).toBe(true);
      failRemove(new CredentialMutationRejected(409));
      await remove;
      wrapper.unmount();
      wrapper = mountCard('google', 'saved');
      expect(wrapper.vm.uncertainKey).toBe(saveOutcome === 'unknown');
      expect(wrapper.vm.savingKey).toBe(false);
      if (saveOutcome === 'unknown') await wrapper.vm.removeKey();
    },
  );

  it.each([
    ['committed', 'rejected'],
    ['conflict', 'rejected'],
    ['unknown', 'rejected'],
    ['committed', 'not-dispatched'],
    ['conflict', 'not-dispatched'],
    ['unknown', 'not-dispatched'],
    ['committed', 'unknown'],
    ['conflict', 'unknown'],
    ['unknown', 'unknown'],
  ] as const)(
    'refreshes real LLM cache for %s save while remove is pending then %s',
    async (saveOutcome, removeOutcome) => {
      const userId = `llm-cache-${saveOutcome}-${removeOutcome}`;
      signIn(userId);
      const queryKey = llmKeys.credentials(userId);
      const before = {
        configuredProviders: [] as string[],
        revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
      };
      const after =
        saveOutcome === 'conflict'
          ? {
              configuredProviders: [] as string[],
              revocationGenerations: { google: 3, openai: null, anthropic: null, openrouter: null },
            }
          : {
              configuredProviders: ['google'],
              revocationGenerations: {
                google: null,
                openai: null,
                anthropic: null,
                openrouter: null,
              },
            };
      queryClient.setQueryData(queryKey, before);
      let deliver!: (_value: typeof after) => void;
      const fetchStatus = vi.fn(
        () =>
          new Promise<typeof after>((resolve) => {
            deliver = resolve;
          }),
      );
      const observer = new QueryObserver(queryClient, {
        queryKey,
        queryFn: fetchStatus,
        staleTime: Infinity,
        retry: false,
      });
      const updateCard = () => {
        const result = observer.getCurrentResult();
        void wrapper?.setProps({
          credentialState: result.data?.configuredProviders.includes('google')
            ? 'saved'
            : 'missing',
          credentialGeneration: result.data?.revocationGenerations.google,
          credentialMetadataReady: !result.isStale && !result.isFetching,
        });
      };
      const unsubscribe = observer.subscribe(updateCard);
      wrapper = mountCard('google', 'missing');
      updateCard();
      let finishSave!: (_value: { provider: 'google'; configured: true }) => void;
      let failSave!: (_error: Error) => void;
      vi.mocked(llmClient.saveCredential).mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finishSave = resolve;
            failSave = reject;
          }),
      );
      let failRemove!: (_error: Error) => void;
      let finishAuth!: (_value: never) => void;
      if (removeOutcome === 'not-dispatched') {
        const actual = await vi.importActual<typeof import('@/services/llm')>('@/services/llm');
        vi.mocked(llmClient.removeCredential).mockImplementationOnce(
          actual.llmClient.removeCredential,
        );
        vi.mocked(fetchAuthSession).mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishAuth = resolve;
            }),
        );
        vi.stubGlobal('fetch', vi.fn());
      } else {
        vi.mocked(llmClient.removeCredential).mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              failRemove = reject;
            }),
        );
      }
      wrapper.vm.draftKey = 'synthetic-draft';
      const save = wrapper.vm.saveKey();
      await flushPromises();
      const remove = wrapper.vm.removeKey();
      await flushPromises();
      if (saveOutcome === 'committed') finishSave({ provider: 'google', configured: true });
      else
        failSave(
          saveOutcome === 'conflict'
            ? new CredentialMutationRejected(409)
            : new CredentialMutationOutcomeUnknown(),
        );
      await flushPromises();
      expect(fetchStatus).toHaveBeenCalledTimes(1);
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
      expect(observer.getCurrentResult().fetchStatus).toBe('fetching');
      deliver(after);
      await save;
      expect(queryClient.getQueryData(queryKey)).toEqual(after);
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
      expect(wrapper.vm.draftKey).toBe('synthetic-draft');
      expect(wrapper.vm.removingKey).toBe(true);
      wrapper.unmount();
      wrapper = mountCard();
      updateCard();
      await flushPromises();
      expect(wrapper.vm.removingKey).toBe(true);
      expect(wrapper.text()).toContain(
        after.configuredProviders.includes('google') ? 'Key saved' : 'No key saved',
      );
      if (removeOutcome === 'not-dispatched') {
        finishAuth({
          tokens: { idToken: { toString: () => 'synthetic', payload: { sub: 'other-user' } } },
        } as never);
      } else {
        if (removeOutcome === 'unknown') fetchStatus.mockResolvedValue(after);
        failRemove(
          removeOutcome === 'unknown'
            ? new CredentialMutationOutcomeUnknown()
            : new CredentialMutationRejected(409),
        );
      }
      await remove;
      if (removeOutcome === 'not-dispatched') expect(fetch).not.toHaveBeenCalled();
      wrapper.unmount();
      wrapper = mountCard();
      updateCard();
      await flushPromises();
      expect(queryClient.getQueryData(queryKey)).toEqual(after);
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
      const uncertain = saveOutcome === 'unknown' || removeOutcome === 'unknown';
      expect(wrapper.text()).toContain(
        uncertain
          ? 'Key outcome unknown'
          : after.configuredProviders.includes('google')
            ? 'Key saved'
            : 'No key saved',
      );
      expect(wrapper.vm.uncertainKey).toBe(uncertain);
      fetchStatus.mockResolvedValue(after);
      if (saveOutcome === 'unknown' || removeOutcome === 'unknown') await wrapper.vm.removeKey();
      unsubscribe();
    },
  );

  it('keeps LLM cache invalid after a superseded save refresh fails and remove is rejected', async () => {
    signIn('llm-cache-refresh-failure');
    const key = llmKeys.credentials('llm-cache-refresh-failure');
    queryClient.setQueryData(key, {
      configuredProviders: [],
      revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
    });
    const observer = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: async () => {
        throw new Error('synthetic read failure');
      },
      staleTime: Infinity,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    let finishSave!: (_value: { provider: 'google'; configured: true }) => void;
    let failRemove!: (_error: Error) => void;
    vi.mocked(llmClient.saveCredential).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSave = resolve;
        }),
    );
    vi.mocked(llmClient.removeCredential).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failRemove = reject;
        }),
    );
    wrapper = mountCard();
    wrapper.vm.draftKey = 'synthetic-draft';
    const save = wrapper.vm.saveKey();
    await flushPromises();
    const remove = wrapper.vm.removeKey();
    await flushPromises();
    finishSave({ provider: 'google', configured: true });
    await save;
    failRemove(new CredentialMutationRejected(409));
    await remove;
    wrapper.unmount();
    wrapper = mountCard();
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    expect(observer.getCurrentResult().isError).toBe(true);
    wrapper.vm.draftKey = 'new-draft';
    await wrapper.vm.saveKey();
    expect(llmClient.saveCredential).toHaveBeenCalledTimes(1);
    expect(wrapper.vm.draftKey).toBe('new-draft');
    unsubscribe();
  });

  it.each([
    ['success', 'success'],
    ['conflict', 'success'],
    ['unknown', 'success'],
    ['success', 'failure'],
    ['conflict', 'failure'],
    ['unknown', 'failure'],
  ] as const)(
    'reverse-order LLM %s save does not cancel confirmed removal read (%s)',
    async (saveResult, readResult) => {
      const userId = `llm-reverse-${saveResult}-${readResult}`;
      signIn(userId);
      const key = llmKeys.credentials(userId);
      const before = {
        configuredProviders: ['google'],
        revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
      };
      const removed = {
        configuredProviders: [],
        revocationGenerations: { google: 1, openai: null, anthropic: null, openrouter: null },
      };
      queryClient.setQueryData(key, before);
      let resolveRead!: (_value: typeof removed) => void;
      let rejectRead!: (_error: Error) => void;
      let readSignal!: AbortSignal;
      const fetchStatus = vi.fn(({ signal }: { signal: AbortSignal }) => {
        readSignal ??= signal;
        return new Promise<typeof removed>((resolve, reject) => {
          resolveRead = resolve;
          rejectRead = reject;
        });
      });
      const observer = new QueryObserver(queryClient, {
        queryKey: key,
        queryFn: fetchStatus,
        staleTime: Infinity,
        retry: false,
      });
      let finishSave!: (_value: { provider: 'google'; configured: true }) => void;
      let failSave!: (_error: Error) => void;
      vi.mocked(llmClient.saveCredential).mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finishSave = resolve;
            failSave = reject;
          }),
      );
      wrapper = mountCard('google', 'saved');
      const updateCard = () => {
        const result = observer.getCurrentResult();
        void wrapper?.setProps({
          credentialState: result.isError
            ? 'unknown'
            : result.data?.configuredProviders.includes('google')
              ? 'saved'
              : 'missing',
          credentialGeneration: result.data?.revocationGenerations.google,
          credentialMetadataReady: result.isSuccess && !result.isStale && !result.isFetching,
        });
      };
      const unsubscribe = observer.subscribe(updateCard);
      wrapper.vm.draftKey = 'synthetic-key';
      const save = wrapper.vm.saveKey();
      await flushPromises();
      const remove = wrapper.vm.removeKey();
      await flushPromises();
      expect(fetchStatus).toHaveBeenCalledTimes(1);
      if (saveResult === 'success') finishSave({ provider: 'google', configured: true });
      else
        failSave(
          saveResult === 'conflict'
            ? new CredentialMutationRejected(409)
            : new CredentialMutationOutcomeUnknown(),
        );
      await flushPromises();
      expect(readSignal.aborted).toBe(false);
      expect(fetchStatus).toHaveBeenCalledTimes(1);
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
      if (readResult === 'success') resolveRead(removed);
      else rejectRead(new Error('synthetic read failure'));
      await Promise.all([save, remove]);
      await flushPromises();
      expect(queryClient.getQueryData(key)).toEqual(readResult === 'success' ? removed : before);
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(readResult === 'failure');
      expect(observer.getCurrentResult().isError).toBe(readResult === 'failure');
      expect(wrapper.vm.draftKey).toBe('synthetic-key');
      expect(wrapper.text()).toContain(
        readResult === 'success' ? 'No key saved' : 'Key status unknown',
      );
      wrapper.unmount();
      wrapper = mountCard();
      updateCard();
      await flushPromises();
      expect(wrapper.text()).toContain(
        readResult === 'success' ? 'No key saved' : 'Key status unknown',
      );
      if (readResult === 'failure') {
        fetchStatus.mockRejectedValue(new Error('synthetic read failure'));
        wrapper.vm.draftKey = 'new-draft';
        await wrapper.vm.saveKey();
        expect(llmClient.saveCredential).toHaveBeenCalledTimes(1);
      }
      unsubscribe();
    },
  );

  it('confirmed LLM removal supersedes an in-flight save refresh', async () => {
    signIn('llm-cache-confirmed-removal');
    const key = llmKeys.credentials('llm-cache-confirmed-removal');
    const before = {
      configuredProviders: [],
      revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
    };
    const saved = {
      configuredProviders: ['google'],
      revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
    };
    const removed = {
      configuredProviders: [],
      revocationGenerations: { google: 1, openai: null, anthropic: null, openrouter: null },
    };
    queryClient.setQueryData(key, before);
    let deliverOld!: (_value: typeof saved) => void;
    const fetchStatus = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            deliverOld = resolve;
          }),
      )
      .mockResolvedValue(removed);
    const observer = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: fetchStatus,
      staleTime: Infinity,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    let finishSave!: (_value: { provider: 'google'; configured: true }) => void;
    let finishRemove!: (_value: { provider: 'google'; configured: false }) => void;
    vi.mocked(llmClient.saveCredential).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSave = resolve;
        }),
    );
    vi.mocked(llmClient.removeCredential).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRemove = resolve;
        }),
    );
    wrapper = mountCard();
    wrapper.vm.draftKey = 'synthetic-draft';
    const save = wrapper.vm.saveKey();
    await flushPromises();
    const remove = wrapper.vm.removeKey();
    await flushPromises();
    finishSave({ provider: 'google', configured: true });
    await flushPromises();
    expect(fetchStatus).toHaveBeenCalledTimes(1);
    finishRemove({ provider: 'google', configured: false });
    await remove;
    await save;
    expect(queryClient.getQueryData(key)).toEqual(removed);
    deliverOld(saved);
    await flushPromises();
    expect(queryClient.getQueryData(key)).toEqual(removed);
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    expect(wrapper.vm.draftKey).toBe('synthetic-draft');
    unsubscribe();
  });

  it.each(['committed', 'conflict'] as const)(
    'refreshes LLM cache after %s pending save outlives a rejected removal and remount',
    async (outcome) => {
      const userId = `llm-pending-after-remove-${outcome}`;
      signIn(userId);
      const key = llmKeys.credentials(userId);
      const before = {
        configuredProviders: [],
        revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
      };
      const after =
        outcome === 'committed'
          ? {
              configuredProviders: ['google'],
              revocationGenerations: {
                google: null,
                openai: null,
                anthropic: null,
                openrouter: null,
              },
            }
          : {
              configuredProviders: [],
              revocationGenerations: { google: 4, openai: null, anthropic: null, openrouter: null },
            };
      queryClient.setQueryData(key, before);
      const observer = new QueryObserver(queryClient, {
        queryKey: key,
        queryFn: async () => after,
        staleTime: Infinity,
        retry: false,
      });
      const unsubscribe = observer.subscribe(() => {});
      let finishSave!: (_value: { provider: 'google'; configured: true }) => void;
      let failSave!: (_error: Error) => void;
      vi.mocked(llmClient.saveCredential).mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finishSave = resolve;
            failSave = reject;
          }),
      );
      vi.mocked(llmClient.removeCredential).mockRejectedValueOnce(
        new CredentialMutationRejected(409),
      );
      wrapper = mountCard();
      wrapper.vm.draftKey = 'synthetic-draft';
      const save = wrapper.vm.saveKey();
      await flushPromises();
      await wrapper.vm.removeKey();
      wrapper.unmount();
      wrapper = mountCard();
      expect(wrapper.vm.savingKey).toBe(true);
      if (outcome === 'committed') finishSave({ provider: 'google', configured: true });
      else failSave(new CredentialMutationRejected(409));
      await save;
      expect(queryClient.getQueryData(key)).toEqual(after);
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
      const observed = observer.getCurrentResult().data;
      await wrapper.setProps({
        credentialState: observed?.configuredProviders.includes('google') ? 'saved' : 'missing',
        credentialGeneration: observed?.revocationGenerations.google,
      });
      expect(wrapper.text()).toContain(outcome === 'committed' ? 'Key saved' : 'No key saved');
      expect(wrapper.vm.savingKey).toBe(false);
      unsubscribe();
    },
  );

  it('a pre-delete GET and old save acknowledgement cannot restore stale metadata', async () => {
    let resolveOldGet!: (_value: unknown) => void;
    const oldGet = new Promise((resolve) => {
      resolveOldGet = resolve;
    });
    const fresh = {
      configuredProviders: [],
      revocationGenerations: { google: 1, openai: null, anthropic: null, openrouter: null },
    };
    const fetchStatus = vi.fn().mockReturnValueOnce(oldGet).mockResolvedValue(fresh);
    queryClient.setQueryData(llmKeys.credentials('user-1'), {
      configuredProviders: ['google'],
      revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
    });
    const observer = new QueryObserver(queryClient, {
      queryKey: llmKeys.credentials('user-1'),
      queryFn: fetchStatus,
      staleTime: Infinity,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    let resolveSave!: (_value: { provider: 'google'; configured: true }) => void;
    vi.mocked(llmClient.saveCredential).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );
    wrapper = mountCard('google', 'saved');
    wrapper.vm.draftKey = 'old-draft';
    const oldSave = wrapper.vm.saveKey();
    await flushPromises();
    void observer.refetch();
    await flushPromises();
    await wrapper.vm.removeKey();
    resolveOldGet({
      configuredProviders: ['google'],
      revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
    });
    resolveSave({ provider: 'google', configured: true });
    await oldSave;
    await flushPromises();
    expect(queryClient.getQueryData(llmKeys.credentials('user-1'))).toEqual(fresh);
    expect(wrapper.vm.draftKey).toBe('old-draft');
    unsubscribe();
  });

  it('another provider waiting for authentication cannot cancel a committed refresh', async () => {
    const key = llmKeys.credentials('user-1');
    const before = {
      configuredProviders: ['google'],
      revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
    };
    const after = {
      configuredProviders: [],
      revocationGenerations: { google: 1, openai: null, anthropic: null, openrouter: null },
    };
    queryClient.setQueryData(key, before);
    let deliver!: (_value: typeof after) => void;
    const observer = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: () =>
        new Promise<typeof after>((resolve) => {
          deliver = resolve;
        }),
      staleTime: Infinity,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    let finishOpenai!: (_value: { provider: 'openai'; configured: false }) => void;
    vi.mocked(llmClient.removeCredential).mockImplementation((provider) =>
      provider === 'google'
        ? Promise.resolve({ provider: 'google', configured: false })
        : new Promise((resolve) => {
            finishOpenai = resolve;
          }),
    );
    wrapper = mountCard('google', 'saved');
    const openai = mountCard('openai', 'saved');
    const googleRemoval = wrapper.vm.removeKey();
    await flushPromises();
    expect(deliver).toBeDefined();
    const openaiRemoval = openai.vm.removeKey();
    await flushPromises();
    deliver(after);
    await googleRemoval;
    await flushPromises();
    expect(queryClient.getQueryData(key)).toEqual(after);
    finishOpenai({ provider: 'openai', configured: false });
    // A new read for OpenAI's committed removal can return the current snapshot.
    await flushPromises();
    deliver(after);
    await openaiRemoval;
    openai.unmount();
    unsubscribe();
  });

  it('keeps a canceled post-commit snapshot ineligible until the newer refresh succeeds', async () => {
    const key = llmKeys.credentials('user-refresh-race');
    const before = {
      configuredProviders: ['google'],
      revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
    };
    const after = {
      configuredProviders: [],
      revocationGenerations: { google: 1, openai: null, anthropic: null, openrouter: null },
    };
    queryClient.setQueryData(key, before);
    const releases: Array<(_value: typeof before | typeof after) => void> = [];
    const observer = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: () =>
        new Promise<typeof before | typeof after>((resolve) => {
          releases.push(resolve);
        }),
      staleTime: Infinity,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    const first = refreshCredentialMetadata(queryClient, key);
    await flushPromises();
    expect(releases).toHaveLength(1);
    const second = refreshCredentialMetadata(queryClient, key);
    await flushPromises();
    expect(releases).toHaveLength(2);
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    expect(observer.getCurrentResult().isStale).toBe(true);
    releases[0](before);
    await flushPromises();
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    releases[1](after);
    await Promise.all([first, second]);
    expect(queryClient.getQueryData(key)).toEqual(after);
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    unsubscribe();
  });

  it('reports a late LLM save acknowledgement as superseded when refresh shows removal', async () => {
    const key = llmKeys.credentials('user-1');
    queryClient.setQueryData(key, {
      configuredProviders: ['google'],
      revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
    });
    const observer = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: async () => ({
        configuredProviders: [],
        revocationGenerations: { google: 1, openai: null, anthropic: null, openrouter: null },
      }),
      staleTime: Infinity,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    wrapper = mountCard('google', 'saved');
    wrapper.vm.draftKey = 'synthetic-key';
    await wrapper.vm.saveKey();
    expect(Notify.create).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Google API key saved' }),
    );
    expect(Notify.create).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('superseded') }),
    );
    unsubscribe();
  });

  it('keeps a newer draft typed while the credential save is in flight', async () => {
    let resolveSave!: (_value: { provider: 'google'; configured: true }) => void;
    vi.mocked(llmClient.saveCredential).mockImplementation(
      () => new Promise((resolve) => (resolveSave = resolve)),
    );
    wrapper = mountCard();
    wrapper.vm.draftKey = 'submitted-key';
    const pending = wrapper.vm.saveKey();
    await flushPromises();
    wrapper.vm.draftKey = 'newer-key';
    resolveSave({ provider: 'google', configured: true });
    await pending;
    await flushPromises();

    expect(wrapper.vm.draftKey).toBe('newer-key');
  });

  it('ignores a late save completion after sign-out', async () => {
    let resolveSave!: (_value: { provider: 'google'; configured: true }) => void;
    vi.mocked(llmClient.saveCredential).mockImplementation(
      () => new Promise((resolve) => (resolveSave = resolve)),
    );
    wrapper = mountCard();
    wrapper.vm.draftKey = 'submitted-key';
    const pending = wrapper.vm.saveKey();
    await flushPromises();
    authStore.clearAuth();
    resolveSave({ provider: 'google', configured: true });
    await pending;
    await flushPromises();

    expect(Notify.create).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'positive' }));
  });

  it.each(['save', 'remove'] as const)(
    'does not dispatch LLM %s after A→B→A during authentication',
    async (operation) => {
      const userId = `llm-aba-${operation}`;
      signIn(userId);
      const actual = await vi.importActual<typeof import('@/services/llm')>('@/services/llm');
      let resolveAuth!: (_value: Awaited<ReturnType<typeof fetchAuthSession>>) => void;
      vi.mocked(fetchAuthSession).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAuth = resolve;
          }),
      );
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      wrapper = mountCard('google', 'saved');
      if (operation === 'save') {
        vi.mocked(llmClient.saveCredential).mockImplementationOnce(actual.llmClient.saveCredential);
        wrapper.vm.draftKey = 'synthetic-key';
      } else {
        vi.mocked(llmClient.removeCredential).mockImplementationOnce(
          actual.llmClient.removeCredential,
        );
      }
      const pending = operation === 'save' ? wrapper.vm.saveKey() : wrapper.vm.removeKey();
      await flushPromises();
      expect(fetchAuthSession).toHaveBeenCalledTimes(1);
      signIn('other-user');
      signIn(userId);
      resolveAuth({
        tokens: { idToken: { toString: () => 'synthetic-token', payload: { sub: userId } } },
      } as never);
      await pending;
      expect(fetchMock).not.toHaveBeenCalled();
      expect(Notify.create).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'positive' }));
    },
  );

  it('removes a credential for the captured user and invalidates only that user query', async () => {
    wrapper = mountCard('google', 'saved');
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    await wrapper.vm.removeKey();
    await flushPromises();

    expect(llmClient.removeCredential).toHaveBeenCalledWith(
      'google',
      'user-1',
      expect.any(Function),
    );
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: llmKeys.credentials('user-1'),
      exact: true,
    });
  });

  it('saves thinking separately without any credential field', async () => {
    const llmStore = useLLMSettingsStore();
    const spy = vi.spyOn(authStore, 'updatePreferences').mockResolvedValue(true);
    wrapper = mountCard();
    await wrapper.find('[data-testid="llm-effort-gemini-3.8-flash"]').setValue('high');
    await wrapper.vm.saveThinking();

    expect(spy).toHaveBeenCalled();
    const patch = spy.mock.calls[0]![0];
    const resolved = typeof patch === 'function' ? patch({} as never) : patch;
    expect(resolved.llm?.thinking).toEqual({ 'gemini-3.8-flash': 'high' });
    expect(JSON.stringify(resolved)).not.toContain('apiKey');
    expect(JSON.stringify(resolved)).not.toContain('keys');
    expect(llmStore).toBeDefined();
  });

  it('uses the save-scoped error for failed thinking save feedback', async () => {
    vi.spyOn(authStore, 'updatePreferences').mockImplementation(
      async (_patch, options?: { captureError?: (_message: string | null) => void }) => {
        options?.captureError?.('captured thinking conflict');
        authStore.error = null;
        return false;
      },
    );
    wrapper = mountCard();
    await wrapper.find('[data-testid="llm-effort-gemini-3.8-flash"]').setValue('high');
    await wrapper.vm.saveThinking();

    expect(Notify.create).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'negative', message: 'captured thinking conflict' }),
    );
  });

  it('disables credential actions when signed out', () => {
    authStore.clearAuth();
    wrapper = mountCard();
    expect(
      wrapper.find('[data-testid="llm-save-key-google"]').attributes('disabled'),
    ).toBeDefined();
  });
  it('syncs pristine thinking fields after refresh and submits only the edited field', async () => {
    authStore.user!.preferences = {
      llm: {
        thinking: { 'gemini-3.8-flash': 'low' },
        defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
      },
    } as never;
    const spy = vi.spyOn(authStore, 'updatePreferences').mockResolvedValue(true);
    wrapper = mountCard();
    await flushPromises();

    // A same-session profile refresh introduces another model's override.
    authStore.user!.preferences = {
      llm: {
        thinking: { 'gemini-3.8-flash': 'low', 'gemini-4-argon': 'medium' },
        defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
      },
    } as never;
    await flushPromises();
    expect(useLLMSettingsStore().llm.thinking).toEqual({
      'gemini-3.8-flash': 'low',
      'gemini-4-argon': 'medium',
    });
    expect(
      (wrapper.find('[data-testid="llm-effort-gemini-4-argon"]').element as HTMLSelectElement)
        .value,
    ).toBe('medium');

    await wrapper.find('[data-testid="llm-effort-gemini-3.8-flash"]').setValue('high');
    await wrapper.vm.saveThinking();

    const patch = spy.mock.calls[0]![0];
    const resolved =
      typeof patch === 'function' ? patch(authStore.user!.preferences as never) : patch;
    expect(resolved.llm?.thinking).toEqual({
      'gemini-3.8-flash': 'high',
      'gemini-4-argon': 'medium',
    });
  });

  it('allows removal to supersede a pending save without clearing its draft', async () => {
    let resolveSave!: (_value: { provider: 'google'; configured: true }) => void;
    vi.mocked(llmClient.saveCredential).mockImplementation(
      () => new Promise((resolve) => (resolveSave = resolve)),
    );
    wrapper = mountCard('google', 'saved');
    wrapper.vm.draftKey = 'replacement-key';
    const saving = wrapper.vm.saveKey();
    await flushPromises();

    await wrapper.vm.removeKey();
    expect(llmClient.removeCredential).toHaveBeenCalledTimes(1);

    resolveSave({ provider: 'google', configured: true });
    await saving;
    expect(wrapper.vm.draftKey).toBe('replacement-key');
  });

  it('an old save completion cannot clear a newer draft or release a newer save', async () => {
    const completions: Array<(_value: { provider: 'google'; configured: true }) => void> = [];
    vi.mocked(llmClient.saveCredential).mockImplementation(
      () =>
        new Promise((resolve) => {
          completions.push(resolve);
        }),
    );
    wrapper = mountCard('google', 'saved');
    wrapper.vm.draftKey = 'first-key';
    const oldSave = wrapper.vm.saveKey();
    await flushPromises();
    await wrapper.vm.removeKey();
    wrapper.vm.draftKey = 'new-key';
    const newSave = wrapper.vm.saveKey();
    await flushPromises();
    expect(completions).toHaveLength(2);
    completions[0]!({ provider: 'google', configured: true });
    await oldSave;
    expect(wrapper.vm.draftKey).toBe('new-key');
    expect(wrapper.vm.savingKey).toBe(true);
    completions[1]!({ provider: 'google', configured: true });
    await newSave;
  });

  it('allows revocation after a proven pre-write 503', async () => {
    signIn('llm-no-write-user');
    vi.mocked(llmClient.saveCredential).mockRejectedValueOnce(new CredentialMutationRejected(503));
    wrapper = mountCard('google', 'saved');
    wrapper.vm.draftKey = 'synthetic-key';
    await wrapper.vm.saveKey();
    await wrapper.vm.removeKey();
    expect(llmClient.removeCredential).toHaveBeenCalledWith(
      'google',
      'llm-no-write-user',
      expect.any(Function),
    );
    expect(Notify.create).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'negative',
        message: expect.stringContaining('no changes'),
      }),
    );
  });

  it.each(['save', 'remove'])(
    'keeps a matching 202 LLM %s fenced after remount',
    async (operation) => {
      const userId = `llm-accepted-${operation}-user`;
      signIn(userId);
      vi.mocked(fetchAuthSession).mockResolvedValue({
        tokens: { idToken: { toString: () => 'synthetic-token', payload: { sub: userId } } },
      } as never);
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ provider: 'google', configured: operation === 'save' }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const actual = await vi.importActual<typeof import('@/services/llm')>('@/services/llm');
      wrapper = mountCard('google', 'saved');
      if (operation === 'save') {
        vi.mocked(llmClient.saveCredential).mockImplementationOnce(actual.llmClient.saveCredential);
        wrapper.vm.draftKey = 'synthetic-key';
        await wrapper.vm.saveKey();
      } else {
        vi.mocked(llmClient.removeCredential).mockImplementationOnce(
          actual.llmClient.removeCredential,
        );
        await wrapper.vm.removeKey();
      }
      wrapper.unmount();
      wrapper = mountCard('google', 'saved');
      await flushPromises();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(wrapper.text()).toContain('may still complete');
      if (operation === 'save') {
        await wrapper.vm.removeKey();
        expect(llmClient.removeCredential).toHaveBeenCalledTimes(1);
      } else {
        wrapper.vm.draftKey = 'synthetic-key';
        await wrapper.vm.saveKey();
        expect(llmClient.saveCredential).not.toHaveBeenCalled();
        expect(wrapper.text()).toContain('uncertain removal may still erase a later save');
        await wrapper.vm.removeKey();
        expect(llmClient.removeCredential).toHaveBeenCalledTimes(2);
        expect(wrapper.vm.uncertainKey).toBe(false);
        expect(wrapper.text()).toContain('uncertain removal may still erase a later save');
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps an unknown timed-out replacement guarded after remount and a late server commit', async () => {
    signIn('llm-timeout-user');
    let serverKey: string | undefined = 'old';
    let serverGeneration = 0;
    const capturedGeneration = serverGeneration;
    let finishServerWrite!: () => void;
    const serverWrite = new Promise<void>((resolve) => (finishServerWrite = resolve)).then(() => {
      if (serverGeneration === capturedGeneration) serverKey = 'replacement';
    });
    vi.mocked(llmClient.removeCredential).mockImplementationOnce(async () => {
      serverGeneration++;
      serverKey = undefined;
      return { provider: 'google', configured: false };
    });
    vi.mocked(llmClient.saveCredential).mockRejectedValueOnce(
      new CredentialMutationOutcomeUnknown(),
    );
    wrapper = mountCard('google', 'saved');
    wrapper.vm.draftKey = 'replacement';
    await wrapper.vm.saveKey();
    wrapper.unmount();
    wrapper = mountCard('google', 'saved');
    await flushPromises();
    expect(wrapper.text()).toContain('may still complete');
    expect(serverKey).toBe('old');
    await wrapper.vm.removeKey();
    expect(llmClient.removeCredential).toHaveBeenCalledTimes(1);
    finishServerWrite();
    await serverWrite;
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    vi.useRealTimers();
    expect(serverKey).toBeUndefined();
  });

  it('allows removal across a remount while the replacement save is still in flight', async () => {
    let resolveSave!: (_value: { provider: 'google'; configured: true }) => void;
    vi.mocked(llmClient.saveCredential).mockImplementation(
      () => new Promise((resolve) => (resolveSave = resolve)),
    );
    wrapper = mountCard('google', 'saved');
    wrapper.vm.draftKey = 'replacement-key';
    const saving = wrapper.vm.saveKey();
    await flushPromises();

    wrapper.unmount();
    wrapper = mountCard('google', 'saved');
    await flushPromises();
    expect(wrapper.vm.savingKey).toBe(true);

    await wrapper.vm.removeKey();
    expect(llmClient.removeCredential).toHaveBeenCalledTimes(1);

    resolveSave({ provider: 'google', configured: true });
    await saving;
    await flushPromises();
    expect(wrapper.vm.savingKey).toBe(false);

    expect(llmClient.removeCredential).toHaveBeenCalledTimes(1);
  });

  it('keeps a replacement save blocked across a remount while a remove is still in flight', async () => {
    let resolveRemove!: (_value: { provider: 'google'; configured: false }) => void;
    vi.mocked(llmClient.removeCredential).mockImplementation(
      () => new Promise((resolve) => (resolveRemove = resolve)),
    );
    wrapper = mountCard('google', 'saved');
    const removing = wrapper.vm.removeKey();
    await flushPromises();

    wrapper.unmount();
    wrapper = mountCard('google', 'saved');
    await flushPromises();
    expect(wrapper.vm.removingKey).toBe(true);

    wrapper.vm.draftKey = 'replacement-key';
    await wrapper.vm.saveKey();
    expect(llmClient.saveCredential).not.toHaveBeenCalled();

    resolveRemove({ provider: 'google', configured: false });
    await removing;
    await flushPromises();
    expect(wrapper.vm.removingKey).toBe(false);

    await wrapper.vm.saveKey();
    expect(llmClient.saveCredential).toHaveBeenCalledTimes(1);
  });
});
