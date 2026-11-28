<template>
  <q-card flat bordered class="q-pa-md q-mb-lg">
    <div class="text-subtitle1 q-mb-sm">Text-to-Speech</div>
    <div class="text-caption text-grey q-mb-md">
      Configure a TTS provider for pronunciation features. Audio is AI-generated.
    </div>
    <div v-if="uncertainTts" role="alert" class="text-warning">
      The last credential change outcome is unknown and may still complete. Do not make further
      changes on any device or reload this page; contact support.
    </div>

    <div class="row q-col-gutter-md">
      <div class="col-12">
        <q-select
          v-model="ttsProvider"
          :options="ttsProviderOptions"
          label="Provider"
          dense
          emit-value
          map-options
          data-testid="tts-provider-select"
        />
      </div>
      <div class="col-12">
        <q-input
          v-model="ttsApiKeyInput"
          :type="showTtsApiKey ? 'text' : 'password'"
          :label="ttsApiKeyLabel"
          dense
          outlined
          clearable
          data-testid="tts-api-key-input"
          :hint="ttsApiKeyHint"
        >
          <template #append>
            <q-icon
              :name="showTtsApiKey ? 'visibility_off' : 'visibility'"
              class="cursor-pointer"
              @click="showTtsApiKey = !showTtsApiKey"
            />
          </template>
        </q-input>
      </div>
      <div class="col-12 col-md-6">
        <!-- ElevenLabs keeps a free-form voice ID; other providers use their official list. -->
        <q-input
          v-if="!ttsVoiceOptions"
          v-model="ttsVoiceId"
          label="Voice ID (optional)"
          dense
          outlined
          :hint="`Default: ${selectedProviderInfo.defaultVoice}`"
          data-testid="tts-voice-id-input"
        />
        <q-select
          v-else
          v-model="ttsVoiceId"
          :options="ttsVoiceOptions"
          label="Voice"
          dense
          emit-value
          map-options
          data-testid="tts-voice-id-input"
        />
      </div>
      <div class="col-12 col-md-6">
        <q-select
          v-model="ttsModel"
          :options="ttsModelOptions"
          label="Model"
          dense
          emit-value
          map-options
          data-testid="tts-model-input"
        />
      </div>
      <div class="col-12">
        <q-btn
          class="full-width"
          color="primary"
          label="Save TTS Settings"
          :loading="savingTts"
          :disable="!canSaveTTS || !canSubmitTTS || removingTtsKey || uncertainTts"
          @click="saveSettingsHandler"
          data-testid="tts-save"
        />
      </div>
      <div v-if="hasSavedKeyForSelectedProvider" class="col-12">
        <q-btn
          class="full-width"
          color="negative"
          outline
          label="Remove saved TTS key"
          :loading="removingTtsKey"
          :disable="!canSaveTTS || savingTts || uncertainTts"
          data-testid="tts-remove-key"
          @click="removeKeyHandler"
        />
      </div>
    </div>

    <q-separator class="q-my-md" />

    <div class="row items-center">
      <div class="col">
        <div class="text-caption">{{ ttsStatusLabel }}</div>
      </div>
      <div class="col-auto">
        <q-badge v-if="ttsStatusUnknown || uncertainTts" color="grey" outline
          >Status unknown</q-badge
        >
        <q-badge v-else-if="hasSavedKeyForSelectedProvider" color="positive" outline>
          Configured
        </q-badge>
        <q-badge v-else color="grey" outline>Not configured</q-badge>
      </div>
    </div>
  </q-card>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useAuthStore } from '../../../stores/auth';
import { Notify } from 'quasar';
import {
  resolveTtsSelection,
  TTS_PROVIDER_REGISTRY,
  TTS_PROVIDERS,
  type TtsProvider,
  type TtsSelection,
} from '@vela/common';
import { useTTSSettingsQuery } from '../../../composables/queries/useTTSQueries';
import { deleteTTSSettingsKey, saveTTSSettings } from '../../../services/ttsService';
import { ttsKeys } from '@vela/common';
import { useQueryClient } from '@tanstack/vue-query';
import {
  beginCredentialOperation,
  credentialOperationInFlight,
  endCredentialOperation,
  ttsCredentialOperationKey,
  markCredentialOperationUncertain,
} from '@/utils/credentialOperations';
import { CredentialMutationOutcomeUnknown } from '@/utils/httpClient';

const authStore = useAuthStore();

const isAuthenticated = computed(() => authStore.isAuthenticated);
const currentUserId = computed(() => authStore.user?.id || authStore.session?.user?.id || null);
const canSaveTTS = computed(() => !!currentUserId.value);

// TTS Settings
const initialSelection = resolveTtsSelection('elevenlabs', null, null);
const ttsProvider = ref<TtsProvider>('elevenlabs');
const ttsApiKeyInput = ref('');
const ttsVoiceId = ref(initialSelection.voiceId);
const ttsModel = ref(initialSelection.model);
const showTtsApiKey = ref(false);

// TanStack Query hooks for TTS
const {
  data: ttsSettingsData,
  isPending: ttsSettingsPending,
  isError: ttsSettingsError,
} = useTTSSettingsQuery();
const queryClient = useQueryClient();

// In-flight state lives outside the component, keyed by subject and credential:
// a remount while the request is still running must still observe and enforce it.
const credentialOpKey = computed(() =>
  currentUserId.value ? ttsCredentialOperationKey(currentUserId.value) : null,
);
const savingTts = computed(() => {
  const key = credentialOpKey.value;
  return key ? credentialOperationInFlight(key) === 'save' : false;
});
const removingTtsKey = computed(() => {
  const key = credentialOpKey.value;
  return key ? credentialOperationInFlight(key) === 'remove' : false;
});
const uncertainTts = computed(() => {
  const key = credentialOpKey.value;
  return key ? credentialOperationInFlight(key) === 'uncertain' : false;
});

// Computed from query data
const selectedProviderInfo = computed(() => TTS_PROVIDER_REGISTRY[ttsProvider.value]);

// A key only counts for the provider that currently owns it: a newly selected,
// unsaved provider must not be shown or treated as configured.
const hasSavedKeyForSelectedProvider = computed(() =>
  Boolean(
    ttsSettingsData.value?.hasApiKey && ttsSettingsData.value?.provider === ttsProvider.value,
  ),
);

const ttsProviderOptions = TTS_PROVIDERS.map((provider) => ({
  label: TTS_PROVIDER_REGISTRY[provider].label,
  value: provider,
}));

const ttsModelOptions = computed(() =>
  selectedProviderInfo.value.models.map(({ id, label }) => ({
    label: id === selectedProviderInfo.value.defaultModel ? `${label} (default)` : label,
    value: id,
  })),
);

// null means user-entered voice IDs (ElevenLabs).
const ttsVoiceOptions = computed(
  () => selectedProviderInfo.value.voices?.map((voice) => ({ label: voice, value: voice })) ?? null,
);

// The input is clearable, so it can hold null at runtime despite the ref type.
const enteredApiKey = computed(() => (ttsApiKeyInput.value ?? '').trim());

const canSubmitTTS = computed(
  () => Boolean(enteredApiKey.value) || hasSavedKeyForSelectedProvider.value,
);

const ttsStatusUnknown = computed(
  () =>
    isAuthenticated.value && (ttsSettingsPending.value === true || ttsSettingsError.value === true),
);

const ttsApiKeyLabel = computed(() => selectedProviderInfo.value.apiKeyLabel);

const ttsApiKeyHint = computed(() => {
  if (hasSavedKeyForSelectedProvider.value) {
    return `Leave blank to keep the saved ${selectedProviderInfo.value.label} key`;
  }
  return selectedProviderInfo.value.apiKeyHint;
});

const ttsStatusLabel = computed(() => {
  if (!isAuthenticated.value) return 'Sign in to configure TTS settings';
  if (ttsSettingsPending.value === true) return 'Checking saved TTS settings';
  if (ttsSettingsError.value === true) return 'TTS key status could not be checked';
  return hasSavedKeyForSelectedProvider.value
    ? `TTS configured: ${selectedProviderInfo.value.label}`
    : `No TTS API key saved for ${selectedProviderInfo.value.label}`;
});

function resolveSavedSelection(
  data: { provider?: unknown; model?: unknown; voiceId?: unknown } | null | undefined,
): TtsSelection | null {
  if (!data) return null;
  // The saved provider is authoritative; unknown values fall back to defaults.
  const provider = TTS_PROVIDERS.find((candidate) => candidate === data.provider) ?? 'elevenlabs';
  return resolveTtsSelection(provider, data.model, data.voiceId);
}

// Hydration assigns ttsProvider; a stored selection must not be replaced by defaults.
let applyingStoredSettings = false;

// Snapshot of the settings last applied to the form, so a refetch does not
// clobber edits the user has made since. Starts at the initial defaults.
let appliedSettings: TtsSelection = initialSelection;
let lastSavedSelection: TtsSelection | null = null;

watch(
  ttsSettingsData,
  (data) => {
    lastSavedSelection = resolveSavedSelection(data);
  },
  { immediate: true, flush: 'sync' },
);

// Switching back to the saved provider restores its saved model and voice;
// switching to any other provider starts from that provider's registry defaults.
watch(
  ttsProvider,
  (provider) => {
    if (applyingStoredSettings) return;
    const selection =
      lastSavedSelection?.provider === provider
        ? lastSavedSelection
        : resolveTtsSelection(provider, null, null);
    ttsVoiceId.value = selection.voiceId;
    ttsModel.value = selection.model;
    // A key typed for the previous provider must not be submitted for this one.
    ttsApiKeyInput.value = '';
  },
  { flush: 'sync' },
);

// Sync local form state with query data when it loads/changes. The form refs
// are tracked too: hydration skipped over unsaved edits runs again once the
// edits are reverted, and the live query data is the deferred selection.
// Hydrate from lastSavedSelection, not the query snapshot: onSuccess sets it
// to the submitted selection, while ttsSettingsData still holds the pre-save
// snapshot until the invalidation refetch lands.
watch(
  () => [
    ttsSettingsData.value,
    enteredApiKey.value,
    ttsProvider.value,
    ttsVoiceId.value,
    ttsModel.value,
  ],
  () => {
    const selection = lastSavedSelection;
    if (!selection) return;
    const matchesApplied =
      appliedSettings.provider === ttsProvider.value &&
      appliedSettings.voiceId === ttsVoiceId.value &&
      appliedSettings.model === ttsModel.value;
    const matchesSaved =
      selection.provider === ttsProvider.value &&
      selection.voiceId === ttsVoiceId.value &&
      selection.model === ttsModel.value;
    // A nonblank key is unsaved and belongs to the provider it was typed in,
    // so hydration must not switch providers underneath it.
    const hasUnsavedEdits = Boolean(enteredApiKey.value) || (!matchesApplied && !matchesSaved);
    if (hasUnsavedEdits) return;

    applyingStoredSettings = true;
    ttsProvider.value = selection.provider;
    applyingStoredSettings = false;
    ttsVoiceId.value = selection.voiceId;
    ttsModel.value = selection.model;
    appliedSettings = selection;
  },
  { immediate: true },
);

// Save TTS settings directly so no raw key is retained in mutation state.
const saveSettingsHandler = async () => {
  const userId = currentUserId.value;

  if (!userId) {
    Notify.create({
      type: 'negative',
      message: 'Please sign in to save TTS settings',
      position: 'top',
    });
    return;
  }

  const apiKey = enteredApiKey.value;
  if (!apiKey && !hasSavedKeyForSelectedProvider.value) {
    Notify.create({ type: 'negative', message: 'Please enter an API key', position: 'top' });
    return;
  }

  const opKey = ttsCredentialOperationKey(userId);
  if (!beginCredentialOperation(opKey, 'save')) return;

  const generation = authStore.sessionGeneration;
  let outcomeUnknown = false;
  const submitted = {
    provider: ttsProvider.value,
    voiceId: ttsVoiceId.value,
    model: ttsModel.value,
    apiKey,
  };

  try {
    await saveTTSSettings(
      submitted.provider,
      submitted.apiKey || undefined,
      submitted.voiceId || undefined,
      submitted.model || undefined,
      userId,
    );
    await queryClient.cancelQueries({ queryKey: ttsKeys.settings(userId), exact: true });
    await queryClient.invalidateQueries({ queryKey: ttsKeys.settings(userId) });
    if (authStore.sessionGeneration !== generation || currentUserId.value !== userId) return;

    const savedSelection = resolveTtsSelection(
      submitted.provider,
      submitted.model,
      submitted.voiceId,
    );
    appliedSettings = savedSelection;
    lastSavedSelection = savedSelection;
    if (enteredApiKey.value === submitted.apiKey) {
      ttsApiKeyInput.value = '';
    }
    Notify.create({
      type: 'positive',
      message: 'TTS settings saved successfully',
      position: 'top',
    });
  } catch (error) {
    if (error instanceof CredentialMutationOutcomeUnknown) {
      outcomeUnknown = true;
      markCredentialOperationUncertain(opKey);
      await queryClient.cancelQueries({ queryKey: ttsKeys.settings(userId), exact: true });
      await queryClient.invalidateQueries({ queryKey: ttsKeys.settings(userId) });
    }
    if (authStore.sessionGeneration !== generation || currentUserId.value !== userId) return;
    console.error('Error saving TTS settings:', error);
    Notify.create({
      type: 'negative',
      message: error instanceof Error ? error.message : 'Failed to save TTS settings',
      position: 'top',
    });
  } finally {
    if (!outcomeUnknown) endCredentialOperation(opKey);
  }
};

const removeKeyHandler = async () => {
  const userId = currentUserId.value;
  if (!userId) return;
  const opKey = ttsCredentialOperationKey(userId);
  if (!beginCredentialOperation(opKey, 'remove')) return;
  const generation = authStore.sessionGeneration;
  let outcomeUnknown = false;
  try {
    await deleteTTSSettingsKey(userId);
    await queryClient.cancelQueries({ queryKey: ttsKeys.settings(userId), exact: true });
    await queryClient.invalidateQueries({ queryKey: ttsKeys.settings(userId) });
    if (authStore.sessionGeneration !== generation || currentUserId.value !== userId) return;
    Notify.create({ type: 'positive', message: 'Saved TTS key removed', position: 'top' });
  } catch (error) {
    if (error instanceof CredentialMutationOutcomeUnknown) {
      outcomeUnknown = true;
      markCredentialOperationUncertain(opKey);
      await queryClient.cancelQueries({ queryKey: ttsKeys.settings(userId), exact: true });
      await queryClient.invalidateQueries({ queryKey: ttsKeys.settings(userId) });
    }
    if (authStore.sessionGeneration !== generation || currentUserId.value !== userId) return;
    Notify.create({
      type: 'negative',
      message: error instanceof Error ? error.message : 'Failed to remove TTS key',
      position: 'top',
    });
  } finally {
    if (!outcomeUnknown) endCredentialOperation(opKey);
  }
};
</script>

<style scoped>
/* Improve text contrast in dark mode */
body.body--dark .text-grey,
body.body--dark .text-caption {
  color: #b8b8b8 !important;
}
</style>
