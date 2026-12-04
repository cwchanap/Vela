<template>
  <q-card flat bordered class="q-pa-md q-mb-lg">
    <div class="text-subtitle1 q-mb-sm">Text-to-Speech</div>
    <div class="text-caption text-grey q-mb-md">
      Configure a TTS provider for pronunciation features. Audio is AI-generated.
    </div>
    <div v-if="uncertainTts" role="alert" class="text-warning">
      The last change may still complete. Remove the saved TTS key to fence an uncertain TTS change.
    </div>
    <div v-for="risk in ttsRetentionRisks" :key="risk.provider" role="alert" class="text-warning">
      A previous {{ TTS_PROVIDER_REGISTRY[risk.provider].label }} settings-only save is pending or
      has an unknown outcome. It may still change that provider's selections if its key is saved
      again, including in another tab or device. Removing the saved TTS key settles it; reloading
      does not. This warning is kept only in this tab's session storage.
    </div>
    <div v-if="!ttsStateAvailable" role="alert" class="text-warning">
      TTS saves require this tab's session storage to track unresolved settings-only saves.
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
            <q-btn
              round
              dense
              flat
              :icon="showTtsApiKey ? 'visibility_off' : 'visibility'"
              :aria-label="showTtsApiKey ? 'Hide API key' : 'Show API key'"
              data-testid="tts-toggle-key-visibility"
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
          :disable="!canSaveTTS || !canSubmitTTS || removingTtsKey || ttsSaveBlocked"
          @click="saveSettingsHandler"
          data-testid="tts-save"
        />
      </div>
      <div class="col-12">
        <div class="text-caption">
          Remove affects the saved TTS key regardless of the provider selected above.
          <template v-if="ttsSettingsData?.hasApiKey">
            Saved key provider: {{ TTS_PROVIDER_REGISTRY[ttsSettingsData.provider].label }}.
          </template>
          An uncertain removal may still erase a later save, even after retrying or reloading.
        </div>
        <q-btn
          class="full-width"
          color="negative"
          outline
          label="Remove saved TTS key"
          :loading="removingTtsKey"
          :disable="!canSaveTTS || removingTtsKey"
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
      <div class="col-auto row items-center q-gutter-xs">
        <q-btn
          v-if="isAuthenticated && ttsStatusUnknown && !ttsSettingsPending"
          flat
          dense
          color="primary"
          label="Retry"
          data-testid="tts-retry-settings"
          @click="refetchTtsSettings()"
        />
        <q-badge v-if="ttsStatusUnknown" color="grey" outline>Status unknown</q-badge>
        <q-badge v-else-if="uncertainTts || ttsRetentionRisks.length > 0" color="warning" outline
          >Change uncertain</q-badge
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
  isRevocationGeneration,
  TTS_PROVIDER_REGISTRY,
  TTS_PROVIDERS,
  type TtsProvider,
  type TtsSelection,
  type TtsSettings,
} from '@vela/common';
import { useTTSSettingsQuery } from '../../../composables/queries/useTTSQueries';
import { deleteTTSSettingsKey, saveTTSSettings } from '@/services/ttsService';
import { ttsKeys } from '@vela/common';
import { useQueryClient } from '@tanstack/vue-query';
import {
  beginCredentialOperation,
  confirmCredentialRemoval,
  credentialOperationInFlight,
  canReplaceTtsCredential,
  ttsRetentionOperations,
  ttsCredentialStateAvailable,
  endCredentialOperation,
  ttsCredentialOperationKey,
  markCredentialOperationUncertain,
  isCurrentCredentialOperation,
  credentialOperationHasConfirmedRemoval,
  credentialMetadataRefreshQueued,
  reconcileQueuedCredentialMetadata,
  refreshCredentialMetadata,
  refreshCredentialMetadataAfterCurrent,
} from '@/utils/credentialOperations';
import {
  CredentialMutationOutcomeUnknown,
  CredentialMutationRejected,
  credentialMutationErrorMessage,
} from '@/utils/httpClient';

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
  isFetching: ttsSettingsFetching,
  isStale: ttsSettingsStale,
  refetch: refetchTtsSettings,
} = useTTSSettingsQuery();
const queryClient = useQueryClient();

// In-flight state lives outside the component, keyed by subject and credential:
// a remount while the request is still running must still observe and enforce it.
const credentialOpKey = computed(() =>
  currentUserId.value ? ttsCredentialOperationKey(currentUserId.value) : null,
);
const ttsStateAvailable = computed(() => {
  const key = credentialOpKey.value;
  return !key || ttsCredentialStateAvailable(key);
});
const savingTts = computed(() => {
  const key = credentialOpKey.value;
  return key
    ? credentialOperationInFlight(key) === 'save' &&
        !(enteredApiKey.value && canReplaceTtsCredential(key, ttsProvider.value))
    : false;
});
const removingTtsKey = computed(() => {
  const key = credentialOpKey.value;
  return key ? credentialOperationInFlight(key) === 'remove' : false;
});
const uncertainTts = computed(() => {
  const key = credentialOpKey.value;
  return key
    ? credentialOperationInFlight(key) === 'uncertain' ||
        ttsRetentionRisks.value.some((risk) => risk.operation === 'uncertain')
    : false;
});
const ttsRetentionRisks = computed(() => {
  const key = credentialOpKey.value;
  return key
    ? ttsRetentionOperations(key).filter((risk): risk is typeof risk & { provider: TtsProvider } =>
        TTS_PROVIDERS.some((provider) => provider === risk.provider),
      )
    : [];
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
const ttsSaveBlocked = computed(() => {
  const key = credentialOpKey.value;
  return key
    ? !ttsStateAvailable.value ||
        (!!credentialOperationInFlight(key) &&
          !(enteredApiKey.value && canReplaceTtsCredential(key, ttsProvider.value)))
    : false;
});

const ttsStatusUnknown = computed(
  () =>
    isAuthenticated.value &&
    (ttsSettingsPending.value === true ||
      ttsSettingsError.value === true ||
      !isRevocationGeneration(ttsSettingsData.value?.revocationGeneration)),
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
  if (ttsStatusUnknown.value) return 'TTS key status could not be checked';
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
// Hydrate from the authoritative saved selection without clobbering edits.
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

  const draft = ttsApiKeyInput.value ?? '';
  const apiKey = draft.trim();
  if (!apiKey && !hasSavedKeyForSelectedProvider.value) {
    Notify.create({ type: 'negative', message: 'Please enter an API key', position: 'top' });
    return;
  }

  const expectedGeneration = ttsSettingsData.value?.revocationGeneration;
  const queryState = queryClient.getQueryState<TtsSettings>(ttsKeys.settings(userId));
  if (credentialMetadataRefreshQueued(queryClient, ttsKeys.settings(userId))) {
    Notify.create({
      type: 'negative',
      message: 'Check saved TTS key status, then click Save again.',
      position: 'top',
    });
    return;
  }
  if (
    ttsSettingsPending.value ||
    ttsSettingsError.value ||
    ttsSettingsFetching?.value ||
    ttsSettingsStale?.value ||
    !isRevocationGeneration(expectedGeneration) ||
    (queryState &&
      (queryState.status !== 'success' ||
        queryState.isInvalidated ||
        queryState.fetchStatus !== 'idle' ||
        queryState.data?.provider !== ttsSettingsData.value?.provider ||
        queryState.data?.hasApiKey !== ttsSettingsData.value?.hasApiKey ||
        queryState.data?.model !== ttsSettingsData.value?.model ||
        queryState.data?.voiceId !== ttsSettingsData.value?.voiceId ||
        queryState.data?.revocationGeneration !== expectedGeneration))
  ) {
    if (!queryState || queryState.fetchStatus === 'idle') {
      void queryClient.invalidateQueries({ queryKey: ttsKeys.settings(userId) });
    }
    Notify.create({
      type: 'negative',
      message: 'Check saved TTS key status, then click Save again.',
      position: 'top',
    });
    return;
  }

  const opKey = ttsCredentialOperationKey(userId);
  const operation = beginCredentialOperation(opKey, 'save', !apiKey, ttsProvider.value);
  if (!operation) {
    Notify.create({
      type: 'negative',
      message: credentialOperationInFlight(opKey)
        ? 'A previous TTS change is still pending or unknown for this provider.'
        : 'TTS save could not be safely tracked. Check this tab’s session storage.',
      position: 'top',
    });
    return;
  }

  const generation = authStore.sessionGeneration;
  let outcomeUnknown = false;
  const submitted = {
    provider: ttsProvider.value,
    voiceId: ttsVoiceId.value,
    model: ttsModel.value,
    apiKey,
    draft,
  };
  const sameSession = () =>
    authStore.sessionGeneration === generation && currentUserId.value === userId;
  const isCurrent = () => isCurrentCredentialOperation(opKey, operation);

  try {
    await Promise.resolve();
    if (!isCurrent() || !sameSession()) return;
    await saveTTSSettings(
      submitted.provider,
      submitted.apiKey || undefined,
      submitted.voiceId || undefined,
      submitted.model || undefined,
      userId,
      expectedGeneration,
      () => sameSession() && isCurrent(),
    );
    if (credentialOperationHasConfirmedRemoval(opKey, operation) || (!apiKey && !isCurrent())) {
      if (!apiKey)
        await refreshCredentialMetadataAfterCurrent(queryClient, ttsKeys.settings(userId));
      return;
    }
    let latest = await refreshCredentialMetadata<TtsSettings>(
      queryClient,
      ttsKeys.settings(userId),
    );
    while (credentialMetadataRefreshQueued(queryClient, ttsKeys.settings(userId))) {
      latest = await reconcileQueuedCredentialMetadata(
        queryClient,
        ttsKeys.settings(userId),
        latest,
      );
    }
    if (!isCurrent() || !sameSession()) return;

    const savedSelection = resolveTtsSelection(
      submitted.provider,
      submitted.model,
      submitted.voiceId,
    );
    const status =
      apiKey && !isRevocationGeneration(latest?.revocationGeneration) ? undefined : latest;
    if (status) lastSavedSelection = resolveSavedSelection(status);
    const superseded =
      status &&
      ((apiKey && (!status.hasApiKey || status.revocationGeneration !== expectedGeneration)) ||
        status.provider !== savedSelection.provider ||
        status.model !== savedSelection.model ||
        status.voiceId !== savedSelection.voiceId);
    if (status && !superseded) appliedSettings = savedSelection;
    if (
      status &&
      !superseded &&
      ttsProvider.value === submitted.provider &&
      (ttsApiKeyInput.value ?? '') === submitted.draft
    ) {
      ttsApiKeyInput.value = '';
    }
    if (ttsProvider.value !== submitted.provider) return;
    Notify.create({
      type: superseded || !status ? 'warning' : 'positive',
      message: superseded
        ? 'The TTS save was superseded by a later change.'
        : status
          ? 'TTS settings saved successfully'
          : 'The TTS save was acknowledged, but current settings could not be checked.',
      position: 'top',
    });
  } catch (error) {
    if (error instanceof CredentialMutationOutcomeUnknown) {
      outcomeUnknown = true;
      markCredentialOperationUncertain(opKey, operation);
    }
    if (
      error instanceof CredentialMutationOutcomeUnknown ||
      (error instanceof CredentialMutationRejected && error.status === 409)
    ) {
      if (!credentialOperationHasConfirmedRemoval(opKey, operation) && (apiKey || isCurrent())) {
        await refreshCredentialMetadata(queryClient, ttsKeys.settings(userId));
      } else if (!apiKey) {
        await refreshCredentialMetadataAfterCurrent(queryClient, ttsKeys.settings(userId));
      }
    }
    if (!isCurrent() || !sameSession()) return;
    Notify.create({
      type: 'negative',
      message: credentialMutationErrorMessage(error, 'Failed to save TTS settings'),
      position: 'top',
    });
  } finally {
    if (!outcomeUnknown) endCredentialOperation(opKey, operation);
  }
};

const removeKeyHandler = async () => {
  const userId = currentUserId.value;
  if (!userId) return;
  const opKey = ttsCredentialOperationKey(userId);
  const operation = beginCredentialOperation(opKey, 'remove');
  if (!operation) return;
  const generation = authStore.sessionGeneration;
  const sameSession = () =>
    authStore.sessionGeneration === generation && currentUserId.value === userId;
  const isCurrent = () => isCurrentCredentialOperation(opKey, operation);
  let outcomeUnknown = false;
  try {
    await Promise.resolve();
    if (!isCurrent() || !sameSession()) return;
    await deleteTTSSettingsKey(userId, () => sameSession() && isCurrent());
    confirmCredentialRemoval(opKey, operation);
    if (!isCurrent()) return;
    await refreshCredentialMetadata(queryClient, ttsKeys.settings(userId));
    if (!isCurrent() || !sameSession()) return;
    Notify.create({ type: 'positive', message: 'Saved TTS key removed', position: 'top' });
  } catch (error) {
    if (!isCurrent()) return;
    if (error instanceof CredentialMutationOutcomeUnknown) {
      outcomeUnknown = true;
      markCredentialOperationUncertain(opKey, operation);
      await refreshCredentialMetadata(queryClient, ttsKeys.settings(userId));
    }
    if (!isCurrent() || !sameSession()) return;
    Notify.create({
      type: 'negative',
      message: credentialMutationErrorMessage(error, 'Failed to remove TTS key'),
      position: 'top',
    });
  } finally {
    if (!outcomeUnknown) endCredentialOperation(opKey, operation);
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
