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
      props: { provider, credentialState },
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

  it('saves a typed credential for the captured user and clears only an unchanged draft', async () => {
    wrapper = mountCard();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    wrapper.vm.draftKey = 'sk-test-credential';
    await wrapper.vm.saveKey();
    await flushPromises();

    expect(llmClient.saveCredential).toHaveBeenCalledWith('google', 'sk-test-credential', 'user-1');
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

  it('keeps a newer draft typed while the credential save is in flight', async () => {
    let resolveSave!: (_value: { provider: 'google'; configured: true }) => void;
    vi.mocked(llmClient.saveCredential).mockImplementation(
      () => new Promise((resolve) => (resolveSave = resolve)),
    );
    wrapper = mountCard();
    wrapper.vm.draftKey = 'submitted-key';
    const pending = wrapper.vm.saveKey();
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
    authStore.clearAuth();
    resolveSave({ provider: 'google', configured: true });
    await pending;
    await flushPromises();

    expect(Notify.create).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'positive' }));
  });

  it('removes a credential for the captured user and invalidates only that user query', async () => {
    wrapper = mountCard('google', 'saved');
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    await wrapper.vm.removeKey();
    await flushPromises();

    expect(llmClient.removeCredential).toHaveBeenCalledWith('google', 'user-1');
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

  it('makes save and remove mutually exclusive at handler entry', async () => {
    let resolveSave!: (_value: { provider: 'google'; configured: true }) => void;
    vi.mocked(llmClient.saveCredential).mockImplementation(
      () => new Promise((resolve) => (resolveSave = resolve)),
    );
    wrapper = mountCard('google', 'saved');
    wrapper.vm.draftKey = 'replacement-key';
    const saving = wrapper.vm.saveKey();
    await flushPromises();

    await wrapper.vm.removeKey();
    expect(llmClient.removeCredential).not.toHaveBeenCalled();

    resolveSave({ provider: 'google', configured: true });
    await saving;
    await wrapper.vm.removeKey();
    expect(llmClient.removeCredential).toHaveBeenCalledTimes(1);
  });

  it('allows revocation after a proven pre-write 503', async () => {
    signIn('llm-no-write-user');
    vi.mocked(llmClient.saveCredential).mockRejectedValueOnce(new CredentialMutationRejected(503));
    wrapper = mountCard('google', 'saved');
    wrapper.vm.draftKey = 'synthetic-key';
    await wrapper.vm.saveKey();
    await wrapper.vm.removeKey();
    expect(llmClient.removeCredential).toHaveBeenCalledWith('google', 'llm-no-write-user');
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
      expect(wrapper.text()).toContain('outcome is unknown');
      if (operation === 'save') {
        await wrapper.vm.removeKey();
        expect(llmClient.removeCredential).not.toHaveBeenCalled();
      } else {
        wrapper.vm.draftKey = 'synthetic-key';
        await wrapper.vm.saveKey();
        expect(llmClient.saveCredential).not.toHaveBeenCalled();
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(Notify.create).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'positive' }));
    },
  );

  it('keeps an unknown timed-out replacement guarded after remount and a late server commit', async () => {
    signIn('llm-timeout-user');
    let serverKey = 'old';
    let finishServerWrite!: () => void;
    const serverWrite = new Promise<void>((resolve) => (finishServerWrite = resolve)).then(() => {
      serverKey = 'replacement';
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
    expect(wrapper.text()).toContain('outcome is unknown');
    expect(serverKey).toBe('old');
    await wrapper.vm.removeKey();
    expect(llmClient.removeCredential).not.toHaveBeenCalled();
    finishServerWrite();
    await serverWrite;
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    vi.useRealTimers();
    await wrapper.vm.removeKey();
    expect(llmClient.removeCredential).not.toHaveBeenCalled();
    expect(serverKey).toBe('replacement');
  });

  it('keeps a remove blocked across a remount while the replacement save is still in flight', async () => {
    let resolveSave!: (_value: { provider: 'google'; configured: true }) => void;
    vi.mocked(llmClient.saveCredential).mockImplementation(
      () => new Promise((resolve) => (resolveSave = resolve)),
    );
    wrapper = mountCard('google', 'saved');
    wrapper.vm.draftKey = 'replacement-key';
    const saving = wrapper.vm.saveKey();
    await flushPromises();

    // Leaving and reopening Settings remounts the card while the replacement
    // PUT is still encrypting; the fresh instance must not release a remove
    // that the pending PUT would then resurrect.
    wrapper.unmount();
    wrapper = mountCard('google', 'saved');
    await flushPromises();
    expect(wrapper.vm.savingKey).toBe(true);

    await wrapper.vm.removeKey();
    expect(llmClient.removeCredential).not.toHaveBeenCalled();

    resolveSave({ provider: 'google', configured: true });
    await saving;
    await flushPromises();
    expect(wrapper.vm.savingKey).toBe(false);

    await wrapper.vm.removeKey();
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
