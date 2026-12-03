import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, VueWrapper, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { Quasar, Notify } from 'quasar';
import { createRouter, createMemoryHistory } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import SettingsPage from './SettingsPage.vue';
import ThemeSection from './components/ThemeSection.vue';
import LlmProvidersSection from './components/LlmProvidersSection.vue';
import TtsSection from './components/TtsSection.vue';
import LlmProviderCard from './components/LlmProviderCard.vue';
import { LLM_PROVIDERS } from '@vela/common';
import { useAuthStore } from '@/stores/auth';
import { llmClient } from '@/services/llm';
import { saveTTSSettings } from '@/services/ttsService';

vi.mock('@/services/llm', () => ({
  llmClient: {
    saveCredential: vi.fn(),
    removeCredential: vi.fn(),
  },
}));

vi.mock('@/services/ttsService', () => ({
  saveTTSSettings: vi.fn(),
  deleteTTSSettingsKey: vi.fn(),
  clearAudioUrlCache: vi.fn(),
}));

// Mock TTS queries composable
vi.mock('../../composables/queries/useTTSQueries', async () => {
  const { ref } = await import('vue');
  return {
    useTTSSettingsQuery: vi.fn(() => ({
      data: ref({
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: false,
        revocationGeneration: null,
      }),
      isPending: ref(false),
      isError: ref(false),
      isSuccess: ref(true),
    })),
  };
});

vi.mock('../../composables/queries/useConfiguredLlmProviders', () => ({
  useConfiguredLlmProviders: vi.fn(() => ({
    credentialStatusQuery: {
      data: {
        value: {
          configuredProviders: [],
          revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
        },
      },
      isError: { value: false },
      isPending: { value: false },
      isSuccess: { value: true },
      refetch: vi.fn(),
    },
    configuredProviders: { value: [] },
    isPending: { value: false },
    isError: { value: false },
    isReady: { value: true },
    refetch: vi.fn(),
  })),
}));

const createTestRouter = () =>
  createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });

describe('SettingsPage', () => {
  let wrapper: VueWrapper;
  let router: ReturnType<typeof createTestRouter>;

  const mountComponent = () =>
    mount(SettingsPage, {
      global: {
        plugins: [Quasar, router, [VueQueryPlugin, { queryClient: new QueryClient() }]],
        stubs: {
          'q-page': { template: '<div data-testid="settings-page"><slot /></div>' },
          'q-card': { template: '<div><slot /></div>' },
          'q-card-section': { template: '<div><slot /></div>' },
          'q-card-actions': { template: '<div><slot /></div>' },
          'q-separator': true,
          'q-expansion-item': {
            template: '<div><div>{{ label }}</div><slot /></div>',
            props: ['modelValue', 'label'],
            emits: ['update:modelValue'],
          },
          'q-toggle': {
            template:
              '<input type="checkbox" @change="$emit(\'update:modelValue\', !modelValue)" />',
            props: ['modelValue'],
            emits: ['update:modelValue'],
          },
          'q-select': {
            template: '<div />',
            props: ['modelValue', 'options'],
            emits: ['update:modelValue'],
          },
          'q-input': {
            template: '<div />',
            props: ['modelValue'],
            emits: ['update:modelValue'],
          },
          'q-btn': {
            template: '<button @click="$emit(\'click\')"><slot /></button>',
            emits: ['click'],
          },
          'q-badge': { template: '<span><slot /></span>' },
          'q-icon': true,
        },
      },
    });

  beforeEach(async () => {
    setActivePinia(createPinia());
    router = createTestRouter();
    await router.push('/');
    vi.clearAllMocks();
    Notify.create = vi.fn() as any;
    vi.mocked(llmClient.saveCredential).mockResolvedValue({
      provider: 'google',
      configured: true,
    });
    vi.mocked(saveTTSSettings).mockResolvedValue({ success: true } as never);
    wrapper = mountComponent();
  });

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  describe('Rendering', () => {
    it('renders without errors', () => {
      expect(wrapper.exists()).toBe(true);
    });

    it('shows App Settings header', () => {
      expect(wrapper.text()).toContain('App Settings');
    });
  });

  describe('section composition', () => {
    it('renders the Theme section', () => {
      expect(wrapper.findComponent(ThemeSection).exists()).toBe(true);
      expect(wrapper.text()).toContain('Theme');
    });

    it('renders the LLM providers section with one card per provider', () => {
      expect(wrapper.findComponent(LlmProvidersSection).exists()).toBe(true);
      const cards = wrapper.findAllComponents(LlmProviderCard);
      expect(cards.map((c) => c.props('provider'))).toEqual([...LLM_PROVIDERS]);
    });

    it('renders the Text-to-Speech section', () => {
      expect(wrapper.findComponent(TtsSection).exists()).toBe(true);
      expect(wrapper.text()).toContain('Text-to-Speech');
    });

    const signInAs = (authStore: ReturnType<typeof useAuthStore>, id: string) => {
      authStore.user = {
        id,
        email: `${id}@example.com`,
        avatar_url: null,
        preferences: {},
        preferences_read_contract: 'complete-llm-v1',
      } as never;
      authStore.setSession({ user: { id, email: `${id}@example.com` }, provider: 'cognito' });
    };

    const googleCard = () =>
      wrapper
        .findAllComponents(LlmProviderCard)
        .find((card) => card.props('provider') === 'google');

    it('does not remount credential sections when the profile hydrates for the session user', async () => {
      const authStore = useAuthStore();
      authStore.user = null;
      authStore.setSession({
        user: { id: 'user-a', email: 'user-a@example.com' },
        provider: 'cognito',
      });
      await flushPromises();

      const beforeTts = wrapper.findComponent(TtsSection);
      beforeTts.vm.ttsApiKeyInput = 'draft-key-being-typed';
      const beforeCard = googleCard();
      beforeCard!.vm.draftKey = 'draft-llm-key-being-typed';

      authStore.user = {
        id: 'user-a',
        email: 'user-a@example.com',
        avatar_url: null,
        preferences: {},
      } as never;
      await flushPromises();

      expect(wrapper.findComponent(TtsSection).vm.ttsApiKeyInput).toBe('draft-key-being-typed');
      expect(googleCard()!.vm.draftKey).toBe('draft-llm-key-being-typed');
    });

    it('keeps a pending LLM credential save out of the remounted session forms and notifications', async () => {
      const authStore = useAuthStore();
      signInAs(authStore, 'user-a');
      await flushPromises();

      let resolveOldSave!: (_value: { provider: 'google'; configured: true }) => void;
      let resolveNewSave!: (_value: { provider: 'google'; configured: true }) => void;
      vi.mocked(llmClient.saveCredential).mockImplementationOnce(
        () => new Promise((resolve) => (resolveOldSave = resolve)),
      );
      vi.mocked(llmClient.saveCredential).mockImplementationOnce(
        () => new Promise((resolve) => (resolveNewSave = resolve)),
      );

      const beforeCard = googleCard();
      expect(beforeCard).toBeDefined();
      beforeCard!.vm.draftKey = 'user-a-key';
      const pendingSave = beforeCard!.vm.saveKey();
      await flushPromises();
      expect(llmClient.saveCredential).toHaveBeenCalledWith(
        'google',
        'user-a-key',
        null,
        'user-a',
        expect.any(Function),
      );
      expect(beforeCard!.vm.savingKey).toBe(true);

      // Switch accounts while the replacement PUT is still in flight.
      signInAs(authStore, 'user-b');
      await flushPromises();

      const afterCard = googleCard();
      expect(afterCard).toBeDefined();
      expect(afterCard!.vm).not.toBe(beforeCard!.vm);
      expect(afterCard!.vm.savingKey).toBe(false);
      expect(afterCard!.vm.draftKey).toBe('');
      afterCard!.vm.draftKey = 'user-b-draft';
      const newSave = afterCard!.vm.saveKey();
      await flushPromises();
      expect(llmClient.saveCredential).toHaveBeenCalledWith(
        'google',
        'user-b-draft',
        null,
        'user-b',
        expect.any(Function),
      );
      expect(afterCard!.vm.savingKey).toBe(true);

      resolveOldSave({ provider: 'google', configured: true });
      await pendingSave;
      await flushPromises();

      // The old session's completion neither notifies nor touches the new form.
      expect(Notify.create).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'positive' }));
      expect(afterCard!.vm.draftKey).toBe('user-b-draft');
      expect(afterCard!.vm.savingKey).toBe(true);
      resolveNewSave({ provider: 'google', configured: true });
      await newSave;
    });

    it('keeps a pending TTS credential save out of the remounted session forms and notifications', async () => {
      const authStore = useAuthStore();
      signInAs(authStore, 'user-a');
      await flushPromises();

      let resolveOldSave!: (_value: { success: boolean }) => void;
      let resolveNewSave!: (_value: { success: boolean }) => void;
      vi.mocked(saveTTSSettings).mockImplementationOnce(
        () => new Promise((resolve) => (resolveOldSave = resolve)),
      );
      vi.mocked(saveTTSSettings).mockImplementationOnce(
        () => new Promise((resolve) => (resolveNewSave = resolve)),
      );

      const beforeTts = wrapper.findComponent(TtsSection);
      expect(beforeTts.exists()).toBe(true);
      beforeTts.vm.ttsApiKeyInput = 'user-a-tts-key';
      const pendingSave = beforeTts.vm.saveSettingsHandler();
      await flushPromises();
      expect(saveTTSSettings).toHaveBeenCalledWith(
        'elevenlabs',
        'user-a-tts-key',
        expect.anything(),
        expect.anything(),
        'user-a',
        null,
        expect.any(Function),
      );
      expect(beforeTts.vm.savingTts).toBe(true);

      // Switch accounts while the replacement PUT is still in flight.
      signInAs(authStore, 'user-b');
      await flushPromises();

      const afterTts = wrapper.findComponent(TtsSection);
      expect(afterTts.vm).not.toBe(beforeTts.vm);
      expect(afterTts.vm.savingTts).toBe(false);
      expect(afterTts.vm.ttsApiKeyInput).toBe('');
      afterTts.vm.ttsApiKeyInput = 'user-b-draft';
      const newSave = afterTts.vm.saveSettingsHandler();
      await flushPromises();
      expect(saveTTSSettings).toHaveBeenCalledWith(
        'elevenlabs',
        'user-b-draft',
        expect.anything(),
        expect.anything(),
        'user-b',
        null,
        expect.any(Function),
      );
      expect(afterTts.vm.savingTts).toBe(true);

      resolveOldSave({ success: true });
      await pendingSave;
      await flushPromises();

      // The old session's completion neither notifies nor touches the new form.
      expect(Notify.create).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'positive' }));
      expect(afterTts.vm.ttsApiKeyInput).toBe('user-b-draft');
      expect(afterTts.vm.savingTts).toBe(true);
      resolveNewSave({ success: true });
      await newSave;
    });
  });
});
