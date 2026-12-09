/**
 * @vela/common - Shared TanStack Query configuration, utilities, and domain contracts
 *
 * This package provides shared query configuration, cache timing constants,
 * and query key factories for use across Vela apps (web app and extension).
 *
 * The tokenizer is exported via a separate sub-path (`@vela/common/tokenizer`)
 * to avoid pulling kuromoji into bundles that only need query helpers.
 */

// Export query client configuration
export { createQueryClient, QUERY_STALE_TIME, QUERY_GC_TIME } from './config';

// Export query key factories
export {
  authKeys,
  chatKeys,
  dictionaryKeys,
  gameKeys,
  llmKeys,
  progressKeys,
  savedSentencesKeys,
  srsKeys,
  ttsKeys,
} from './keys';

// Export shared constants
export { DEFAULT_DAILY_LESSON_GOAL, DEFAULT_LESSON_DURATION_MINUTES } from './constants';

// Export shared domain contracts
export {
  parseSrsDueCards,
  parseSrsStats,
  SRS_QUALITY_RATINGS,
  type SRSStats,
  type SrsQualityRating,
  type SrsReviewCard,
} from './contracts/srs';

// Export shared LLM provider contract
export {
  LLM_EFFORT_LEVELS,
  LLM_PROVIDER_REGISTRY,
  LLM_PROVIDERS,
  isRevocationGeneration,
  MAX_LLM_THINKING_OVERRIDES,
  parseExpectedGeneration,
  parseLlmCredentialMutationResult,
  parseLlmCredentialStatus,
  PREFERENCES_READ_CONTRACT,
  type LlmCredentialMutationResult,
  type LlmCredentialStatus,
  type LlmEffort,
  type LlmEvent,
  type LlmMessage,
  type LlmModelInfo,
  type LlmModelPair,
  type LlmPreferences,
  type LlmProvider,
  type LlmProviderInfo,
  type LlmResponse,
  type LlmUsage,
  type RevocationGeneration,
} from './contracts/llm';

// Export shared TTS contracts
export {
  effectiveSettingsMatch,
  parseGeneratePronunciationRequest,
  parseGeneratePronunciationResponse,
  parseTtsApiErrorResponse,
  parseTtsAudioUrlResponse,
  parseTtsSelectionMetadata,
  parseTtsSettings,
  resolveTtsSelection,
  TTS_PROVIDER_REGISTRY,
  TTS_PROVIDERS,
  type GeneratePronunciationRequest,
  type GeneratePronunciationResponse,
  type TtsApiErrorCode,
  type TtsApiErrorResponse,
  type TtsAudioUrlResponse,
  type TtsEffectiveSettings,
  type TtsModelInfo,
  type TtsProvider,
  type TtsProviderInfo,
  type TtsSelection,
  type TtsSelectionMetadata,
  type TtsSettings,
} from './contracts/tts';
