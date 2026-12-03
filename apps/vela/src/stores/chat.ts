import { defineStore } from 'pinia';
import { ref } from 'vue';
import type { LlmEffort, LlmModelPair } from '@vela/common';

export interface ChatMessage {
  id: string;
  type: 'user' | 'ai';
  content: string;
  timestamp: Date;
  context?: Record<string, unknown>;
}

export interface SavedTurnGeneration {
  saveCid: string;
  threadId: string;
  uid: string;
  activePair: LlmModelPair;
  thinkingOverride: LlmEffort | null;
  opGen: number;
  sessionGen: number;
  turns: Array<{ message: string; isUser: boolean }>;
  userSaved: boolean;
}

export const useChatStore = defineStore('chat', () => {
  // State
  const messages = ref<ChatMessage[]>([]);
  const isTyping = ref(false);
  const isLoading = ref(false);
  const error = ref<string | null>(null);
  const chatId = ref<string | null>(null); // current conversation/thread id
  const ownerId = ref<string | null>(null);
  const ownerSessionGen = ref<number | null>(null);
  const generation = ref(0);

  // Chat-specific selection state that must survive route changes but reset
  // with the conversation. activeModel is seeded from Settings for fresh
  // chats; activeModelIsSeed records that the current model is still that
  // seed (an explicit pick or thread restore ends its ownership) and lives
  // here because page-local state would forget it on a route remount.
  // isPersistedThread tracks whether a thread metadata row exists (a client
  // UUID alone does not) and gates model PATCHes. modelPatchPending guards
  // the in-flight saved-thread model transition alongside the conversation
  // state so a route remount cannot unlock it; threadSelectPending does the
  // same for an in-flight saved-thread restore.
  const activeModel = ref<LlmModelPair | null>(null);
  const activeModelIsSeed = ref(false);
  const thinkingOverride = ref<LlmEffort | null>(null);
  const cacheStartedAt = ref<number | null>(null);
  const isPersistedThread = ref(false);
  const modelPatchPending = ref(false);
  const threadSelectPending = ref(false);
  // Recovery state must survive a route remount because the chat itself does.
  const pendingCredentialReply = ref<SavedTurnGeneration | null>(null);
  let activeModelPatchToken: symbol | null = null;
  let activeThreadSelectToken: symbol | null = null;

  const setActiveModel = (pair: LlmModelPair | null) => {
    activeModel.value = pair;
  };

  const setActiveModelIsSeed = (isSeed: boolean) => {
    activeModelIsSeed.value = isSeed;
  };

  const setThinkingOverride = (effort: LlmEffort | null) => {
    thinkingOverride.value = effort;
  };

  const setCacheStartedAt = (timestamp: number | null) => {
    cacheStartedAt.value = timestamp;
  };

  const setIsPersistedThread = (persisted: boolean) => {
    isPersistedThread.value = persisted;
  };

  const setPendingCredentialReply = (pending: SavedTurnGeneration) => {
    pendingCredentialReply.value = pending;
  };

  const clearPendingCredentialReply = () => {
    pendingCredentialReply.value = null;
  };

  const setModelPatching = (pending: boolean) => {
    if (!pending) activeModelPatchToken = null;
    modelPatchPending.value = pending;
  };

  const startModelPatch = (): symbol => {
    const token = Symbol('modelPatch');
    activeModelPatchToken = token;
    modelPatchPending.value = true;
    return token;
  };

  const finishModelPatch = (token: symbol) => {
    if (activeModelPatchToken !== token) return;
    activeModelPatchToken = null;
    modelPatchPending.value = false;
  };

  const startThreadSelect = (): symbol => {
    const token = Symbol('threadSelect');
    activeThreadSelectToken = token;
    threadSelectPending.value = true;
    return token;
  };

  const finishThreadSelect = (token: symbol) => {
    if (activeThreadSelectToken !== token) return;
    activeThreadSelectToken = null;
    threadSelectPending.value = false;
  };

  const nextGeneration = () => {
    generation.value += 1;
    // A newer chat operation supersedes any saved-turn credential retry.
    pendingCredentialReply.value = null;
    return generation.value;
  };
  const isStale = (gen: number) => gen !== generation.value;

  // Actions
  const addMessage = (message: Omit<ChatMessage, 'id' | 'timestamp'>) => {
    const newMessage: ChatMessage = {
      ...message,
      id: crypto.randomUUID(),
      timestamp: new Date(),
    };
    messages.value.push(newMessage);
  };

  const setMessages = (list: ChatMessage[]) => {
    messages.value = [...list];
  };

  const setTyping = (typing: boolean) => {
    isTyping.value = typing;
  };

  const setLoading = (loading: boolean) => {
    isLoading.value = loading;
  };

  const setError = (errorMessage: string | null) => {
    error.value = errorMessage;
  };

  const setChatId = (id: string | null) => {
    chatId.value = id;
  };

  const startNewChat = () => {
    generation.value += 1;
    chatId.value = crypto.randomUUID();
    messages.value = [];
    error.value = null;
    isTyping.value = false;
    isLoading.value = false;
    activeModel.value = null;
    activeModelIsSeed.value = false;
    thinkingOverride.value = null;
    cacheStartedAt.value = null;
    isPersistedThread.value = false;
    pendingCredentialReply.value = null;
    activeModelPatchToken = null;
    modelPatchPending.value = false;
    activeThreadSelectToken = null;
    threadSelectPending.value = false;
  };

  const resetForUser = (uid: string | null, sessionGen: number | null) => {
    startNewChat();
    ownerId.value = uid;
    ownerSessionGen.value = sessionGen;
  };

  const bindOwner = (uid: string | null, sessionGen: number | null) => {
    ownerId.value = uid;
    ownerSessionGen.value = sessionGen;
  };

  const clearMessages = () => {
    messages.value = [];
    // keep chatId as-is so subsequent sends continue the same thread unless caller resets
  };

  const clearError = () => {
    error.value = null;
  };

  return {
    // State
    messages,
    isTyping,
    isLoading,
    error,
    chatId,
    activeModel,
    activeModelIsSeed,
    thinkingOverride,
    cacheStartedAt,
    isPersistedThread,
    modelPatchPending,
    threadSelectPending,
    ownerId,
    ownerSessionGen,
    generation,
    pendingCredentialReply,
    // Actions
    nextGeneration,
    isStale,
    addMessage,
    setMessages,
    setTyping,
    setLoading,
    setError,
    setChatId,
    setActiveModel,
    setActiveModelIsSeed,
    setThinkingOverride,
    setCacheStartedAt,
    setIsPersistedThread,
    setPendingCredentialReply,
    clearPendingCredentialReply,
    setModelPatching,
    startModelPatch,
    finishModelPatch,
    startThreadSelect,
    finishThreadSelect,
    startNewChat,
    resetForUser,
    bindOwner,
    clearMessages,
    clearError,
  };
});
