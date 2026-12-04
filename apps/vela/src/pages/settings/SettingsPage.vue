<template>
  <q-page class="q-pa-md" data-testid="settings-page">
    <div class="row items-center justify-between q-mb-md">
      <div class="text-h6">App Settings</div>
    </div>

    <!-- Theme Settings -->
    <ThemeSection />

    <!-- LLM Settings -->
    <LlmProvidersSection :key="`llm:${settingsSectionKey}`" />

    <!-- TTS Settings -->
    <TtsSection :key="`tts:${settingsSectionKey}`" />
  </q-page>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useAuthStore } from '@/stores/auth';
import ThemeSection from './components/ThemeSection.vue';
import LlmProvidersSection from './components/LlmProvidersSection.vue';
import TtsSection from './components/TtsSection.vue';
const authStore = useAuthStore();
const settingsSectionKey = computed(
  () =>
    `${authStore.user?.id ?? authStore.session?.user?.id ?? 'signed-out'}:${authStore.sessionGeneration}`,
);
</script>
