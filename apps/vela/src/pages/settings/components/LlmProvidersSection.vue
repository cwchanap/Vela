<template>
  <q-card flat bordered class="q-pa-md q-mb-lg">
    <div class="text-subtitle1 q-mb-sm">LLM Providers</div>

    <div
      v-if="llmFormState === 'blocked'"
      class="text-body2 text-warning"
      data-testid="llm-reload-required"
      role="alert"
    >
      Unable to verify that your saved LLM settings are complete. Reload the page to check for
      updates, or try again later.
      <q-btn flat dense label="Reload" data-testid="llm-reload" @click="reloadPage" />
    </div>

    <template v-else>
      <div class="row q-col-gutter-md items-end">
        <div class="col-12 col-md-6">
          <q-select
            v-model="draftPairValue"
            :options="defaultOptions"
            label="Default model"
            dense
            emit-value
            map-options
            :disable="isAuthenticated && !isReady"
            data-testid="llm-default-model-select"
          />
        </div>
        <div v-if="isCustomSelected" class="col-12 col-md-6">
          <q-input
            v-model="customModelId"
            label="Custom model ID"
            dense
            outlined
            data-testid="llm-default-model-input"
            hint="OpenRouter model ID, e.g. vendor/model"
          />
        </div>
        <div class="col-12 col-md-4">
          <q-btn
            color="primary"
            label="Save default"
            :loading="savingDefault"
            :disable="!isAuthenticated || !isReady"
            data-testid="llm-default-save"
            @click="saveDefault"
          />
        </div>
      </div>
    </template>
    <div class="text-caption q-mt-sm" :class="selectionStatusClass">
      Active: {{ selectionLabel }}
      <template v-if="isAuthenticated && credentialStatusQuery.isPending.value">
        — Checking saved API keys…</template
      >
      <template v-else-if="isAuthenticated && credentialStatusQuery.isError.value">
        — API key status could not be checked</template
      >
      <template v-else-if="selectionIsRetired"> — Retired or unsupported model</template>
      <template v-else-if="isAuthenticated && !selectionProviderConfigured">
        — No API key saved for {{ selectionProviderLabel }}</template
      >
    </div>
    <div
      v-if="isAuthenticated && credentialStatusQuery.isError.value"
      class="text-caption text-warning"
      role="alert"
    >
      API key status could not be checked. Chat and dictionary sending are paused until this is
      resolved.
      <q-btn
        flat
        dense
        label="Retry"
        data-testid="retry-credential-status"
        @click="credentialStatusQuery.refetch()"
      />
    </div>
    <div v-if="!isAuthenticated" class="text-caption text-grey">Sign in to save LLM settings</div>

    <q-separator class="q-my-md" />

    <LlmProviderCard
      v-for="provider in LLM_PROVIDERS"
      :key="provider"
      :provider="provider"
      :credential-state="credentialStateFor(provider)"
      :credential-generation="credentialStatusQuery.data?.value?.revocationGenerations?.[provider]"
      :credential-metadata-ready="
        isReady && !credentialStatusQuery.isFetching?.value && !credentialStatusQuery.isStale?.value
      "
      :preference-editable="llmFormState !== 'blocked'"
    />
  </q-card>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Notify } from 'quasar';
import {
  LLM_PROVIDER_REGISTRY,
  LLM_PROVIDERS,
  type LlmModelPair,
  type LlmProvider,
} from '@vela/common';
import { useLLMSettingsStore } from '@/stores/llmSettings';
import { useAuthStore } from '@/stores/auth';
import {
  OPENROUTER_CUSTOM_VALUE,
  buildLlmModelOptions,
  decodeModelValue,
  llmPairOption,
  pairToOptionValue,
  registryModel,
} from '@/utils/llmModelOptions';
import { useConfiguredLlmProviders } from '@/composables/queries/useConfiguredLlmProviders';
import LlmProviderCard from './LlmProviderCard.vue';

const store = useLLMSettingsStore();
const authStore = useAuthStore();
const isAuthenticated = computed(() => authStore.isAuthenticated);

// Only preference edits require a complete sanitized profile read; credential
// controls use independent metadata and remain available during recovery.
const llmFormState = computed<'signed-out' | 'blocked' | 'ready'>(() => {
  if (!authStore.session?.user || !authStore.user) return 'signed-out';
  return authStore.hasCompleteLlmSnapshot ? 'ready' : 'blocked';
});

const reloadPage = () => window.location.reload();
const { credentialStatusQuery, configuredProviders, isReady } = useConfiguredLlmProviders();

const pairIsRetired = (pair: LlmModelPair) =>
  pair.provider !== 'openrouter' &&
  LLM_PROVIDER_REGISTRY[pair.provider].models !== undefined &&
  registryModel(pair) === null;

const retiredPairOption = (pair: LlmModelPair) => ({
  ...llmPairOption(pair.provider, pair.model),
  label: `${llmPairOption(pair.provider, pair.model).label} (retired)`,
  disabled: true,
});

const defaultOptions = computed(() => {
  const options = buildLlmModelOptions(configuredProviders.value);
  const { provider, model } = store.llm.defaultModel;
  const currentValue = pairToOptionValue(provider, model);
  if (!options.some((option) => option.value === currentValue)) {
    const pair = { provider, model };
    options.push(pairIsRetired(pair) ? retiredPairOption(pair) : llmPairOption(provider, model));
  }
  const draft = draftPairValue.value;
  if (!options.some((option) => option.value === draft)) {
    const draftPair = decodeModelValue(draft);
    if (draftPair) options.push(llmPairOption(draftPair.provider, draftPair.model));
  }
  return options;
});

const draftPairValue = ref(
  pairToOptionValue(store.llm.defaultModel.provider, store.llm.defaultModel.model),
);
const customModelId = ref(
  store.llm.defaultModel.provider === 'openrouter' ? store.llm.defaultModel.model : '',
);
const savingDefault = ref(false);
let activeDefaultSave: symbol | null = null;

watch(
  () => [store.llm.defaultModel, authStore.user?.id, authStore.sessionGeneration] as const,
  ([dm, userId, generation], [prevDm, prevUserId, prevGeneration]) => {
    const sessionChanged = userId !== prevUserId || generation !== prevGeneration;
    const pairChanged = dm.provider !== prevDm.provider || dm.model !== prevDm.model;
    if (!sessionChanged && !pairChanged) return;
    if (sessionChanged) {
      activeDefaultSave = null;
      savingDefault.value = false;
    } else if (
      activeDefaultSave ||
      draftPairValue.value !== pairToOptionValue(prevDm.provider, prevDm.model) ||
      (prevDm.provider === 'openrouter' && customModelId.value !== prevDm.model)
    ) {
      return;
    }
    draftPairValue.value = pairToOptionValue(dm.provider, dm.model);
    customModelId.value = dm.provider === 'openrouter' ? dm.model : '';
  },
  { deep: true },
);

const isCustomSelected = computed(() => draftPairValue.value === OPENROUTER_CUSTOM_VALUE);

const selectionProviderLabel = computed(
  () => LLM_PROVIDER_REGISTRY[store.llm.defaultModel.provider].label,
);
const selectionLabel = computed(
  () => `${selectionProviderLabel.value} • ${store.llm.defaultModel.model}`,
);
const selectionProviderConfigured = computed(
  () => isReady.value && configuredProviders.value.includes(store.llm.defaultModel.provider),
);
const selectionIsRetired = computed(() => pairIsRetired(store.llm.defaultModel));
const selectionStatusClass = computed(() =>
  isReady.value && (!selectionProviderConfigured.value || selectionIsRetired.value)
    ? 'text-warning'
    : 'text-grey',
);
const credentialStateFor = (provider: LlmProvider): 'unknown' | 'saved' | 'missing' => {
  if (!isAuthenticated.value || !isReady.value) return 'unknown';
  return configuredProviders.value.includes(provider) ? 'saved' : 'missing';
};

const saveDefault = async () => {
  if (llmFormState.value === 'blocked') return;
  let pair: LlmModelPair;
  if (draftPairValue.value === OPENROUTER_CUSTOM_VALUE) {
    const model = customModelId.value.trim();
    if (!model) {
      Notify.create({
        type: 'negative',
        message: 'Enter a model ID before saving',
        position: 'top',
      });
      return;
    }
    pair = { provider: 'openrouter', model };
  } else {
    const decodedPair = decodeModelValue(draftPairValue.value);
    if (!decodedPair) {
      Notify.create({
        type: 'negative',
        message: 'Choose a valid model before saving',
        position: 'top',
      });
      return;
    }
    pair = decodedPair;
  }
  const generation = authStore.sessionGeneration;
  const submittedValue = draftPairValue.value;
  const submittedModel = customModelId.value;
  const saveToken = Symbol('default-save');
  let mutationError: string | null = null;
  let mutationErrorCaptured = false;
  activeDefaultSave = saveToken;
  savingDefault.value = true;
  try {
    const ok = await store.saveDefault(pair, {
      captureError: (message: string | null) => {
        mutationError = message;
        mutationErrorCaptured = true;
      },
    });
    if (authStore.sessionGeneration !== generation) return;
    if (ok) {
      if (draftPairValue.value === submittedValue && customModelId.value === submittedModel) {
        const dm = store.llm.defaultModel;
        draftPairValue.value = pairToOptionValue(dm.provider, dm.model);
        customModelId.value = dm.provider === 'openrouter' ? dm.model : '';
      }
      Notify.create({ type: 'positive', message: 'Default model saved', position: 'top' });
    } else {
      const failureError = mutationErrorCaptured ? mutationError : authStore.error;
      Notify.create({
        type: 'negative',
        message: failureError || 'Failed to save default model',
        position: 'top',
      });
    }
  } finally {
    if (activeDefaultSave === saveToken) {
      activeDefaultSave = null;
      savingDefault.value = false;
    }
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
