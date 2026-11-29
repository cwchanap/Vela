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
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: llmKeys.credentials('user-1') });
    expect(wrapper.vm.draftKey).toBe('');
    expect(Notify.create).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'positive', message: 'Google API key saved' }),
    );
  });

  it('cancels a pre-save metadata GET before refetching a first save', async () => {
    let resolveOld!: (_value: { configuredProviders: LlmProvider[] }) => void;
    const old = new Promise<{ configuredProviders: LlmProvider[] }>(
      (resolve) => (resolveOld = resolve),
    );
    const fetchStatus = vi
      .fn()
      .mockReturnValueOnce(old)
      .mockResolvedValue({ configuredProviders: ['google'] });
    const observer = new QueryObserver(queryClient, {
      queryKey: llmKeys.credentials('user-1'),
      queryFn: fetchStatus,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    wrapper = mountCard();
    wrapper.vm.draftKey = 'replacement';
    const save = wrapper.vm.saveKey();
    await flushPromises();
    resolveOld({ configuredProviders: [] });
    await save;
    await flushPromises();
    expect(fetchStatus).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryData(llmKeys.credentials('user-1'))).toEqual({
      configuredProviders: ['google'],
    });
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
      expectedGeneration: 7,
    });
  });

  it.each(['save', 'remove'])(
    'does not dispatch an LLM %s for a provider changed after the click',
    async (operation) => {
      let resume!: () => void;
      vi.spyOn(queryClient, 'cancelQueries').mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resume = resolve;
          }),
      );
      wrapper = mountCard('google', 'saved');
      wrapper.vm.draftKey = 'synthetic-key';
      const pending = operation === 'save' ? wrapper.vm.saveKey() : wrapper.vm.removeKey();
      await wrapper.setProps({ provider: 'openai', credentialGeneration: 8 });
      resume();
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
    expect(invalidate).toHaveBeenCalledWith({ queryKey: llmKeys.credentials('user-1') });
  });

  it('a pre-delete GET and old save acknowledgement cannot restore stale metadata', async () => {
    let resolveOldGet!: (_value: unknown) => void;
    const oldGet = new Promise((resolve) => {
      resolveOldGet = resolve;
    });
    const fresh = { configuredProviders: [], revocationGenerations: { google: 1 } };
    const fetchStatus = vi.fn().mockReturnValueOnce(oldGet).mockResolvedValue(fresh);
    const observer = new QueryObserver(queryClient, {
      queryKey: llmKeys.credentials('user-1'),
      queryFn: fetchStatus,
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
    await wrapper.vm.removeKey();
    resolveOldGet({ configuredProviders: ['google'], revocationGenerations: { google: null } });
    resolveSave({ provider: 'google', configured: true });
    await oldSave;
    await flushPromises();
    expect(queryClient.getQueryData(llmKeys.credentials('user-1'))).toEqual(fresh);
    expect(wrapper.vm.draftKey).toBe('old-draft');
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
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: llmKeys.credentials('user-1') });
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
