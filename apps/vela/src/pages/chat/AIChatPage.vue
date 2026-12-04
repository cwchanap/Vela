<template>
  <q-page class="chat-page" data-testid="ai-chat-page">
    <div class="chat-body">
      <aside v-if="!isNarrowScreen" class="chat-sidebar-pane" data-testid="chat-sidebar-pane">
        <ChatSidebar
          :threads="threads"
          :active-thread-id="chat.chatId"
          :loading="threadsLoading"
          :error="threadsError"
          :disabled="chat.isLoading || chat.modelPatchPending"
          @select="selectThread"
          @new="onNewChat"
          @rename="onRenameThread"
          @delete="confirmDelete"
          @retry="retryThreads"
        />
      </aside>

      <div class="chat-column">
        <div class="chat-header" :class="{ 'chat-header--stacked': isNarrowScreen }">
          <div class="chat-header-row">
            <q-btn
              v-if="isNarrowScreen"
              flat
              dense
              round
              icon="history"
              color="primary"
              aria-label="Open conversations"
              @click="mobileSidebarOpen = true"
              data-testid="llm-chat-history"
              class="q-mr-sm"
            />
            <h1 class="chat-title">AI Chat</h1>
          </div>
          <div class="chat-controls">
            <ChatModelPicker
              :pair="chat.activeModel"
              :options="modelOptions"
              :thinking="chat.thinkingOverride"
              :disabled="
                chat.isLoading ||
                chat.modelPatchPending ||
                chat.threadSelectPending ||
                credentialsPending ||
                credentialsError
              "
              :credential-state="credentialState"
              :provider-configured="activeProviderConfigured"
              :has-pending-reply="!!chat.pendingCredentialReply"
              @retry-credentials="retryCredentialStatus()"
              @update:pair="onModelSelect"
              @update:thinking="onThinkingSelect"
            />
          </div>
        </div>

        <ChatMessageList
          ref="messageListRef"
          :messages="chat.messages"
          :is-typing="chat.isTyping"
        />

        <ChatCacheReminder
          :provider="chat.activeModel?.provider ?? null"
          :cache-started-at="chat.cacheStartedAt"
        />

        <ChatComposer
          v-model="input"
          :loading="chat.isLoading || chat.modelPatchPending"
          @send="onSend"
          class="chat-composer"
        />
      </div>
    </div>

    <q-dialog v-model="mobileSidebarOpen" position="left">
      <div class="chat-sidebar-mobile">
        <ChatSidebar
          :threads="threads"
          :active-thread-id="chat.chatId"
          :loading="threadsLoading"
          :error="threadsError"
          :disabled="chat.isLoading || chat.modelPatchPending"
          @select="selectThread"
          @new="onNewChat"
          @rename="onRenameThread"
          @delete="confirmDelete"
          @retry="retryThreads"
        />
      </div>
    </q-dialog>

    <!-- Delete Confirmation Dialog -->
    <q-dialog v-model="showDeleteConfirm" :persistent="isDeleting">
      <q-card style="min-width: 350px">
        <q-card-section>
          <div class="text-h6">Delete Conversation?</div>
        </q-card-section>

        <q-card-section>
          <div class="text-body2">
            Are you sure you want to delete this conversation?
            <div class="q-mt-sm text-caption text-grey-7">"{{ threadToDelete?.title }}"</div>
            <div class="q-mt-sm text-negative text-weight-medium">
              This action cannot be undone.
            </div>
          </div>
        </q-card-section>

        <q-card-actions align="right">
          <q-btn flat label="Cancel" :disable="isDeleting" @click="showDeleteConfirm = false" />
          <q-btn
            flat
            label="Delete"
            color="negative"
            @click="deleteThread"
            :loading="isDeleting"
            data-testid="llm-chat-confirm-delete"
          />
        </q-card-actions>
      </q-card>
    </q-dialog>
  </q-page>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import { useQuasar } from 'quasar';
import { onlineManager, useQueryClient } from '@tanstack/vue-query';
import {
  chatKeys,
  LLM_PROVIDERS,
  LLM_PROVIDER_REGISTRY,
  type LlmEffort,
  type LlmModelPair,
  type LlmProvider,
} from '@vela/common';
import { useChatStore, type SavedTurnGeneration } from '../../stores/chat';
import { useLLMSettingsStore, type LlmSelection } from '../../stores/llmSettings';
import { useAuthStore } from '../../stores/auth';
import ChatMessageList from './components/ChatMessageList.vue';
import ChatComposer from './components/ChatComposer.vue';
import ChatSidebar from './components/ChatSidebar.vue';
import ChatModelPicker from './components/ChatModelPicker.vue';
import ChatCacheReminder from './components/ChatCacheReminder.vue';
import {
  useChatThreads,
  useUpdateThread,
  useDeleteThread,
  useSaveChatMessage,
  useChatMessages,
} from '../../composables/queries';
import { useConfiguredLlmProviders } from '../../composables/queries/useConfiguredLlmProviders';
import type { ChatThreadSummaryDTO } from '../../services/chatHistoryService';
import { llmClient, describeLlmError } from '../../services/llm';
import { isAccountChangedError } from '../../utils/httpClient';
import {
  buildLlmModelOptions,
  isPairAvailable,
  llmPairOption,
  pairToOptionValue,
  type LlmModelOption,
} from '../../utils/llmModelOptions';

const $q = useQuasar();
const chat = useChatStore();
const llmSettings = useLLMSettingsStore();
const auth = useAuthStore();
const queryClient = useQueryClient();
const {
  credentialStatusQuery,
  configuredProviders,
  ensureProviderConfigured,
  refreshConfiguredProviders,
  isPending: credentialsPending,
  isError: credentialsError,
} = useConfiguredLlmProviders();

// Greeting message constant
const GREETING_MESSAGE =
  'こんにちは！日本語学習をお手伝いします。What would you like to practice today?';

const input = ref('');
const messageListRef = ref<InstanceType<typeof ChatMessageList> | null>(null);

const isNarrowScreen = computed(() => $q.screen?.lt?.md === true);
const mobileSidebarOpen = ref(false);

const threadsQuery = useChatThreads();
const threads = computed<ChatThreadSummaryDTO[]>(() => threadsQuery.data.value ?? []);
const threadsLoading = computed(() => threadsQuery.isLoading.value);
const threadsError = computed(() => threadsQuery.isError.value);
const updateThreadMutation = useUpdateThread();
const deleteThreadMutation = useDeleteThread();
const saveChatMessageMutation = useSaveChatMessage();
const chatMessagesHelper = useChatMessages();

// Delete confirmation dialog state
const showDeleteConfirm = ref(false);
const threadToDelete = ref<ChatThreadSummaryDTO | null>(null);
const isDeleting = ref(false);
const dialogGen = ref(0);
const pendingDeletes = new Map<string, symbol>();
const deleteKey = (sessionGen: number, uid: string, threadId: string) =>
  `${sessionGen}\n${uid}\n${threadId}`;

watch(isNarrowScreen, (narrow) => {
  if (!narrow) mobileSidebarOpen.value = false;
});

const scrollToBottom = () => messageListRef.value?.scrollToBottom();

const getUserId = () => auth.user?.id || auth.session?.user?.id || 'anonymous';

const isStaleOperation = (opGen: number, sessionGen: number) =>
  chat.isStale(opGen) || auth.sessionGeneration !== sessionGen;

watch(
  () => [getUserId(), auth.sessionGeneration] as const,
  ([nextUid, nextGen], [prevUid, prevGen]) => {
    if (nextUid === prevUid && nextGen === prevGen) return;
    chat.resetForUser(nextUid, nextGen);
    seedActiveModel();
    chat.addMessage({ type: 'ai', content: GREETING_MESSAGE });
    showDeleteConfirm.value = false;
    threadToDelete.value = null;
    isDeleting.value = false;
    dialogGen.value += 1;
    pendingDeletes.clear();
  },
);

// A fresh chat starts from the Settings default; an existing chat keeps its
// model across remounts and thread switches. The store's activeModelIsSeed
// records that the current activeModel is still the seed applied here — an
// explicit picker choice or a thread restore ends the seed's ownership, so a
// later preference sync must not overwrite it.
const seedActiveModel = () => {
  if (!chat.activeModel) {
    chat.setActiveModel({ ...llmSettings.llm.defaultModel });
    chat.setActiveModelIsSeed(true);
  }
};

// A seed follows the Settings default only while the chat is untouched: no
// persisted row and no user turn yet. Running this on mount reconciles a
// seed that survived a remount with a default that may have hydrated while
// the page was unmounted, when the watcher below could not fire.
const reseedUntouchedSeed = () => {
  const next = llmSettings.llm.defaultModel;
  const current = chat.activeModel;
  if (
    !current ||
    !chat.activeModelIsSeed ||
    // An in-flight send already committed this seed: the persisted turn and
    // the picker must keep the pair the send captured, not a hydrated default.
    chat.isLoading ||
    chat.isPersistedThread ||
    chat.messages.some((m) => m.type === 'user') ||
    (current.provider === next.provider && current.model === next.model)
  ) {
    return;
  }
  chat.setActiveModel({ provider: next.provider, model: next.model });
  chat.setThinkingOverride(null);
};

// The seed can predate preference hydration: mounting while a session exists
// but auth.user has not landed reads the emptyLlm default, and getUserId()
// does not change when the profile arrives, so the identity watcher never
// reseeds. Reseed an untouched fresh chat when the default actually changes;
// explicit picks, started turns, and restored threads keep their model.
watch(
  () => llmSettings.llm.defaultModel,
  (next, prev) => {
    if (next.provider === prev?.provider && next.model === prev?.model) return;
    if (!chat.activeModel) {
      seedActiveModel();
      return;
    }
    reseedUntouchedSeed();
  },
);

const modelOptions = computed<LlmModelOption[]>(() => {
  const options = buildLlmModelOptions(configuredProviders.value);
  const pair = chat.activeModel;
  if (pair) {
    const value = pairToOptionValue(pair.provider, pair.model);
    if (!options.some((option) => option.value === value)) {
      // Keep an unusable stored/current model visible instead of silently
      // substituting another choice, placed in its own provider group so
      // isGroupStart never renders a duplicate provider header later.
      const disabledOption: LlmModelOption = {
        ...llmPairOption(pair.provider, pair.model),
        disabled: true,
      };
      let lastProviderIdx = -1;
      for (let i = options.length - 1; i >= 0; i -= 1) {
        if (options[i]?.provider === pair.provider) {
          lastProviderIdx = i;
          break;
        }
      }
      if (lastProviderIdx >= 0) {
        options.splice(lastProviderIdx + 1, 0, disabledOption);
      } else {
        const targetOrder = LLM_PROVIDERS.indexOf(pair.provider);
        const insertBeforeIdx = options.findIndex(
          (option) => LLM_PROVIDERS.indexOf(option.provider) > targetOrder,
        );
        if (insertBeforeIdx >= 0) {
          options.splice(insertBeforeIdx, 0, disabledOption);
        } else {
          options.push(disabledOption);
        }
      }
    }
  }
  return options;
});

const onThinkingSelect = (value: LlmEffort | null) => {
  chat.setThinkingOverride(value);
  if (value !== null) chat.setActiveModelIsSeed(false);
};

const onModelSelect = async (pair: LlmModelPair) => {
  if (chat.isLoading || chat.modelPatchPending || chat.threadSelectPending) return;
  if (
    chat.activeModel &&
    chat.activeModel.provider === pair.provider &&
    chat.activeModel.model === pair.model
  ) {
    return;
  }
  // A switch always drops the session thinking choice and prior cache evidence.
  const applyLocally = () => {
    chat.setActiveModelIsSeed(false);
    chat.setActiveModel(pair);
    chat.setThinkingOverride(null);
    chat.setCacheStartedAt(null);
  };
  if (!chat.isPersistedThread || !chat.chatId) {
    // Fresh chat: the first user save carries the model, so no PATCH here.
    applyLocally();
    return;
  }
  const uid = getUserId();
  const sessionGen = auth.sessionGeneration;
  const threadId = chat.chatId;
  // The PATCH registers as a chat operation: selections and other
  // generation-guarded transitions that are already in flight must not land
  // over it once it resolves.
  const opGen = chat.nextGeneration();
  chat.clearPendingCredentialReply();
  const patchToken = chat.startModelPatch();
  try {
    await updateThreadMutation.mutateAsync({
      threadId,
      patch: { model: pair },
      userId: uid,
    });
    if (isStaleOperation(opGen, sessionGen) || chat.chatId !== threadId) return;
    applyLocally();
  } catch (e) {
    if (!isStaleOperation(opGen, sessionGen) && chat.chatId === threadId) {
      // Leave activeModel/cacheStartedAt untouched: no hidden model swap.
      console.error(e);
      $q.notify({ type: 'negative', message: 'Failed to change model' });
    }
  } finally {
    chat.finishModelPatch(patchToken);
  }
};

const isDeletePending = (threadId: string) =>
  pendingDeletes.has(deleteKey(auth.sessionGeneration, getUserId(), threadId));

// A deleted row leaves the list only after its DELETE resolves, so an
// in-flight selection for it must not install the thread once its response
// lands. The same check covers threads deleted from another device.
const isThreadUnavailable = (threadId: string) =>
  isDeletePending(threadId) || !threads.value.some((t) => t.ThreadId === threadId);

const ensureChatId = () => {
  if (!chat.chatId) {
    chat.setChatId(crypto.randomUUID());
  }
  return chat.chatId!;
};

const isNotFoundStatus = (e: unknown): boolean =>
  typeof e === 'object' &&
  e !== null &&
  (('status' in e && (e as { status: unknown }).status === 404) ||
    ('statusCode' in e && (e as { statusCode: unknown }).statusCode === 404) ||
    ('message' in e &&
      typeof (e as { message: unknown }).message === 'string' &&
      (e as { message: string }).message.includes('Thread not found')));

type PersistResult = 'saved' | 'failed' | 'gone';

const persistMessage = async (
  cid: string,
  uid: string,
  message: string,
  isUser: boolean,
  isStale: () => boolean,
  model?: LlmModelPair,
  lastLlmAt?: number,
  requestStartedAt?: number,
): Promise<PersistResult> => {
  try {
    await saveChatMessageMutation.mutateAsync({
      threadId: cid,
      userId: uid,
      message,
      isUser,
      ...(model ? { model: { ...model } } : {}),
      // Only assistant turns carry cache evidence; omitting it makes the
      // server's message-write transaction REMOVE any old timestamp when
      // requestStartedAt permits.
      ...(!isUser && lastLlmAt !== undefined ? { lastLlmAt } : {}),
      ...(!isUser && requestStartedAt !== undefined ? { requestStartedAt } : {}),
      // Only assistant turns touch the cached summary on success.
      ...(!isUser ? { isStale } : {}),
    });
    if (isUser && !isStale() && chat.chatId === cid) {
      // The row now exists; a client UUID alone never proved persistence.
      chat.setIsPersistedThread(true);
    }
    return 'saved';
  } catch (e) {
    if (isStale()) return 'failed';
    if (isAccountChangedError(e)) throw e;
    console.error('Failed to save chat message', e);
    if (isNotFoundStatus(e) && chat.chatId === cid) {
      // The open thread was deleted (e.g. in another tab). The caller restarts
      // the chat so the visible transcript and stored history stay in lockstep.
      return 'gone';
    }
    $q.notify({ type: 'warning', message: 'Failed to save chat history' });
    return 'failed';
  }
};

// A save that 404s means the open thread was deleted elsewhere. Make the
// "Started a new chat" transition real: drop the dead transcript, then
// re-show and re-save the in-flight turns under a fresh thread id so the
// visible transcript and persisted history match on reload.
const restartDeletedChat = async (
  uid: string,
  turns: Array<{ message: string; isUser: boolean }>,
  isStale: () => boolean,
  model?: LlmModelPair,
  lastLlmAt?: number,
  requestStartedAt?: number,
): Promise<string | null> => {
  const deadThreadId = chat.chatId;
  const freshId = crypto.randomUUID();
  chat.setChatId(freshId);
  chat.clearMessages();
  // Keep the selected model for the replay, but the replacement thread has no
  // row yet and must not inherit the old thread's cache evidence or the
  // previous chat's session thinking choice.
  chat.setCacheStartedAt(null);
  chat.setThinkingOverride(null);
  chat.setIsPersistedThread(false);
  chat.addMessage({ type: 'ai', content: GREETING_MESSAGE });
  $q.notify({
    type: 'warning',
    message: 'This conversation was deleted. Started a new chat.',
  });
  let refreshedThreads = false;
  const refreshThreadsList = async () => {
    await queryClient.cancelQueries({ queryKey: chatKeys.threads(uid) });
    // The awaited cancel gives an account switch room to land; a stale
    // replay must not invalidate the replacement session's list.
    if (isStale()) return;
    void queryClient.invalidateQueries({ queryKey: chatKeys.threads(uid) });
  };
  for (const [index, turn] of turns.entries()) {
    // A save that resolves after an account switch must not replay the next
    // turn into the new account's freshly reset transcript. Successful saves
    // bypass persistMessage's stale check, so recheck around each await.
    if (isStale()) return null;
    chat.addMessage({ type: turn.isUser ? 'user' : 'ai', content: turn.message });
    const status = await persistMessage(
      freshId,
      uid,
      turn.message,
      turn.isUser,
      isStale,
      model,
      turn.isUser ? undefined : lastLlmAt,
      turn.isUser ? undefined : requestStartedAt,
    );
    if (status !== 'saved' || isStale()) {
      if (status !== 'saved' && !isStale()) {
        if (deadThreadId) {
          queryClient.setQueryData<ChatThreadSummaryDTO[]>(chatKeys.threads(uid), (old) =>
            old ? old.filter((thread) => thread.ThreadId !== deadThreadId) : old,
          );
        }
        if (!refreshedThreads) {
          await refreshThreadsList();
        }
      }
      return null;
    }
    // After the replayed user turn the replacement row exists server-side;
    // only a fetch issued from here on can carry it (an in-flight one may
    // predate creation). Needed only when an assistant turn is replayed too —
    // otherwise the caller's own post-user-save refresh covers it.
    if (index === 0 && turns.length > 1) {
      await refreshThreadsList();
      refreshedThreads = true;
    }
  }
  // The recovered response's own evidence re-primes the replacement thread;
  // a failed replay returns above without claiming it.
  if (lastLlmAt !== undefined) chat.setCacheStartedAt(lastLlmAt);
  return freshId;
};

const retryThreads = () => {
  void threadsQuery.refetch();
};

const selectThread = async (t: ChatThreadSummaryDTO) => {
  if (chat.isLoading || chat.modelPatchPending || isDeletePending(t.ThreadId)) return;
  const uid = getUserId();
  const opGen = chat.nextGeneration();
  chat.clearPendingCredentialReply();
  const sessionGen = auth.sessionGeneration;
  // The pending lock lives in the store: a route remount must not drop it
  // and let a model pick race the in-flight restore.
  const selectToken = chat.startThreadSelect();
  try {
    const items = await chatMessagesHelper.getMessages(t.ThreadId, uid);
    if (isStaleOperation(opGen, sessionGen) || isThreadUnavailable(t.ThreadId)) return;

    chat.setChatId(t.ThreadId);
    // Restore the thread's own choice: stored model (or the Settings default
    // for legacy rows) and its cache evidence; the session thinking pick is
    // per-chat and never carries across threads.
    chat.setActiveModelIsSeed(false);
    chat.setActiveModel(
      t.model
        ? { provider: t.model.provider, model: t.model.model }
        : { ...llmSettings.llm.defaultModel },
    );
    chat.setCacheStartedAt(typeof t.lastLlmAt === 'number' ? t.lastLlmAt : null);
    chat.setThinkingOverride(null);
    chat.setIsPersistedThread(true);

    // Convert the messages to the correct type format
    const restoredMessages = items.map((it) => ({
      id: crypto.randomUUID(),
      type: it.is_user ? ('user' as const) : ('ai' as const),
      content: it.message,
      timestamp: new Date(it.Timestamp),
    }));

    // Check if the first message is the introductory AI greeting
    const hasGreeting =
      restoredMessages.length > 0 &&
      restoredMessages[0] &&
      restoredMessages[0].type === 'ai' &&
      restoredMessages[0].content === GREETING_MESSAGE;

    // If no greeting message exists, prepend it
    if (!hasGreeting) {
      const greetingMsg = {
        id: crypto.randomUUID(),
        type: 'ai' as const,
        content: GREETING_MESSAGE,
        timestamp:
          restoredMessages.length > 0 && restoredMessages[0]
            ? new Date(restoredMessages[0].timestamp.getTime() - 1000)
            : new Date(),
      };
      restoredMessages.unshift(greetingMsg);
    }

    chat.setMessages(restoredMessages);
    mobileSidebarOpen.value = false;
    await scrollToBottom();
  } catch (e) {
    if (isStaleOperation(opGen, sessionGen) || isThreadUnavailable(t.ThreadId)) return;
    console.error(e);
    $q.notify({ type: 'negative', message: 'Failed to load conversation' });
  } finally {
    chat.finishThreadSelect(selectToken);
  }
};

const credentialState = computed<'checking' | 'error' | 'ready'>(() => {
  if (credentialsPending.value) return 'checking';
  if (credentialsError.value) return 'error';
  return 'ready';
});
const configuredFor = (provider: LlmProvider) =>
  credentialState.value === 'ready' && configuredProviders.value.includes(provider);
const activeProviderConfigured = computed(() =>
  chat.activeModel ? configuredFor(chat.activeModel.provider) : false,
);

// Availability must hold on a fresh settled snapshot both before saving and
// again immediately before generate: the awaited save gives Settings time to
// change (e.g. a removed key), and there is no silent shared-server-key
// fallback when the user's credential status is unconfirmed or missing.
const ensureSendable = async (
  pair: LlmModelPair,
  selection: LlmSelection,
  useFreshRead = true,
  verifiedProviders?: LlmProvider[],
): Promise<boolean> => {
  if (credentialsPending.value) {
    $q.notify({
      type: 'info',
      message: 'Checking saved API keys. Try again in a moment.',
    });
    return false;
  }
  if (credentialsError.value) {
    $q.notify({
      type: 'warning',
      message: 'API key status could not be checked. Retry the check before sending.',
    });
    return false;
  }
  // Callers that just awaited a settled status read pass useFreshRead=false
  // with the verified provider list: the snapshot is already fresh and a
  // missing provider is confirmed. 'unknown' means the check itself could
  // not complete — inconclusive, never a confirmed miss.
  let providerReady: boolean;
  let providerUnconfirmed = false;
  if (useFreshRead) {
    const check = await ensureProviderConfigured(selection.provider);
    providerReady = check === 'configured';
    providerUnconfirmed = check === 'unknown';
  } else if (verifiedProviders !== undefined) {
    providerReady = verifiedProviders.includes(selection.provider);
  } else {
    providerReady = configuredProviders.value.includes(selection.provider);
  }
  if (!providerReady) {
    $q.notify({
      type: 'warning',
      message:
        providerUnconfirmed || credentialsError.value
          ? 'API key status could not be checked. Retry the check before sending.'
          : `No API key saved for ${
              LLM_PROVIDER_REGISTRY[selection.provider].label
            }. Add one in Settings.`,
    });
    return false;
  }
  // A retired/unknown stored model id is display-only even with a configured
  // provider credential: block the send while keeping the selection visible.
  if (!isPairAvailable(buildLlmModelOptions([pair.provider]), pair)) {
    $q.notify({
      type: 'warning',
      message: `The ${LLM_PROVIDER_REGISTRY[selection.provider].label} model ${selection.model} is retired or unsupported. Pick another model in the header.`,
    });
    return false;
  }
  return true;
};

// A credential-status failure can happen after the user turn has already been
// committed. Keep that exact continuation so the picker retry can finish the
// reply instead of forcing the user to append the same turn a second time.
const samePendingReply = (a: SavedTurnGeneration, b: SavedTurnGeneration) =>
  a.opGen === b.opGen && a.sessionGen === b.sessionGen && a.threadId === b.threadId;

const pendingReplyIsLive = (pending: SavedTurnGeneration) => {
  const current = chat.pendingCredentialReply;
  return (
    !!current &&
    samePendingReply(current, pending) &&
    auth.sessionGeneration === pending.sessionGen &&
    chat.chatId === pending.threadId
  );
};

const clearPendingCredentialReply = (savedTurn: SavedTurnGeneration) => {
  const current = chat.pendingCredentialReply;
  if (current && samePendingReply(current, savedTurn)) chat.clearPendingCredentialReply();
};

const generateSavedTurn = async (savedTurn: SavedTurnGeneration): Promise<void> => {
  const { saveCid, uid, activePair, thinkingOverride, turns, requestMessages, userSaved } =
    savedTurn;
  const isStale = () => isStaleOperation(savedTurn.opGen, savedTurn.sessionGen);
  const systemPrompt =
    'You are a helpful Japanese learning assistant. Keep responses concise and friendly. When relevant, include romaji for Japanese text.';

  // Resolve the request selection and the explicit override together,
  // immediately before generation: Settings key/effort edits during the
  // awaited save above must not leak into this request.
  const requestSelection = llmSettings.selectionFor(activePair);
  // One verified status read: a Settings save can supersede a raw refetch,
  // so the settled path waits for the replacement read and consumes only a
  // non-invalidated snapshot instead of abandoning a persisted turn.
  const verifiedProviders = await refreshConfiguredProviders();
  // The awaited read is another suspension point: A→B and even A→B→A
  // must not start paid generation or surface guidance in the replacement
  // session merely because the subject string matches again.
  if (isStale()) return;
  if (verifiedProviders === undefined) {
    const currentPending = chat.pendingCredentialReply;
    const preserveSavedPending =
      !savedTurn.userSaved &&
      !!currentPending &&
      currentPending.userSaved &&
      pendingReplyIsLive(currentPending);
    if (!preserveSavedPending) chat.setPendingCredentialReply(savedTurn);
    $q.notify({
      type: 'warning',
      message: 'API key status could not be checked. Retry the check before sending.',
    });
    return;
  }
  // The recovery only covers an inconclusive status read. Once a read
  // verifies — even when it declines generation — the pending continuation
  // has been consumed and must not fire from a later unrelated retry.
  clearPendingCredentialReply(savedTurn);
  if (!(await ensureSendable(activePair, requestSelection, false, verifiedProviders))) return;
  // The awaited check is the last suspension point before paid generation:
  // re-verify the operation identity so a superseded send never generates.
  if (isStale()) return;
  const thinking = thinkingOverride ?? requestSelection.thinking;
  // Snapshot immediately before generate: cache evidence is dated from
  // request start, not response completion.
  const requestStartedAt = Date.now();
  const resp = await llmClient.generate(
    {
      provider: requestSelection.provider,
      model: requestSelection.model,
      ...(thinking ? { thinking } : {}),
      system: systemPrompt,
      messages: requestMessages.map((message) => ({ ...message })),
    },
    uid,
  );
  if (isStale()) return;

  // A successful-but-empty reply must not be stored: an empty assistant
  // turn would make the next request fail content min(1) validation.
  if (!resp.text.trim()) {
    throw new Error('The AI returned an empty response. Please try again.');
  }

  chat.addMessage({ type: 'ai', content: resp.text });
  turns.push({ message: resp.text, isUser: false });

  // Cache evidence only on positive reads/writes, and only for providers
  // with a prompt-cache TTL: otherwise clear the timer and omit lastLlmAt
  // so the assistant-save transaction REMOVEs any old timestamp. A failed
  // history save below may keep this local estimate but claims nothing.
  const usage = resp.usage;
  const hasCacheEvidence = !!usage && (usage.cachedInputTokens > 0 || usage.cacheWriteTokens > 0);
  const assistantLastLlmAt =
    hasCacheEvidence && LLM_PROVIDER_REGISTRY[activePair.provider].cacheTtlSeconds !== null
      ? requestStartedAt
      : undefined;
  chat.setCacheStartedAt(assistantLastLlmAt ?? null);

  // Skip the assistant save when the user save failed: the message would be
  // written without a companion user turn or surviving thread metadata.
  if (userSaved) {
    const assistantSave = await persistMessage(
      saveCid,
      uid,
      resp.text,
      false,
      isStale,
      activePair,
      assistantLastLlmAt,
      requestStartedAt,
    );
    if (assistantSave === 'gone') {
      await restartDeletedChat(
        uid,
        turns,
        isStale,
        activePair,
        assistantLastLlmAt,
        requestStartedAt,
      );
    }
  }
};

const reportSendFailure = (e: unknown, isStale: () => boolean) => {
  if (isStale()) return;
  console.error(e);
  const message = describeLlmError(e, 'Failed to get AI response');
  chat.setError(message);
  $q.notify({ type: 'negative', message });
};

const finishSendAttempt = async (isStale: () => boolean) => {
  if (isStale()) return;
  chat.setTyping(false);
  chat.setLoading(false);
  // A declined send committed no turn: retry the untouched-seed check
  // here so hydration deferred by the in-flight lock is not lost until
  // remount. A committed turn already vetoes the reseed on its own.
  reseedUntouchedSeed();
  await scrollToBottom();
};

const resumePendingReply = async (pending: SavedTurnGeneration) => {
  if (chat.isLoading || chat.modelPatchPending) return;
  if (!pendingReplyIsLive(pending)) {
    clearPendingCredentialReply(pending);
    return;
  }
  if (!onlineManager.isOnline()) {
    $q.notify({
      type: 'warning',
      message: 'You are offline. Reconnect to retry the pending reply.',
    });
    return;
  }
  // The retry is itself the current chat operation. Re-keying the recovery
  // lets a preflight-declined or unsaved replacement send leave the original
  // continuation retryable while still superseding older in-flight work.
  const opGen = chat.nextGeneration();
  const resumedTurn = { ...pending, opGen };
  chat.setPendingCredentialReply(resumedTurn);
  const isStale = () => isStaleOperation(resumedTurn.opGen, resumedTurn.sessionGen);
  chat.clearError();
  chat.setLoading(true);
  chat.setTyping(true);
  try {
    await generateSavedTurn(resumedTurn);
  } catch (e: unknown) {
    reportSendFailure(e, isStale);
  } finally {
    await finishSendAttempt(isStale);
  }
};

const retryCredentialStatus = () => {
  const pending = chat.pendingCredentialReply;
  if (!pending) {
    void credentialStatusQuery.refetch();
    return;
  }
  void resumePendingReply(pending);
};

const onSend = async (draft: string) => {
  const content = draft.trim();
  if (!content || chat.isLoading || chat.modelPatchPending || chat.threadSelectPending) return;

  const pending = chat.pendingCredentialReply;
  const pendingContent = pending?.turns[0]?.isUser ? pending.turns[0].message : undefined;
  if (pending && pendingReplyIsLive(pending) && pendingContent === content) {
    // The first attempt already appended and saved this user turn. Treat an
    // identical resend as the retry for that turn, not as a new turn.
    input.value = '';
    await resumePendingReply(pending);
    return;
  }

  chat.clearError();

  const uid = getUserId();
  const cid = ensureChatId();
  if (isDeletePending(cid)) return;

  // Per-request snapshot for both persistence and generation; a thread-specific
  // choice must never resolve through the global llmSettings.selection.
  const activePair: LlmModelPair = chat.activeModel ?? { ...llmSettings.llm.defaultModel };
  const thinkingOverride = chat.thinkingOverride;
  const activeSelection = llmSettings.selectionFor(activePair);
  // The credential refresh inside ensureSendable awaits. Do not claim a new
  // chat operation for a send that is declined before committing: doing so
  // would supersede both thread restores and any older pending reply for no
  // replacement turn. The loading lock below bars user-driven operations while
  // those checks run; the baseline generation still guards unconventional
  // mutations before the commit point.
  const generationBeforeChecks = chat.generation;
  const sessionGen = auth.sessionGeneration;
  const contextChangedBeforeCommit = () =>
    chat.generation !== generationBeforeChecks || auth.sessionGeneration !== sessionGen;
  // The live input can diverge from the submitted draft while the credential
  // check awaits; only an untouched draft is cleared below.
  const submittedInput = input.value;
  let isStale = contextChangedBeforeCommit;
  // Claim the loading lock before the first await: every mutating control —
  // model pick, thread select, new chat, delete, repeat send — gates on
  // isLoading, so the credential refresh cannot be raced by a mid-check
  // selection change.
  chat.setLoading(true);
  try {
    // The credential check awaits inside the lock: every exit — decline,
    // throw or supersession — must release it from the finally below.
    if (!(await ensureSendable(activePair, activeSelection))) return;
    if (isStale()) return;
    // Generation needs the network and the history save would pause until
    // reconnect: decline before committing the turn, matching the
    // credential-miss path above.
    if (!onlineManager.isOnline()) {
      $q.notify({
        type: 'warning',
        message: 'You are offline. Reconnect to send a message.',
      });
      return;
    }
    if (contextChangedBeforeCommit()) return;
    const opGen = chat.nextGeneration();
    isStale = () => isStaleOperation(opGen, sessionGen);
    chat.addMessage({ type: 'user', content });
    if (input.value === submittedInput) input.value = '';
    chat.setTyping(true);
    await scrollToBottom();

    const turns: Array<{ message: string; isUser: boolean }> = [{ message: content, isUser: true }];
    let saveCid = cid;
    const firstSave = await persistMessage(saveCid, uid, content, true, isStale, activePair);
    let userSaved = firstSave === 'saved';
    if (firstSave === 'gone') {
      const restarted = await restartDeletedChat(uid, turns, isStale, activePair);
      userSaved = restarted !== null;
      if (restarted !== null) saveCid = restarted;
    }
    // A durable replacement turn supersedes the older recovery continuation.
    // Declined sends and unsaved local attempts must not erase that retry path,
    // and a save that settles after an account switch must not erase the
    // replacement session's own continuation.
    if (userSaved && !isStale()) {
      chat.clearPendingCredentialReply();
      // Cancel any in-flight list GET first: with no cached data a bare
      // invalidate dedupes into that pending snapshot, which can predate this
      // turn's row (initial load) and would then never carry it. Cancelling
      // forces exactly one replacement GET whose snapshot postdates the row;
      // the cancelled request never lands, so no extra request is issued.
      await queryClient.cancelQueries({ queryKey: chatKeys.threads(uid) });
      // The awaited save and cancel both give a session reset room to land;
      // a stale continuation must not touch the replacement session's list.
      if (!isStale()) void queryClient.invalidateQueries({ queryKey: chatKeys.threads(uid) });
    }
    if (isStale()) return;

    const savedTurn: SavedTurnGeneration = {
      saveCid,
      threadId: chat.chatId ?? saveCid,
      uid,
      activePair: { ...activePair },
      thinkingOverride,
      opGen,
      sessionGen,
      turns,
      requestMessages: chat.messages.map((m) => ({
        role: m.type === 'user' ? 'user' : 'assistant',
        content: m.content,
      })),
      userSaved,
    };
    await generateSavedTurn(savedTurn);
  } catch (e: unknown) {
    reportSendFailure(e, isStale);
  } finally {
    await finishSendAttempt(isStale);
  }
};

const onNewChat = () => {
  if (chat.isLoading || chat.modelPatchPending) return;
  chat.startNewChat();
  seedActiveModel();
  // Add a fresh greeting for the new chat
  chat.addMessage({
    type: 'ai',
    content: GREETING_MESSAGE,
  });
  mobileSidebarOpen.value = false;
  void scrollToBottom();
};

const onRenameThread = async ({ threadId, title }: { threadId: string; title: string }) => {
  if (chat.isLoading || chat.modelPatchPending) return;
  const sessionGen = auth.sessionGeneration;
  try {
    await updateThreadMutation.mutateAsync({
      threadId,
      patch: { title },
      userId: getUserId(),
    });
  } catch (e) {
    if (auth.sessionGeneration !== sessionGen) return;
    console.error(e);
    $q.notify({ type: 'negative', message: 'Failed to rename conversation' });
  }
};

const confirmDelete = (t: ChatThreadSummaryDTO) => {
  if (chat.isLoading || chat.modelPatchPending || isDeletePending(t.ThreadId)) return;
  threadToDelete.value = t;
  showDeleteConfirm.value = true;
  dialogGen.value += 1;
};

const deleteThread = async () => {
  const thread = threadToDelete.value;
  if (!thread || chat.isLoading || chat.modelPatchPending) return;

  isDeleting.value = true;
  const uid = getUserId();
  const isActiveThread = chat.chatId === thread.ThreadId;
  const opGen = isActiveThread ? chat.nextGeneration() : chat.generation;
  if (isActiveThread) chat.clearPendingCredentialReply();
  const sessionGen = auth.sessionGeneration;
  const dialogToken = dialogGen.value;
  const key = deleteKey(sessionGen, uid, thread.ThreadId);
  const token = Symbol(thread.ThreadId);
  pendingDeletes.set(key, token);
  try {
    await deleteThreadMutation.mutateAsync({
      threadId: thread.ThreadId,
      userId: uid,
    });

    if (auth.sessionGeneration === sessionGen) {
      // Recheck the current chat rather than trusting the pre-await snapshot:
      // the user may have selected or started another conversation while the
      // DELETE was in flight, and only the still-active thread may be reset.
      if (chat.chatId === thread.ThreadId) {
        chat.startNewChat();
        seedActiveModel();
        chat.addMessage({
          type: 'ai',
          content: GREETING_MESSAGE,
        });
      }

      $q.notify({ type: 'positive', message: 'Conversation deleted successfully' });
    }
  } catch (e) {
    if (!isStaleOperation(opGen, sessionGen)) {
      console.error(e);
      $q.notify({ type: 'negative', message: 'Failed to delete conversation' });
    }
  } finally {
    if (pendingDeletes.get(key) === token) {
      pendingDeletes.delete(key);
    }
    if (dialogToken === dialogGen.value) {
      isDeleting.value = false;
      showDeleteConfirm.value = false;
      threadToDelete.value = null;
    }
  }
};

onMounted(() => {
  const uid = getUserId();
  const sessionGen = auth.sessionGeneration;
  if (chat.ownerId === null) {
    chat.bindOwner(uid, sessionGen);
  } else if (chat.ownerId !== uid || chat.ownerSessionGen !== sessionGen) {
    chat.resetForUser(uid, sessionGen);
  }
  // Seed only a fresh chat's model; keep any existing model on remount. A
  // surviving seed is then reconciled with the current default, which may
  // have hydrated while the page was away.
  seedActiveModel();
  reseedUntouchedSeed();
  // Warm greeting if empty
  if (chat.messages.length === 0) {
    chat.addMessage({
      type: 'ai',
      content: GREETING_MESSAGE,
    });
  }
  void scrollToBottom();
});
</script>

<style scoped lang="scss">
.chat-page {
  height: calc(100dvh - 61px);
  box-sizing: border-box;
  overflow: hidden;
  padding: 24px;
  background: var(--bg-page);
  display: flex;
  flex-direction: column;
}

.chat-body {
  display: flex;
  flex: 1;
  min-height: 0;
  gap: 16px;
  width: 100%;
  max-width: 1240px;
  margin: 0 auto;
}

.chat-sidebar-pane {
  flex: 0 0 280px;
  min-height: 0;
  display: flex;
}

.chat-column {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  max-width: 900px;
  margin: 0 auto;
}

.chat-header {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 12px;
  margin-bottom: 16px;
  flex-shrink: 0;
  min-width: 0;
}

.chat-header-row {
  display: flex;
  align-items: center;
  min-width: 0;
}

.chat-controls {
  display: flex;
  align-items: center;
  flex: 1 1 auto;
  min-width: 0;
}

/* 375px has no room for title + both controls in one 327px row: wrap the
   controls onto a second full-width row while keeping the title visible. */
.chat-header--stacked .chat-controls {
  flex: 1 1 100%;
}

.chat-title {
  font-size: 1.5rem;
  font-weight: 700;
  color: var(--text-primary);
  margin: 0;
}

.chat-composer {
  flex-shrink: 0;
}

.chat-sidebar-mobile {
  width: 300px;
  max-width: 85vw;
  height: 100%;
  background: var(--bg-page);
  display: flex;
  flex-direction: column;
}
</style>
