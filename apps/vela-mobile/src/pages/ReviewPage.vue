<template>
  <q-page class="q-pa-lg review-page">
    <section ref="reviewSection" class="review" aria-labelledby="review-heading">
      <h1 id="review-heading" class="text-h5 text-weight-bold q-my-none">Review</h1>

      <p v-if="sessionNotice" class="review__session q-my-md" role="status">
        {{ sessionNotice }}
      </p>

      <div
        v-if="deckStatus === 'loading'"
        role="status"
        aria-live="polite"
        class="review__loading text-center q-py-xl"
      >
        <q-spinner size="40px" color="primary" />
        <p class="q-mt-md">Loading your review…</p>
      </div>

      <div v-else-if="deckStatus === 'empty'" class="review__empty">
        <p class="q-my-md">No words available for review right now</p>
        <q-btn
          class="mobile-touch-target"
          color="primary"
          label="Back to Home"
          data-testid="review-back-home"
          @click="goHome"
        />
      </div>

      <div v-else-if="deckStatus === 'readError'" role="alert" class="review__read-error">
        <p class="q-my-md">Vela couldn't load your review. Check your connection and try again.</p>
        <q-btn
          class="mobile-touch-target"
          color="primary"
          label="Retry"
          :disable="actionsDisabled"
          data-testid="review-retry"
          @click="retryRead"
        />
      </div>

      <template v-else-if="run !== null">
        <template v-if="run.phase === 'summary'">
          <template v-if="summary !== null">
            <h2 class="text-h6 text-weight-medium q-my-none">Review complete</h2>
            <p class="q-my-md">Confirmed ratings: {{ summary.confirmed }}</p>
            <ul class="review__summary-counts">
              <li>Again: {{ summary.again }}</li>
              <li>Hard: {{ summary.hard }}</li>
              <li>Good: {{ summary.good }}</li>
              <li>Easy: {{ summary.easy }}</li>
            </ul>
          </template>
          <div class="review__actions">
            <q-btn
              class="mobile-touch-target"
              color="primary"
              label="Review again"
              :disable="actionsDisabled"
              data-testid="review-again"
              @click="reviewAgain"
            />
            <q-btn
              class="mobile-touch-target"
              outline
              label="Back to Home"
              data-testid="review-back-home"
              @click="goHome"
            />
          </div>
        </template>

        <template v-else-if="run.phase === 'stopped'">
          <div role="alert" class="review__stopped">
            <p class="q-my-md">
              We couldn't confirm whether your last rating was saved. Start a new review when you're
              connected. Saved ratings remain.
            </p>
          </div>
          <p class="q-my-md">Confirmed ratings: {{ run.confirmed.length }}</p>
          <div class="review__actions">
            <q-btn
              class="mobile-touch-target"
              color="primary"
              label="Review again"
              :disable="actionsDisabled"
              data-testid="review-again"
              @click="reviewAgain"
            />
            <q-btn
              class="mobile-touch-target"
              outline
              label="Back to Home"
              data-testid="review-back-home"
              @click="goHome"
            />
          </div>
        </template>

        <template v-else>
          <p class="review__progress" aria-live="polite">
            {{ run.index + 1 }} / {{ run.cards.length }}
          </p>

          <q-toggle
            v-model="showFurigana"
            label="Furigana"
            color="primary"
            dense
            class="mobile-touch-target review__furigana-toggle"
            data-testid="review-furigana-toggle"
          />

          <q-card v-if="card !== null" class="review__card q-my-md">
            <q-card-section class="review__card-section text-center q-pa-lg">
              <div ref="wordRegion" class="review__word text-h4" lang="ja">
                <ruby v-if="showRuby && !wordRubyFallback" class="review__ruby"
                  ><span class="review__ruby-base">{{ card.japanese_word }}</span
                  ><rt>{{ reading }}</rt></ruby
                >
                <span v-else>{{ card.japanese_word }}</span>
                <span
                  v-if="showRuby && wordRubyFallback"
                  class="review__ruby-fallback-reading text-grey-7"
                  >{{ reading }}</span
                >
              </div>

              <div
                v-if="run.phase !== 'question'"
                class="review__answer q-mt-lg"
                data-testid="review-answer"
              >
                <p class="review__answer-label text-caption text-grey-7 q-my-none">Answer</p>
                <p class="review__translation text-h6 q-my-sm">{{ card.english_translation }}</p>
                <div
                  ref="referenceRegion"
                  class="review__reference text-body2 text-grey-7 q-mt-sm"
                  lang="ja"
                >
                  <ruby v-if="showRuby && !referenceRubyFallback" class="review__ruby"
                    ><span class="review__ruby-base">{{ card.japanese_word }}</span
                    ><rt>{{ reading }}</rt></ruby
                  >
                  <span v-else>{{ card.japanese_word }}</span>
                  <span
                    v-if="showRuby && referenceRubyFallback"
                    class="review__ruby-fallback-reading text-grey-7"
                    >{{ reading }}</span
                  >
                </div>
              </div>

              <q-btn
                v-if="run.phase === 'question'"
                class="mobile-touch-target q-mt-lg"
                color="primary"
                label="Reveal answer"
                :disable="actionsDisabled"
                data-testid="review-reveal"
                @click="reveal"
              />

              <p v-if="run.phase === 'saving'" class="review__saving q-mt-md" role="status">
                Saving…
              </p>

              <div
                v-if="run.phase !== 'question'"
                class="review__ratings q-mt-lg"
                role="group"
                aria-label="Rate your recall"
              >
                <q-btn
                  class="mobile-touch-target review__rating review__rating--again"
                  outline
                  color="negative"
                  label="Again"
                  :disable="ratingActionsDisabled"
                  data-testid="review-rate-again"
                  @click="beginRating(RATING.AGAIN)"
                />
                <q-btn
                  class="mobile-touch-target review__rating review__rating--hard"
                  outline
                  color="warning"
                  label="Hard"
                  :disable="ratingActionsDisabled"
                  data-testid="review-rate-hard"
                  @click="beginRating(RATING.HARD)"
                />
                <q-btn
                  class="mobile-touch-target review__rating review__rating--good"
                  outline
                  color="primary"
                  label="Good"
                  :disable="ratingActionsDisabled"
                  data-testid="review-rate-good"
                  @click="beginRating(RATING.GOOD)"
                />
                <q-btn
                  class="mobile-touch-target review__rating review__rating--easy"
                  outline
                  color="positive"
                  label="Easy"
                  :disable="ratingActionsDisabled"
                  data-testid="review-rate-easy"
                  @click="beginRating(RATING.EASY)"
                />
              </div>
            </q-card-section>
          </q-card>

          <q-btn
            class="mobile-touch-target q-mt-md"
            flat
            label="End session"
            data-testid="review-end-session"
            @click="goHome"
          />
        </template>
      </template>
    </section>
  </q-page>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { SRS_QUALITY_RATINGS } from '@vela/common';
import { selectReviewCard, selectReviewSummary } from '@/features/review/model';
import { exceedsInlineRubyLimits, rubyNeedsFallback } from '@/features/review/ruby-layout';
import { useOnlineSrsReview } from '@/features/review/useOnlineSrsReview';
import { pushMobileRoute } from '@/router/mobile-navigation';
import { MOBILE_AUTH_KEY } from '@/services/mobile-auth';
import { MOBILE_SRS_SERVICE_KEY } from '@/services/mobile-services';

const coordinator = inject(MOBILE_AUTH_KEY);
const srsService = inject(MOBILE_SRS_SERVICE_KEY);
if (!coordinator || !srsService) {
  throw new Error('online_srs_review_dependencies_unavailable');
}

const router = useRouter();
const {
  sessionStatus,
  deckStatus,
  run,
  showFurigana,
  reveal,
  beginRating,
  retryRead,
  reviewAgain,
} = useOnlineSrsReview({ authState: coordinator.state, srsService });

const RATING = SRS_QUALITY_RATINGS;

const card = computed(() => (run.value === null ? null : selectReviewCard(run.value)));
const summary = computed(() => (run.value === null ? null : selectReviewSummary(run.value)));
const reading = computed(() => card.value?.hiragana ?? '');
const showRuby = computed(() => showFurigana.value && reading.value !== '');

// WebKit cannot keep rt aligned once a ruby wraps (see ruby-layout.ts), so
// each region measures its rendered ruby and swaps to plain text plus a
// reading line when the annotation would overflow, misalign, or stack.
const reviewSection = ref<HTMLElement | null>(null);
const wordRegion = ref<HTMLElement | null>(null);
const referenceRegion = ref<HTMLElement | null>(null);
const wordRubyFallback = ref(false);
const referenceRubyFallback = ref(false);
const rubyTextTooLong = computed(() =>
  exceedsInlineRubyLimits(card.value?.japanese_word ?? '', reading.value || null),
);

function reevaluateRubyFallbacks(): void {
  const forceFallback = rubyTextTooLong.value;
  if (!wordRubyFallback.value) {
    wordRubyFallback.value = forceFallback || rubyNeedsFallback(wordRegion.value);
  }
  if (!referenceRubyFallback.value) {
    referenceRubyFallback.value = forceFallback || rubyNeedsFallback(referenceRegion.value);
  }
}

// Re-measure whenever an input that can change the ruby layout changes: run
// transitions (reveal mounts the reference region, cards advance), session
// status (its notice can appear above the card), and section resizes via
// ResizeObserver below. A different card or a furigana toggle additionally
// invalidates the measured decision, so flags reset and re-measure fresh;
// regions already in fallback stay sticky until then so measurement cannot
// flip them back and forth.
watch(run, () => void nextTick(reevaluateRubyFallbacks));
watch(sessionStatus, () => void nextTick(reevaluateRubyFallbacks));
watch([card, showFurigana], () => {
  wordRubyFallback.value = false;
  referenceRubyFallback.value = false;
  void nextTick(reevaluateRubyFallbacks);
});

let sectionObserver: ResizeObserver | undefined;
onMounted(() => {
  void nextTick(reevaluateRubyFallbacks);
  if (typeof ResizeObserver === 'undefined' || reviewSection.value == null) return;
  sectionObserver = new ResizeObserver(() => void nextTick(reevaluateRubyFallbacks));
  sectionObserver.observe(reviewSection.value);
});
onBeforeUnmount(() => sectionObserver?.disconnect());
const actionsDisabled = computed(() => sessionStatus.value.kind !== 'usable');
const ratingActionsDisabled = computed(
  () => actionsDisabled.value || run.value?.phase === 'saving',
);

const sessionNotice = computed(() => {
  const status = sessionStatus.value;
  if (status.kind === 'recovering') {
    return 'Your session is recovering. Review actions are temporarily disabled.';
  }
  if (status.kind === 'unavailable') {
    return 'Your session is unavailable. Sign in again to continue.';
  }
  return '';
});

function goHome(): void {
  void pushMobileRoute(router, '/').catch((error: unknown) => {
    console.error('Review navigation failed', error);
  });
}
</script>

<style scoped lang="scss">
.review {
  max-width: 680px;
  margin: 0 auto;
}

.review__word,
.review__translation,
.review__reference {
  overflow-wrap: break-word;
}

.review__summary-counts {
  list-style: none;
  margin: 0;
  padding: 0;
}

.review__ratings {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.review__rating {
  width: 100%;
}

/* WebKit keeps ruby bases and annotations unbreakable (UA nowrap on rt and on
 * non-rb ruby children such as our base span), so a long word overflows the
 * card. white-space: normal on both the base and the annotation lets the pair
 * wrap per css-ruby-1 "breaking within bases" while preserving ruby/rt
 * semantics. */
.review__ruby-base,
.review__ruby rt {
  white-space: normal;
}

/* Fallback for ruby WebKit cannot render correctly (see ruby-layout.ts): the
 * word wraps as plain text and the reading sits on its own line underneath,
 * still clearly attached to the full base. Size tracks rt's half-size. */
.review__ruby-fallback-reading {
  display: block;
  font-size: 0.5em;
  line-height: 1.3;
  margin-top: 0.15em;
}

/* Quasar outline buttons derive label and border color from one text-* class,
 * and the brand warning/negative/positive colors only reach ~2.2-3.6:1 on the
 * white card (primary reaches 3.4:1 on the dark card). These label colors hold
 * >=4.5:1 on the card in each theme; the outline border keeps its semantic
 * color via currentColor on the button root. */
.review__rating--again :deep(.q-btn__content) {
  color: #b91c1c;
}
.review__rating--hard :deep(.q-btn__content) {
  color: #92400e;
}
.review__rating--good :deep(.q-btn__content) {
  color: #4338ca;
}
.review__rating--easy :deep(.q-btn__content) {
  color: #166534;
}

body.body--dark .review__rating--again :deep(.q-btn__content) {
  color: #fb7185;
}
body.body--dark .review__rating--hard :deep(.q-btn__content) {
  color: #fbbf24;
}
body.body--dark .review__rating--good :deep(.q-btn__content) {
  color: #a5b4fc;
}
body.body--dark .review__rating--easy :deep(.q-btn__content) {
  color: #34d399;
}

.review__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 16px;
}
</style>
