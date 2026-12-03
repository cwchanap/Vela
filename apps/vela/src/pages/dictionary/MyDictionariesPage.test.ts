import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, VueWrapper, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { Quasar } from 'quasar';
import { createRouter, createMemoryHistory } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { fetchAuthSession } from 'aws-amplify/auth';
import MyDictionariesPage from './MyDictionariesPage.vue';
import * as myDictionariesService from '@/services/myDictionariesService';
import * as ttsService from '@/services/ttsService';
import * as vocabularyService from '@/services/vocabularyService';
import { llmClient } from '@/services/llm';
import type { MyDictionaryEntry } from '@/services/myDictionariesService';
import { useAuthStore } from '@/stores/auth';
import type { Token } from '@vela/common/tokenizer';
import type { LlmCredentialStatus, LlmProvider } from '@vela/common';
import { tokenize } from '@vela/common/tokenizer';

const credentialStatusFixture = (
  configuredProviders: LlmProvider[] = ['google', 'openai', 'anthropic', 'openrouter'],
): LlmCredentialStatus => ({
  configuredProviders,
  revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
});

const SAMPLE_TOKENS: Token[] = [
  {
    surface_form: '日本語',
    reading: 'ニホンゴ',
    dictionary_form: '日本語',
    pos: '名詞',
    pos_detail_1: '一般',
  },
  {
    surface_form: 'を',
    reading: 'ヲ',
    dictionary_form: 'を',
    pos: '助詞',
    pos_detail_1: '格助詞',
  },
  {
    surface_form: '勉強',
    reading: 'ベンキョウ',
    dictionary_form: '勉強',
    pos: '名詞',
    pos_detail_1: 'サ変接続',
  },
  {
    surface_form: 'し',
    reading: 'シ',
    dictionary_form: 'する',
    pos: '動詞',
    pos_detail_1: '自立',
  },
  {
    surface_form: 'て',
    reading: 'テ',
    dictionary_form: 'て',
    pos: '助詞',
    pos_detail_1: '接続助詞',
  },
  {
    surface_form: 'い',
    reading: 'イ',
    dictionary_form: 'いる',
    pos: '動詞',
    pos_detail_1: '非自立',
  },
  {
    surface_form: 'ます',
    reading: 'マス',
    dictionary_form: 'ます',
    pos: '助動詞',
    pos_detail_1: '*',
  },
];

let notifyCreateSpy: ReturnType<typeof vi.fn>;

// Mock aws-amplify (must be before any imports that trigger amplify)
vi.mock('aws-amplify/auth', () => ({
  fetchAuthSession: vi.fn().mockResolvedValue({
    tokens: { idToken: { toString: () => 'mock-token' } },
  }),
}));

// Mock authService to avoid Cognito configuration issues
vi.mock('@/services/authService', () => ({
  authService: {
    initialize: vi.fn().mockResolvedValue(undefined),
    signIn: vi.fn(),
    signOut: vi.fn(),
    getCurrentSession: vi.fn().mockResolvedValue(null),
  },
}));

// Mock services
vi.mock('@/services/myDictionariesService', () => ({
  getMyDictionaries: vi.fn().mockResolvedValue([]),
  deleteDictionaryEntry: vi.fn().mockResolvedValue(undefined),
}));

// The SSE decoding contract is covered by services/llm/index.test.ts; here the
// client is mocked so the page tests assert page behavior per frame/outcome.
vi.mock('@/services/llm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/llm')>();
  return {
    ...actual,
    llmClient: {
      analyzeSentenceStream: vi.fn(),
      credentialStatus: vi.fn().mockResolvedValue({
        configuredProviders: ['google', 'openai', 'anthropic', 'openrouter'],
        revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
      }),
    },
  };
});

vi.mock('@/services/ttsService', () => ({
  generatePronunciation: vi.fn().mockResolvedValue({ audioUrl: 'http://example.com/audio.mp3' }),
  playAudio: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@vela/common/tokenizer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vela/common/tokenizer')>();
  const tokens: import('@vela/common/tokenizer').Token[] = [
    {
      surface_form: '日本語',
      reading: 'ニホンゴ',
      dictionary_form: '日本語',
      pos: '名詞',
      pos_detail_1: '一般',
    },
    {
      surface_form: 'を',
      reading: 'ヲ',
      dictionary_form: 'を',
      pos: '助詞',
      pos_detail_1: '格助詞',
    },
    {
      surface_form: '勉強',
      reading: 'ベンキョウ',
      dictionary_form: '勉強',
      pos: '名詞',
      pos_detail_1: 'サ変接続',
    },
    {
      surface_form: 'し',
      reading: 'シ',
      dictionary_form: 'する',
      pos: '動詞',
      pos_detail_1: '自立',
    },
    {
      surface_form: 'て',
      reading: 'テ',
      dictionary_form: 'て',
      pos: '助詞',
      pos_detail_1: '接続助詞',
    },
    {
      surface_form: 'い',
      reading: 'イ',
      dictionary_form: 'いる',
      pos: '動詞',
      pos_detail_1: '非自立',
    },
    {
      surface_form: 'ます',
      reading: 'マス',
      dictionary_form: 'ます',
      pos: '助動詞',
      pos_detail_1: '*',
    },
  ];
  return {
    ...actual,
    tokenize: vi.fn().mockResolvedValue(tokens),
    configureDicPath: vi.fn(),
  };
});

vi.mock('@/services/vocabularyService', () => ({
  lookupWord: vi.fn().mockResolvedValue(null),
  addFlashcard: vi.fn(),
  clearLookupCache: vi.fn(),
}));

vi.mock('@/config', () => ({
  config: { api: { url: 'http://localhost:9005/api/' } },
}));

vi.mock('quasar', async () => {
  const actual = await vi.importActual<typeof import('quasar')>('quasar');
  return {
    ...actual,
    useQuasar: () => ({
      notify: notifyCreateSpy,
    }),
  };
});

const mockEntry: MyDictionaryEntry = {
  sentence_id: 'sent-1',
  sentence: '日本語を勉強しています',
  context: 'From study session',
  source_url: 'https://www.example.com/article',
  created_at: Date.now() - 1000 * 60 * 60 * 2, // 2 hours ago
};

const createTestRouter = () =>
  createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });

describe('MyDictionariesPage', () => {
  let wrapper: VueWrapper;
  let router: ReturnType<typeof createTestRouter>;
  let authStore: ReturnType<typeof useAuthStore>;
  let originalFetch: typeof global.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;
  let queryClient: QueryClient;

  beforeEach(async () => {
    setActivePinia(createPinia());
    router = createTestRouter();
    await router.push('/');
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 0 },
        mutations: { retry: false },
      },
    });
    originalFetch = global.fetch;
    fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof global.fetch;
    vi.resetAllMocks();
    authStore = useAuthStore();
    authStore.setSession({
      user: { id: 'user-1', email: 'test@example.com' },
      provider: 'cognito',
    });
    authStore.user = {
      id: 'user-1',
      email: 'test@example.com',
      preferences: {},
      preferences_read_contract: 'complete-llm-v1',
    } as never;
    // Re-establish defaults cleared by resetAllMocks
    vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([]);
    vi.mocked(myDictionariesService.deleteDictionaryEntry).mockResolvedValue(undefined);
    vi.mocked(ttsService.generatePronunciation).mockResolvedValue({
      audioUrl: 'http://example.com/audio.mp3',
    });
    vi.mocked(ttsService.playAudio).mockReturnValue({
      audio: {} as HTMLAudioElement,
      finished: Promise.resolve(),
      stop: vi.fn(),
    });
    vi.mocked(fetchAuthSession).mockResolvedValue({
      tokens: { idToken: { toString: () => 'mock-token' } },
    } as Awaited<ReturnType<typeof fetchAuthSession>>);
    vi.mocked(vocabularyService.lookupWord).mockResolvedValue(null);
    vi.mocked(vocabularyService.addFlashcard).mockResolvedValue({
      vocabulary_id: 'vocab-123',
      created: true,
      alreadyInSRS: false,
    });
    vi.mocked(tokenize).mockResolvedValue(SAMPLE_TOKENS);
    vi.mocked(llmClient.credentialStatus).mockResolvedValue(credentialStatusFixture());
    notifyCreateSpy = vi.fn();
  });

  afterEach(() => {
    if (wrapper) wrapper.unmount();
    global.fetch = originalFetch;
  });

  const mountComponent = () =>
    mount(MyDictionariesPage, {
      global: {
        plugins: [Quasar, router, [VueQueryPlugin, { queryClient }]],
        stubs: {
          'q-page': { template: '<div><slot /></div>' },
          'q-card': { template: '<div><slot /></div>' },
          'q-card-section': { template: '<div><slot /></div>' },
          'q-card-actions': { template: '<div><slot /></div>' },
          'q-banner': { template: '<div><slot /><slot name="action" /></div>' },
          'q-btn': {
            template: '<button @click="$emit(\'click\')"><slot /></button>',
            emits: ['click'],
          },
          'q-spinner': true,
          'q-icon': true,
          'q-tooltip': true,
          'q-dialog': { template: '<div v-if="modelValue"><slot /></div>', props: ['modelValue'] },
          'q-menu': { template: '<div v-if="modelValue"><slot /></div>', props: ['modelValue'] },
          'q-space': true,
          'q-separator': true,
          'q-badge': { template: '<span><slot /></span>' },
        },
      },
    });

  describe('Rendering', () => {
    it('renders without errors', () => {
      wrapper = mountComponent();
      expect(wrapper.exists()).toBe(true);
    });

    it('shows My Dictionaries heading', () => {
      wrapper = mountComponent();
      expect(wrapper.text()).toContain('My Dictionaries');
    });

    it('shows empty state when no entries', async () => {
      vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([]);
      wrapper = mountComponent();
      await flushPromises();
      expect(wrapper.text()).toContain('No Dictionary Entries Yet');
    });

    it('shows entries when loaded', async () => {
      vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([mockEntry]);
      wrapper = mountComponent();
      await flushPromises();
      expect(wrapper.text()).toContain('日本語を勉強しています');
    });

    it('shows error state when loading fails', async () => {
      vi.mocked(myDictionariesService.getMyDictionaries).mockRejectedValue(
        new Error('Network error'),
      );
      wrapper = mountComponent();
      await flushPromises();
      expect(wrapper.text()).toContain('Network error');
    });
  });

  describe('formatDate', () => {
    it('formats recent timestamps as "Today at ..."', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2024-01-15T12:00:00Z'));

      wrapper = mountComponent();
      const todayTimestamp = new Date('2024-01-15T10:00:00Z').getTime();
      const result = wrapper.vm.formatDate(todayTimestamp);
      expect(result).toContain('Today at');

      vi.useRealTimers();
    });

    it('formats yesterday timestamps as "Yesterday at ..."', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2024-01-15T12:00:00Z'));

      wrapper = mountComponent();
      const yesterdayTimestamp = new Date('2024-01-14T10:00:00Z').getTime();
      const result = wrapper.vm.formatDate(yesterdayTimestamp);
      expect(result).toContain('Yesterday at');

      vi.useRealTimers();
    });

    it('formats timestamps within 7 days as "X days ago"', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2024-01-15T12:00:00Z'));

      wrapper = mountComponent();
      const threeDaysAgo = new Date('2024-01-12T12:00:00Z').getTime();
      const result = wrapper.vm.formatDate(threeDaysAgo);
      expect(result).toBe('3 days ago');

      vi.useRealTimers();
    });

    it('formats older timestamps as locale date string', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2024-02-15T12:00:00Z'));

      wrapper = mountComponent();
      const oldTimestamp = new Date('2024-01-01T12:00:00Z').getTime();
      const result = wrapper.vm.formatDate(oldTimestamp);
      // Should contain month abbreviation or full date
      expect(result).toContain('Jan');

      vi.useRealTimers();
    });
  });

  describe('formatUrl', () => {
    it('extracts hostname from full URL', () => {
      wrapper = mountComponent();
      expect(wrapper.vm.formatUrl('https://www.example.com/article/123')).toBe('example.com');
    });

    it('removes www. prefix', () => {
      wrapper = mountComponent();
      expect(wrapper.vm.formatUrl('https://www.google.com')).toBe('google.com');
    });

    it('returns original string for invalid URLs', () => {
      wrapper = mountComponent();
      expect(wrapper.vm.formatUrl('not-a-url')).toBe('not-a-url');
    });

    it('handles URLs without www.', () => {
      wrapper = mountComponent();
      expect(wrapper.vm.formatUrl('https://news.bbc.co.uk/article')).toBe('news.bbc.co.uk');
    });
  });

  describe('Delete functionality', () => {
    it('confirmDelete sets entryToDelete and opens dialog', async () => {
      vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([mockEntry]);
      wrapper = mountComponent();
      await flushPromises();

      wrapper.vm.confirmDelete(mockEntry);
      expect(wrapper.vm.entryToDelete).toEqual(mockEntry);
      expect(wrapper.vm.deleteDialog).toBe(true);
    });

    it('handleDelete calls deleteDictionaryEntry with correct id', async () => {
      vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([mockEntry]);
      wrapper = mountComponent();
      await flushPromises();

      wrapper.vm.entryToDelete = mockEntry;
      await wrapper.vm.handleDelete();
      await flushPromises();

      expect(vi.mocked(myDictionariesService.deleteDictionaryEntry)).toHaveBeenCalledWith('sent-1');
    });

    it('removes deleted entry from list', async () => {
      vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([mockEntry]);
      wrapper = mountComponent();
      await flushPromises();

      expect(wrapper.vm.entries).toHaveLength(1);

      wrapper.vm.entryToDelete = mockEntry;
      await wrapper.vm.handleDelete();
      await flushPromises();

      expect(wrapper.vm.entries).toHaveLength(0);
    });

    it('does not call delete when entryToDelete is null', async () => {
      wrapper = mountComponent();
      wrapper.vm.entryToDelete = null;
      await wrapper.vm.handleDelete();

      expect(vi.mocked(myDictionariesService.deleteDictionaryEntry)).not.toHaveBeenCalled();
    });

    it('shows the delete error message when deletion fails', async () => {
      vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([mockEntry]);
      vi.mocked(myDictionariesService.deleteDictionaryEntry).mockRejectedValue(
        new Error('Delete failed'),
      );
      wrapper = mountComponent();
      await flushPromises();

      wrapper.vm.entryToDelete = mockEntry;
      await wrapper.vm.handleDelete();

      expect(notifyCreateSpy).toHaveBeenCalledWith({
        type: 'negative',
        message: 'Delete failed',
        position: 'top',
      });
      expect(wrapper.vm.deleting).toBe(false);
    });
  });

  describe('renderedMarkdown computed', () => {
    it('returns empty string when no text', () => {
      wrapper = mountComponent();
      expect(wrapper.vm.renderedMarkdown).toBe('');
    });

    it('renders markdown from streamingText', () => {
      wrapper = mountComponent();
      wrapper.vm.streamingText = '**bold text**';
      expect(wrapper.vm.renderedMarkdown).toContain('<strong>');
    });

    it('sanitizes HTML in markdown output', () => {
      wrapper = mountComponent();
      wrapper.vm.streamingText = '<script>alert("xss")</script>Normal text';
      const result = wrapper.vm.renderedMarkdown;
      expect(result).not.toContain('<script>');
    });
  });

  describe('Pronunciation functionality', () => {
    it('warns when pronunciation is requested without an authenticated session', async () => {
      wrapper = mountComponent();
      authStore.setUser({
        id: 'user-1',
        email: 'test@example.com',
        current_level: 1,
        total_experience: 0,
        learning_streak: 0,
        native_language: 'en',
        preferences: {} as any,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      authStore.setSession(null);

      await wrapper.vm.handlePronounce(mockEntry);

      expect(vi.mocked(ttsService.generatePronunciation)).not.toHaveBeenCalled();
      expect(notifyCreateSpy).toHaveBeenCalledWith({
        type: 'warning',
        message: 'Please sign in to use pronunciation features',
        position: 'top',
      });
    });

    it('uses the session user id for pronunciation when the profile is not loaded', async () => {
      wrapper = mountComponent();
      authStore.setUser({
        id: '',
        email: 'test@example.com',
        current_level: 1,
        total_experience: 0,
        learning_streak: 0,
        native_language: 'en',
        preferences: {} as any,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      authStore.setSession({
        user: { id: 'session-user-1', email: 'test@example.com' },
        provider: 'cognito',
      });

      await wrapper.vm.handlePronounce(mockEntry);

      expect(vi.mocked(ttsService.generatePronunciation)).toHaveBeenCalledWith(
        'sent-1',
        '日本語を勉強しています',
        'session-user-1',
      );
      expect(vi.mocked(ttsService.playAudio)).toHaveBeenCalledWith('http://example.com/audio.mp3');
    });

    it('shows a fallback error when pronunciation fails with a non-Error value', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      wrapper = mountComponent();
      authStore.setUser({
        id: 'user-1',
        email: 'test@example.com',
        current_level: 1,
        total_experience: 0,
        learning_streak: 0,
        native_language: 'en',
        preferences: {} as any,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      authStore.setSession({
        user: { id: 'user-1', email: 'test@example.com' },
        provider: 'cognito',
      });
      vi.mocked(ttsService.playAudio).mockReturnValue({
        audio: {} as HTMLAudioElement,
        finished: Promise.reject('boom'),
        stop: vi.fn(),
      });

      await wrapper.vm.handlePronounce(mockEntry);
      await flushPromises();

      expect(consoleErrorSpy).toHaveBeenCalledWith('Pronunciation error:', 'boom');
      expect(notifyCreateSpy).toHaveBeenCalledWith({
        type: 'negative',
        message: 'Failed to play pronunciation. Please check your TTS settings.',
        position: 'top',
      });
    });

    it('shows the specific pronunciation error message when playback rejects with an Error', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      wrapper = mountComponent();
      authStore.setUser({
        id: 'user-1',
        email: 'test@example.com',
        current_level: 1,
        total_experience: 0,
        learning_streak: 0,
        native_language: 'en',
        preferences: {} as any,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      authStore.setSession({
        user: { id: 'user-1', email: 'test@example.com' },
        provider: 'cognito',
      });
      vi.mocked(ttsService.playAudio).mockReturnValue({
        audio: {} as HTMLAudioElement,
        finished: Promise.reject(new Error('Audio playback failed')),
        stop: vi.fn(),
      });

      await wrapper.vm.handlePronounce(mockEntry);
      await flushPromises();

      expect(consoleErrorSpy).toHaveBeenCalledWith('Pronunciation error:', expect.any(Error));
      expect(notifyCreateSpy).toHaveBeenCalledWith({
        type: 'negative',
        message: 'Audio playback failed',
        position: 'top',
      });
    });
  });

  describe('AI analysis functionality', () => {
    const streamFrames = async (
      frames: Array<
        | { type: 'metadata'; sentence: string; provider: string; model: string }
        | { type: 'chunk'; text: string }
      >,
    ) => {
      const { llmClient } = await import('@/services/llm');
      vi.mocked(llmClient.analyzeSentenceStream).mockImplementation(async (_input, onEvent) => {
        for (const frame of frames) onEvent(frame);
      });
    };

    it('renders streamed frames and stores the final result on done', async () => {
      await streamFrames([
        {
          type: 'metadata',
          sentence: '日本語を勉強しています',
          provider: 'google',
          model: 'gemini-3.8-flash',
        },
        { type: 'chunk', text: 'This sentence means ' },
        { type: 'chunk', text: 'studying Japanese.' },
      ]);
      const { llmClient } = await import('@/services/llm');
      const { useLLMSettingsStore } = await import('@/stores/llmSettings');
      useLLMSettingsStore().llm = {
        thinking: { 'gemini-3.8-flash': 'max' },
        defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
      };
      wrapper = mountComponent();
      await flushPromises();
      await wrapper.vm.handleAskAI(mockEntry);
      await flushPromises();

      expect(llmClient.analyzeSentenceStream).toHaveBeenCalledWith(
        {
          sentence: mockEntry.sentence,
          provider: 'google',
          model: 'gemini-3.8-flash',
          thinking: 'max',
          signal: expect.any(AbortSignal),
        },
        expect.any(Function),
        'user-1',
      );
      const analyzeInput = vi.mocked(llmClient.analyzeSentenceStream).mock.calls[0]![0];
      expect(analyzeInput.thinking).toBe('max');
      expect(wrapper.vm.aiDialog).toBe(true);
      expect(wrapper.vm.analyzing).toBe(false);
      expect(wrapper.vm.streamingText).toBe('This sentence means studying Japanese.');
      expect(wrapper.vm.analysisResult).toEqual({
        sentence: '日本語を勉強しています',
        analysis: 'This sentence means studying Japanese.',
        provider: 'google',
        model: 'gemini-3.8-flash',
      });
      expect(wrapper.vm.analysisError).toBe('');
    });

    it('omits thinking from the request when the selection has no override', async () => {
      await streamFrames([
        {
          type: 'metadata',
          sentence: '日本語を勉強しています',
          provider: 'google',
          model: 'gemini-3.8-flash',
        },
        { type: 'chunk', text: 'plain.' },
      ]);
      const { llmClient } = await import('@/services/llm');
      const { useLLMSettingsStore } = await import('@/stores/llmSettings');
      useLLMSettingsStore().llm = {
        thinking: {},
        defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
      };
      wrapper = mountComponent();
      await flushPromises();
      await wrapper.vm.handleAskAI(mockEntry);
      await flushPromises();

      const analyzeInput = vi.mocked(llmClient.analyzeSentenceStream).mock.calls[0]![0];
      expect(analyzeInput).not.toHaveProperty('thinking');
    });

    it('refreshes credential status once before analyzing when the cached snapshot misses the provider', async () => {
      const { llmClient } = await import('@/services/llm');
      vi.mocked(llmClient.credentialStatus)
        .mockResolvedValueOnce(credentialStatusFixture([]))
        .mockResolvedValue(credentialStatusFixture(['google']));
      await streamFrames([
        {
          type: 'metadata',
          sentence: '日本語を勉強しています',
          provider: 'google',
          model: 'gemini-3.8-flash',
        },
        { type: 'chunk', text: 'fresh key found' },
      ]);
      wrapper = mountComponent();
      await flushPromises();

      await wrapper.vm.handleAskAI(mockEntry);
      await flushPromises();

      // Mount read plus exactly one refresh-on-miss; the stream then runs.
      expect(llmClient.credentialStatus).toHaveBeenCalledTimes(2);
      expect(llmClient.analyzeSentenceStream).toHaveBeenCalledTimes(1);
      expect(wrapper.vm.analysisResult?.analysis).toBe('fresh key found');
    });

    it('declines analysis when the refreshed credential status still misses the provider', async () => {
      const { llmClient } = await import('@/services/llm');
      vi.mocked(llmClient.credentialStatus).mockResolvedValue(credentialStatusFixture([]));
      wrapper = mountComponent();
      await flushPromises();

      await wrapper.vm.handleAskAI(mockEntry);
      await flushPromises();

      expect(llmClient.credentialStatus).toHaveBeenCalledTimes(2);
      expect(llmClient.analyzeSentenceStream).not.toHaveBeenCalled();
      expect(notifyCreateSpy).toHaveBeenCalledWith({
        type: 'warning',
        message: 'No API key saved for this provider. Add one in Settings.',
        position: 'top',
      });
    });

    it('rechecks credential status when Ask AI follows an earlier status error', async () => {
      const { llmClient } = await import('@/services/llm');
      const configured = {
        configuredProviders: ['google', 'openai', 'anthropic', 'openrouter'],
        revocationGenerations: { google: null, openai: null, anthropic: null, openrouter: null },
      };
      vi.mocked(llmClient.credentialStatus)
        .mockRejectedValueOnce(new Error('temporary status failure'))
        .mockResolvedValue(configured);
      await streamFrames([
        {
          type: 'metadata',
          sentence: '日本語を勉強しています',
          provider: 'google',
          model: 'gemini-3.8-flash',
        },
        { type: 'chunk', text: 'recovered' },
      ]);
      wrapper = mountComponent();
      await flushPromises();
      expect(llmClient.credentialStatus).toHaveBeenCalledTimes(1);

      await wrapper.vm.handleAskAI(mockEntry);
      await flushPromises();

      expect(llmClient.credentialStatus).toHaveBeenCalledTimes(2);
      expect(llmClient.analyzeSentenceStream).toHaveBeenCalledTimes(1);
      expect(wrapper.vm.analysisResult?.analysis).toBe('recovered');
    });

    it('keeps partial text visible but flags an error when the stream ends without done', async () => {
      const { llmClient } = await import('@/services/llm');
      vi.mocked(llmClient.analyzeSentenceStream).mockImplementation(async (_input, onEvent) => {
        onEvent({ type: 'chunk', text: 'Partial output' });
        throw new Error('Analysis stream ended without completion');
      });
      wrapper = mountComponent();
      await flushPromises();
      await wrapper.vm.handleAskAI(mockEntry);
      await flushPromises();

      expect(wrapper.vm.analysisError).toBe('Analysis stream ended without completion');
      expect(wrapper.vm.analyzing).toBe(false);
      expect(notifyCreateSpy).toHaveBeenCalledWith({
        type: 'negative',
        message: 'Analysis stream ended without completion',
        position: 'top',
      });
    });

    it('shows the error frame message and clears loading', async () => {
      const { llmClient } = await import('@/services/llm');
      vi.mocked(llmClient.analyzeSentenceStream).mockRejectedValue(
        new Error('Google request failed (401)'),
      );
      wrapper = mountComponent();
      await flushPromises();
      await wrapper.vm.handleAskAI(mockEntry);
      await flushPromises();

      expect(wrapper.vm.analysisError).toBe('Google request failed (401)');
      expect(wrapper.vm.analyzing).toBe(false);
      expect(notifyCreateSpy).toHaveBeenCalledWith({
        type: 'negative',
        message: 'Google request failed (401)',
        position: 'top',
      });
    });

    it('shows an authentication error when no token is available', async () => {
      const { llmClient } = await import('@/services/llm');
      vi.mocked(llmClient.analyzeSentenceStream).mockRejectedValue(
        new Error('Authentication required. Please sign in.'),
      );
      wrapper = mountComponent();
      await flushPromises();
      await wrapper.vm.handleAskAI(mockEntry);
      await flushPromises();

      expect(wrapper.vm.analysisError).toBe('Authentication required. Please sign in.');
      expect(wrapper.vm.analyzing).toBe(false);
    });

    it('maps a gateway timeout to a helpful message', async () => {
      const { llmClient } = await import('@/services/llm');
      vi.mocked(llmClient.analyzeSentenceStream).mockRejectedValue(
        Object.assign(new Error('Gateway Timeout'), { status: 504 }),
      );
      wrapper = mountComponent();
      await flushPromises();
      await wrapper.vm.handleAskAI(mockEntry);
      await flushPromises();

      expect(wrapper.vm.analysisError).toBe(
        'The AI provider timed out before responding. Try a shorter request or a lighter model.',
      );
      expect(wrapper.vm.analyzing).toBe(false);
    });

    it('supersedes an in-flight ask: aborts the old stream, drops its frames, keeps loading', async () => {
      const { llmClient } = await import('@/services/llm');
      const calls: Array<{
        input: { signal: AbortSignal };
        onEvent: (_frame: unknown) => void;
      }> = [];
      const resolvers: Array<() => void> = [];
      vi.mocked(llmClient.analyzeSentenceStream).mockImplementation((input, onEvent) => {
        calls.push({ input, onEvent });
        return new Promise<void>((resolve) => resolvers.push(resolve));
      });
      wrapper = mountComponent();
      await flushPromises();

      const first = wrapper.vm.handleAskAI(mockEntry);
      // Let the first ask pass the credential check and reach its stream
      // before the newer ask supersedes it.
      await flushPromises();
      const second = wrapper.vm.handleAskAI({ ...mockEntry, sentence: '違う文' });
      await flushPromises();

      expect(calls).toHaveLength(2);
      expect(calls[0].input.signal.aborted).toBe(true);
      expect(calls[1].input.signal.aborted).toBe(false);

      // A frame already buffered on the superseded stream must not bleed
      // into the newer request's output.
      calls[0].onEvent({ type: 'chunk', text: 'STALE' });
      calls[1].onEvent({
        type: 'metadata',
        sentence: '違う文',
        provider: 'google',
        model: 'gemini-3.8-flash',
      });
      calls[1].onEvent({ type: 'chunk', text: 'fresh' });
      expect(wrapper.vm.streamingText).toBe('fresh');

      // The superseded promise resolving must not clear the spinner while
      // the newer stream is still running.
      resolvers[0]();
      await flushPromises();
      expect(wrapper.vm.analyzing).toBe(true);

      resolvers[1]();
      await flushPromises();
      await Promise.all([first, second]);
      expect(wrapper.vm.analyzing).toBe(false);
      expect(wrapper.vm.analysisResult).toEqual({
        sentence: '違う文',
        analysis: 'fresh',
        provider: 'google',
        model: 'gemini-3.8-flash',
      });
    });

    it('drops a superseded ask whose credential refresh resolves after a newer ask', async () => {
      const { llmClient } = await import('@/services/llm');
      let releaseStatus!: (_value: LlmCredentialStatus) => void;
      const statusGate = new Promise<LlmCredentialStatus>((resolve) => {
        releaseStatus = resolve;
      });
      vi.mocked(llmClient.credentialStatus)
        .mockResolvedValueOnce(credentialStatusFixture([]))
        .mockImplementationOnce(() => statusGate)
        .mockResolvedValue(credentialStatusFixture(['google']));
      const calls: Array<{ input: { sentence: string; signal: AbortSignal } }> = [];
      const resolvers: Array<() => void> = [];
      vi.mocked(llmClient.analyzeSentenceStream).mockImplementation((input) => {
        calls.push({ input });
        return new Promise<void>((resolve) => resolvers.push(resolve));
      });
      wrapper = mountComponent();
      await flushPromises();

      const first = wrapper.vm.handleAskAI(mockEntry);
      // The first ask is suspended inside the gated credential refresh.
      await vi.waitFor(() => {
        expect(llmClient.credentialStatus).toHaveBeenCalledTimes(2);
      });
      const second = wrapper.vm.handleAskAI({ ...mockEntry, sentence: '違う文' });

      releaseStatus(credentialStatusFixture(['google']));
      await flushPromises();

      // The superseded ask's late refresh must not start a second stream or
      // clobber the newer ask's state; only the newer entry is analyzed.
      expect(calls).toHaveLength(1);
      expect(calls[0]!.input.sentence).toBe('違う文');
      await first;
      expect(wrapper.vm.aiDialog).toBe(true);
      expect(wrapper.vm.analyzing).toBe(true);

      resolvers[0]!();
      await flushPromises();
      await second;
      expect(wrapper.vm.analyzing).toBe(false);
    });

    it('aborts the in-flight ask when the page unmounts', async () => {
      const { llmClient } = await import('@/services/llm');
      const signals: AbortSignal[] = [];
      vi.mocked(llmClient.analyzeSentenceStream).mockImplementation((input) => {
        signals.push(input.signal as AbortSignal);
        return new Promise<void>(() => {});
      });
      wrapper = mountComponent();
      await flushPromises();

      void wrapper.vm.handleAskAI(mockEntry);
      // The credential check awaits before the stream (and its signal) exists.
      await flushPromises();
      expect(signals[0].aborted).toBe(false);

      // Leaving the page abandons the result — the upstream stream must not
      // keep generating unseen.
      wrapper.unmount();
      expect(signals[0].aborted).toBe(true);
    });

    it('closes and clears a visible analysis when the account changes', async () => {
      const { llmClient } = await import('@/services/llm');
      const signals: AbortSignal[] = [];
      vi.mocked(llmClient.analyzeSentenceStream).mockImplementation((input, onEvent) => {
        signals.push(input.signal as AbortSignal);
        onEvent({
          type: 'metadata',
          sentence: mockEntry.sentence,
          provider: 'google',
          model: 'gemini-3.8-flash',
        });
        onEvent({ type: 'chunk', text: 'previous account output' });
        return new Promise<void>(() => {});
      });
      wrapper = mountComponent();
      await flushPromises();

      void wrapper.vm.handleAskAI(mockEntry);
      await flushPromises();
      expect(wrapper.vm.aiDialog).toBe(true);
      expect(wrapper.vm.streamingText).toBe('previous account output');

      authStore.setSession({
        user: { id: 'user-2', email: 'other@example.com' },
        provider: 'cognito',
      });
      await flushPromises();

      expect(signals[0].aborted).toBe(true);
      expect(wrapper.vm.aiDialog).toBe(false);
      expect(wrapper.vm.analyzing).toBe(false);
      expect(wrapper.vm.analyzingSentence).toBeNull();
      expect(wrapper.vm.analysisResult).toBeNull();
      expect(wrapper.vm.analysisError).toBe('');
      expect(wrapper.vm.streamingText).toBe('');
    });
  });

  describe('word highlighting', () => {
    it('renders clickable buttons for content word tokens after load', async () => {
      vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([mockEntry]);

      wrapper = mountComponent();
      await flushPromises();

      const clickableTokens = wrapper.findAll('.clickable-token');
      expect(clickableTokens.length).toBeGreaterThan(0);
      expect(clickableTokens.every((token) => token.element.tagName === 'BUTTON')).toBe(true);
      expect(wrapper.find('span.clickable-token').exists()).toBe(false);
    });

    it('renders difficulty badge when tokenization completes', async () => {
      vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([mockEntry]);

      wrapper = mountComponent();
      await flushPromises();

      expect(wrapper.find('[data-testid="difficulty-badge"]').exists()).toBe(true);
    });

    it('keeps the newest token lookup when an earlier lookup resolves late', async () => {
      vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([mockEntry]);

      let resolveFirstLookup: ((_value: vocabularyService.JishoResult | null) => void) | undefined;
      let resolveSecondLookup: ((_value: vocabularyService.JishoResult | null) => void) | undefined;
      vi.mocked(vocabularyService.lookupWord)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirstLookup = resolve;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveSecondLookup = resolve;
            }),
        );

      wrapper = mountComponent();
      await flushPromises();

      const clickableTokens = wrapper.findAll('button.clickable-token');
      await clickableTokens[0]!.trigger('click');
      await clickableTokens[1]!.trigger('click');

      resolveFirstLookup?.({
        word: '日本語',
        reading: 'にほんご',
        meanings: ['Japanese language'],
        common: true,
      });
      await flushPromises();

      expect(wrapper.vm.popoverLookup).toBe('loading');

      resolveSecondLookup?.({
        word: '勉強',
        reading: 'べんきょう',
        meanings: ['study'],
        common: true,
      });
      await flushPromises();

      expect(wrapper.vm.popoverLookup).toEqual(
        expect.objectContaining({
          word: '勉強',
        }),
      );
    });

    it('ignores stale lookups for a different token instance with the same surface form', async () => {
      vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([mockEntry]);
      vi.mocked(tokenize).mockResolvedValue([
        {
          surface_form: 'はし',
          reading: 'ハシ',
          dictionary_form: '橋',
          pos: '名詞',
          pos_detail_1: '一般',
        },
        {
          surface_form: 'はし',
          reading: 'ハシ',
          dictionary_form: '箸',
          pos: '名詞',
          pos_detail_1: '一般',
        },
      ] as Token[]);

      let resolveFirstLookup: ((_value: vocabularyService.JishoResult | null) => void) | undefined;
      let resolveSecondLookup: ((_value: vocabularyService.JishoResult | null) => void) | undefined;
      vi.mocked(vocabularyService.lookupWord)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirstLookup = resolve;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveSecondLookup = resolve;
            }),
        );

      wrapper = mountComponent();
      await flushPromises();

      const clickableTokens = wrapper.findAll('button.clickable-token');
      await clickableTokens[0]!.trigger('click');
      await clickableTokens[1]!.trigger('click');

      resolveSecondLookup?.({
        word: '箸',
        reading: 'はし',
        meanings: ['chopsticks'],
        common: true,
      });
      await flushPromises();

      resolveFirstLookup?.({
        word: '橋',
        reading: 'はし',
        meanings: ['bridge'],
        common: true,
      });
      await flushPromises();

      expect(wrapper.vm.popoverLookup).toEqual(
        expect.objectContaining({
          word: '箸',
        }),
      );
    });

    it('does not let a stale flashcard mutation overwrite the current token state', async () => {
      vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([mockEntry]);
      vi.mocked(vocabularyService.lookupWord)
        .mockResolvedValueOnce({
          word: '日本語',
          reading: 'にほんご',
          meanings: ['Japanese language'],
          common: true,
        })
        .mockResolvedValueOnce({
          word: '勉強',
          reading: 'べんきょう',
          meanings: ['study'],
          common: true,
        });

      let resolveAddFlashcard: ((_value: vocabularyService.AddFlashcardResult) => void) | undefined;
      vi.mocked(vocabularyService.addFlashcard).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAddFlashcard = resolve;
          }),
      );

      wrapper = mountComponent();
      await flushPromises();

      const clickableTokens = wrapper.findAll('button.clickable-token');
      await clickableTokens[0]!.trigger('click');
      await flushPromises();

      const addButton = wrapper.find('[data-testid="btn-add-flashcard"]');
      await addButton.trigger('click');

      await clickableTokens[1]!.trigger('click');
      await flushPromises();

      resolveAddFlashcard?.({
        vocabulary_id: 'vocab-123',
        created: true,
        alreadyInSRS: false,
      });
      await flushPromises();

      expect(wrapper.vm.activeToken.token.dictionary_form).toBe('勉強');
      expect(wrapper.vm.flashcardState).toBe('idle');
    });

    describe('handleAddFlashcard', () => {
      it("sets flashcardState to 'added' when alreadyInSRS is false", async () => {
        vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([mockEntry]);
        vi.mocked(vocabularyService.addFlashcard).mockResolvedValue({
          vocabulary_id: 'vocab-1',
          created: true,
          alreadyInSRS: false,
        });

        wrapper = mountComponent();
        await flushPromises();

        wrapper.vm.activeToken = {
          token: {
            surface_form: '日本語',
            reading: 'ニホンゴ',
            dictionary_form: '日本語',
            pos: '名詞',
            pos_detail_1: '一般',
          },
          sentenceId: 'sent-1',
        };
        wrapper.vm.popoverLookup = {
          word: '日本語',
          reading: 'にほんご',
          meanings: ['Japanese language'],
          common: true,
        };

        await wrapper.vm.handleAddFlashcard();
        await flushPromises();

        expect(wrapper.vm.flashcardState).toBe('added');
      });

      it("sets flashcardState to 'exists' when alreadyInSRS is true", async () => {
        vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([mockEntry]);
        vi.mocked(vocabularyService.addFlashcard).mockResolvedValue({
          vocabulary_id: 'vocab-1',
          created: false,
          alreadyInSRS: true,
        });

        wrapper = mountComponent();
        await flushPromises();

        wrapper.vm.activeToken = {
          token: {
            surface_form: '日本語',
            reading: 'ニホンゴ',
            dictionary_form: '日本語',
            pos: '名詞',
            pos_detail_1: '一般',
          },
          sentenceId: 'sent-1',
        };
        wrapper.vm.popoverLookup = {
          word: '日本語',
          reading: 'にほんご',
          meanings: ['Japanese language'],
          common: true,
        };

        await wrapper.vm.handleAddFlashcard();
        await flushPromises();

        expect(wrapper.vm.flashcardState).toBe('exists');
      });

      it('normalizes uppercase JLPT labels before sending flashcard payloads', async () => {
        vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([mockEntry]);
        vi.mocked(vocabularyService.addFlashcard).mockResolvedValue({
          vocabulary_id: 'vocab-1',
          created: true,
          alreadyInSRS: false,
        });

        wrapper = mountComponent();
        await flushPromises();

        wrapper.vm.activeToken = {
          token: {
            surface_form: '日本語',
            reading: 'ニホンゴ',
            dictionary_form: '日本語',
            pos: '名詞',
            pos_detail_1: '一般',
          },
          sentenceId: 'sent-1',
        };
        wrapper.vm.popoverLookup = {
          word: '日本語',
          reading: 'にほんご',
          meanings: ['Japanese language'],
          jlpt: 'JLPT-N5',
          common: true,
        };

        await wrapper.vm.handleAddFlashcard();
        await flushPromises();

        expect(vi.mocked(vocabularyService.addFlashcard)).toHaveBeenCalledWith(
          expect.objectContaining({
            jlpt_level: 5,
          }),
        );
      });

      it("sets flashcardState to 'error' when the mutation throws", async () => {
        vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([mockEntry]);
        vi.mocked(vocabularyService.addFlashcard).mockRejectedValue(new Error('Server error'));

        wrapper = mountComponent();
        await flushPromises();

        wrapper.vm.activeToken = {
          token: {
            surface_form: '日本語',
            reading: 'ニホンゴ',
            dictionary_form: '日本語',
            pos: '名詞',
            pos_detail_1: '一般',
          },
          sentenceId: 'sent-1',
        };
        wrapper.vm.popoverLookup = {
          word: '日本語',
          reading: 'にほんご',
          meanings: ['Japanese language'],
          common: true,
        };

        await wrapper.vm.handleAddFlashcard();
        await flushPromises();

        expect(wrapper.vm.flashcardState).toBe('error');
      });

      it('sends the kuromoji token reading instead of Jisho reading', async () => {
        vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([mockEntry]);
        vi.mocked(vocabularyService.addFlashcard).mockResolvedValue({
          vocabulary_id: 'vocab-1',
          created: true,
          alreadyInSRS: false,
        });

        wrapper = mountComponent();
        await flushPromises();

        wrapper.vm.activeToken = {
          token: {
            surface_form: '今日',
            reading: 'こんにち', // kuromoji contextual reading
            dictionary_form: '今日',
            pos: '名詞',
            pos_detail_1: '副詞可能',
          },
          sentenceId: 'sent-1',
        };
        wrapper.vm.popoverLookup = {
          word: '今日',
          reading: 'きょう', // Jisho's first result — wrong for 今日は greeting
          meanings: ['today'],
          common: true,
        };

        await wrapper.vm.handleAddFlashcard();
        await flushPromises();

        expect(vi.mocked(vocabularyService.addFlashcard)).toHaveBeenCalledWith(
          expect.objectContaining({
            reading: 'こんにち', // kuromoji reading, NOT Jisho's きょう
          }),
        );
      });

      it('falls back to Jisho reading when token reading equals surface_form', async () => {
        vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([mockEntry]);
        vi.mocked(vocabularyService.addFlashcard).mockResolvedValue({
          vocabulary_id: 'vocab-1',
          created: true,
          alreadyInSRS: false,
        });

        wrapper = mountComponent();
        await flushPromises();

        wrapper.vm.activeToken = {
          token: {
            surface_form: '日本語',
            // Kuromoji doesn't know the reading so tokenizer substitutes surface_form
            reading: '日本語',
            dictionary_form: '日本語',
            pos: '名詞',
            pos_detail_1: '一般',
          },
          sentenceId: 'sent-1',
        };
        wrapper.vm.popoverLookup = {
          word: '日本語',
          reading: 'にほんご',
          meanings: ['Japanese language'],
          common: true,
        };

        await wrapper.vm.handleAddFlashcard();
        await flushPromises();

        expect(vi.mocked(vocabularyService.addFlashcard)).toHaveBeenCalledWith(
          expect.objectContaining({
            reading: 'にほんご', // Jisho reading, not the surface_form fallback
          }),
        );
      });

      it('omits reading from payload when Jisho returns an empty reading', async () => {
        vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([mockEntry]);
        vi.mocked(vocabularyService.addFlashcard).mockResolvedValue({
          vocabulary_id: 'vocab-1',
          created: true,
          alreadyInSRS: false,
        });

        wrapper = mountComponent();
        await flushPromises();

        wrapper.vm.activeToken = {
          token: {
            surface_form: '日本語',
            reading: '日本語', // kuromoji doesn't know the reading
            dictionary_form: '日本語',
            pos: '名詞',
            pos_detail_1: '一般',
          },
          sentenceId: 'sent-1',
        };
        wrapper.vm.popoverLookup = {
          word: '日本語',
          reading: '', // Jisho returns empty string
          meanings: ['Japanese language'],
          common: true,
        };

        await wrapper.vm.handleAddFlashcard();
        await flushPromises();

        const callArgs = vi.mocked(vocabularyService.addFlashcard).mock.calls[0]![0];
        expect(callArgs).not.toHaveProperty('reading');
      });
    });

    it('sets popoverLookup to notfound (not loading) when fetchQuery throws', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(myDictionariesService.getMyDictionaries).mockResolvedValue([mockEntry]);
      vi.mocked(vocabularyService.lookupWord).mockRejectedValue(new Error('Network error'));

      wrapper = mountComponent();
      await flushPromises();

      const clickableTokens = wrapper.findAll('button.clickable-token');
      await clickableTokens[0]!.trigger('click');
      await flushPromises();

      expect(wrapper.vm.popoverLookup).toBe('notfound');
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        '[Vela] Dictionary lookup failed:',
        expect.any(Error),
      );

      consoleErrorSpy.mockRestore();
    });
  });
});
