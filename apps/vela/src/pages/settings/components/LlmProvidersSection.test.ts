import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, VueWrapper, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { Quasar, Notify } from 'quasar';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { computed, ref } from 'vue';
import LlmProvidersSection from './LlmProvidersSection.vue';
import { useAuthStore } from '@/stores/auth';
import { LLM_PROVIDERS, type LlmProvider } from '@vela/common';
import { llmClient } from '@/services/llm';
import LlmProviderCard from './LlmProviderCard.vue';

const configured = ref<LlmProvider[]>(['google']);
const pending = ref(false);
const error = ref(false);
const hasData = ref(true);
const refetch = vi.fn();

vi.mock('@/composables/queries/useConfiguredLlmProviders', () => ({
  useConfiguredLlmProviders: () => ({
    credentialStatusQuery: {
      data: computed(() => ({
        configuredProviders: configured.value,
        revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
      })),
      isError: error,
      isPending: pending,
      isSuccess: computed(() => hasData.value && !pending.value && !error.value),
      refetch,
    },
    configuredProviders: computed(() => configured.value),
    isPending: pending,
    isError: error,
    isReady: computed(() => hasData.value && !pending.value && !error.value),
    refetch,
  }),
}));

const stubs = {
  'q-card': { template: '<div><slot /></div>' },
  'q-separator': true,
  'q-expansion-item': {
    template: '<div><div>{{ label }}</div><slot /></div>',
    props: ['modelValue', 'label'],
  },
  'q-select': {
    template:
      '<select :value="modelValue" :disabled="disable" @change="$emit(\'update:modelValue\', $event.target.value)"><option v-for="o in options" :key="o.value" :value="o.value" :disabled="!!o.disabled">{{ o.label }}</option></select>',
    props: ['modelValue', 'options', 'disable'],
    emits: ['update:modelValue'],
  },
  'q-input': {
    template:
      '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
    props: ['modelValue'],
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

describe('LlmProvidersSection', () => {
  let wrapper: VueWrapper | null;
  let authStore: ReturnType<typeof useAuthStore>;
  let queryClient: QueryClient;

  const mountSection = () =>
    mount(LlmProvidersSection, {
      global: { plugins: [Quasar, [VueQueryPlugin, { queryClient }]], stubs },
    });

  const signIn = () => {
    authStore.user = {
      id: 'user-1',
      email: 'user@example.com',
      preferences: {
        llm: {
          thinking: {},
          defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
        },
      },
      preferences_read_contract: 'complete-llm-v1',
    } as never;
    authStore.setSession({
      user: { id: 'user-1', email: 'user@example.com' },
      provider: 'cognito',
    });
  };

  beforeEach(() => {
    setActivePinia(createPinia());
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    authStore = useAuthStore();
    configured.value = ['google'];
    pending.value = false;
    error.value = false;
    hasData.value = true;
    vi.clearAllMocks();
    Notify.create = vi.fn() as never;
    signIn();
    wrapper = null;
  });

  afterEach(() => wrapper?.unmount());

  it('lists models only for configured providers and keeps the saved selection visible', async () => {
    configured.value = ['openai'];
    wrapper = mountSection();
    await flushPromises();
    const values = wrapper
      .find('[data-testid="llm-default-model-select"]')
      .findAll('option')
      .map((o) => (o.element as HTMLOptionElement).value);
    expect(values).toContain('openai::gpt-6.1-sol');
    expect(values).toContain('google::gemini-3.8-flash');
    expect(values.some((v) => v.startsWith('anthropic::'))).toBe(false);
  });

  it('shows checking guidance while status is pending, never a false missing-key warning', async () => {
    pending.value = true;
    hasData.value = false;
    wrapper = mountSection();
    await flushPromises();

    expect(wrapper.text()).toContain('Checking saved API keys');
    expect(wrapper.text()).not.toContain('No API key saved for Google');
    expect(
      wrapper.find('[data-testid="llm-default-model-select"]').attributes('disabled'),
    ).toBeDefined();
  });

  it('shows retry guidance on status error and refetches on demand', async () => {
    error.value = true;
    hasData.value = false;
    wrapper = mountSection();
    await flushPromises();

    expect(wrapper.text()).toContain('API key status could not be checked');
    await wrapper.find('[data-testid="retry-credential-status"]').trigger('click');
    expect(refetch).toHaveBeenCalled();
    expect(wrapper.text()).not.toContain('No API key saved for Google');
  });

  it('shows a missing-key warning only after a confirmed successful status', async () => {
    configured.value = [];
    wrapper = mountSection();
    await flushPromises();
    expect(wrapper.text()).toContain('No API key saved for Google');
  });

  it('passes per-provider credential states to cards', async () => {
    configured.value = ['google'];
    wrapper = mountSection();
    await flushPromises();
    const cards = wrapper.findAllComponents({ name: 'LlmProviderCard' });
    expect(cards).toHaveLength(LLM_PROVIDERS.length);
    expect(cards.find((c) => c.props('provider') === 'google')?.props('credentialState')).toBe(
      'saved',
    );
    expect(cards.find((c) => c.props('provider') === 'openai')?.props('credentialState')).toBe(
      'missing',
    );
  });

  it('keeps credential removal available while incomplete profile preferences remain display-only', async () => {
    authStore.user!.preferences_read_contract = undefined;
    const remove = vi
      .spyOn(llmClient, 'removeCredential')
      .mockResolvedValue({ provider: 'google', configured: false });
    const update = vi.spyOn(authStore, 'updatePreferences');
    wrapper = mountSection();
    await flushPromises();
    expect(wrapper.find('[data-testid="llm-reload-required"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="llm-default-save"]').exists()).toBe(false);
    const card = wrapper
      .findAllComponents(LlmProviderCard)
      .find((c) => c.props('provider') === 'google');
    expect(card).toBeDefined();
    expect(card!.text()).toContain('Key saved');
    expect(card!.find('[data-testid="llm-save-google"]').exists()).toBe(false);
    await card!.vm.removeKey();
    expect(remove).toHaveBeenCalledWith('google', 'user-1', expect.any(Function));
    expect(update).not.toHaveBeenCalled();
  });

  it('saves a fixed default model without credential data', async () => {
    const spy = vi.spyOn(authStore, 'updatePreferences').mockResolvedValue(true);
    wrapper = mountSection();
    await flushPromises();
    await wrapper
      .find('[data-testid="llm-default-model-select"]')
      .setValue('google::gemini-4-argon');
    await wrapper.find('[data-testid="llm-default-save"]').trigger('click');
    await flushPromises();

    expect(spy).toHaveBeenCalled();
    const patch = spy.mock.calls[0]![0];
    const resolved = typeof patch === 'function' ? patch({} as never) : patch;
    expect(resolved.llm?.defaultModel).toEqual({ provider: 'google', model: 'gemini-4-argon' });
    expect(JSON.stringify(resolved)).not.toContain('apiKey');
    expect(JSON.stringify(resolved)).not.toContain('keys');
  });

  it('uses the save-scoped error for failed default save feedback', async () => {
    vi.spyOn(authStore, 'updatePreferences').mockImplementation(
      async (_patch, options?: { captureError?: (_message: string | null) => void }) => {
        options?.captureError?.('captured default conflict');
        authStore.error = null;
        return false;
      },
    );
    wrapper = mountSection();
    await flushPromises();
    await wrapper
      .find('[data-testid="llm-default-model-select"]')
      .setValue('google::gemini-4-argon');
    await wrapper.find('[data-testid="llm-default-save"]').trigger('click');
    await flushPromises();

    expect(Notify.create).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'negative', message: 'captured default conflict' }),
    );
  });

  it('shows and saves a custom OpenRouter model only when OpenRouter is configured', async () => {
    configured.value = ['openrouter'];
    const spy = vi.spyOn(authStore, 'updatePreferences').mockResolvedValue(true);
    wrapper = mountSection();
    await flushPromises();
    await wrapper
      .find('[data-testid="llm-default-model-select"]')
      .setValue('openrouter::__custom__');
    await flushPromises();
    expect(wrapper.find('[data-testid="llm-default-model-input"]').exists()).toBe(true);
    await wrapper.find('[data-testid="llm-default-model-input"]').setValue('acme/custom');
    await wrapper.find('[data-testid="llm-default-save"]').trigger('click');
    await flushPromises();

    const patch = spy.mock.calls[0]![0];
    const resolved = typeof patch === 'function' ? patch({} as never) : patch;
    expect(resolved.llm?.defaultModel).toEqual({ provider: 'openrouter', model: 'acme/custom' });
  });

  it('keeps signed-out guidance mounted', async () => {
    authStore.clearAuth();
    wrapper = mountSection();
    await flushPromises();
    expect(wrapper.text()).toContain('Sign in to save LLM settings');
  });
  it('identifies a retired saved default even when its provider is configured', async () => {
    configured.value = ['google'];
    authStore.user!.preferences = {
      llm: {
        thinking: {},
        defaultModel: { provider: 'google', model: 'retired-model' },
      },
    } as never;
    wrapper = mountSection();
    await flushPromises();

    expect(wrapper.text()).toContain('Retired or unsupported model');
    const labels = wrapper
      .find('[data-testid="llm-default-model-select"]')
      .findAll('option')
      .map((o) => o.text());
    expect(
      labels.some((label) => label.includes('retired-model') && label.includes('retired')),
    ).toBe(true);
  });
});
