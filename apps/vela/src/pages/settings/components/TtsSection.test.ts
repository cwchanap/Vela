import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, VueWrapper, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { Quasar, Notify } from 'quasar';
import { onlineManager, QueryClient, QueryObserver, VueQueryPlugin } from '@tanstack/vue-query';
import { ttsKeys } from '@vela/common';
import { computed, ref, type Ref } from 'vue';
import TtsSection from './TtsSection.vue';
import { useAuthStore } from '@/stores/auth';
import { useTTSSettingsQuery } from '@/composables/queries/useTTSQueries';
import { deleteTTSSettingsKey, saveTTSSettings } from '@/services/ttsService';
import { CredentialMutationOutcomeUnknown, CredentialMutationRejected } from '@/utils/httpClient';
import {
  credentialMetadataRefreshQueued,
  refreshCredentialMetadataAfterCurrent,
  resetCredentialOperations,
} from '@/utils/credentialOperations';
import { fetchAuthSession } from 'aws-amplify/auth';

vi.mock('aws-amplify/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('aws-amplify/auth')>()),
  fetchAuthSession: vi.fn(),
}));

vi.mock('@/services/ttsService', () => ({
  saveTTSSettings: vi.fn(),
  deleteTTSSettingsKey: vi.fn(),
}));

// Mock TTS queries composable
vi.mock('@/composables/queries/useTTSQueries', () => ({
  useTTSSettingsQuery: vi.fn(() => ({
    data: { value: null },
  })),
}));

const stubs = {
  'q-card': { template: '<div><slot /></div>' },
  'q-card-section': { template: '<div><slot /></div>' },
  'q-card-actions': { template: '<div><slot /></div>' },
  'q-separator': true,
  'q-select': {
    template: '<div />',
    props: ['modelValue', 'options'],
    emits: ['update:modelValue'],
  },
  'q-input': {
    template: '<div><slot /><slot name="append" /></div>',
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

describe('TtsSection', () => {
  let wrapper: VueWrapper;
  let authStore: ReturnType<typeof useAuthStore>;
  let settingsData: Ref<unknown>;
  let queryClient: QueryClient;

  const mountComponent = () =>
    mount(TtsSection, {
      global: { plugins: [Quasar, [VueQueryPlugin, { queryClient }]], stubs },
    });

  beforeEach(() => {
    setActivePinia(createPinia());
    authStore = useAuthStore();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    vi.resetAllMocks();
    Notify.create = vi.fn() as never;
    settingsData = ref<unknown>(null);
    vi.mocked(saveTTSSettings).mockResolvedValue({ success: true } as never);
    vi.mocked(useTTSSettingsQuery).mockReturnValue({
      data: computed(() => ({
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: false,
        revocationGeneration: null,
        ...((settingsData.value ?? {}) as object),
      })),
      isPending: ref(false),
      isError: ref(false),
      isSuccess: ref(true),
    } as never);

    wrapper = mountComponent();
  });

  afterEach(() => {
    if (wrapper) wrapper.unmount();
    resetCredentialOperations();
    sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  it.each([
    ['paused', 'blank'],
    ['paused', 'key'],
    ['failed', 'blank'],
    ['failed', 'key'],
  ] as const)(
    'requires a fresh configured snapshot after a %s follow-up for a %s TTS save',
    async (readResult, draftType) => {
      const userId = `round4-fresh-${readResult}-${draftType}`;
      authStore.user = {
        id: userId,
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      authStore.setSession({ user: authStore.user });
      const key = ttsKeys.settings(userId);
      const before = {
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: true,
        revocationGeneration: null,
      };
      queryClient.setQueryData(key, before);
      const fetchSettings = vi.fn().mockRejectedValue(new Error('synthetic read failure'));
      const observer = new QueryObserver(queryClient, {
        queryKey: key,
        queryFn: fetchSettings,
        staleTime: Infinity,
        retry: false,
      });
      const data = ref(observer.getCurrentResult().data);
      const unsubscribe = observer.subscribe((result) => (data.value = result.data));
      wrapper.unmount();
      vi.mocked(useTTSSettingsQuery).mockReturnValue({
        data,
        isPending: ref(false),
        isError: ref(false),
        isFetching: ref(false),
        isStale: ref(false),
      } as never);
      wrapper = mountComponent();
      await flushPromises();
      if (readResult === 'paused') onlineManager.setOnline(false);
      try {
        await refreshCredentialMetadataAfterCurrent(queryClient, key);
        expect(credentialMetadataRefreshQueued(queryClient, key)).toBe(false);
        expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
        expect(queryClient.getQueryState(key)?.fetchStatus).toBe(
          readResult === 'paused' ? 'paused' : 'idle',
        );
        expect(queryClient.getQueryData(key)).toEqual(before);
        wrapper.vm.ttsModel = 'eleven_multilingual_v2';
        wrapper.vm.ttsApiKeyInput = draftType === 'key' ? 'synthetic-new-key' : '';
        await wrapper.vm.saveSettingsHandler();
        expect(saveTTSSettings).not.toHaveBeenCalled();
        if (readResult === 'paused') {
          expect(fetchSettings).not.toHaveBeenCalled();
          expect(queryClient.getQueryState(key)?.fetchStatus).toBe('paused');
        }
        expect(Notify.create).toHaveBeenCalledWith(
          expect.objectContaining({
            message: 'Check saved TTS key status, then click Save again.',
          }),
        );
      } finally {
        onlineManager.setOnline(true);
        await queryClient.cancelQueries({ queryKey: key });
        unsubscribe();
      }
    },
  );

  it('refuses blank-key retention until the generation fence is known', async () => {
    const userId = 'round4-fresh-no-generation';
    authStore.user = { id: userId, email: 'test@example.com', avatar_url: null, preferences: null };
    authStore.setSession({ user: authStore.user });
    const before = {
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_v4',
      hasApiKey: true,
    };
    queryClient.setQueryData(ttsKeys.settings(userId), before);
    vi.mocked(useTTSSettingsQuery).mockReturnValue({
      data: ref(before),
      isPending: ref(false),
      isError: ref(false),
      isFetching: ref(false),
      isStale: ref(false),
    } as never);
    wrapper.unmount();
    wrapper = mountComponent();
    await flushPromises();
    await wrapper.vm.saveSettingsHandler();
    expect(saveTTSSettings).not.toHaveBeenCalled();
    expect(Notify.create).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Check saved TTS key status, then click Save again.',
      }),
    );
  });

  it('refuses TTS saves while the fence status is unknown', async () => {
    const userId = 'selection-only-retention';
    authStore.user = { id: userId, email: 'test@example.com', avatar_url: null, preferences: null };
    authStore.setSession({ user: authStore.user });
    const selection = {
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_v4',
      hasApiKey: true,
      revocationGeneration: undefined,
    };
    settingsData.value = selection;
    queryClient.setQueryData(ttsKeys.settings(userId), selection);
    await flushPromises();
    expect(wrapper.text()).toContain('Status unknown');
    wrapper.vm.ttsModel = 'eleven_multilingual_v2';
    await wrapper.vm.saveSettingsHandler();
    expect(saveTTSSettings).not.toHaveBeenCalled();
    wrapper.vm.ttsApiKeyInput = 'replacement';
    await wrapper.vm.saveSettingsHandler();
    expect(saveTTSSettings).not.toHaveBeenCalled();
    expect(wrapper.vm.ttsApiKeyInput).toBe('replacement');
  });

  it('exposes the TTS key visibility toggle as an accessible button', async () => {
    const toggle = wrapper.find('[data-testid="tts-toggle-key-visibility"]');
    expect(toggle.exists()).toBe(true);
    expect(toggle.attributes('aria-label')).toBe('Show API key');

    await toggle.trigger('click');

    expect(wrapper.find('[data-testid="tts-toggle-key-visibility"]').attributes('aria-label')).toBe(
      'Hide API key',
    );
  });

  it.each([
    ['query error', null, true],
    ['missing revocation generation', { revocationGeneration: undefined }, false],
  ] as const)(
    'offers a retry when TTS status is unknown after a %s',
    async (_name, patch, isError) => {
      const userId = `tts-status-retry-${isError}`;
      authStore.user = {
        id: userId,
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      authStore.setSession({ user: authStore.user });
      const refetch = vi.fn();
      vi.mocked(useTTSSettingsQuery).mockReturnValue({
        data: ref(
          patch === null
            ? null
            : {
                provider: 'elevenlabs',
                voiceId: 'ErXwobaYiN019PkySvjV',
                model: 'eleven_v4',
                hasApiKey: false,
                ...patch,
              },
        ),
        isPending: ref(false),
        isError: ref(isError),
        isFetching: ref(false),
        isStale: ref(false),
        refetch,
      } as never);
      wrapper.unmount();
      wrapper = mountComponent();
      await flushPromises();

      const retry = wrapper.find('[data-testid="tts-retry-settings"]');
      expect(wrapper.text()).toContain('Status unknown');
      expect(retry.exists()).toBe(true);
      await retry.trigger('click');
      expect(refetch).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects a save when the displayed selections lag behind fresh query data', async () => {
    const userId = 'round4-lagging-selection';
    authStore.user = { id: userId, email: 'test@example.com', avatar_url: null, preferences: null };
    authStore.setSession({ user: authStore.user });
    const displayed = {
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_v4',
      hasApiKey: true,
      revocationGeneration: null,
    };
    queryClient.setQueryData(ttsKeys.settings(userId), {
      ...displayed,
      model: 'eleven_multilingual_v2',
    });
    vi.mocked(useTTSSettingsQuery).mockReturnValue({
      data: ref(displayed),
      isPending: ref(false),
      isError: ref(false),
      isFetching: ref(false),
      isStale: ref(false),
    } as never);
    wrapper.unmount();
    wrapper = mountComponent();
    await flushPromises();
    await wrapper.vm.saveSettingsHandler();
    expect(saveTTSSettings).not.toHaveBeenCalled();
    expect(Notify.create).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Check saved TTS key status, then click Save again.' }),
    );
  });

  it.each(['pending', 'unknown'] as const)(
    'permits a different-provider replacement without settling %s retention, across remount and accounts',
    async (outcome) => {
      const userId = `round4-retention-${outcome}`;
      const otherId = `round4-other-${outcome}`;
      const signInAs = (id: string) => {
        authStore.user = { id, email: 'test@example.com', avatar_url: null, preferences: null };
        authStore.setSession({ user: authStore.user });
      };
      signInAs(userId);
      const key = ttsKeys.settings(userId);
      let server = {
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: true,
        revocationGeneration: 0,
      };
      queryClient.setQueryData(key, server);
      const observer = new QueryObserver(queryClient, {
        queryKey: key,
        queryFn: async () => ({ ...server }),
        staleTime: Infinity,
        retry: false,
      });
      const data = ref(observer.getCurrentResult().data);
      const unsubscribe = observer.subscribe((result) => (data.value = result.data));
      const queryFor = (value: Ref<unknown>) =>
        ({
          data: value,
          isPending: ref(false),
          isError: ref(false),
          isFetching: ref(false),
          isStale: ref(false),
        }) as never;
      wrapper.unmount();
      vi.mocked(useTTSSettingsQuery).mockReturnValue(queryFor(data));
      wrapper = mountComponent();
      await flushPromises();
      let finishRetention!: () => void;
      vi.mocked(saveTTSSettings).mockImplementationOnce(() =>
        outcome === 'unknown'
          ? Promise.reject(new CredentialMutationOutcomeUnknown())
          : new Promise((resolve) => (finishRetention = resolve)),
      );
      wrapper.vm.ttsModel = 'eleven_multilingual_v2';
      const retention = wrapper.vm.saveSettingsHandler();
      await flushPromises();
      // Without a confirmed removal the pending or unknown retention stays
      // tracked and keeps fencing same-provider saves.
      if (outcome === 'unknown') {
        await retention;
      }
      wrapper.unmount();
      wrapper = mountComponent();
      await flushPromises();
      expect(wrapper.text()).toContain('settings-only save');
      expect(wrapper.text()).toContain('Change uncertain');
      expect(wrapper.text()).not.toContain('Status unknown');
      wrapper.vm.ttsApiKeyInput = 'same-provider-key';
      await wrapper.vm.saveSettingsHandler();
      expect(saveTTSSettings).toHaveBeenCalledTimes(1);
      wrapper.vm.ttsProvider = 'openai';
      wrapper.vm.ttsApiKeyInput = 'different-provider-key';
      await flushPromises();
      expect(wrapper.find('[data-testid="tts-save"]').attributes('disabled')).toBeUndefined();
      vi.mocked(saveTTSSettings).mockImplementationOnce(async () => {
        server = {
          ...server,
          provider: 'openai',
          model: 'gpt-realtime-2.1-mini',
          voiceId: 'alloy',
          hasApiKey: true,
        };
      });
      await wrapper.vm.saveSettingsHandler();
      expect(saveTTSSettings).toHaveBeenCalledTimes(2);
      expect(saveTTSSettings).toHaveBeenLastCalledWith(
        'openai',
        'different-provider-key',
        'alloy',
        'gpt-realtime-2.1-mini',
        userId,
        0,
        expect.any(Function),
      );
      expect(wrapper.text()).toContain('settings-only save');
      wrapper.unmount();
      wrapper = mountComponent();
      await flushPromises();
      wrapper.vm.ttsProvider = 'elevenlabs';
      wrapper.vm.ttsApiKeyInput = 'return-to-a-key';
      await wrapper.vm.saveSettingsHandler();
      expect(saveTTSSettings).toHaveBeenCalledTimes(2);

      // A held server-side retention can only change selections if A is installed again.
      const lateRetention = () => {
        if (server.provider === 'elevenlabs' && server.hasApiKey) {
          server = { ...server, model: 'eleven_multilingual_v2' };
          return true;
        }
        return false;
      };
      expect(lateRetention()).toBe(false);
      expect(server.provider).toBe('openai');

      signInAs(otherId);
      const other = { ...server, provider: 'elevenlabs', model: 'eleven_v4' };
      queryClient.setQueryData(ttsKeys.settings(otherId), other);
      vi.mocked(useTTSSettingsQuery).mockReturnValue(queryFor(ref(other)));
      wrapper.unmount();
      wrapper = mountComponent();
      await flushPromises();
      expect(wrapper.text()).not.toContain('settings-only save');
      wrapper.vm.ttsApiKeyInput = 'other-subject-key';
      await wrapper.vm.saveSettingsHandler();
      expect(saveTTSSettings).toHaveBeenCalledTimes(3);
      expect(saveTTSSettings).toHaveBeenLastCalledWith(
        'elevenlabs',
        'other-subject-key',
        other.voiceId,
        other.model,
        otherId,
        0,
        expect.any(Function),
      );

      signInAs(userId);
      vi.mocked(useTTSSettingsQuery).mockReturnValue(queryFor(data));
      wrapper.unmount();
      wrapper = mountComponent();
      await flushPromises();
      expect(wrapper.text()).toContain('settings-only save');
      wrapper.vm.ttsProvider = 'elevenlabs';
      wrapper.vm.ttsApiKeyInput = 'another-return-key';
      await wrapper.vm.saveSettingsHandler();
      expect(saveTTSSettings).toHaveBeenCalledTimes(3);
      if (outcome === 'pending') {
        finishRetention();
        await retention;
        await flushPromises();
        expect(wrapper.text()).not.toContain('settings-only save');
        await wrapper.vm.saveSettingsHandler();
        expect(saveTTSSettings).toHaveBeenCalledTimes(4);
      }
      unsubscribe();
    },
  );

  it('queues a late retention read behind a replacement read without cancelling it', async () => {
    const userId = 'round4-late-retention-read';
    authStore.user = { id: userId, email: 'test@example.com', avatar_url: null, preferences: null };
    authStore.setSession({ user: authStore.user });
    const key = ttsKeys.settings(userId);
    const before = {
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_v4',
      hasApiKey: true,
      revocationGeneration: 0,
    };
    const after = {
      ...before,
      provider: 'openai',
      voiceId: 'alloy',
      model: 'gpt-realtime-2.1-mini',
    };
    queryClient.setQueryData(key, before);
    const reads: Array<{ resolve: (_value: typeof before) => void; signal: AbortSignal }> = [];
    const observer = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: ({ signal }) =>
        new Promise<typeof before>((resolve) => reads.push({ resolve, signal })),
      staleTime: Infinity,
      retry: false,
    });
    const data = ref(observer.getCurrentResult().data);
    const unsubscribe = observer.subscribe((result) => (data.value = result.data));
    wrapper.unmount();
    vi.mocked(useTTSSettingsQuery).mockReturnValue({
      data,
      isPending: ref(false),
      isError: ref(false),
      isFetching: ref(false),
      isStale: ref(false),
    } as never);
    wrapper = mountComponent();
    await flushPromises();
    let finishRetention!: () => void;
    vi.mocked(saveTTSSettings).mockImplementationOnce(
      () => new Promise((resolve) => (finishRetention = resolve)),
    );
    const retention = wrapper.vm.saveSettingsHandler();
    await flushPromises();
    wrapper.vm.ttsProvider = 'openai';
    wrapper.vm.ttsApiKeyInput = 'replacement-key';
    const replacement = wrapper.vm.saveSettingsHandler();
    await flushPromises();
    expect(reads).toHaveLength(1);
    wrapper.vm.ttsProvider = 'elevenlabs';
    wrapper.vm.ttsApiKeyInput = 'return-key';
    await wrapper.vm.saveSettingsHandler();
    expect(saveTTSSettings).toHaveBeenCalledTimes(2);
    finishRetention();
    await flushPromises();
    expect(reads).toHaveLength(1);
    expect(reads[0].signal.aborted).toBe(false);
    expect(credentialMetadataRefreshQueued(queryClient, key)).toBe(true);
    reads[0].resolve(after);
    await flushPromises();
    expect(reads).toHaveLength(2);
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    expect(wrapper.vm.ttsApiKeyInput).toBe('return-key');
    reads[1].resolve(after);
    await Promise.all([retention, replacement]);
    expect(queryClient.getQueryData(key)).toEqual(after);
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    unsubscribe();
  });

  it.each([
    ['both removed', 'removed', 'removed', false, false],
    ['follow-up removed', 'saved', 'removed', false, false],
    ['follow-up newer generation', 'saved', 'newer', false, false],
    ['follow-up verifies save', 'removed', 'saved', false, false],
    ['follow-up failed', 'saved', 'failed', false, false],
    ['follow-up paused', 'saved', 'paused', false, false],
    ['follow-up missing generation', 'saved', 'missing-generation', false, false],
    ['follow-up missing query', 'saved', 'missing-query', false, false],
    ['edited draft and verified save', 'saved', 'saved', true, false],
    ['edited draft and superseded save', 'saved', 'removed', true, false],
    ['changed session', 'saved', 'saved', true, true],
    ['confirmed removal during follow-up', 'saved', 'saved', true, false, true],
  ] as const)(
    'reconciles replacement after queued retention read: %s',
    async (name, firstResult, followUp, editDraft, changeSession, removeDuring = false) => {
      const userId = `round5-${name}`;
      const signInAs = (id: string) => {
        authStore.user = { id, email: 'test@example.com', avatar_url: null, preferences: null };
        authStore.setSession({ user: authStore.user });
      };
      signInAs(userId);
      const key = ttsKeys.settings(userId);
      const before = {
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: true,
        revocationGeneration: 0 as number | undefined,
      };
      const saved = {
        ...before,
        provider: 'openai',
        voiceId: 'alloy',
        model: 'gpt-realtime-2.1-mini',
      };
      const removed = { ...saved, hasApiKey: false, revocationGeneration: 1 };
      queryClient.setQueryData(key, before);
      const reads: Array<{
        resolve: (_value: typeof before) => void;
        reject: (_error: Error) => void;
        signal: AbortSignal;
      }> = [];
      const observer = new QueryObserver(queryClient, {
        queryKey: key,
        queryFn: ({ signal }) =>
          new Promise<typeof before>((resolve, reject) => reads.push({ resolve, reject, signal })),
        staleTime: Infinity,
        retry: false,
      });
      const data = ref(observer.getCurrentResult().data);
      const unsubscribe = observer.subscribe((result) => (data.value = result.data));
      wrapper.unmount();
      vi.mocked(useTTSSettingsQuery).mockReturnValue({
        data,
        isPending: ref(false),
        isError: ref(false),
        isFetching: ref(false),
        isStale: ref(false),
      } as never);
      wrapper = mountComponent();
      await flushPromises();
      let finishRetention!: () => void;
      vi.mocked(saveTTSSettings).mockImplementationOnce(
        () => new Promise((resolve) => (finishRetention = resolve)),
      );
      const retention = wrapper.vm.saveSettingsHandler();
      await flushPromises();
      wrapper.vm.ttsProvider = 'openai';
      wrapper.vm.ttsApiKeyInput = 'synthetic-submitted-draft';
      const replacement = wrapper.vm.saveSettingsHandler();
      let replacementSettled = false;
      void replacement.then(() => (replacementSettled = true));
      await flushPromises();
      expect(reads).toHaveLength(1);
      finishRetention();
      await flushPromises();
      expect(credentialMetadataRefreshQueued(queryClient, key)).toBe(true);
      expect(reads[0].signal.aborted).toBe(false);
      if (followUp === 'paused') onlineManager.setOnline(false);
      reads[0].resolve(firstResult === 'removed' ? removed : saved);
      await flushPromises();
      const settledBeforeFollowUp = replacementSettled;
      const noticeBeforeFollowUp = vi.mocked(Notify.create).mock.calls.length;
      const draftBeforeFollowUp = wrapper.vm.ttsApiKeyInput;
      if (followUp !== 'paused') {
        expect(reads).toHaveLength(2);
        expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
      }
      if (editDraft) {
        wrapper.vm.ttsApiKeyInput = 'synthetic-edited-draft';
        wrapper.vm.ttsVoiceId = 'echo';
      }
      if (changeSession) {
        signInAs('round5-other-subject');
        signInAs(userId);
      }
      if (removeDuring) {
        vi.mocked(deleteTTSSettingsKey).mockResolvedValueOnce({ success: true } as never);
        const removal = wrapper.vm.removeKeyHandler();
        await flushPromises();
        expect(reads[1].signal.aborted).toBe(true);
        expect(reads).toHaveLength(3);
        reads[2].resolve(removed);
        await removal;
      } else if (followUp === 'failed') reads[1].reject(new Error('synthetic read failure'));
      else if (followUp === 'missing-query') queryClient.removeQueries({ queryKey: key });
      else if (followUp !== 'paused') {
        reads[1].resolve(
          followUp === 'removed'
            ? removed
            : followUp === 'newer'
              ? { ...saved, revocationGeneration: 1 }
              : followUp === 'missing-generation'
                ? { ...saved, revocationGeneration: undefined }
                : saved,
        );
      }
      await Promise.all([retention, replacement]);
      await flushPromises();
      const queryState = queryClient.getQueryState(key);
      const finalDraft = wrapper.vm.ttsApiKeyInput;
      const finalVoice = wrapper.vm.ttsVoiceId;
      const notices = vi.mocked(Notify.create).mock.calls;
      onlineManager.setOnline(true);
      await queryClient.cancelQueries({ queryKey: key });
      unsubscribe();

      if (followUp !== 'paused') {
        expect(settledBeforeFollowUp).toBe(false);
        expect(noticeBeforeFollowUp).toBe(0);
        expect(draftBeforeFollowUp).toBe('synthetic-submitted-draft');
      }
      expect(saveTTSSettings).toHaveBeenCalledTimes(2);
      expect(saveTTSSettings).toHaveBeenLastCalledWith(
        'openai',
        'synthetic-submitted-draft',
        'alloy',
        'gpt-realtime-2.1-mini',
        userId,
        0,
        expect.any(Function),
      );
      if (followUp === 'failed') expect(queryState?.status).toBe('error');
      if (followUp === 'paused') expect(queryState?.fetchStatus).toBe('paused');
      if (followUp === 'missing-query') expect(queryState).toBeUndefined();
      const superseded = followUp === 'removed' || followUp === 'newer';
      const verified = followUp === 'saved';
      expect(finalDraft).toBe(
        editDraft ? 'synthetic-edited-draft' : verified ? '' : 'synthetic-submitted-draft',
      );
      if (editDraft) expect(finalVoice).toBe('echo');
      if (changeSession) expect(notices).toHaveLength(0);
      else if (removeDuring) {
        expect(notices).toHaveLength(1);
        expect(notices[0][0]).toEqual(
          expect.objectContaining({ type: 'positive', message: 'Saved TTS key removed' }),
        );
      } else {
        expect(notices).toHaveLength(1);
        expect(notices[0][0]).toEqual(
          expect.objectContaining({
            type: superseded || !verified ? 'warning' : 'positive',
            message: superseded
              ? 'The TTS save was superseded by a later change.'
              : verified
                ? 'TTS settings saved successfully'
                : 'The TTS save was acknowledged, but current settings could not be checked.',
          }),
        );
      }
      expect(JSON.stringify(notices)).not.toContain('synthetic-submitted-draft');
      expect(JSON.stringify(notices)).not.toContain('synthetic-edited-draft');
    },
  );

  it('reconciles a normal replacement without a queued retention read', async () => {
    const userId = 'round5-normal-replacement';
    authStore.user = { id: userId, email: 'test@example.com', avatar_url: null, preferences: null };
    authStore.setSession({ user: authStore.user });
    const key = ttsKeys.settings(userId);
    const before = {
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_v4',
      hasApiKey: true,
      revocationGeneration: 0,
    };
    const saved = {
      ...before,
      provider: 'openai',
      voiceId: 'alloy',
      model: 'gpt-realtime-2.1-mini',
    };
    queryClient.setQueryData(key, before);
    const fetchSettings = vi.fn().mockResolvedValue(saved);
    const observer = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: fetchSettings,
      staleTime: Infinity,
      retry: false,
    });
    const data = ref(observer.getCurrentResult().data);
    const unsubscribe = observer.subscribe((result) => (data.value = result.data));
    wrapper.unmount();
    vi.mocked(useTTSSettingsQuery).mockReturnValue({
      data,
      isPending: ref(false),
      isError: ref(false),
      isFetching: ref(false),
      isStale: ref(false),
    } as never);
    wrapper = mountComponent();
    await flushPromises();
    wrapper.vm.ttsProvider = 'openai';
    wrapper.vm.ttsApiKeyInput = 'synthetic-submitted-draft';
    await wrapper.vm.saveSettingsHandler();
    expect(fetchSettings).toHaveBeenCalledTimes(1);
    expect(wrapper.vm.ttsApiKeyInput).toBe('');
    expect(Notify.create).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'positive', message: 'TTS settings saved successfully' }),
    );
    unsubscribe();
  });

  it('cancels a pre-save settings GET before refetching a first save', async () => {
    authStore.user = {
      id: 'user-1',
      email: 'test@example.com',
      avatar_url: null,
      preferences: null,
    };
    authStore.setSession({ user: authStore.user });
    let resolveOld!: (_value: unknown) => void;
    const old = new Promise((resolve) => (resolveOld = resolve));
    const saved = {
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_v4',
      hasApiKey: true,
      revocationGeneration: null,
    };
    const fetchSettings = vi.fn().mockReturnValueOnce(old).mockResolvedValue(saved);
    queryClient.setQueryData(ttsKeys.settings('user-1'), { ...saved, hasApiKey: false });
    const observer = new QueryObserver(queryClient, {
      queryKey: ttsKeys.settings('user-1'),
      queryFn: fetchSettings,
      staleTime: Infinity,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    let acknowledge!: () => void;
    vi.mocked(saveTTSSettings).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          acknowledge = resolve;
        }),
    );
    wrapper.vm.ttsApiKeyInput = 'replacement';
    const save = wrapper.vm.saveSettingsHandler();
    await flushPromises();
    void observer.refetch();
    await flushPromises();
    acknowledge();
    await save;
    resolveOld({ ...saved, hasApiKey: false });
    await flushPromises();
    expect(fetchSettings).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryData(ttsKeys.settings('user-1'))).toEqual(saved);
    unsubscribe();
  });

  it('uses an equal structurally shared post-save response and reports a superseded TTS save', async () => {
    const userId = 'tts-equal-structural-sharing';
    authStore.user = { id: userId, email: 'test@example.com', avatar_url: null, preferences: null };
    authStore.setSession({ user: authStore.user });
    const key = ttsKeys.settings(userId);
    const original = {
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_v4',
      hasApiKey: true,
      revocationGeneration: 1,
    };
    queryClient.setQueryData(key, original);
    const observer = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: async () => structuredClone(original),
      staleTime: Infinity,
      retry: false,
    });
    const data = ref(observer.getCurrentResult().data);
    const unsubscribe = observer.subscribe((result) => {
      data.value = result.data;
    });
    wrapper.unmount();
    vi.mocked(useTTSSettingsQuery).mockReturnValue({
      data,
      isPending: ref(false),
      isError: ref(false),
      isSuccess: ref(true),
      isFetching: ref(false),
    } as never);
    wrapper = mountComponent();
    await flushPromises();
    const before = queryClient.getQueryData(key);
    wrapper.vm.ttsApiKeyInput = 'synthetic-key';
    wrapper.vm.ttsModel = 'eleven_multilingual_v2';
    await wrapper.vm.saveSettingsHandler();
    await flushPromises();
    expect(queryClient.getQueryData(key)).toBe(before);
    wrapper.vm.ttsProvider = 'openai';
    wrapper.vm.ttsProvider = 'elevenlabs';
    expect(wrapper.vm.ttsModel).toBe('eleven_v4');
    expect(Notify.create).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: 'TTS settings saved successfully' }),
    );
    expect(Notify.create).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('superseded') }),
    );
    unsubscribe();
  });

  describe('ttsApiKeyLabel computed', () => {
    it('returns ElevenLabs label for elevenlabs provider', () => {
      wrapper.vm.ttsProvider = 'elevenlabs';
      expect(wrapper.vm.ttsApiKeyLabel).toBe('ElevenLabs API Key');
    });

    it('returns OpenAI label for openai provider', () => {
      wrapper.vm.ttsProvider = 'openai';
      expect(wrapper.vm.ttsApiKeyLabel).toBe('OpenAI API Key');
    });

    it('returns Google AI label for gemini provider', () => {
      wrapper.vm.ttsProvider = 'gemini';
      expect(wrapper.vm.ttsApiKeyLabel).toBe('Google AI API Key');
    });
  });

  describe('ttsApiKeyHint computed', () => {
    it('returns ElevenLabs hint for elevenlabs provider', () => {
      wrapper.vm.ttsProvider = 'elevenlabs';
      expect(wrapper.vm.ttsApiKeyHint).toBe('Your ElevenLabs API key');
    });

    it('returns OpenAI hint for openai provider', () => {
      wrapper.vm.ttsProvider = 'openai';
      expect(wrapper.vm.ttsApiKeyHint).toBe('Your OpenAI API key (sk-...)');
    });

    it('returns Google hint for gemini provider', () => {
      wrapper.vm.ttsProvider = 'gemini';
      expect(wrapper.vm.ttsApiKeyHint).toBe('Your Google AI Studio API key');
    });
  });

  describe('canSaveTTS computed', () => {
    it('returns false when user is not authenticated', () => {
      authStore.user = null;
      authStore.setSession(null);
      expect(wrapper.vm.canSaveTTS).toBe(false);
    });

    it('returns true when user id is available', () => {
      authStore.user = {
        id: 'user-1',
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      expect(wrapper.vm.canSaveTTS).toBe(true);
    });
  });

  describe('isAuthenticated computed', () => {
    it('returns false when not authenticated', () => {
      expect(wrapper.vm.isAuthenticated).toBe(false);
    });

    it('returns true when authenticated', () => {
      authStore.user = {
        id: 'user-1',
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      authStore.setSession({ user: authStore.user });
      expect(wrapper.vm.isAuthenticated).toBe(true);
    });
  });

  describe('TTS provider watcher', () => {
    it('sets default voice and model for openai when changing to openai', async () => {
      wrapper.vm.ttsProvider = 'openai';
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.ttsVoiceId).toBe('alloy');
      expect(wrapper.vm.ttsModel).toBe('gpt-realtime-2.1-mini');
    });

    it('sets default voice and model for gemini when changing to gemini', async () => {
      wrapper.vm.ttsProvider = 'gemini';
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.ttsVoiceId).toBe('Kore');
      expect(wrapper.vm.ttsModel).toBe('gemini-3.8-flash-tts');
    });

    it('resets an openai voice and model to the elevenlabs defaults when switching back', async () => {
      wrapper.vm.ttsProvider = 'openai';
      await wrapper.vm.$nextTick();
      wrapper.vm.ttsProvider = 'elevenlabs';
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.ttsVoiceId).toBe('ErXwobaYiN019PkySvjV');
      expect(wrapper.vm.ttsModel).toBe('eleven_v4');
    });

    it('does not carry an elevenlabs model or voice into openai', async () => {
      wrapper.vm.ttsModel = 'eleven_multilingual_v2';
      wrapper.vm.ttsVoiceId = 'custom-elevenlabs-voice';
      wrapper.vm.ttsProvider = 'openai';
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.ttsModel).toBe('gpt-realtime-2.1-mini');
      expect(wrapper.vm.ttsVoiceId).toBe('alloy');
    });

    it('clears a key typed for the previous provider on a provider switch', async () => {
      wrapper.vm.ttsApiKeyInput = 'typed-for-elevenlabs';
      wrapper.vm.ttsProvider = 'openai';
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.ttsApiKeyInput).toBe('');
    });

    it('restores the saved voice and model when switching away from the saved provider and back', async () => {
      settingsData.value = {
        provider: 'openai',
        voiceId: 'marin',
        model: 'gpt-realtime-2.1-mini',
        hasApiKey: true,
      };
      await flushPromises();

      expect(wrapper.vm.ttsProvider).toBe('openai');
      expect(wrapper.vm.ttsVoiceId).toBe('marin');
      expect(wrapper.vm.ttsModel).toBe('gpt-realtime-2.1-mini');

      wrapper.vm.ttsProvider = 'gemini';
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.ttsVoiceId).toBe('Kore');
      expect(wrapper.vm.ttsModel).toBe('gemini-3.8-flash-tts');

      wrapper.vm.ttsProvider = 'openai';
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.ttsVoiceId).toBe('marin');
      expect(wrapper.vm.ttsModel).toBe('gpt-realtime-2.1-mini');

      // Because the form is back to the saved state, a subsequent refetch applies cleanly.
      settingsData.value = {
        provider: 'openai',
        voiceId: 'cedar',
        model: 'gpt-realtime-2.1-mini',
        hasApiKey: true,
      };
      await flushPromises();
      expect(wrapper.vm.ttsVoiceId).toBe('cedar');
    });
  });

  describe('registry-backed options', () => {
    it('renders one provider option per registry provider', () => {
      expect(wrapper.vm.ttsProviderOptions).toEqual([
        { label: 'ElevenLabs', value: 'elevenlabs' },
        { label: 'OpenAI', value: 'openai' },
        { label: 'Google Gemini', value: 'gemini' },
      ]);
    });

    it('renders the elevenlabs models with the default marked', () => {
      expect(wrapper.vm.ttsModelOptions).toEqual([
        { label: 'Eleven v4 (default)', value: 'eleven_v4' },
        { label: 'Eleven Multilingual v2', value: 'eleven_multilingual_v2' },
      ]);
    });

    it('renders the single OpenAI model as the only choice', async () => {
      wrapper.vm.ttsProvider = 'openai';
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.ttsModelOptions).toEqual([
        { label: 'GPT Realtime 2.1 Mini (default)', value: 'gpt-realtime-2.1-mini' },
      ]);
    });

    it('renders the gemini models with the default marked', async () => {
      wrapper.vm.ttsProvider = 'gemini';
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.ttsModelOptions).toEqual([
        { label: 'Gemini 3.8 Flash TTS (default)', value: 'gemini-3.8-flash-tts' },
        { label: 'Gemini 3.8 Flash-Lite TTS', value: 'gemini-3.8-flash-lite-tts' },
      ]);
    });

    it('keeps elevenlabs voice free-form (no option list)', () => {
      expect(wrapper.vm.ttsVoiceOptions).toBeNull();
    });

    it('renders the official OpenAI voice list', async () => {
      wrapper.vm.ttsProvider = 'openai';
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.ttsVoiceOptions?.map((option) => option.value)).toEqual([
        'alloy',
        'ash',
        'ballad',
        'coral',
        'echo',
        'sage',
        'shimmer',
        'verse',
        'marin',
        'cedar',
      ]);
    });

    it('renders the official Gemini voices without the removed Iocaste', async () => {
      wrapper.vm.ttsProvider = 'gemini';
      await wrapper.vm.$nextTick();
      const values = wrapper.vm.ttsVoiceOptions?.map((option) => option.value) ?? [];
      expect(values).toHaveLength(30);
      expect(values).toContain('Kore');
      expect(values).not.toContain('Iocaste');
    });
  });

  describe('TTS settings query sync', () => {
    it('hydrates the local TTS form from loaded query data', async () => {
      settingsData.value = {
        provider: 'elevenlabs',
        voiceId: 'voice-123',
        model: 'eleven_multilingual_v2',
        hasApiKey: true,
      };
      await flushPromises();

      expect(wrapper.vm.ttsProvider).toBe('elevenlabs');
      expect(wrapper.vm.ttsVoiceId).toBe('voice-123');
      expect(wrapper.vm.ttsModel).toBe('eleven_multilingual_v2');
      expect(wrapper.vm.hasSavedKeyForSelectedProvider).toBe(true);
    });

    it('resolves an unsupported stored model to the registry default', async () => {
      settingsData.value = {
        provider: 'elevenlabs',
        voiceId: 'voice-123',
        model: 'eleven_turbo_v2',
        hasApiKey: true,
      };
      await flushPromises();

      expect(wrapper.vm.ttsModel).toBe('eleven_v4');
    });

    it('does not clobber an in-progress model edit when the query refetches', async () => {
      await flushPromises();

      wrapper.vm.ttsModel = 'eleven_multilingual_v2';
      await wrapper.vm.$nextTick();

      settingsData.value = {
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: true,
      };
      await flushPromises();

      expect(wrapper.vm.ttsModel).toBe('eleven_multilingual_v2');
    });

    it('falls back to elevenlabs when loaded query data has no provider', async () => {
      settingsData.value = {
        provider: null,
        voiceId: 'voice-abc',
        model: null,
        hasApiKey: false,
      };
      await flushPromises();

      expect(wrapper.vm.ttsProvider).toBe('elevenlabs');
    });

    it('applies the deferred saved selection once the entered key is cleared', async () => {
      // The GET is still pending (data null) while the user types a key.
      wrapper.vm.ttsApiKeyInput = 'typed-key';
      await wrapper.vm.$nextTick();

      settingsData.value = {
        provider: 'elevenlabs',
        voiceId: 'saved-custom-voice',
        model: 'eleven_multilingual_v2',
        hasApiKey: true,
      };
      await flushPromises();

      // Hydration is skipped over the unsaved key; defaults remain.
      expect(wrapper.vm.ttsVoiceId).toBe('ErXwobaYiN019PkySvjV');
      expect(wrapper.vm.ttsModel).toBe('eleven_v4');

      wrapper.vm.ttsApiKeyInput = '';
      await flushPromises();

      expect(wrapper.vm.ttsProvider).toBe('elevenlabs');
      expect(wrapper.vm.ttsVoiceId).toBe('saved-custom-voice');
      expect(wrapper.vm.ttsModel).toBe('eleven_multilingual_v2');
    });
  });

  describe('saved key for the selected provider', () => {
    const SAVED_ELEVENLABS = {
      provider: 'elevenlabs',
      voiceId: 'ErXwobaYiN019PkySvjV',
      model: 'eleven_v4',
      hasApiKey: true,
    };

    const seedSettings = async (
      settings: unknown,
      mutate: ReturnType<typeof vi.fn> = vi.fn(),
    ): Promise<void> => {
      // The component captures `mutate` at setup, so install the mock before mounting.
      vi.mocked(saveTTSSettings).mockImplementation(mutate as never);
      settingsData.value = null;
      wrapper.unmount();
      wrapper = mountComponent();
      settingsData.value = settings;
      await flushPromises();
    };

    const signIn = () => {
      authStore.user = {
        id: 'user-1',
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
    };

    it('enables saving a same-provider model change without a new key', async () => {
      const mutate = vi.fn();
      await seedSettings(SAVED_ELEVENLABS, mutate);
      signIn();
      await flushPromises();

      wrapper.vm.ttsModel = 'eleven_multilingual_v2';
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.hasSavedKeyForSelectedProvider).toBe(true);
      expect(wrapper.find('[data-testid="tts-save"]').attributes('disabled')).toBeUndefined();

      await wrapper.vm.saveSettingsHandler();

      expect(mutate).toHaveBeenCalledTimes(1);
      expect(mutate).toHaveBeenCalledWith(
        'elevenlabs',
        undefined,
        'ErXwobaYiN019PkySvjV',
        'eleven_multilingual_v2',
        'user-1',
        null,
        expect.any(Function),
      );
    });

    it('does not treat a saved ElevenLabs key as a key for an unsaved OpenAI selection', async () => {
      const mutate = vi.fn();
      await seedSettings(SAVED_ELEVENLABS, mutate);
      signIn();
      await flushPromises();

      wrapper.vm.ttsProvider = 'openai';
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.hasSavedKeyForSelectedProvider).toBe(false);
      expect(wrapper.find('[data-testid="tts-save"]').attributes('disabled')).toBeDefined();
      expect(wrapper.text()).toContain('Not configured');

      await wrapper.vm.saveSettingsHandler();

      expect(mutate).not.toHaveBeenCalled();
      expect(Notify.create).toHaveBeenCalledWith({
        type: 'negative',
        message: 'Please enter an API key',
        position: 'top',
      });
    });

    it('treats a cleared key input as blank and retains the saved key', async () => {
      const mutate = vi.fn();
      await seedSettings(SAVED_ELEVENLABS, mutate);
      signIn();
      await flushPromises();

      // q-input clearable can write null despite the string ref type.
      wrapper.vm.ttsApiKeyInput = null as unknown as string;
      await wrapper.vm.$nextTick();

      expect(wrapper.find('[data-testid="tts-save"]').attributes('disabled')).toBeUndefined();

      await wrapper.vm.saveSettingsHandler();

      const [payload] = mutate.mock.calls[0] as [Record<string, unknown>, unknown];
      expect(payload).not.toHaveProperty('apiKey');
    });

    it('shows the retention hint only for the provider that has a saved key', async () => {
      await seedSettings(SAVED_ELEVENLABS);
      await flushPromises();

      expect(wrapper.vm.ttsApiKeyHint).toContain('Leave blank to keep the saved ElevenLabs key');

      wrapper.vm.ttsProvider = 'openai';
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.ttsApiKeyHint).not.toContain('Leave blank');
    });

    it('keeps a voice edit made while a save is in flight after the refetch', async () => {
      const pending: { resolve?: () => void } = {};
      const mutate = vi.fn(
        () =>
          new Promise<{ success: boolean }>((resolve) => {
            pending.resolve = () => resolve({ success: true });
          }),
      );
      await seedSettings(SAVED_ELEVENLABS, mutate);
      signIn();
      await flushPromises();

      wrapper.vm.ttsModel = 'eleven_multilingual_v2';
      void wrapper.vm.saveSettingsHandler();
      await flushPromises();
      expect(pending.resolve).toBeDefined();

      // Inputs stay editable during the request; this edit was not submitted.
      wrapper.vm.ttsVoiceId = 'voice-edited-during-save';
      await wrapper.vm.$nextTick();

      pending.resolve?.();
      await flushPromises();

      // Invalidation refetch: the submitted model with the original voice.
      settingsData.value = { ...SAVED_ELEVENLABS, model: 'eleven_multilingual_v2' };
      await flushPromises();

      expect(wrapper.vm.ttsModel).toBe('eleven_multilingual_v2');
      expect(wrapper.vm.ttsVoiceId).toBe('voice-edited-during-save');
    });

    it('keeps the submitted selection while the post-save refetch is pending', async () => {
      const pending: { resolve?: () => void } = {};
      const mutate = vi.fn(
        () =>
          new Promise<{ success: boolean }>((resolve) => {
            pending.resolve = () => resolve({ success: true });
          }),
      );
      await seedSettings(SAVED_ELEVENLABS, mutate);
      signIn();
      await flushPromises();

      wrapper.vm.ttsApiKeyInput = 'replacement-key';
      wrapper.vm.ttsModel = 'eleven_multilingual_v2';
      void wrapper.vm.saveSettingsHandler();
      await flushPromises();

      // The unverified refresh must not clobber the submitted selection.
      pending.resolve?.();
      await flushPromises();

      expect(wrapper.vm.ttsModel).toBe('eleven_multilingual_v2');

      settingsData.value = { ...SAVED_ELEVENLABS, model: 'eleven_multilingual_v2' };
      await flushPromises();

      expect(wrapper.vm.ttsModel).toBe('eleven_multilingual_v2');
    });

    it('does not mark a provider switch made during a save as saved', async () => {
      const pending: { resolve?: () => void } = {};
      const mutate = vi.fn(
        () =>
          new Promise<{ success: boolean }>((resolve) => {
            pending.resolve = () => resolve({ success: true });
          }),
      );
      await seedSettings(SAVED_ELEVENLABS, mutate);
      signIn();
      await flushPromises();

      wrapper.vm.ttsModel = 'eleven_multilingual_v2';
      void wrapper.vm.saveSettingsHandler();
      await flushPromises();

      wrapper.vm.ttsProvider = 'openai';
      await wrapper.vm.$nextTick();

      pending.resolve?.();
      await flushPromises();

      settingsData.value = { ...SAVED_ELEVENLABS, model: 'eleven_multilingual_v2' };
      await flushPromises();

      expect(wrapper.vm.ttsProvider).toBe('openai');
      expect(wrapper.vm.ttsModel).toBe('gpt-realtime-2.1-mini');
    });

    it('does not move a key typed while the settings GET is pending to another provider', async () => {
      const mutate = vi.fn();
      await seedSettings(null, mutate);

      wrapper.vm.ttsApiKeyInput = 'eleven-key-typed';
      await wrapper.vm.$nextTick();

      settingsData.value = {
        provider: 'openai',
        voiceId: 'alloy',
        model: 'gpt-realtime-2.1-mini',
        hasApiKey: true,
      };
      await flushPromises();

      expect(wrapper.vm.ttsProvider).toBe('elevenlabs');
      expect(wrapper.vm.ttsApiKeyInput).toBe('eleven-key-typed');
      expect(wrapper.vm.ttsModel).toBe('eleven_v4');
      expect(wrapper.vm.ttsVoiceId).toBe('ErXwobaYiN019PkySvjV');
      expect(wrapper.vm.hasSavedKeyForSelectedProvider).toBe(false);
    });

    it('does not clear a newer key typed while the save is in flight', async () => {
      const pending: { resolve?: () => void } = {};
      const mutate = vi.fn(
        () =>
          new Promise<{ success: boolean }>((resolve) => {
            pending.resolve = () => resolve({ success: true });
          }),
      );
      await seedSettings(SAVED_ELEVENLABS, mutate);
      signIn();
      await flushPromises();

      wrapper.vm.ttsApiKeyInput = 'submitted-key';
      void wrapper.vm.saveSettingsHandler();
      await flushPromises();
      expect(pending.resolve).toBeDefined();

      wrapper.vm.ttsApiKeyInput = 'newer-key';
      await wrapper.vm.$nextTick();

      pending.resolve?.();
      await flushPromises();

      expect(wrapper.vm.ttsApiKeyInput).toBe('newer-key');
    });

    it('does not clear an identical key newly typed for a different TTS provider', async () => {
      const pending: { resolve?: () => void } = {};
      const mutate = vi.fn(
        () =>
          new Promise<{ success: boolean }>((resolve) => {
            pending.resolve = () => resolve({ success: true });
          }),
      );
      await seedSettings(SAVED_ELEVENLABS, mutate);
      signIn();
      wrapper.vm.ttsApiKeyInput = 'same-key';
      const save = wrapper.vm.saveSettingsHandler();
      await flushPromises();
      wrapper.vm.ttsProvider = 'openai';
      wrapper.vm.ttsApiKeyInput = 'same-key';
      pending.resolve?.();
      await save;
      expect(wrapper.vm.ttsProvider).toBe('openai');
      expect(wrapper.vm.ttsApiKeyInput).toBe('same-key');
      expect(Notify.create).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'positive' }));
    });

    it('does not clear a TTS draft edited only in whitespace while save is pending', async () => {
      const pending: { resolve?: () => void } = {};
      const mutate = vi.fn(
        () =>
          new Promise<{ success: boolean }>((resolve) => {
            pending.resolve = () => resolve({ success: true });
          }),
      );
      await seedSettings(SAVED_ELEVENLABS, mutate);
      signIn();
      wrapper.vm.ttsApiKeyInput = ' synthetic-key ';
      const save = wrapper.vm.saveSettingsHandler();
      await flushPromises();
      wrapper.vm.ttsApiKeyInput = 'synthetic-key';
      pending.resolve?.();
      await save;
      expect(wrapper.vm.ttsApiKeyInput).toBe('synthetic-key');
    });

    it('retains the draft when the post-save refresh has no verified query', async () => {
      await seedSettings(SAVED_ELEVENLABS);
      signIn();
      await flushPromises();
      wrapper.vm.ttsApiKeyInput = 'synthetic-key';
      wrapper.vm.ttsModel = 'eleven_multilingual_v2';
      vi.spyOn(queryClient, 'invalidateQueries').mockImplementationOnce(async () => {
        settingsData.value = {
          provider: 'openai',
          voiceId: 'alloy',
          model: 'gpt-realtime-2.1-mini',
          hasApiKey: true,
          revocationGeneration: null,
        };
        await flushPromises();
      });
      await wrapper.vm.saveSettingsHandler();
      await flushPromises();
      expect(wrapper.vm.ttsApiKeyInput).toBe('synthetic-key');
      expect(Notify.create).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'warning',
          message: 'The TTS save was acknowledged, but current settings could not be checked.',
        }),
      );
      // The display snapshot still supplies the saved selection when switching.
      wrapper.vm.ttsProvider = 'openai';
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.ttsProvider).toBe('openai');
      expect(wrapper.vm.ttsModel).toBe('gpt-realtime-2.1-mini');
    });

    it('clears an unchanged submitted key after success so later hydration applies', async () => {
      const mutate = vi.fn().mockResolvedValue({ success: true });
      await seedSettings(null, mutate);
      signIn();

      const key = ttsKeys.settings('user-1');
      const saved = { ...SAVED_ELEVENLABS, revocationGeneration: null };
      queryClient.setQueryData(key, { ...saved, hasApiKey: false });
      const observer = new QueryObserver(queryClient, {
        queryKey: key,
        queryFn: async () => saved,
        staleTime: Infinity,
        retry: false,
      });
      const unsubscribe = observer.subscribe(() => {});
      wrapper.vm.ttsApiKeyInput = 'first-key';
      await wrapper.vm.saveSettingsHandler();

      expect(wrapper.vm.ttsApiKeyInput).toBe('');
      unsubscribe();

      settingsData.value = { ...SAVED_ELEVENLABS, model: 'eleven_multilingual_v2' };
      await flushPromises();

      expect(wrapper.vm.ttsModel).toBe('eleven_multilingual_v2');
    });
  });

  describe('saveSettingsHandler', () => {
    it('shows a sign-in notification when no authenticated user is available', async () => {
      authStore.user = null;
      authStore.setSession(null);
      wrapper.vm.ttsApiKeyInput = 'tts-key';

      await wrapper.vm.saveSettingsHandler();

      expect(Notify.create).toHaveBeenCalledWith({
        type: 'negative',
        message: 'Please sign in to save TTS settings',
        position: 'top',
      });
    });

    it('requires an API key before saving TTS settings', async () => {
      authStore.user = {
        id: 'user-1',
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      wrapper.vm.ttsApiKeyInput = '';

      await wrapper.vm.saveSettingsHandler();

      expect(Notify.create).toHaveBeenCalledWith({
        type: 'negative',
        message: 'Please enter an API key',
        position: 'top',
      });
    });

    it('passes the save payload and retains the draft when status cannot be checked', async () => {
      const mutate = vi.fn().mockResolvedValue({ success: true });

      wrapper.unmount();
      vi.mocked(saveTTSSettings).mockImplementation(mutate as never);
      wrapper = mountComponent();

      authStore.user = {
        id: 'user-1',
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      wrapper.vm.ttsProvider = 'elevenlabs';
      wrapper.vm.ttsApiKeyInput = 'tts-key';
      wrapper.vm.ttsVoiceId = '';
      wrapper.vm.ttsModel = '';

      await wrapper.vm.saveSettingsHandler();

      expect(mutate).toHaveBeenCalledWith(
        'elevenlabs',
        'tts-key',
        undefined,
        undefined,
        'user-1',
        null,
        expect.any(Function),
      );
      expect(Notify.create).toHaveBeenCalledWith({
        type: 'warning',
        message: 'The TTS save was acknowledged, but current settings could not be checked.',
        position: 'top',
      });
      expect(wrapper.vm.ttsApiKeyInput).toBe('tts-key');
    });

    it('shows a fallback error when the mutation fails with a non-Error value', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const mutate = vi.fn().mockRejectedValue('boom');

      wrapper.unmount();
      vi.mocked(saveTTSSettings).mockImplementation(mutate as never);
      wrapper = mountComponent();

      authStore.user = {
        id: 'user-1',
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      wrapper.vm.ttsApiKeyInput = 'tts-key';

      await wrapper.vm.saveSettingsHandler();

      expect(consoleErrorSpy).not.toHaveBeenCalled();
      expect(Notify.create).toHaveBeenCalledWith({
        type: 'negative',
        message: 'Failed to save TTS settings',
        position: 'top',
      });
      expect(Notify.create).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'positive' }));
    });

    it('does not log or display an untrusted error containing the submitted key', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const saveError = new Error('submitted-key-sentinel');
        const mutate = vi.fn().mockRejectedValue(saveError);

        wrapper.unmount();
        vi.mocked(saveTTSSettings).mockImplementation(mutate as never);
        wrapper = mountComponent();

        authStore.user = {
          id: 'user-1',
          email: 'test@example.com',
          avatar_url: null,
          preferences: null,
        };
        wrapper.vm.ttsApiKeyInput = 'tts-key';

        await wrapper.vm.saveSettingsHandler();

        expect(consoleErrorSpy).not.toHaveBeenCalled();
        expect(Notify.create).toHaveBeenCalledWith({
          type: 'negative',
          message: 'Failed to save TTS settings',
          position: 'top',
        });
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });
  });

  describe('API key visibility toggles', () => {
    it('showTtsApiKey defaults to false (password input)', () => {
      expect(wrapper.vm.showTtsApiKey).toBe(false);
    });

    it('showTtsApiKey can be set to true', async () => {
      wrapper.vm.showTtsApiKey = true;
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.showTtsApiKey).toBe(true);
    });
  });

  describe('currentUserId computed', () => {
    it('returns user id when user is set', () => {
      authStore.user = {
        id: 'user-from-profile',
        email: 'a@b.com',
        avatar_url: null,
        preferences: null,
      };
      expect(wrapper.vm.currentUserId).toBe('user-from-profile');
    });

    it('falls back to session user id when user object has no id', () => {
      authStore.user = null;
      authStore.setSession({ user: { id: 'session-user-id', email: 'x@y.com' } });
      expect(wrapper.vm.currentUserId).toBe('session-user-id');
    });

    it('returns null when neither user nor session is set', () => {
      authStore.user = null;
      authStore.setSession(null);
      expect(wrapper.vm.currentUserId).toBeNull();
    });
  });
  describe('credential operation state', () => {
    it('captures the TTS generation at click before delayed auth resolves', async () => {
      const userId = 'tts-captured-generation';
      authStore.user = {
        id: userId,
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      authStore.setSession({ user: authStore.user });
      settingsData.value = {
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: true,
        revocationGeneration: 7,
      };
      await flushPromises();
      const actual =
        await vi.importActual<typeof import('@/services/ttsService')>('@/services/ttsService');
      vi.mocked(saveTTSSettings).mockImplementationOnce(actual.saveTTSSettings);
      let resolveAuth!: (_value: Awaited<ReturnType<typeof fetchAuthSession>>) => void;
      vi.mocked(fetchAuthSession).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAuth = resolve;
          }),
      );
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      vi.stubGlobal('fetch', fetchMock);
      wrapper.vm.ttsApiKeyInput = 'synthetic-key';
      const saving = wrapper.vm.saveSettingsHandler();
      await flushPromises();
      settingsData.value = { ...(settingsData.value as object), revocationGeneration: 8 };
      resolveAuth({
        tokens: { idToken: { toString: () => 'synthetic-token', payload: { sub: userId } } },
      } as never);
      await saving;
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
        apiKey: 'synthetic-key',
        expectedGeneration: '7',
      });
    });

    it('a stale TTS save keeps its draft, refreshes settings, and does not retry', async () => {
      const userId = 'tts-stale-save';
      authStore.user = {
        id: userId,
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      authStore.setSession({ user: authStore.user });
      vi.mocked(saveTTSSettings).mockRejectedValueOnce(new CredentialMutationRejected(409));
      wrapper.vm.ttsApiKeyInput = 'synthetic-draft';
      const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
      await wrapper.vm.saveSettingsHandler();
      expect(saveTTSSettings).toHaveBeenCalledTimes(1);
      expect(wrapper.vm.ttsApiKeyInput).toBe('synthetic-draft');
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: ttsKeys.settings(userId),
        exact: true,
      });
    });

    it('identifies the saved TTS slot separately from a different selected provider', async () => {
      const userId = 'tts-different-selected-provider';
      authStore.user = {
        id: userId,
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      authStore.setSession({ user: authStore.user });
      settingsData.value = {
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: true,
      };
      await flushPromises();
      wrapper.vm.ttsProvider = 'openai';
      await flushPromises();
      expect(wrapper.text()).toContain(
        'Remove affects the saved TTS key regardless of the provider selected above',
      );
      expect(wrapper.text()).toContain('Saved key provider: ElevenLabs');
      await wrapper.vm.removeKeyHandler();
      expect(deleteTTSSettingsKey).toHaveBeenCalledWith(userId, expect.any(Function));
    });

    it('offers provider-neutral TTS removal when saved provider is unknown', async () => {
      const userId = 'tts-unknown-saved-provider';
      authStore.user = {
        id: userId,
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      authStore.setSession({ user: authStore.user });
      wrapper.unmount();
      vi.mocked(useTTSSettingsQuery).mockReturnValue({
        data: ref(null),
        isPending: ref(false),
        isError: ref(true),
        isSuccess: ref(false),
        isFetching: ref(false),
      } as never);
      wrapper = mountComponent();
      await flushPromises();
      expect(wrapper.text()).toContain(
        'Remove affects the saved TTS key regardless of the provider selected above',
      );
      expect(wrapper.text()).not.toContain('Saved key provider:');
      expect(wrapper.find('[data-testid="tts-remove-key"]').attributes('disabled')).toBeUndefined();
      await wrapper.vm.removeKeyHandler();
      expect(deleteTTSSettingsKey).toHaveBeenCalledWith(userId, expect.any(Function));
    });

    it('a pre-delete GET and old TTS save acknowledgement cannot restore stale metadata', async () => {
      const userId = 'tts-stale-get';
      authStore.user = {
        id: userId,
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      authStore.setSession({ user: authStore.user });
      let resolveOldGet!: (_value: unknown) => void;
      const oldGet = new Promise((resolve) => {
        resolveOldGet = resolve;
      });
      const fresh = {
        provider: 'elevenlabs',
        model: 'eleven_v4',
        voiceId: 'ErXwobaYiN019PkySvjV',
        hasApiKey: false,
        revocationGeneration: 1,
      };
      const fetchSettings = vi.fn().mockReturnValueOnce(oldGet).mockResolvedValue(fresh);
      queryClient.setQueryData(ttsKeys.settings(userId), {
        ...fresh,
        hasApiKey: true,
        revocationGeneration: null,
      });
      settingsData.value = { ...fresh, hasApiKey: true, revocationGeneration: null };
      const observer = new QueryObserver(queryClient, {
        queryKey: ttsKeys.settings(userId),
        queryFn: fetchSettings,
        staleTime: Infinity,
        retry: false,
      });
      const unsubscribe = observer.subscribe(() => {});
      let resolveSave!: () => void;
      vi.mocked(saveTTSSettings).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSave = resolve;
          }),
      );
      wrapper.vm.ttsApiKeyInput = 'old-draft';
      const oldSave = wrapper.vm.saveSettingsHandler();
      await flushPromises();
      void observer.refetch();
      await flushPromises();
      await wrapper.vm.removeKeyHandler();
      resolveOldGet({ ...fresh, hasApiKey: true, revocationGeneration: null });
      resolveSave();
      await oldSave;
      await flushPromises();
      expect(queryClient.getQueryData(ttsKeys.settings(userId))).toEqual(fresh);
      expect(wrapper.vm.ttsApiKeyInput).toBe('old-draft');
      unsubscribe();
    });

    it.each([undefined, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1', {}])(
      'does not send a key with missing or malformed TTS generation %s',
      async (generation) => {
        authStore.user = {
          id: 'user-metadata',
          email: 'test@example.com',
          avatar_url: null,
          preferences: null,
        };
        authStore.setSession({ user: authStore.user });
        const rawData = ref({
          provider: 'elevenlabs',
          voiceId: 'ErXwobaYiN019PkySvjV',
          model: 'eleven_v4',
          hasApiKey: true,
          revocationGeneration: generation,
        });
        wrapper.unmount();
        vi.mocked(useTTSSettingsQuery).mockReturnValue({
          data: rawData,
          isPending: ref(false),
          isError: ref(false),
          isSuccess: ref(true),
          isFetching: ref(false),
        } as never);
        wrapper = mountComponent();
        await flushPromises();
        wrapper.vm.ttsApiKeyInput = 'synthetic-key';
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
        await wrapper.vm.saveSettingsHandler();
        expect(saveTTSSettings).not.toHaveBeenCalled();
        expect(wrapper.vm.ttsApiKeyInput).toBe('synthetic-key');
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ttsKeys.settings('user-metadata') });
        rawData.value.revocationGeneration = 2;
        await flushPromises();
        expect(saveTTSSettings).not.toHaveBeenCalled();
        await wrapper.vm.saveSettingsHandler();
        expect(saveTTSSettings).toHaveBeenCalledWith(
          'elevenlabs',
          'synthetic-key',
          expect.any(String),
          expect.any(String),
          'user-metadata',
          2,
          expect.any(Function),
        );
      },
    );

    it('retains a same-provider TTS key when the fence generation is known', async () => {
      authStore.user = {
        id: 'user-blank-metadata',
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      authStore.setSession({ user: authStore.user });
      wrapper.unmount();
      vi.mocked(useTTSSettingsQuery).mockReturnValue({
        data: ref({
          provider: 'elevenlabs',
          voiceId: 'ErXwobaYiN019PkySvjV',
          model: 'eleven_v4',
          hasApiKey: true,
          revocationGeneration: null,
        }),
        isPending: ref(false),
        isError: ref(false),
        isSuccess: ref(true),
        isFetching: ref(false),
      } as never);
      wrapper = mountComponent();
      await flushPromises();
      await wrapper.vm.saveSettingsHandler();
      expect(saveTTSSettings).toHaveBeenCalledWith(
        'elevenlabs',
        undefined,
        expect.any(String),
        expect.any(String),
        'user-blank-metadata',
        null,
        expect.any(Function),
      );
    });

    it.each(['save', 'blank', 'remove'] as const)(
      'does not dispatch TTS %s after A→B→A during authentication',
      async (operation) => {
        const userId = `tts-aba-${operation}`;
        const signInAs = (id: string) => {
          authStore.user = { id, email: `${id}@example.com`, avatar_url: null, preferences: null };
          authStore.setSession({ user: authStore.user });
        };
        signInAs(userId);
        settingsData.value = {
          provider: 'elevenlabs',
          voiceId: 'ErXwobaYiN019PkySvjV',
          model: 'eleven_v4',
          hasApiKey: true,
        };
        await flushPromises();
        const actual =
          await vi.importActual<typeof import('@/services/ttsService')>('@/services/ttsService');
        let resolveAuth!: (_value: Awaited<ReturnType<typeof fetchAuthSession>>) => void;
        vi.mocked(fetchAuthSession).mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveAuth = resolve;
            }),
        );
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        if (operation === 'remove') {
          vi.mocked(deleteTTSSettingsKey).mockImplementationOnce(actual.deleteTTSSettingsKey);
        } else {
          vi.mocked(saveTTSSettings).mockImplementationOnce(actual.saveTTSSettings);
          wrapper.vm.ttsApiKeyInput = operation === 'save' ? 'synthetic-key' : '';
        }
        const pending =
          operation === 'remove' ? wrapper.vm.removeKeyHandler() : wrapper.vm.saveSettingsHandler();
        await flushPromises();
        expect(fetchAuthSession).toHaveBeenCalledTimes(1);
        signInAs('other-user');
        signInAs(userId);
        resolveAuth({
          tokens: { idToken: { toString: () => 'synthetic-token', payload: { sub: userId } } },
        } as never);
        await pending;
        expect(fetchMock).not.toHaveBeenCalled();
        expect(Notify.create).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: 'positive' }),
        );
      },
    );

    it('allows TTS revocation after a proven pre-write 503', async () => {
      authStore.user = {
        id: 'tts-no-write-user',
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      settingsData.value = {
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: true,
      };
      vi.mocked(saveTTSSettings).mockRejectedValueOnce(new CredentialMutationRejected(503));
      wrapper.vm.ttsApiKeyInput = 'synthetic-key';
      await wrapper.vm.saveSettingsHandler();
      await wrapper.vm.removeKeyHandler();
      expect(deleteTTSSettingsKey).toHaveBeenCalledWith('tts-no-write-user', expect.any(Function));
      expect(Notify.create).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'negative',
          message: expect.stringContaining('no changes'),
        }),
      );
    });

    it.each(['rejected', 'not-dispatched'] as const)(
      'preserves ambiguous TTS save across a %s remove and remount',
      async (removeResult) => {
        const userId = `tts-unresolved-${removeResult}`;
        authStore.user = {
          id: userId,
          email: 'test@example.com',
          avatar_url: null,
          preferences: null,
        };
        authStore.setSession({ user: authStore.user });
        settingsData.value = { provider: 'elevenlabs', hasApiKey: true };
        vi.mocked(saveTTSSettings).mockRejectedValueOnce(new CredentialMutationOutcomeUnknown());
        wrapper.vm.ttsApiKeyInput = 'synthetic-key';
        await wrapper.vm.saveSettingsHandler();
        if (removeResult === 'rejected') {
          vi.mocked(deleteTTSSettingsKey).mockRejectedValueOnce(
            new CredentialMutationRejected(409),
          );
        } else {
          const actual =
            await vi.importActual<typeof import('@/services/ttsService')>('@/services/ttsService');
          vi.mocked(deleteTTSSettingsKey).mockImplementationOnce(actual.deleteTTSSettingsKey);
          vi.mocked(fetchAuthSession).mockResolvedValueOnce({
            tokens: { idToken: { toString: () => 'synthetic', payload: { sub: 'another-user' } } },
          } as never);
          vi.stubGlobal('fetch', vi.fn());
        }
        await wrapper.vm.removeKeyHandler();
        wrapper.unmount();
        wrapper = mountComponent();
        expect(wrapper.vm.uncertainTts).toBe(true);
        wrapper.vm.ttsApiKeyInput = 'another-key';
        await wrapper.vm.saveSettingsHandler();
        expect(saveTTSSettings).toHaveBeenCalledTimes(1);
        if (removeResult === 'not-dispatched') expect(fetch).not.toHaveBeenCalled();
        await wrapper.vm.removeKeyHandler();
      },
    );

    it.each(['unknown', 'committed', 'rejected'] as const)(
      'records pending TTS save outcome %s during a rejected remove',
      async (saveOutcome) => {
        const userId = `tts-overlap-${saveOutcome}`;
        authStore.user = {
          id: userId,
          email: 'test@example.com',
          avatar_url: null,
          preferences: null,
        };
        authStore.setSession({ user: authStore.user });
        settingsData.value = { provider: 'elevenlabs', hasApiKey: true };
        let finishSave!: () => void;
        let failSave!: (_error: Error) => void;
        vi.mocked(saveTTSSettings).mockImplementationOnce(
          () =>
            new Promise((resolve, reject) => {
              finishSave = resolve;
              failSave = reject;
            }),
        );
        let failRemove!: (_error: Error) => void;
        vi.mocked(deleteTTSSettingsKey).mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              failRemove = reject;
            }),
        );
        wrapper.vm.ttsApiKeyInput = 'synthetic-key';
        const save = wrapper.vm.saveSettingsHandler();
        await flushPromises();
        const remove = wrapper.vm.removeKeyHandler();
        await flushPromises();
        if (saveOutcome === 'committed') finishSave();
        else
          failSave(
            saveOutcome === 'unknown'
              ? new CredentialMutationOutcomeUnknown()
              : new CredentialMutationRejected(409),
          );
        await save;
        expect(wrapper.vm.removingTtsKey).toBe(true);
        failRemove(new CredentialMutationRejected(409));
        await remove;
        wrapper.unmount();
        wrapper = mountComponent();
        expect(wrapper.vm.uncertainTts).toBe(saveOutcome === 'unknown');
        expect(wrapper.vm.savingTts).toBe(false);
        if (saveOutcome === 'unknown') await wrapper.vm.removeKeyHandler();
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
      'refreshes real TTS cache for %s save while remove is pending then %s',
      async (saveOutcome, removeOutcome) => {
        const userId = `tts-cache-${saveOutcome}-${removeOutcome}`;
        authStore.user = {
          id: userId,
          email: 'test@example.com',
          avatar_url: null,
          preferences: null,
        };
        authStore.setSession({ user: authStore.user });
        const queryKey = ttsKeys.settings(userId);
        const before = {
          provider: 'elevenlabs',
          voiceId: 'ErXwobaYiN019PkySvjV',
          model: 'eleven_v4',
          hasApiKey: false,
          revocationGeneration: null,
        };
        const after =
          saveOutcome === 'conflict'
            ? { ...before, revocationGeneration: 3 }
            : { ...before, hasApiKey: true };
        queryClient.setQueryData(queryKey, before);
        let deliver!: (_value: typeof after) => void;
        const fetchSettings = vi.fn(
          () =>
            new Promise<typeof after>((resolve) => {
              deliver = resolve;
            }),
        );
        const observer = new QueryObserver(queryClient, {
          queryKey,
          queryFn: fetchSettings,
          staleTime: Infinity,
          retry: false,
        });
        const data = ref(observer.getCurrentResult().data);
        const unsubscribe = observer.subscribe((result) => {
          data.value = result.data;
        });
        wrapper.unmount();
        vi.mocked(useTTSSettingsQuery).mockReturnValue({
          data,
          isPending: ref(false),
          isError: ref(false),
          isSuccess: ref(true),
          isFetching: ref(false),
        } as never);
        wrapper = mountComponent();
        let finishSave!: () => void;
        let failSave!: (_error: Error) => void;
        vi.mocked(saveTTSSettings).mockImplementationOnce(
          () =>
            new Promise((resolve, reject) => {
              finishSave = resolve;
              failSave = reject;
            }),
        );
        let failRemove!: (_error: Error) => void;
        let finishAuth!: (_value: never) => void;
        if (removeOutcome === 'not-dispatched') {
          const actual =
            await vi.importActual<typeof import('@/services/ttsService')>('@/services/ttsService');
          vi.mocked(deleteTTSSettingsKey).mockImplementationOnce(actual.deleteTTSSettingsKey);
          vi.mocked(fetchAuthSession).mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                finishAuth = resolve;
              }),
          );
          vi.stubGlobal('fetch', vi.fn());
        } else {
          vi.mocked(deleteTTSSettingsKey).mockImplementationOnce(
            () =>
              new Promise((_resolve, reject) => {
                failRemove = reject;
              }),
          );
        }
        wrapper.vm.ttsApiKeyInput = 'synthetic-draft';
        const save = wrapper.vm.saveSettingsHandler();
        await flushPromises();
        const remove = wrapper.vm.removeKeyHandler();
        await flushPromises();
        if (saveOutcome === 'committed') finishSave();
        else
          failSave(
            saveOutcome === 'conflict'
              ? new CredentialMutationRejected(409)
              : new CredentialMutationOutcomeUnknown(),
          );
        await flushPromises();
        expect(fetchSettings).toHaveBeenCalledTimes(1);
        expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
        expect(observer.getCurrentResult().fetchStatus).toBe('fetching');
        deliver(after);
        await save;
        await flushPromises();
        expect(queryClient.getQueryData(queryKey)).toEqual(after);
        expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
        expect(wrapper.vm.ttsApiKeyInput).toBe('synthetic-draft');
        expect(wrapper.vm.removingTtsKey).toBe(true);
        wrapper.unmount();
        wrapper = mountComponent();
        await flushPromises();
        expect(wrapper.vm.removingTtsKey).toBe(true);
        expect(wrapper.vm.hasSavedKeyForSelectedProvider).toBe(after.hasApiKey);
        if (removeOutcome === 'not-dispatched') {
          finishAuth({
            tokens: { idToken: { toString: () => 'synthetic', payload: { sub: 'other-user' } } },
          } as never);
        } else {
          if (removeOutcome === 'unknown') fetchSettings.mockResolvedValue(after);
          failRemove(
            removeOutcome === 'unknown'
              ? new CredentialMutationOutcomeUnknown()
              : new CredentialMutationRejected(409),
          );
        }
        await remove;
        if (removeOutcome === 'not-dispatched') expect(fetch).not.toHaveBeenCalled();
        wrapper.unmount();
        wrapper = mountComponent();
        await flushPromises();
        expect(queryClient.getQueryData(queryKey)).toEqual(after);
        expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
        expect(wrapper.vm.hasSavedKeyForSelectedProvider).toBe(after.hasApiKey);
        expect(wrapper.vm.uncertainTts).toBe(
          saveOutcome === 'unknown' || removeOutcome === 'unknown',
        );
        fetchSettings.mockResolvedValue(after);
        if (saveOutcome === 'unknown' || removeOutcome === 'unknown')
          await wrapper.vm.removeKeyHandler();
        unsubscribe();
      },
    );

    it('keeps TTS cache invalid after a superseded save refresh fails and remove is rejected', async () => {
      const userId = 'tts-cache-refresh-failure';
      authStore.user = {
        id: userId,
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      authStore.setSession({ user: authStore.user });
      const key = ttsKeys.settings(userId);
      queryClient.setQueryData(key, {
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: false,
        revocationGeneration: null,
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
      let finishSave!: () => void;
      let failRemove!: (_error: Error) => void;
      vi.mocked(saveTTSSettings).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSave = resolve;
          }),
      );
      vi.mocked(deleteTTSSettingsKey).mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            failRemove = reject;
          }),
      );
      wrapper.vm.ttsApiKeyInput = 'synthetic-draft';
      const save = wrapper.vm.saveSettingsHandler();
      await flushPromises();
      const remove = wrapper.vm.removeKeyHandler();
      await flushPromises();
      finishSave();
      await save;
      failRemove(new CredentialMutationRejected(409));
      await remove;
      wrapper.unmount();
      wrapper = mountComponent();
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
      expect(observer.getCurrentResult().isError).toBe(true);
      wrapper.vm.ttsApiKeyInput = 'new-draft';
      await wrapper.vm.saveSettingsHandler();
      expect(saveTTSSettings).toHaveBeenCalledTimes(1);
      expect(wrapper.vm.ttsApiKeyInput).toBe('new-draft');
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
      'reverse-order TTS key %s save does not cancel confirmed removal read (%s)',
      async (saveResult, readResult) => {
        const userId = `tts-reverse-${saveResult}-${readResult}`;
        authStore.user = {
          id: userId,
          email: 'test@example.com',
          avatar_url: null,
          preferences: null,
        };
        authStore.setSession({ user: authStore.user });
        const key = ttsKeys.settings(userId);
        const before = {
          provider: 'elevenlabs',
          voiceId: 'ErXwobaYiN019PkySvjV',
          model: 'eleven_v4',
          hasApiKey: true,
          revocationGeneration: null,
        };
        const removed = { ...before, hasApiKey: false, revocationGeneration: 1 };
        queryClient.setQueryData(key, before);
        let resolveRead!: (_value: typeof removed) => void;
        let rejectRead!: (_error: Error) => void;
        let readSignal!: AbortSignal;
        const fetchSettings = vi.fn(({ signal }: { signal: AbortSignal }) => {
          readSignal ??= signal;
          return new Promise<typeof removed>((resolve, reject) => {
            resolveRead = resolve;
            rejectRead = reject;
          });
        });
        const observer = new QueryObserver(queryClient, {
          queryKey: key,
          queryFn: fetchSettings,
          staleTime: Infinity,
          retry: false,
        });
        const result = ref(observer.getCurrentResult());
        const unsubscribe = observer.subscribe((value) => {
          result.value = value;
        });
        wrapper.unmount();
        vi.mocked(useTTSSettingsQuery).mockReturnValue({
          data: computed(() => result.value.data),
          isPending: computed(() => result.value.isPending),
          isError: computed(() => result.value.isError),
          isSuccess: computed(() => result.value.isSuccess),
          isFetching: computed(() => result.value.isFetching),
          isStale: computed(() => result.value.isStale),
        } as never);
        wrapper = mountComponent();
        let finishSave!: () => void;
        let failSave!: (_error: Error) => void;
        vi.mocked(saveTTSSettings).mockImplementationOnce(
          () =>
            new Promise((resolve, reject) => {
              finishSave = resolve;
              failSave = reject;
            }),
        );
        wrapper.vm.ttsApiKeyInput = 'synthetic-key';
        const save = wrapper.vm.saveSettingsHandler();
        await flushPromises();
        const remove = wrapper.vm.removeKeyHandler();
        await flushPromises();
        expect(fetchSettings).toHaveBeenCalledTimes(1);
        if (saveResult === 'success') finishSave();
        else
          failSave(
            saveResult === 'conflict'
              ? new CredentialMutationRejected(409)
              : new CredentialMutationOutcomeUnknown(),
          );
        await flushPromises();
        expect(readSignal.aborted).toBe(false);
        expect(fetchSettings).toHaveBeenCalledTimes(1);
        expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
        if (readResult === 'success') resolveRead(removed);
        else rejectRead(new Error('synthetic read failure'));
        await Promise.all([save, remove]);
        await flushPromises();
        expect(queryClient.getQueryData(key)).toEqual(readResult === 'success' ? removed : before);
        expect(queryClient.getQueryState(key)?.isInvalidated).toBe(readResult === 'failure');
        expect(observer.getCurrentResult().isError).toBe(readResult === 'failure');
        expect(wrapper.vm.ttsApiKeyInput).toBe('synthetic-key');
        expect(wrapper.text()).toContain(
          readResult === 'success' ? 'Not configured' : 'Status unknown',
        );
        wrapper.unmount();
        wrapper = mountComponent();
        await flushPromises();
        expect(wrapper.text()).toContain(
          readResult === 'success' ? 'Not configured' : 'Status unknown',
        );
        if (readResult === 'failure') {
          fetchSettings.mockRejectedValue(new Error('synthetic read failure'));
          wrapper.vm.ttsApiKeyInput = 'new-key';
          await wrapper.vm.saveSettingsHandler();
          expect(saveTTSSettings).toHaveBeenCalledTimes(1);
        }
        unsubscribe();
      },
    );

    it.each([
      ['success', 'success', 'success'],
      ['success', 'failure', 'success'],
      ['unknown', 'success', 'success'],
      ['conflict', 'success', 'success'],
      ['success', 'success', 'failure'],
      ['unknown', 'failure', 'failure'],
    ] as const)(
      'reverse-order TTS retention %s queues a read after delete read %s and follow-up %s',
      async (saveResult, firstResult, secondResult) => {
        const userId = `tts-retention-reverse-${saveResult}-${firstResult}-${secondResult}`;
        authStore.user = {
          id: userId,
          email: 'test@example.com',
          avatar_url: null,
          preferences: null,
        };
        authStore.setSession({ user: authStore.user });
        const key = ttsKeys.settings(userId);
        const before = {
          provider: 'elevenlabs',
          voiceId: 'ErXwobaYiN019PkySvjV',
          model: 'eleven_v4',
          hasApiKey: true,
          revocationGeneration: null,
        };
        const deleted = { ...before, hasApiKey: false, revocationGeneration: 1 };
        const later = { ...before, model: 'eleven_multilingual_v2', revocationGeneration: 1 };
        queryClient.setQueryData(key, before);
        const reads: Array<{
          resolve: (_value: typeof deleted) => void;
          reject: (_error: Error) => void;
          signal: AbortSignal;
        }> = [];
        const fetchSettings = vi.fn(
          ({ signal }: { signal: AbortSignal }) =>
            new Promise<typeof deleted>((resolve, reject) => {
              reads.push({ resolve, reject, signal });
            }),
        );
        const observer = new QueryObserver(queryClient, {
          queryKey: key,
          queryFn: fetchSettings,
          staleTime: Infinity,
          retry: false,
        });
        const data = ref(observer.getCurrentResult().data);
        const unsubscribe = observer.subscribe((result) => {
          data.value = result.data;
        });
        wrapper.unmount();
        vi.mocked(useTTSSettingsQuery).mockReturnValue({
          data,
          isPending: ref(false),
          isError: ref(false),
          isSuccess: ref(true),
          isFetching: ref(false),
        } as never);
        wrapper = mountComponent();
        await flushPromises();
        let finishSave!: () => void;
        let failSave!: (_error: Error) => void;
        vi.mocked(saveTTSSettings).mockImplementationOnce(
          () =>
            new Promise((resolve, reject) => {
              finishSave = resolve;
              failSave = reject;
            }),
        );
        wrapper.vm.ttsModel = 'eleven_multilingual_v2';
        const save = wrapper.vm.saveSettingsHandler();
        await flushPromises();
        expect(saveTTSSettings).toHaveBeenCalledWith(
          'elevenlabs',
          undefined,
          expect.any(String),
          'eleven_multilingual_v2',
          userId,
          null,
          expect.any(Function),
        );
        const remove = wrapper.vm.removeKeyHandler();
        await flushPromises();
        expect(reads).toHaveLength(1);
        if (saveResult === 'success') finishSave();
        else
          failSave(
            saveResult === 'conflict'
              ? new CredentialMutationRejected(409)
              : new CredentialMutationOutcomeUnknown(),
          );
        await flushPromises();
        expect(reads[0].signal.aborted).toBe(false);
        expect(reads).toHaveLength(1);
        const invalidatedOnSuccess: boolean[] = [];
        const stopWatching = queryClient.getQueryCache().subscribe((event) => {
          if (
            event.type === 'updated' &&
            event.action.type === 'success' &&
            event.query.queryKey[2] === userId
          ) {
            invalidatedOnSuccess.push(event.query.state.isInvalidated);
          }
        });
        if (firstResult === 'success') reads[0].resolve(deleted);
        else reads[0].reject(new Error('synthetic first read failure'));
        await flushPromises();
        stopWatching();
        expect(invalidatedOnSuccess).toEqual(firstResult === 'success' ? [true] : []);
        expect(reads).toHaveLength(2);
        expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
        expect(queryClient.getQueryState(key)?.fetchStatus).toBe('fetching');
        wrapper.vm.ttsApiKeyInput = 'next-key';
        await wrapper.vm.saveSettingsHandler();
        expect(saveTTSSettings).toHaveBeenCalledTimes(1);
        expect(reads).toHaveLength(2);
        expect(reads[1].signal.aborted).toBe(false);
        expect(Notify.create).toHaveBeenCalledWith(
          expect.objectContaining({
            message: 'Check saved TTS key status, then click Save again.',
          }),
        );
        if (secondResult === 'success') reads[1].resolve(later);
        else reads[1].reject(new Error('synthetic follow-up failure'));
        await Promise.all([save, remove]);
        await flushPromises();
        expect(queryClient.getQueryData(key)).toEqual(
          secondResult === 'success' ? later : firstResult === 'success' ? deleted : before,
        );
        expect(queryClient.getQueryState(key)?.isInvalidated).toBe(secondResult === 'failure');
        // The confirmed removal fenced every save still tracked beneath it —
        // pending, conflicted, or unknown — so none can commit and none keeps
        // the provider blocked after a remount.
        expect(wrapper.vm.uncertainTts).toBe(false);
        wrapper.unmount();
        wrapper = mountComponent();
        expect(wrapper.vm.uncertainTts).toBe(false);
        if (secondResult === 'failure') {
          fetchSettings.mockRejectedValue(new Error('synthetic read failure'));
          wrapper.vm.ttsApiKeyInput = 'next-key';
          await wrapper.vm.saveSettingsHandler();
          expect(saveTTSSettings).toHaveBeenCalledTimes(1);
        }
        unsubscribe();
      },
    );

    it('a confirmed TTS removal settles an earlier unknown retention save', async () => {
      const userId = 'tts-retention-unknown-before-remove';
      authStore.user = {
        id: userId,
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      authStore.setSession({ user: authStore.user });
      const key = ttsKeys.settings(userId);
      const before = {
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: true,
        revocationGeneration: null,
      };
      const removed = { ...before, hasApiKey: false, revocationGeneration: 1 };
      queryClient.setQueryData(key, before);
      const fetchSettings = vi.fn().mockResolvedValue(before);
      const observer = new QueryObserver(queryClient, {
        queryKey: key,
        queryFn: fetchSettings,
        staleTime: Infinity,
        retry: false,
      });
      const data = ref(observer.getCurrentResult().data);
      const unsubscribe = observer.subscribe((result) => {
        data.value = result.data;
      });
      wrapper.unmount();
      vi.mocked(useTTSSettingsQuery).mockReturnValue({
        data,
        isPending: ref(false),
        isError: ref(false),
        isSuccess: ref(true),
        isFetching: ref(false),
      } as never);
      wrapper = mountComponent();
      await flushPromises();
      vi.mocked(saveTTSSettings).mockRejectedValueOnce(new CredentialMutationOutcomeUnknown());
      wrapper.vm.ttsModel = 'eleven_multilingual_v2';
      await wrapper.vm.saveSettingsHandler();
      expect(wrapper.vm.uncertainTts).toBe(true);
      fetchSettings.mockResolvedValue(removed);
      await wrapper.vm.removeKeyHandler();
      wrapper.unmount();
      wrapper = mountComponent();
      expect(queryClient.getQueryData(key)).toEqual(removed);
      // The confirmed removal advanced the fence, so the unresolved
      // retention can never commit: the op and its reload marker are retired
      // instead of blocking the provider for the rest of the tab session.
      expect(sessionStorage.getItem(`vela:tts-retention:${userId}`)).toBeNull();
      expect(wrapper.vm.uncertainTts).toBe(false);
      expect(wrapper.text()).not.toContain('settings-only save');
      wrapper.vm.ttsApiKeyInput = 'next-key';
      await wrapper.vm.saveSettingsHandler();
      expect(saveTTSSettings).toHaveBeenCalledTimes(2);
      expect(saveTTSSettings).toHaveBeenLastCalledWith(
        'elevenlabs',
        'next-key',
        expect.any(String),
        expect.any(String),
        userId,
        1,
        expect.any(Function),
      );
      unsubscribe();
    });

    it('reverse-order retention waits for removal refresh before its GET starts', async () => {
      const userId = 'tts-retention-before-delete-get';
      authStore.user = {
        id: userId,
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      authStore.setSession({ user: authStore.user });
      const key = ttsKeys.settings(userId);
      const before = {
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: true,
        revocationGeneration: null,
      };
      const deleted = { ...before, hasApiKey: false, revocationGeneration: 1 };
      const later = { ...before, model: 'eleven_multilingual_v2', revocationGeneration: 1 };
      queryClient.setQueryData(key, before);
      const reads: Array<{ resolve: (_value: typeof deleted) => void; signal: AbortSignal }> = [];
      const fetchSettings = vi.fn(
        ({ signal }: { signal: AbortSignal }) =>
          new Promise<typeof deleted>((resolve) => {
            reads.push({ resolve, signal });
          }),
      );
      const observer = new QueryObserver(queryClient, {
        queryKey: key,
        queryFn: fetchSettings,
        staleTime: Infinity,
        retry: false,
      });
      const data = ref(observer.getCurrentResult().data);
      const unsubscribe = observer.subscribe((result) => {
        data.value = result.data;
      });
      wrapper.unmount();
      vi.mocked(useTTSSettingsQuery).mockReturnValue({
        data,
        isPending: ref(false),
        isError: ref(false),
        isSuccess: ref(true),
        isFetching: ref(false),
      } as never);
      wrapper = mountComponent();
      await flushPromises();
      let finishSave!: () => void;
      vi.mocked(saveTTSSettings).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSave = resolve;
          }),
      );
      let releaseCancel!: () => void;
      const cancelGate = new Promise<void>((resolve) => {
        releaseCancel = resolve;
      });
      const actualCancel = queryClient.cancelQueries.bind(queryClient);
      vi.spyOn(queryClient, 'cancelQueries').mockImplementationOnce((...args) =>
        actualCancel(...args).then(() => cancelGate),
      );
      wrapper.vm.ttsModel = 'eleven_multilingual_v2';
      const save = wrapper.vm.saveSettingsHandler();
      await flushPromises();
      const remove = wrapper.vm.removeKeyHandler();
      await flushPromises();
      expect(reads).toHaveLength(0);
      finishSave();
      await flushPromises();
      expect(reads).toHaveLength(0);
      releaseCancel();
      await flushPromises();
      expect(reads).toHaveLength(1);
      expect(reads[0].signal.aborted).toBe(false);
      reads[0].resolve(deleted);
      await flushPromises();
      expect(reads).toHaveLength(2);
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
      reads[1].resolve(later);
      await Promise.all([save, remove]);
      expect(queryClient.getQueryData(key)).toEqual(later);
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
      unsubscribe();
    });

    it('confirmed TTS removal supersedes an in-flight save refresh', async () => {
      const userId = 'tts-cache-confirmed-removal';
      authStore.user = {
        id: userId,
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      authStore.setSession({ user: authStore.user });
      const key = ttsKeys.settings(userId);
      const before = {
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: false,
        revocationGeneration: null,
      };
      const saved = { ...before, hasApiKey: true };
      const removed = { ...before, revocationGeneration: 1 };
      queryClient.setQueryData(key, before);
      let deliverOld!: (_value: typeof saved) => void;
      const fetchSettings = vi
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
        queryFn: fetchSettings,
        staleTime: Infinity,
        retry: false,
      });
      const unsubscribe = observer.subscribe(() => {});
      let finishSave!: () => void;
      let finishRemove!: () => void;
      vi.mocked(saveTTSSettings).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSave = resolve;
          }),
      );
      vi.mocked(deleteTTSSettingsKey).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRemove = resolve;
          }),
      );
      wrapper.vm.ttsApiKeyInput = 'synthetic-draft';
      const save = wrapper.vm.saveSettingsHandler();
      await flushPromises();
      const remove = wrapper.vm.removeKeyHandler();
      await flushPromises();
      finishSave();
      await flushPromises();
      expect(fetchSettings).toHaveBeenCalledTimes(1);
      finishRemove();
      await remove;
      await save;
      expect(queryClient.getQueryData(key)).toEqual(removed);
      deliverOld(saved);
      await flushPromises();
      expect(queryClient.getQueryData(key)).toEqual(removed);
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
      expect(wrapper.vm.ttsApiKeyInput).toBe('synthetic-draft');
      unsubscribe();
    });

    it.each(['committed', 'conflict'] as const)(
      'refreshes TTS cache after %s pending save outlives a rejected removal and remount',
      async (outcome) => {
        const userId = `tts-pending-after-remove-${outcome}`;
        authStore.user = {
          id: userId,
          email: 'test@example.com',
          avatar_url: null,
          preferences: null,
        };
        authStore.setSession({ user: authStore.user });
        const key = ttsKeys.settings(userId);
        const before = {
          provider: 'elevenlabs',
          voiceId: 'ErXwobaYiN019PkySvjV',
          model: 'eleven_v4',
          hasApiKey: false,
          revocationGeneration: null,
        };
        const after =
          outcome === 'committed'
            ? { ...before, hasApiKey: true }
            : { ...before, revocationGeneration: 4 };
        queryClient.setQueryData(key, before);
        const observer = new QueryObserver(queryClient, {
          queryKey: key,
          queryFn: async () => after,
          staleTime: Infinity,
          retry: false,
        });
        const data = ref(observer.getCurrentResult().data);
        const unsubscribe = observer.subscribe((result) => {
          data.value = result.data;
        });
        wrapper.unmount();
        vi.mocked(useTTSSettingsQuery).mockReturnValue({
          data,
          isPending: ref(false),
          isError: ref(false),
          isSuccess: ref(true),
          isFetching: ref(false),
        } as never);
        wrapper = mountComponent();
        let finishSave!: () => void;
        let failSave!: (_error: Error) => void;
        vi.mocked(saveTTSSettings).mockImplementationOnce(
          () =>
            new Promise((resolve, reject) => {
              finishSave = resolve;
              failSave = reject;
            }),
        );
        vi.mocked(deleteTTSSettingsKey).mockRejectedValueOnce(new CredentialMutationRejected(409));
        wrapper.vm.ttsApiKeyInput = 'synthetic-draft';
        const save = wrapper.vm.saveSettingsHandler();
        await flushPromises();
        await wrapper.vm.removeKeyHandler();
        wrapper.unmount();
        wrapper = mountComponent();
        expect(wrapper.vm.savingTts).toBe(true);
        if (outcome === 'committed') finishSave();
        else failSave(new CredentialMutationRejected(409));
        await save;
        await flushPromises();
        expect(queryClient.getQueryData(key)).toEqual(after);
        expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
        expect(wrapper.vm.hasSavedKeyForSelectedProvider).toBe(after.hasApiKey);
        expect(wrapper.vm.savingTts).toBe(false);
        unsubscribe();
      },
    );

    it.each(['save', 'remove'])(
      'keeps a matching 202 TTS %s fenced after remount',
      async (operation) => {
        const userId = `tts-accepted-${operation}-user`;
        authStore.user = {
          id: userId,
          email: 'test@example.com',
          avatar_url: null,
          preferences: null,
        };
        authStore.setSession({ user: authStore.user });
        settingsData.value = {
          provider: 'elevenlabs',
          voiceId: 'ErXwobaYiN019PkySvjV',
          model: 'eleven_v4',
          hasApiKey: true,
        };
        vi.mocked(fetchAuthSession).mockResolvedValue({
          tokens: { idToken: { toString: () => 'synthetic-token', payload: { sub: userId } } },
        } as never);
        const fetchMock = vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ success: true }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          }),
        );
        vi.stubGlobal('fetch', fetchMock);
        const actual =
          await vi.importActual<typeof import('@/services/ttsService')>('@/services/ttsService');
        if (operation === 'save') {
          vi.mocked(saveTTSSettings).mockImplementationOnce(actual.saveTTSSettings);
          wrapper.vm.ttsApiKeyInput = 'synthetic-key';
          await wrapper.vm.saveSettingsHandler();
        } else {
          vi.mocked(deleteTTSSettingsKey).mockImplementationOnce(actual.deleteTTSSettingsKey);
          await wrapper.vm.removeKeyHandler();
        }
        wrapper.unmount();
        wrapper = mountComponent();
        await flushPromises();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(wrapper.text()).toContain('may still complete');
        if (operation === 'save') {
          await wrapper.vm.removeKeyHandler();
          expect(deleteTTSSettingsKey).toHaveBeenCalledTimes(1);
        } else {
          wrapper.vm.ttsApiKeyInput = 'synthetic-key';
          await wrapper.vm.saveSettingsHandler();
          expect(saveTTSSettings).not.toHaveBeenCalled();
          expect(wrapper.text()).toContain('uncertain removal may still erase a later save');
          await wrapper.vm.removeKeyHandler();
          expect(deleteTTSSettingsKey).toHaveBeenCalledTimes(2);
          expect(wrapper.vm.uncertainTts).toBe(false);
          expect(wrapper.text()).toContain('uncertain removal may still erase a later save');
        }
        expect(fetchMock).toHaveBeenCalledTimes(1);
      },
    );

    it('keeps an unknown timed-out TTS replacement guarded after remount and a late server commit', async () => {
      authStore.user = {
        id: 'tts-timeout-user',
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      settingsData.value = {
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: true,
      };
      let serverKey: string | undefined = 'old';
      let serverGeneration = 0;
      const capturedGeneration = serverGeneration;
      let finishServerWrite!: () => void;
      const serverWrite = new Promise<void>((resolve) => (finishServerWrite = resolve)).then(() => {
        if (serverGeneration === capturedGeneration) serverKey = 'replacement';
      });
      vi.mocked(deleteTTSSettingsKey).mockImplementationOnce(async () => {
        serverGeneration++;
        serverKey = undefined;
      });
      vi.mocked(saveTTSSettings).mockRejectedValueOnce(new CredentialMutationOutcomeUnknown());
      wrapper.vm.ttsApiKeyInput = 'replacement';
      await wrapper.vm.saveSettingsHandler();
      wrapper.unmount();
      wrapper = mountComponent();
      await flushPromises();
      expect(wrapper.text()).toContain('may still complete');
      expect(serverKey).toBe('old');
      await wrapper.vm.removeKeyHandler();
      expect(deleteTTSSettingsKey).toHaveBeenCalledTimes(1);
      finishServerWrite();
      await serverWrite;
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      vi.useRealTimers();
      expect(serverKey).toBeUndefined();
    });

    it('renders unknown status while the settings lookup is pending or failed', async () => {
      authStore.user = {
        id: 'user-1',
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      authStore.setSession({
        user: { id: 'user-1', email: 'test@example.com' },
        provider: 'cognito',
      });
      const pending = ref(true);
      const error = ref(false);
      wrapper.unmount();
      vi.mocked(useTTSSettingsQuery).mockReturnValue({
        data: ref(null),
        isPending: pending,
        isError: error,
        isSuccess: ref(false),
      } as never);
      wrapper = mountComponent();
      await flushPromises();

      expect(wrapper.vm.ttsStatusLabel).toBe('Checking saved TTS settings');
      expect(wrapper.text()).toContain('Status unknown');
      expect(wrapper.text()).not.toContain('Not configured');

      pending.value = false;
      error.value = true;
      await flushPromises();
      expect(wrapper.vm.ttsStatusLabel).toBe('TTS key status could not be checked');
      expect(wrapper.text()).toContain('Status unknown');
      expect(wrapper.text()).not.toContain('Not configured');
    });

    it('allows removal to supersede a pending TTS save', async () => {
      authStore.user = {
        id: 'user-1',
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      settingsData.value = {
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: true,
      };
      await flushPromises();
      let resolveSave!: (_value: { success: boolean }) => void;
      vi.mocked(saveTTSSettings).mockImplementation(
        () => new Promise((resolve) => (resolveSave = resolve)),
      );
      wrapper.vm.ttsApiKeyInput = 'replacement-key';

      const saving = wrapper.vm.saveSettingsHandler();
      await flushPromises();
      await wrapper.vm.removeKeyHandler();
      expect(deleteTTSSettingsKey).toHaveBeenCalledTimes(1);

      resolveSave({ success: true });
      await saving;
      expect(deleteTTSSettingsKey).toHaveBeenCalledTimes(1);
      expect(wrapper.vm.ttsApiKeyInput).toBe('replacement-key');
    });

    it('an old TTS save cannot clear a newer draft or release a newer operation', async () => {
      authStore.user = {
        id: 'tts-operation-identity',
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      authStore.setSession({ user: authStore.user });
      settingsData.value = {
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: true,
      };
      await flushPromises();
      const completions: Array<() => void> = [];
      vi.mocked(saveTTSSettings).mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            completions.push(resolve);
          }),
      );
      wrapper.vm.ttsApiKeyInput = 'old-key';
      const oldSave = wrapper.vm.saveSettingsHandler();
      await flushPromises();
      await wrapper.vm.removeKeyHandler();
      wrapper.vm.ttsApiKeyInput = 'new-key';
      const newSave = wrapper.vm.saveSettingsHandler();
      await flushPromises();
      expect(completions).toHaveLength(2);
      completions[0]!();
      await oldSave;
      expect(wrapper.vm.ttsApiKeyInput).toBe('new-key');
      expect(wrapper.vm.savingTts).toBe(true);
      completions[1]!();
      await newSave;
    });

    it('allows removal across a remount while the TTS save is still in flight', async () => {
      authStore.user = {
        id: 'user-1',
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      settingsData.value = {
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: true,
      };
      await flushPromises();
      let resolveSave!: (_value: { success: boolean }) => void;
      vi.mocked(saveTTSSettings).mockImplementation(
        () => new Promise((resolve) => (resolveSave = resolve)),
      );
      wrapper.vm.ttsApiKeyInput = 'replacement-key';

      const saving = wrapper.vm.saveSettingsHandler();
      await flushPromises();

      wrapper.unmount();
      wrapper = mountComponent();
      await flushPromises();
      expect(wrapper.vm.savingTts).toBe(true);

      await wrapper.vm.removeKeyHandler();
      expect(deleteTTSSettingsKey).toHaveBeenCalledTimes(1);

      resolveSave({ success: true });
      await saving;
      await flushPromises();
      expect(wrapper.vm.savingTts).toBe(false);

      expect(deleteTTSSettingsKey).toHaveBeenCalledTimes(1);
    });

    it('keeps a save blocked across a remount while the TTS key removal is still in flight', async () => {
      authStore.user = {
        id: 'user-1',
        email: 'test@example.com',
        avatar_url: null,
        preferences: null,
      };
      settingsData.value = {
        provider: 'elevenlabs',
        voiceId: 'ErXwobaYiN019PkySvjV',
        model: 'eleven_v4',
        hasApiKey: true,
      };
      await flushPromises();
      let resolveRemove!: (_value: { success: boolean }) => void;
      vi.mocked(deleteTTSSettingsKey).mockImplementation(
        () => new Promise((resolve) => (resolveRemove = resolve)),
      );

      const removing = wrapper.vm.removeKeyHandler();
      await flushPromises();

      wrapper.unmount();
      wrapper = mountComponent();
      await flushPromises();
      expect(wrapper.vm.removingTtsKey).toBe(true);

      wrapper.vm.ttsApiKeyInput = 'replacement-key';
      await wrapper.vm.saveSettingsHandler();
      expect(saveTTSSettings).not.toHaveBeenCalled();

      resolveRemove({ success: true });
      await removing;
      await flushPromises();
      expect(wrapper.vm.removingTtsKey).toBe(false);

      await wrapper.vm.saveSettingsHandler();
      expect(saveTTSSettings).toHaveBeenCalledTimes(1);
    });
  });
});
