<template>
  <q-page class="q-pa-md">
    <div class="row q-mb-md">
      <div class="col">
        <h4 class="q-my-none">My Dictionaries</h4>
        <p class="text-grey-7">
          Manage sentences saved to your dictionaries from the browser extension
        </p>
      </div>
      <div class="col-auto">
        <q-btn
          color="primary"
          icon="refresh"
          label="Refresh"
          :loading="loading"
          @click="loadEntries"
        />
      </div>
    </div>

    <!-- Loading State -->
    <div v-if="loading && entries.length === 0" class="text-center q-pa-xl">
      <q-spinner color="primary" size="3em" />
      <p class="text-grey-7 q-mt-md">Loading dictionary entries...</p>
    </div>

    <!-- Error State -->
    <q-banner v-else-if="error" class="bg-negative text-white q-mb-md" rounded>
      <template #avatar>
        <q-icon name="error" color="white" />
      </template>
      {{ error }}
      <template #action>
        <q-btn flat color="white" label="Retry" @click="loadEntries" />
      </template>
    </q-banner>

    <!-- Empty State -->
    <q-card v-else-if="entries.length === 0" flat bordered class="q-pa-xl text-center">
      <q-icon name="chat_bubble_outline" size="4em" color="grey-5" />
      <h6 class="q-mt-md q-mb-sm">No Dictionary Entries Yet</h6>
      <p class="text-grey-7 q-mb-md">
        Install the Vela browser extension to save entries from any webpage.
      </p>
      <q-btn
        color="primary"
        label="Learn More"
        icon="extension"
        href="https://github.com/your-repo/vela-extension"
        target="_blank"
        flat
      />
    </q-card>

    <!-- Entries List -->
    <div v-else class="entries-grid">
      <q-card v-for="item in entries" :key="item.sentence_id" flat bordered class="entry-card">
        <q-card-section>
          <div class="row items-start q-mb-sm">
            <div class="col entry-text">
              <template v-if="tokenMap.has(item.sentence_id)">
                <template v-for="(token, index) in tokenMap.get(item.sentence_id)" :key="index">
                  <button
                    v-if="isContentWord(token)"
                    type="button"
                    class="clickable-token"
                    :aria-label="`Look up ${token.surface_form}`"
                    :title="`Look up ${token.surface_form}`"
                    @click="handleTokenClick($event, token, item.sentence_id)"
                  >
                    {{ token.surface_form }}
                  </button>
                  <span v-else>{{ token.surface_form }}</span>
                </template>
              </template>
              <span v-else>{{ item.sentence }}</span>
            </div>
            <q-badge
              v-if="difficultyMap.has(item.sentence_id)"
              :color="difficultyColor(difficultyMap.get(item.sentence_id)!)"
              class="q-ml-sm"
              :label="difficultyMap.get(item.sentence_id)"
              data-testid="difficulty-badge"
            />
            <q-btn
              flat
              round
              dense
              icon="volume_up"
              color="primary"
              size="sm"
              class="q-ml-sm"
              @click="handlePronounce(item)"
              data-testid="btn-pronounce-sentence"
            >
              <q-tooltip>Pronunciation</q-tooltip>
            </q-btn>
          </div>

          <div v-if="item.context" class="entry-meta q-mt-sm">
            <q-icon name="description" size="xs" class="q-mr-xs" />
            <span class="text-grey-7">{{ item.context }}</span>
          </div>

          <div v-if="item.source_url" class="entry-meta q-mt-xs">
            <q-icon name="link" size="xs" class="q-mr-xs" />
            <a :href="item.source_url" target="_blank" class="text-primary">
              {{ formatUrl(item.source_url) }}
            </a>
          </div>

          <div class="entry-date q-mt-sm text-grey-6">
            <q-icon name="schedule" size="xs" class="q-mr-xs" />
            {{ formatDate(item.created_at) }}
          </div>
        </q-card-section>

        <q-card-actions align="right">
          <q-btn
            flat
            dense
            color="primary"
            icon="psychology"
            label="Ask AI"
            size="sm"
            @click="handleAskAI(item)"
          />
          <q-btn
            flat
            dense
            color="negative"
            icon="delete"
            label="Delete"
            size="sm"
            @click="confirmDelete(item)"
          />
        </q-card-actions>
      </q-card>
    </div>

    <!-- Definition popover (single shared instance) -->
    <q-menu
      v-model="popoverOpen"
      :target="popoverTarget ?? undefined"
      anchor="bottom left"
      self="top left"
      :offset="[0, 4]"
    >
      <q-card style="min-width: 240px; max-width: 320px" class="q-pa-sm">
        <q-card-section v-if="popoverLookup === 'loading'" class="text-center q-py-md">
          <q-spinner color="primary" size="1.5em" />
        </q-card-section>

        <q-card-section v-else-if="popoverLookup === 'notfound'">
          <div class="text-grey-7 text-sm">No definition found</div>
        </q-card-section>

        <q-card-section v-else>
          <div class="row items-baseline q-mb-xs">
            <span class="text-h6 q-mr-sm">{{ (popoverLookup as JishoResult).word }}</span>
            <span class="text-grey-7 text-caption">{{
              (popoverLookup as JishoResult).reading
            }}</span>
          </div>
          <q-badge
            v-if="(popoverLookup as JishoResult).jlpt"
            color="primary"
            class="q-mb-sm"
            :label="(popoverLookup as JishoResult).jlpt!.toUpperCase()"
          />
          <ol class="q-mt-xs q-pl-md q-mb-sm">
            <li
              v-for="meaning in (popoverLookup as JishoResult).meanings.slice(0, 3)"
              :key="meaning"
              class="text-sm"
            >
              {{ meaning }}
            </li>
          </ol>
          <q-btn
            dense
            flat
            color="primary"
            icon="add"
            :label="flashcardBtnLabel"
            :loading="flashcardState === 'loading'"
            :disable="
              flashcardState === 'added' || flashcardState === 'exists' || noMeaningAvailable
            "
            size="sm"
            @click="handleAddFlashcard"
            data-testid="btn-add-flashcard"
          />
        </q-card-section>
      </q-card>
    </q-menu>

    <!-- AI Analysis Dialog -->
    <q-dialog v-model="aiDialog" position="standard">
      <q-card style="min-width: 500px; max-width: 800px">
        <q-card-section class="row items-center q-pb-none">
          <div class="text-h6">AI Sentence Analysis</div>
          <q-space />
          <q-btn icon="close" flat round dense v-close-popup />
        </q-card-section>

        <q-card-section v-if="analyzingSentence">
          <div class="sentence-display q-pa-md rounded-borders q-mb-md">
            <div class="text-weight-medium sentence-text">{{ analyzingSentence.sentence }}</div>
          </div>

          <div v-if="analyzing && !streamingText" class="text-center q-py-xl">
            <q-spinner color="primary" size="2em" />
            <p class="analyzing-text q-mt-md">Analyzing with AI...</p>
          </div>

          <div v-else-if="analysisError" class="q-pa-md bg-negative text-white rounded-borders">
            <q-icon name="error" class="q-mr-sm" />
            {{ analysisError }}
          </div>

          <div v-else-if="streamingText || analysisResult" class="analysis-content">
            <div class="analysis-text markdown-content" v-html="renderedMarkdown"></div>
            <q-separator v-if="!analyzing" class="q-my-md" />
            <div v-if="!analyzing" class="text-caption provider-info">
              Powered by {{ analysisResult?.provider }} ({{ analysisResult?.model }})
            </div>
          </div>
        </q-card-section>

        <q-card-actions align="right">
          <q-btn flat label="Close" color="primary" v-close-popup />
        </q-card-actions>
      </q-card>
    </q-dialog>

    <!-- Delete Confirmation Dialog -->
    <q-dialog v-model="deleteDialog">
      <q-card style="min-width: 350px">
        <q-card-section>
          <div class="text-h6">Delete Entry</div>
        </q-card-section>

        <q-card-section class="q-pt-none">
          Are you sure you want to delete this entry?
          <div v-if="entryToDelete" class="q-mt-md q-pa-sm bg-grey-2 rounded-borders">
            <em>"{{ entryToDelete.sentence }}"</em>
          </div>
        </q-card-section>

        <q-card-actions align="right">
          <q-btn flat label="Cancel" color="primary" v-close-popup />
          <q-btn flat label="Delete" color="negative" :loading="deleting" @click="handleDelete" />
        </q-card-actions>
      </q-card>
    </q-dialog>
  </q-page>
</template>

<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed, watch } from 'vue';
import { useQuasar } from 'quasar';
import { storeToRefs } from 'pinia';
import { useQueryClient } from '@tanstack/vue-query';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { llmClient, describeLlmError } from '@/services/llm';
import {
  getMyDictionaries,
  deleteDictionaryEntry,
  type MyDictionaryEntry,
  type SentenceAnalysis,
} from '@/services/myDictionariesService';
import { tokenize, type Token } from '@vela/common/tokenizer';
import { computeDifficulty, isContentWord, katakanaToHiragana } from '@/utils/japanese';
import type { JishoResult } from '@/services/vocabularyService';
import {
  dictionaryLookupQueryOptions,
  useAddFlashcardMutation,
} from '@/composables/queries/useVocabularyQueries';
import { useLLMSettingsStore } from '@/stores/llmSettings';
import { useConfiguredLlmProviders } from '@/composables/queries/useConfiguredLlmProviders';
import { buildLlmModelOptions, isPairAvailable } from '@/utils/llmModelOptions';
import { useAuthStore } from '@/stores/auth';
import { generatePronunciation, playAudio } from '@/services/ttsService';

const $q = useQuasar();
const queryClient = useQueryClient();
const addFlashcardMutation = useAddFlashcardMutation();
const llmSettings = useLLMSettingsStore();
const {
  configuredProviders,
  ensureProviderConfigured,
  isPending: credentialsPending,
  isError: credentialsError,
} = useConfiguredLlmProviders();
const authStore = useAuthStore();
const { selection } = storeToRefs(llmSettings);
const { user } = storeToRefs(authStore);

const entries = ref<MyDictionaryEntry[]>([]);
const loading = ref(false);
const error = ref('');
const deleteDialog = ref(false);
const deleting = ref(false);
const entryToDelete = ref<MyDictionaryEntry | null>(null);

// AI Analysis state
const aiDialog = ref(false);
const analyzing = ref(false);
const analyzingSentence = ref<MyDictionaryEntry | null>(null);
const analysisResult = ref<SentenceAnalysis | null>(null);
const analysisError = ref('');
const streamingText = ref('');

// Tokenization — sentence_id → Token[]
const tokenMap = ref(new Map<string, Token[]>());
const difficultyMap = ref(new Map<string, string>());

// Definition popover (single shared instance)
const popoverOpen = ref(false);
const popoverTarget = ref<HTMLElement | null>(null);
const activeToken = ref<{ token: Token; sentenceId: string } | null>(null);
const popoverLookup = ref<JishoResult | 'loading' | 'notfound'>('notfound');
const flashcardState = ref<'idle' | 'loading' | 'added' | 'exists' | 'error'>('idle');
const noMeaningAvailable = computed(
  () =>
    popoverLookup.value !== 'loading' &&
    popoverLookup.value !== 'notfound' &&
    popoverLookup.value.meanings.length === 0,
);

interface ActiveTokenIdentity {
  sentenceId: string;
  token: Token;
}

function getActiveTokenIdentity(token: Token, sentenceId: string): ActiveTokenIdentity {
  return {
    sentenceId,
    token,
  };
}

function isActiveTokenIdentity(identity: ActiveTokenIdentity): boolean {
  return (
    activeToken.value?.sentenceId === identity.sentenceId &&
    activeToken.value.token === identity.token
  );
}

/** Return the token's reading when it is a reliable dictionary-form reading:
 *  - reading exists and differs from surface_form (not a fallback)
 *  - surface_form === dictionary_form (token is un-inflected) */
function getDictionaryFormReading(token: Token): string | undefined {
  return token.reading &&
    token.reading !== token.surface_form &&
    token.surface_form === token.dictionary_form
    ? token.reading
    : undefined;
}

// Configure marked options
marked.setOptions({
  breaks: true,
  gfm: true,
});

// Computed property to render markdown with XSS protection
const renderedMarkdown = computed(() => {
  const text = streamingText.value || analysisResult.value?.analysis || '';
  if (!text) return '';
  const rawHtml = marked.parse(text) as string;
  // Sanitize HTML to prevent XSS attacks from LLM output or user input
  return DOMPurify.sanitize(rawHtml, {
    ALLOWED_TAGS: [
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'p',
      'br',
      'strong',
      'em',
      'u',
      's',
      'del',
      'ul',
      'ol',
      'li',
      'blockquote',
      'code',
      'pre',
      'a',
      'hr',
      'table',
      'thead',
      'tbody',
      'tr',
      'th',
      'td',
    ],
    ALLOWED_ATTR: ['href', 'target', 'rel'],
    ALLOW_DATA_ATTR: false,
  });
});

const flashcardBtnLabel = computed(() => {
  switch (flashcardState.value) {
    case 'added':
      return 'Added!';
    case 'exists':
      return 'Already in your deck';
    case 'loading':
      return '';
    default:
      return 'Add to flashcards';
  }
});

onMounted(() => {
  loadEntries();
});

function difficultyColor(level: string): string {
  const map: Record<string, string> = {
    N5: 'green',
    N4: 'teal',
    N3: 'blue',
    N2: 'orange',
    N1: 'red',
    '—': 'grey',
  };
  return map[level] ?? 'grey';
}

async function loadEntries() {
  loading.value = true;
  error.value = '';

  try {
    entries.value = await getMyDictionaries();

    // Tokenize all sentences in parallel; failures are non-fatal
    const newMap = new Map<string, Token[]>();
    const newDifficultyMap = new Map<string, string>();
    await Promise.all(
      entries.value.map(async (item) => {
        try {
          const tokens = await tokenize(item.sentence);
          newMap.set(item.sentence_id, tokens);
          newDifficultyMap.set(item.sentence_id, computeDifficulty(tokens));
        } catch {
          // Tokenization failure is non-fatal — entry renders as plain text
        }
      }),
    );
    tokenMap.value = newMap;
    difficultyMap.value = newDifficultyMap;
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Failed to load dictionary entries';
  } finally {
    loading.value = false;
  }
}

async function handleTokenClick(event: MouseEvent, token: Token, sentenceId: string) {
  popoverTarget.value = event.currentTarget as HTMLElement;
  activeToken.value = { token, sentenceId };
  popoverLookup.value = 'loading';
  flashcardState.value = 'idle';
  popoverOpen.value = true;

  const current = getActiveTokenIdentity(token, sentenceId);
  try {
    const result = await queryClient.fetchQuery(
      dictionaryLookupQueryOptions(
        token.dictionary_form,
        // Pass the contextual reading so the API can pick the matching
        // Jisho entry for homographs (e.g. 今日 → きょう vs こんにち).
        // Only use the kuromoji reading when the token is in its dictionary
        // (un-inflected) form — for inflected tokens the reading is the
        // surface form's pronunciation, not the lemma's, so it would not
        // match Jisho's lemma reading.
        getDictionaryFormReading(token),
      ),
    );
    if (!isActiveTokenIdentity(current)) return;
    popoverLookup.value = result ?? 'notfound';
  } catch (err) {
    console.error('[Vela] Dictionary lookup failed:', err);
    if (!isActiveTokenIdentity(current)) return;
    popoverLookup.value = 'notfound';
  }
}

async function handleAddFlashcard() {
  if (!activeToken.value || popoverLookup.value === 'loading' || popoverLookup.value === 'notfound')
    return;

  const lookup = popoverLookup.value as JishoResult;
  const entry = entries.value.find((e) => e.sentence_id === activeToken.value!.sentenceId);
  const current = getActiveTokenIdentity(activeToken.value.token, activeToken.value.sentenceId);

  flashcardState.value = 'loading';
  try {
    // Prefer the kuromoji token reading (contextual) over Jisho's first result.
    // Kuromoji disambiguates homographs correctly (e.g. 今日→こんいち vs きょう).
    // When kuromoji doesn't know a word it falls back to surface_form as reading;
    // in that case prefer Jisho's reading instead.
    // Kuromoji returns readings in katakana — convert to hiragana so the
    // downstream API stores the correct script in the `hiragana` field.
    const reading =
      // Use kuromoji reading only when the token is in dictionary (non-inflected)
      // form. For inflected tokens (surface_form !== dictionary_form), kuromoji
      // returns the reading of the inflected surface (e.g. タベタ for 食べた)
      // rather than the lemma reading (たべる), so we prefer the Jisho result
      // which was queried with the dictionary_form.
      (() => {
        const dictReading = getDictionaryFormReading(activeToken.value.token);
        return dictReading ? katakanaToHiragana(dictReading) : lookup.reading;
      })();

    const result = await addFlashcardMutation.mutateAsync({
      japanese_word: activeToken.value.token.dictionary_form,
      // Omit reading when empty — the API schema rejects empty strings (min(1))
      // but accepts the field being absent (optional).
      ...(reading ? { reading } : {}),
      english_translation: lookup.meanings[0] ?? '',
      ...(entry?.sentence ? { example_sentence_jp: entry.sentence } : {}),
      ...(entry?.source_url ? { source_url: entry.source_url } : {}),
      ...(lookup.jlpt
        ? (() => {
            const normalizedJlpt = String(lookup.jlpt)
              .toLowerCase()
              .replace(/[^a-z0-9]/g, '');
            const levelMatch = normalizedJlpt.match(/([1-5])/);
            const levelText = levelMatch?.[1];
            const level = levelText ? Number.parseInt(levelText, 10) : Number.NaN;
            return level >= 1 && level <= 5 ? { jlpt_level: level as 1 | 2 | 3 | 4 | 5 } : {};
          })()
        : {}),
    });

    if (!isActiveTokenIdentity(current)) {
      return;
    }

    flashcardState.value = result.alreadyInSRS ? 'exists' : 'added';
  } catch {
    if (!isActiveTokenIdentity(current)) {
      return;
    }

    flashcardState.value = 'error';
    $q.notify({ type: 'negative', message: 'Failed to add flashcard', position: 'top' });
  }
}

function confirmDelete(entry: MyDictionaryEntry) {
  entryToDelete.value = entry;
  deleteDialog.value = true;
}

async function handleDelete() {
  if (!entryToDelete.value) return;

  deleting.value = true;

  try {
    await deleteDictionaryEntry(entryToDelete.value.sentence_id);

    // Remove from list
    entries.value = entries.value.filter(
      (entry) => entry.sentence_id !== entryToDelete.value?.sentence_id,
    );

    $q.notify({
      type: 'positive',
      message: 'Dictionary entry deleted successfully',
      position: 'top',
    });

    deleteDialog.value = false;
    entryToDelete.value = null;
  } catch (err) {
    $q.notify({
      type: 'negative',
      message: err instanceof Error ? err.message : 'Failed to delete dictionary entry',
      position: 'top',
    });
  } finally {
    deleting.value = false;
  }
}

function formatDate(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffDays === 0) {
    return 'Today at ' + date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
  } else if (diffDays === 1) {
    return (
      'Yesterday at ' + date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
    );
  } else if (diffDays < 7) {
    return diffDays + ' days ago';
  } else {
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }
}

function formatUrl(url: string): string {
  try {
    const urlObj = new URL(url);
    return urlObj.hostname.replace('www.', '');
  } catch {
    return url;
  }
}

// In-flight analysis request; a new ask or a closed dialog aborts it so two
// streams can never write into the same streamingText/analysisResult.
let analysisAbort: AbortController | null = null;

async function handleAskAI(entry: MyDictionaryEntry) {
  analysisAbort?.abort();
  const controller = new AbortController();
  analysisAbort = controller;
  const initiatingUserId = user.value?.id ?? authStore.session?.user?.id ?? null;
  const initiatingGeneration = authStore.sessionGeneration;
  const isInitiatingSession = () =>
    authStore.sessionGeneration === initiatingGeneration &&
    (user.value?.id ?? authStore.session?.user?.id ?? null) === initiatingUserId;

  if (!initiatingUserId) {
    $q.notify({
      type: 'warning',
      message: 'Please sign in to use AI analysis',
      position: 'top',
    });
    return;
  }

  if (credentialsPending.value) {
    $q.notify({
      type: 'info',
      message: 'Checking saved API keys. Try again in a moment.',
      position: 'top',
    });
    return;
  }
  if (credentialsError.value) {
    $q.notify({
      type: 'warning',
      message:
        'API key status could not be checked. Retry the check in Settings or Chat before analyzing.',
      position: 'top',
    });
    return;
  }
  // Snapshot the selection before the credential refresh await below so the
  // availability check and the streamed request use the same pair.
  const activeSelection = selection.value;
  const pair = { provider: activeSelection.provider, model: activeSelection.model };
  // A missing provider on an otherwise successful snapshot gets one fresh
  // read before declining — the key may postdate the cached status.
  const providerCheck = await ensureProviderConfigured(pair.provider);
  // A newer ask or a closed dialog aborts this controller while the refresh
  // awaits; the session check alone cannot see that supersession.
  if (controller.signal.aborted || !isInitiatingSession()) return;
  if (providerCheck !== 'configured') {
    $q.notify({
      type: 'warning',
      message:
        providerCheck === 'unknown' || credentialsError.value
          ? 'API key status could not be checked. Retry the check in Settings or Chat before analyzing.'
          : 'No API key saved for this provider. Add one in Settings.',
      position: 'top',
    });
    return;
  }
  if (!isPairAvailable(buildLlmModelOptions(configuredProviders.value), pair)) {
    $q.notify({
      type: 'warning',
      message:
        'The selected model is retired or unsupported. Pick another model in Settings or Chat.',
      position: 'top',
    });
    return;
  }

  analyzingSentence.value = entry;
  analysisResult.value = null;
  analysisError.value = '';
  streamingText.value = '';
  aiDialog.value = true;
  analyzing.value = true;

  try {
    // SSE decoding lives in the shared llmClient; the page only renders frames.
    await llmClient.analyzeSentenceStream(
      {
        sentence: entry.sentence,
        provider: activeSelection.provider,
        model: activeSelection.model,
        ...(activeSelection.thinking ? { thinking: activeSelection.thinking } : {}),
        signal: controller.signal,
      },
      (frame) => {
        // Frames already buffered when a newer ask aborted this stream must
        // not bleed into the new request's output. Frames from a prior account
        // are likewise discarded even if the abort watcher has not run yet.
        if (controller.signal.aborted || !isInitiatingSession()) return;
        if (frame.type === 'metadata') {
          analysisResult.value = {
            sentence: frame.sentence,
            analysis: '',
            provider: frame.provider,
            model: frame.model,
          };
        } else {
          streamingText.value += frame.text;
        }
      },
      initiatingUserId,
    );
    if (controller.signal.aborted || !isInitiatingSession()) return;
    // The metadata frame assigned the ref inside the callback; the cast undoes
    // control-flow narrowing that cannot see the closure assignment.
    const result = analysisResult.value as SentenceAnalysis | null;
    if (result) {
      result.analysis = streamingText.value;
      analysisResult.value = result;
    }
  } catch (err) {
    if (controller.signal.aborted || !isInitiatingSession()) return;
    analysisError.value = describeLlmError(err, 'Failed to analyze sentence');
    $q.notify({
      type: 'negative',
      message: analysisError.value,
      position: 'top',
    });
  } finally {
    // Only the latest request clears loading; a superseded stream's finally
    // must not spin down the indicator while the new request still streams.
    if (analysisAbort === controller) {
      analyzing.value = false;
    }
  }
}

// Closing the dialog or leaving the page abandons the visible result, so the
// upstream stream should not keep generating (and billing) unseen.
watch(aiDialog, (open) => {
  if (!open) analysisAbort?.abort();
});
// Identity changes invalidate any in-flight analysis immediately; the stream
// must not continue spending the replacement account's credential unseen.
watch(
  () => authStore.sessionGeneration,
  () => {
    analysisAbort?.abort();
    aiDialog.value = false;
    analyzing.value = false;
    analyzingSentence.value = null;
    analysisResult.value = null;
    analysisError.value = '';
    streamingText.value = '';
  },
);
onUnmounted(() => analysisAbort?.abort());

async function handlePronounce(entry: MyDictionaryEntry) {
  // Check if authenticated and has a valid session
  if (!authStore.session?.user?.id) {
    $q.notify({
      type: 'warning',
      message: 'Please sign in to use pronunciation features',
      position: 'top',
    });
    return;
  }

  try {
    // Use sentence_id as vocabulary ID for TTS caching
    // Get user ID from session if profile hasn't loaded yet
    const userId = user.value?.id || authStore.session.user.id;
    const { audioUrl } = await generatePronunciation(entry.sentence_id, entry.sentence, userId);
    await playAudio(audioUrl).finished;
  } catch (err) {
    console.error('Pronunciation error:', err);
    $q.notify({
      type: 'negative',
      message:
        err instanceof Error
          ? err.message
          : 'Failed to play pronunciation. Please check your TTS settings.',
      position: 'top',
    });
  }
}
</script>

<style scoped>
.clickable-token {
  background: transparent;
  border: none;
  padding: 0;
  color: inherit;
  font: inherit;
  cursor: pointer;
  border-bottom: 1px dotted var(--q-primary, #1976d2);
  transition: background-color 0.15s;
}

.clickable-token:hover {
  background-color: rgba(25, 118, 210, 0.1);
  border-radius: 2px;
}

.clickable-token:focus-visible {
  outline: 2px solid var(--q-primary, #1976d2);
  outline-offset: 2px;
  border-radius: 2px;
}

.entries-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(350px, 1fr));
  gap: 16px;
}

.entry-card {
  transition: box-shadow 0.2s;
}

.entry-card:hover {
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
}

.entry-text {
  font-size: 16px;
  font-weight: 500;
  line-height: 1.6;
  color: #1a1a1a;
}

.entry-meta {
  display: flex;
  align-items: center;
  font-size: 13px;
}

.entry-meta a {
  text-decoration: none;
}

.entry-meta a:hover {
  text-decoration: underline;
}

.entry-date {
  display: flex;
  align-items: center;
  font-size: 12px;
}

.sentence-display {
  font-size: 18px;
  line-height: 1.6;
  background-color: #f5f5f5;
}

.sentence-text {
  color: #1a1a1a;
}

.analyzing-text {
  color: #757575;
}

.analysis-content {
  font-size: 15px;
}

.analysis-text {
  color: #424242;
}

.provider-info {
  color: #757575;
}

/* Dark mode support */
body.body--dark .sentence-display {
  background-color: rgba(255, 255, 255, 0.05);
}

body.body--dark .sentence-text {
  color: #e0e0e0;
}

body.body--dark .analyzing-text {
  color: #b8b8b8;
}

body.body--dark .analysis-text {
  color: #e0e0e0;
}

body.body--dark .provider-info {
  color: #b8b8b8;
}

body.body--dark .entry-text {
  color: #e0e0e0;
}

/* Markdown content styling */
.markdown-content {
  line-height: 1.8;
}

.markdown-content h1,
.markdown-content h2,
.markdown-content h3,
.markdown-content h4,
.markdown-content h5,
.markdown-content h6 {
  margin-top: 1.5em;
  margin-bottom: 0.5em;
  font-weight: 600;
  color: #1a1a1a;
}

.markdown-content h1 {
  font-size: 1.8em;
  border-bottom: 2px solid #e0e0e0;
  padding-bottom: 0.3em;
}

.markdown-content h2 {
  font-size: 1.5em;
  border-bottom: 1px solid #e0e0e0;
  padding-bottom: 0.3em;
}

.markdown-content h3 {
  font-size: 1.3em;
}

.markdown-content h4 {
  font-size: 1.1em;
}

.markdown-content p {
  margin-bottom: 1em;
}

.markdown-content ul,
.markdown-content ol {
  margin-bottom: 1em;
  padding-left: 2em;
}

.markdown-content li {
  margin-bottom: 0.5em;
}

.markdown-content code {
  background-color: #f5f5f5;
  padding: 0.2em 0.4em;
  border-radius: 3px;
  font-family: 'Courier New', monospace;
  font-size: 0.9em;
  color: #d73a49;
}

.markdown-content pre {
  background-color: #f5f5f5;
  padding: 1em;
  border-radius: 6px;
  overflow-x: auto;
  margin-bottom: 1em;
}

.markdown-content pre code {
  background-color: transparent;
  padding: 0;
  color: #1a1a1a;
}

.markdown-content blockquote {
  border-left: 4px solid #ddd;
  padding-left: 1em;
  margin-left: 0;
  color: #666;
  font-style: italic;
}

.markdown-content strong {
  font-weight: 600;
  color: #1a1a1a;
}

.markdown-content em {
  font-style: italic;
}

.markdown-content a {
  color: #1976d2;
  text-decoration: none;
}

.markdown-content a:hover {
  text-decoration: underline;
}

.markdown-content hr {
  border: none;
  border-top: 1px solid #e0e0e0;
  margin: 1.5em 0;
}

.markdown-content table {
  border-collapse: collapse;
  width: 100%;
  margin-bottom: 1em;
}

.markdown-content th,
.markdown-content td {
  border: 1px solid #ddd;
  padding: 0.5em;
  text-align: left;
}

.markdown-content th {
  background-color: #f5f5f5;
  font-weight: 600;
}

/* Dark mode markdown styling */
body.body--dark .markdown-content h1,
body.body--dark .markdown-content h2,
body.body--dark .markdown-content h3,
body.body--dark .markdown-content h4,
body.body--dark .markdown-content h5,
body.body--dark .markdown-content h6 {
  color: #e0e0e0;
}

body.body--dark .markdown-content h1 {
  border-bottom-color: rgba(255, 255, 255, 0.1);
}

body.body--dark .markdown-content h2 {
  border-bottom-color: rgba(255, 255, 255, 0.1);
}

body.body--dark .markdown-content code {
  background-color: rgba(255, 255, 255, 0.05);
  color: #ff7b72;
}

body.body--dark .markdown-content pre {
  background-color: rgba(255, 255, 255, 0.05);
}

body.body--dark .markdown-content pre code {
  color: #e0e0e0;
}

body.body--dark .markdown-content blockquote {
  border-left-color: rgba(255, 255, 255, 0.2);
  color: #b8b8b8;
}

body.body--dark .markdown-content strong {
  color: #e0e0e0;
}

body.body--dark .markdown-content a {
  color: #64b5f6;
}

body.body--dark .markdown-content hr {
  border-top-color: rgba(255, 255, 255, 0.1);
}

body.body--dark .markdown-content th,
body.body--dark .markdown-content td {
  border-color: rgba(255, 255, 255, 0.1);
}

body.body--dark .markdown-content th {
  background-color: rgba(255, 255, 255, 0.05);
}
</style>
