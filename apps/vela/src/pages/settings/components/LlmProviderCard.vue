<template>
  <q-expansion-item
    v-model="expanded"
    expand-separator
    :label="label"
    :data-testid="`llm-card-${provider}`"
  >
    <div class="q-pa-sm q-gutter-md">
      <q-input
        v-model="draftKey"
        :type="showKey ? 'text' : 'password'"
        :label="`${label} API Key`"
        dense
        outlined
        clearable
        :data-testid="`llm-key-input-${provider}`"
        :hint="keyHint"
      >
        <template #append>
          <q-btn
            round
            dense
            flat
            :icon="showKey ? 'visibility_off' : 'visibility'"
            :aria-label="showKey ? 'Hide API key' : 'Show API key'"
            @click="showKey = !showKey"
          />
        </template>
      </q-input>

      <div class="row items-center q-gutter-sm">
        <q-badge v-if="uncertainKey" color="warning" outline>Key outcome unknown</q-badge>
        <q-badge v-else-if="credentialState === 'saved'" color="positive" outline
          >Key saved</q-badge
        >
        <q-badge v-else-if="credentialState === 'missing'" color="grey" outline>
          No key saved
        </q-badge>
        <q-badge v-else color="grey" outline>Key status unknown</q-badge>
      </div>
      <div v-if="uncertainKey" role="alert" class="text-warning">
        The last change may still complete. Remove the saved key to fence an uncertain save.
      </div>

      <div class="row q-gutter-sm">
        <q-btn
          color="primary"
          label="Save key"
          :loading="savingKey"
          :disable="!isAuthenticated || removingKey || uncertainKey"
          :data-testid="`llm-save-key-${provider}`"
          @click="saveKey"
        />
        <q-btn
          color="negative"
          outline
          label="Remove key"
          :loading="removingKey"
          :disable="!isAuthenticated || removingKey"
          :data-testid="`llm-remove-key-${provider}`"
          @click="removeKey"
        />
      </div>
      <div class="text-caption">
        An uncertain removal may still erase a later save, even after retrying or reloading.
      </div>

      <template v-if="preferenceEditable">
        <template v-if="providerModels.length">
          <div
            v-for="model in providerModels"
            :key="model.id"
            class="row items-center q-col-gutter-sm"
          >
            <div class="col text-body2">{{ model.id }}</div>
            <div class="col-auto">
              <q-select
                v-model="draftEfforts[model.id]"
                @update:model-value="markEffortEdited(model.id)"
                :options="effortOptions(model)"
                label="Thinking"
                :aria-label="`Thinking for ${model.id}`"
                dense
                emit-value
                map-options
                :data-testid="`llm-effort-${model.id}`"
              />
            </div>
          </div>
          <div class="text-caption text-grey">High and above may time out in My Dictionaries.</div>
        </template>
        <div v-else class="text-caption text-grey">Free-form model IDs; no thinking controls.</div>

        <div>
          <q-btn
            color="primary"
            label="Save thinking"
            :loading="savingThinking"
            :disable="!isAuthenticated"
            :data-testid="`llm-save-${provider}`"
            @click="saveThinking"
          />
        </div>
      </template>
    </div>
  </q-expansion-item>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Notify } from 'quasar';
import { useQueryClient } from '@tanstack/vue-query';
import {
  LLM_PROVIDER_REGISTRY,
  isRevocationGeneration,
  llmKeys,
  type LlmEffort,
  type LlmModelInfo,
  type LlmProvider,
  type LlmCredentialStatus,
} from '@vela/common';
import { effortOptions, registryModels } from '@/utils/llmModelOptions';
import { useLLMSettingsStore, type LlmThinkingPatch } from '@/stores/llmSettings';
import { useAuthStore } from '@/stores/auth';
import { llmClient } from '@/services/llm';
import {
  beginCredentialOperation,
  confirmCredentialRemoval,
  credentialOperationInFlight,
  endCredentialOperation,
  llmCredentialOperationKey,
  markCredentialOperationUncertain,
  isCurrentCredentialOperation,
  credentialOperationHasConfirmedRemoval,
  refreshCredentialMetadata,
} from '@/utils/credentialOperations';
import {
  CredentialMutationOutcomeUnknown,
  CredentialMutationRejected,
  credentialMutationErrorMessage,
} from '@/utils/httpClient';

const props = withDefaults(
  defineProps<{
    provider: LlmProvider;
    credentialState: 'unknown' | 'saved' | 'missing';
    credentialGeneration?: unknown;
    credentialMetadataReady?: boolean;
    preferenceEditable?: boolean;
  }>(),
  { preferenceEditable: true },
);

const store = useLLMSettingsStore();
const authStore = useAuthStore();
const queryClient = useQueryClient();

const label = computed(() => LLM_PROVIDER_REGISTRY[props.provider].label);
const providerModels = computed<readonly LlmModelInfo[]>(() => registryModels(props.provider));
const isAuthenticated = computed(() => authStore.isAuthenticated);
const keyHint = computed(() =>
  props.credentialState === 'saved'
    ? 'Enter a replacement key, or leave blank to keep the saved key'
    : 'Enter your API key for this provider',
);

const expanded = ref(false);
const showKey = ref(false);
const savingThinking = ref(false);

type EffortDraft = LlmEffort | '';

const draftKey = ref<string | null>('');
const draftEfforts = ref<Record<string, EffortDraft>>(
  Object.fromEntries(
    providerModels.value.map((model) => [
      model.id,
      (store.llm.thinking[model.id] ?? '') as EffortDraft,
    ]),
  ),
);
const editedEffortModels = new Set<string>();

const markEffortEdited = (modelId: string) => {
  editedEffortModels.add(modelId);
};

// Remote same-session refreshes may introduce overrides after mount. Pristine
// fields follow them; only fields the user actually edited remain draft-owned.
watch(
  () => store.llm.thinking,
  (thinking) => {
    for (const model of providerModels.value) {
      if (!editedEffortModels.has(model.id)) {
        draftEfforts.value[model.id] = (thinking[model.id] ?? '') as EffortDraft;
      }
    }
  },
  { deep: true },
);

const currentUserId = () => authStore.user?.id ?? authStore.session?.user?.id ?? null;
const sameSession = (generation: number, userId: string) =>
  authStore.sessionGeneration === generation && currentUserId() === userId;

// In-flight state lives outside the component, keyed by subject and credential:
// a remount while the request is still running must still observe and enforce it.
const credentialOpKey = computed(() => {
  const userId = currentUserId();
  return userId ? llmCredentialOperationKey(userId, props.provider) : null;
});
const savingKey = computed(() => {
  const key = credentialOpKey.value;
  return key ? credentialOperationInFlight(key) === 'save' : false;
});
const removingKey = computed(() => {
  const key = credentialOpKey.value;
  return key ? credentialOperationInFlight(key) === 'remove' : false;
});
const uncertainKey = computed(() => {
  const key = credentialOpKey.value;
  return key ? credentialOperationInFlight(key) === 'uncertain' : false;
});

async function saveKey() {
  const userId = currentUserId();
  if (!userId) {
    Notify.create({
      type: 'negative',
      message: 'Please sign in to save LLM settings',
      position: 'top',
    });
    return;
  }
  const draft = draftKey.value ?? '';
  const key = draft.trim();
  if (!key) {
    Notify.create({ type: 'negative', message: 'Enter an API key before saving', position: 'top' });
    return;
  }
  const expectedGeneration = props.credentialGeneration;
  const queryKey = llmKeys.credentials(userId);
  const queryState = queryClient.getQueryState<LlmCredentialStatus>(queryKey);
  if (
    !props.credentialMetadataReady ||
    !isRevocationGeneration(expectedGeneration) ||
    (queryState &&
      (queryState.isInvalidated ||
        queryState.fetchStatus !== 'idle' ||
        queryState.data?.revocationGenerations?.[props.provider] !== expectedGeneration))
  ) {
    void queryClient.invalidateQueries({ queryKey: llmKeys.credentials(userId) });
    Notify.create({
      type: 'negative',
      message: 'Check saved key status, then click Save again.',
      position: 'top',
    });
    return;
  }
  const provider = props.provider;
  const sameProvider = () => props.provider === provider;
  const opKey = llmCredentialOperationKey(userId, provider);
  const operation = beginCredentialOperation(opKey, 'save');
  if (!operation) return;
  const generation = authStore.sessionGeneration;
  let outcomeUnknown = false;
  try {
    await Promise.resolve();
    if (
      !isCurrentCredentialOperation(opKey, operation) ||
      !sameSession(generation, userId) ||
      !sameProvider()
    )
      return;
    await llmClient.saveCredential(
      provider,
      key,
      expectedGeneration,
      userId,
      () =>
        sameProvider() &&
        sameSession(generation, userId) &&
        isCurrentCredentialOperation(opKey, operation),
    );
    // A confirmed DELETE already covers this key-bearing save.
    if (credentialOperationHasConfirmedRemoval(opKey, operation)) return;
    const refreshed = await refreshCredentialMetadata<LlmCredentialStatus>(
      queryClient,
      llmKeys.credentials(userId),
    );
    if (
      !isCurrentCredentialOperation(opKey, operation) ||
      !sameSession(generation, userId) ||
      !sameProvider()
    )
      return;
    const status =
      refreshed &&
      Array.isArray(refreshed.configuredProviders) &&
      isRevocationGeneration(refreshed.revocationGenerations?.[provider])
        ? refreshed
        : undefined;
    const superseded =
      status &&
      (!status.configuredProviders.includes(provider) ||
        status.revocationGenerations?.[provider] !== expectedGeneration);
    if (status && !superseded && (draftKey.value ?? '') === draft) draftKey.value = '';
    Notify.create({
      type: superseded || !status ? 'warning' : 'positive',
      message: superseded
        ? `${label.value} key save was superseded by a later change.`
        : status
          ? `${label.value} API key saved`
          : `${label.value} key save was acknowledged, but current status could not be checked.`,
      position: 'top',
    });
  } catch (error) {
    if (error instanceof CredentialMutationOutcomeUnknown) {
      outcomeUnknown = true;
      markCredentialOperationUncertain(opKey, operation);
    }
    if (
      !credentialOperationHasConfirmedRemoval(opKey, operation) &&
      (error instanceof CredentialMutationOutcomeUnknown ||
        (error instanceof CredentialMutationRejected && error.status === 409))
    ) {
      await refreshCredentialMetadata(queryClient, llmKeys.credentials(userId));
    }
    if (
      !isCurrentCredentialOperation(opKey, operation) ||
      !sameSession(generation, userId) ||
      !sameProvider()
    )
      return;
    Notify.create({
      type: 'negative',
      message: credentialMutationErrorMessage(error, `Failed to save ${label.value} API key`),
      position: 'top',
    });
  } finally {
    if (!outcomeUnknown) endCredentialOperation(opKey, operation);
  }
}

async function removeKey() {
  const userId = currentUserId();
  if (!userId) return;
  const provider = props.provider;
  const sameProvider = () => props.provider === provider;
  const opKey = llmCredentialOperationKey(userId, provider);
  const operation = beginCredentialOperation(opKey, 'remove');
  if (!operation) return;
  const generation = authStore.sessionGeneration;
  let outcomeUnknown = false;
  try {
    await Promise.resolve();
    if (
      !isCurrentCredentialOperation(opKey, operation) ||
      !sameSession(generation, userId) ||
      !sameProvider()
    )
      return;
    await llmClient.removeCredential(
      provider,
      userId,
      () =>
        sameProvider() &&
        sameSession(generation, userId) &&
        isCurrentCredentialOperation(opKey, operation),
    );
    confirmCredentialRemoval(opKey, operation);
    if (!isCurrentCredentialOperation(opKey, operation)) return;
    await refreshCredentialMetadata(queryClient, llmKeys.credentials(userId));
    if (
      !isCurrentCredentialOperation(opKey, operation) ||
      !sameSession(generation, userId) ||
      !sameProvider()
    )
      return;
    Notify.create({ type: 'positive', message: `${label.value} API key removed`, position: 'top' });
  } catch (error) {
    if (!isCurrentCredentialOperation(opKey, operation)) return;
    if (error instanceof CredentialMutationOutcomeUnknown) {
      outcomeUnknown = true;
      markCredentialOperationUncertain(opKey, operation);
      await refreshCredentialMetadata(queryClient, llmKeys.credentials(userId));
    }
    if (
      !isCurrentCredentialOperation(opKey, operation) ||
      !sameSession(generation, userId) ||
      !sameProvider()
    )
      return;
    Notify.create({
      type: 'negative',
      message: credentialMutationErrorMessage(error, `Failed to remove ${label.value} API key`),
      position: 'top',
    });
  } finally {
    if (!outcomeUnknown) endCredentialOperation(opKey, operation);
  }
}

async function saveThinking() {
  if (!props.preferenceEditable) return;
  const patch: LlmThinkingPatch = {};
  for (const model of providerModels.value) {
    if (editedEffortModels.has(model.id)) {
      patch[model.id] = draftEfforts.value[model.id] || null;
    }
  }
  const generation = authStore.sessionGeneration;
  let mutationError: string | null = null;
  let mutationErrorCaptured = false;
  savingThinking.value = true;
  try {
    const ok = await store.saveThinking(props.provider, patch, {
      captureError: (message: string | null) => {
        mutationError = message;
        mutationErrorCaptured = true;
      },
    });
    if (authStore.sessionGeneration !== generation) return;
    if (ok) {
      // A field unchanged since submission becomes pristine again; a newer
      // edit made while the write was in flight remains user-owned.
      for (const [modelId, effort] of Object.entries(patch)) {
        if ((draftEfforts.value[modelId] || null) === effort) {
          editedEffortModels.delete(modelId);
          draftEfforts.value[modelId] = (store.llm.thinking[modelId] ?? '') as EffortDraft;
        }
      }
    }
    const failureError = mutationErrorCaptured ? mutationError : authStore.error;
    Notify.create({
      type: ok ? 'positive' : 'negative',
      message: ok
        ? `${label.value} thinking settings saved`
        : failureError || `Failed to save ${label.value} thinking settings`,
      position: 'top',
    });
  } finally {
    if (authStore.sessionGeneration === generation) savingThinking.value = false;
  }
}
</script>

<style scoped>
body.body--dark .text-grey,
body.body--dark .text-caption {
  color: #b8b8b8 !important;
}
</style>
