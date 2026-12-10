import { SRS_QUALITY_RATINGS, type SrsReviewCard } from '@vela/common';
import { flushPromises, mount } from '@vue/test-utils';
import { QLayout, QPageContainer, Quasar } from 'quasar';
import { defineComponent, reactive } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { describe, expect, it, vi } from 'vitest';
import type { MobileAuthCoordinator, MobileAuthState } from '../auth/mobile-auth-contract';
import { MobileApiError } from '../services/mobile-api-client';
import { MOBILE_AUTH_KEY } from '../services/mobile-auth';
import type { MobileSrsService } from '../services/mobile-srs';
import { MOBILE_SRS_SERVICE_KEY } from '../services/mobile-services';
import ReviewPage from './ReviewPage.vue';

const RATING = SRS_QUALITY_RATINGS;

function usableAuthState(userId = 'user-1'): MobileAuthState {
  return {
    phase: 'authenticated',
    operation: 'idle',
    sessionUsable: true,
    errorCode: null,
    retryAction: null,
    notice: null,
    user: { userId, email: null },
  };
}

function signedOutAuthState(): MobileAuthState {
  return {
    phase: 'signedOut',
    operation: 'idle',
    sessionUsable: false,
    errorCode: null,
    retryAction: null,
    notice: null,
    user: null,
  };
}

function card(id: string): SrsReviewCard {
  return {
    id,
    japanese_word: `ことば-${id}`,
    english_translation: `meaning-${id}`,
    hiragana: `よみ-${id}`,
  };
}

function deck(size: number): SrsReviewCard[] {
  return Array.from({ length: size }, (_, index) =>
    card(`vocab-${String(index + 1).padStart(2, '0')}`),
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

type MountOptions = {
  state?: MobileAuthState;
  deck?: SrsReviewCard[];
  getDueCards?: MobileSrsService['getDueCards'];
  recordReview?: MobileSrsService['recordReview'];
};

// q-page must be a deep child of q-layout; the router-view swap mirrors the
// real MobileLayout so navigation genuinely unmounts/remounts the page.
const Host = defineComponent({
  components: { QLayout, QPageContainer },
  template:
    '<q-layout view="hHh Lpr fFf"><q-page-container><router-view /></q-page-container></q-layout>',
});

async function mountPage(options: MountOptions = {}) {
  const auth = reactive<MobileAuthState>(options.state ?? usableAuthState());
  const coordinator: MobileAuthCoordinator = {
    state: auth,
    initialize: vi.fn().mockResolvedValue(undefined),
    startSignIn: vi.fn().mockResolvedValue(undefined),
    completeCallback: vi.fn().mockResolvedValue(undefined),
    requestAuthenticatedApi: vi.fn().mockRejectedValue(new Error('unused in page tests')),
    retryCurrentOperation: vi.fn().mockResolvedValue(undefined),
    signOut: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn().mockResolvedValue(undefined),
  };
  const getDueCards = vi.fn<MobileSrsService['getDueCards']>(
    options.getDueCards ?? (async () => options.deck ?? deck(2)),
  );
  const recordReview = vi.fn<MobileSrsService['recordReview']>(
    options.recordReview ?? (async () => undefined),
  );
  const srs: MobileSrsService = {
    getStats: vi.fn<MobileSrsService['getStats']>(),
    getDueCards,
    recordReview,
  };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div class="home-stub" />' } },
      { path: '/review', component: ReviewPage },
    ],
  });
  await router.push('/review');
  const wrapper = mount(Host, {
    global: {
      plugins: [Quasar, router],
      provide: {
        [MOBILE_AUTH_KEY as symbol]: coordinator,
        [MOBILE_SRS_SERVICE_KEY as symbol]: srs,
      },
    },
  });
  await flushPromises();
  return { wrapper, router, auth, getDueCards, recordReview };
}

describe('ReviewPage', () => {
  it('auto-loads the due deck and shows the first question without the answer', async () => {
    const { wrapper, getDueCards } = await mountPage({ deck: deck(2) });

    expect(getDueCards).toHaveBeenCalledTimes(1);
    expect(getDueCards).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(wrapper.text()).toContain('1 / 2');
    expect(wrapper.text()).toContain('ことば-vocab-01');
    // Furigana is on by default: ruby/rt render the reading.
    expect(wrapper.find('rt').exists()).toBe(true);
    // The English answer is absent from the DOM before reveal.
    expect(wrapper.find('[data-testid="review-answer"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('meaning-vocab-01');
    expect(wrapper.html()).not.toContain('meaning-vocab-01');
  });

  it('waits for a usable session before the first load', async () => {
    const { wrapper, auth, getDueCards } = await mountPage({ state: signedOutAuthState() });

    expect(getDueCards).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('session is unavailable');
    expect(wrapper.text()).not.toContain('Loading your review');
    expect(wrapper.find('.review__loading').exists()).toBe(false);

    Object.assign(auth, usableAuthState());
    await flushPromises();

    expect(getDueCards).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('1 / 2');
  });

  it('reveals the answer and completes a two-card deck into a confirmed summary', async () => {
    const { wrapper, recordReview } = await mountPage({ deck: deck(2) });

    await wrapper.get('[data-testid="review-reveal"]').trigger('click');
    expect(wrapper.find('[data-testid="review-answer"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('meaning-vocab-01');

    await wrapper.get('[data-testid="review-rate-good"]').trigger('click');
    await flushPromises();

    expect(recordReview).toHaveBeenCalledWith(
      { vocabularyId: 'vocab-01', quality: RATING.GOOD },
      { signal: expect.any(AbortSignal) },
    );
    expect(wrapper.text()).toContain('2 / 2');
    expect(wrapper.find('[data-testid="review-answer"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('meaning-vocab-02');

    await wrapper.get('[data-testid="review-reveal"]').trigger('click');
    await wrapper.get('[data-testid="review-rate-easy"]').trigger('click');
    await flushPromises();

    expect(recordReview).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain('Review complete');
    expect(wrapper.text()).toContain('Confirmed ratings: 2');
    const summary = wrapper.get('.review__summary-counts');
    expect(summary.text()).toContain('Again: 0');
    expect(summary.text()).toContain('Hard: 0');
    expect(summary.text()).toContain('Good: 1');
    expect(summary.text()).toContain('Easy: 1');
    // Confirmed counts only — no correctness/accuracy metric.
    expect(wrapper.text()).not.toContain('Accuracy');
    expect(wrapper.text()).not.toContain('accuracy');
  });

  it('shows the empty state with a Home action when no cards are due', async () => {
    const { wrapper, router, recordReview } = await mountPage({ deck: [] });

    expect(wrapper.text()).toContain('No words available for review right now');
    expect(recordReview).not.toHaveBeenCalled();

    await wrapper.get('[data-testid="review-back-home"]').trigger('click');
    await flushPromises();

    expect(router.currentRoute.value.fullPath).toBe('/');
  });

  it('renders ruby base and annotation hooks on prompt and reference', async () => {
    const { wrapper } = await mountPage({ deck: deck(1) });

    // A styleable base span plus rt inside ruby lets WebKit wrap long words;
    // bare-text ruby bases are unbreakable there (UA nowrap on implicit bases).
    const promptRuby = wrapper.get('.review__word ruby.review__ruby');
    expect(promptRuby.find('.review__ruby-base').text()).toBe('ことば-vocab-01');
    expect(promptRuby.find('rt').text()).toBe('よみ-vocab-01');

    await wrapper.get('[data-testid="review-reveal"]').trigger('click');

    const referenceRuby = wrapper.get('.review__reference ruby.review__ruby');
    expect(referenceRuby.find('.review__ruby-base').text()).toBe('ことば-vocab-01');
    expect(referenceRuby.find('rt').text()).toBe('よみ-vocab-01');
  });

  it('falls back to a reading line when ruby overflows its region', async () => {
    const { wrapper, auth } = await mountPage({ deck: deck(1) });
    await wrapper.get('[data-testid="review-reveal"]').trigger('click');
    await flushPromises();

    // jsdom has no layout engine; stub the shape an unbreakable rt produces
    // in WebKit — content wider than the region — on both ruby regions.
    for (const region of wrapper.findAll('.review__word, .review__reference')) {
      Object.defineProperty(region.element, 'scrollWidth', {
        value: 500,
        configurable: true,
      });
      Object.defineProperty(region.element, 'clientWidth', {
        value: 224,
        configurable: true,
      });
    }

    // A session-state change re-renders the page, which re-measures the ruby.
    Object.assign(auth, { operation: 'refreshing', sessionUsable: false });
    await flushPromises();

    expect(wrapper.find('.review__word ruby').exists()).toBe(false);
    expect(wrapper.find('.review__reference ruby').exists()).toBe(false);
    expect(wrapper.findAll('.review__ruby-fallback-reading')).toHaveLength(2);
    expect(wrapper.find('.review__word .review__ruby-fallback-reading').text()).toBe(
      'よみ-vocab-01',
    );
  });

  it('keeps ruby in regions whose own layout is sound', async () => {
    const { wrapper, auth } = await mountPage({ deck: deck(1) });
    await wrapper.get('[data-testid="review-reveal"]').trigger('click');
    await flushPromises();

    // Stub the WebKit defect shape only on the prompt: several base fragments
    // but a single rt box. The reference region must be measured independently.
    const rect = {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 100,
      bottom: 40,
      width: 100,
      height: 40,
      toJSON: () => ({}),
    } as DOMRect;
    const ruby = wrapper.get('.review__word ruby').element;
    const rt = wrapper.get('.review__word rt').element;
    Object.defineProperty(ruby, 'getClientRects', { value: () => [rect, rect] });
    Object.defineProperty(rt, 'getClientRects', { value: () => [rect] });

    Object.assign(auth, { operation: 'refreshing', sessionUsable: false });
    await flushPromises();

    expect(wrapper.find('.review__word ruby').exists()).toBe(false);
    expect(wrapper.find('.review__reference ruby.review__ruby').exists()).toBe(true);
    expect(wrapper.findAll('.review__ruby-fallback-reading')).toHaveLength(1);
  });

  it('falls back when the reading stacks into multiple rt lines', async () => {
    const { wrapper, auth } = await mountPage({ deck: deck(1) });

    // jsdom's Range lacks getClientRects; stub it to report two rt line boxes
    // plus a single-fragment ruby, the WebKit long-reading stack shape.
    const rect = {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 100,
      bottom: 20,
      width: 100,
      height: 20,
      toJSON: () => ({}),
    } as DOMRect;
    const ruby = wrapper.get('.review__word ruby').element;
    Object.defineProperty(ruby, 'getClientRects', { value: () => [rect] });
    const rangeProto = Range.prototype as unknown as Record<string, unknown>;
    const original = rangeProto.getClientRects;
    Object.defineProperty(rangeProto, 'getClientRects', {
      value: () => [rect, rect],
      configurable: true,
    });
    try {
      Object.assign(auth, { operation: 'refreshing', sessionUsable: false });
      await flushPromises();

      expect(wrapper.find('.review__word ruby').exists()).toBe(false);
      expect(wrapper.find('.review__word .review__ruby-fallback-reading').exists()).toBe(true);
    } finally {
      if (original === undefined) {
        delete rangeProto.getClientRects;
      } else {
        Object.defineProperty(rangeProto, 'getClientRects', { value: original });
      }
    }
  });

  it('restores ruby on the next card after a fallback', async () => {
    const { wrapper, auth } = await mountPage({ deck: deck(2) });

    // Overflow stub on the first card's prompt region only.
    const wordEl = wrapper.get('.review__word').element;
    Object.defineProperty(wordEl, 'scrollWidth', { value: 500, configurable: true });
    Object.defineProperty(wordEl, 'clientWidth', { value: 224, configurable: true });
    Object.assign(auth, { operation: 'refreshing', sessionUsable: false });
    await flushPromises();
    expect(wrapper.find('.review__word ruby').exists()).toBe(false);

    // The region element is patched, not replaced, across cards — remove the
    // stub so the next card measures clean jsdom layout (all zeros → ruby).
    Reflect.deleteProperty(wordEl, 'scrollWidth');
    Reflect.deleteProperty(wordEl, 'clientWidth');
    Object.assign(auth, { operation: 'idle', sessionUsable: true });
    await flushPromises();
    await wrapper.get('[data-testid="review-reveal"]').trigger('click');
    await wrapper.get('[data-testid="review-rate-good"]').trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('ことば-vocab-02');
    expect(wrapper.find('.review__word ruby.review__ruby').exists()).toBe(true);
    expect(wrapper.find('.review__ruby-fallback-reading').exists()).toBe(false);
  });

  it('falls back when the rendered ruby cannot keep rt aligned', async () => {
    const { wrapper, auth } = await mountPage({ deck: deck(1) });
    await wrapper.get('[data-testid="review-reveal"]').trigger('click');
    await flushPromises();

    // jsdom has no layout engine; stub the fragment shape WebKit produces for
    // a wrapped ruby — several base fragments but a single rt box — on both
    // the prompt and reference regions.
    const rect = {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 100,
      bottom: 40,
      width: 100,
      height: 40,
      toJSON: () => ({}),
    } as DOMRect;
    for (const ruby of wrapper.findAll('.review__word ruby, .review__reference ruby')) {
      Object.defineProperty(ruby.element, 'getClientRects', { value: () => [rect, rect] });
    }
    for (const rt of wrapper.findAll('.review__word rt, .review__reference rt')) {
      Object.defineProperty(rt.element, 'getClientRects', { value: () => [rect] });
    }

    // A session-state change re-renders the page, which re-measures the ruby.
    Object.assign(auth, { operation: 'refreshing', sessionUsable: false });
    await flushPromises();

    expect(wrapper.find('.review__word ruby').exists()).toBe(false);
    expect(wrapper.find('.review__reference ruby').exists()).toBe(false);
    expect(wrapper.findAll('.review__ruby-fallback-reading')).toHaveLength(2);
    expect(wrapper.find('.review__word .review__ruby-fallback-reading').text()).toBe(
      'よみ-vocab-01',
    );
  });

  it('marks each rating button for per-theme accessible label colors', async () => {
    const { wrapper } = await mountPage({ deck: deck(1) });

    await wrapper.get('[data-testid="review-reveal"]').trigger('click');

    // Quasar outline buttons color label and border together; these hooks let
    // scoped CSS give labels contrast-safe colors while borders stay semantic.
    const expected: Record<string, string> = {
      again: 'review__rating--again',
      hard: 'review__rating--hard',
      good: 'review__rating--good',
      easy: 'review__rating--easy',
    };
    for (const [id, className] of Object.entries(expected)) {
      expect(wrapper.get(`[data-testid="review-rate-${id}"]`).classes()).toContain(className);
    }
  });

  it('gives the furigana toggle the shared 44px touch target', async () => {
    const { wrapper } = await mountPage({ deck: deck(1) });

    // QToggle's root handles clicks, so min-height on the root grows the
    // whole row into the required touch target.
    expect(wrapper.get('[data-testid="review-furigana-toggle"]').classes()).toContain(
      'mobile-touch-target',
    );
  });

  it('renders no ruby for a card without a reading', async () => {
    const noReading: SrsReviewCard = {
      id: 'vocab-01',
      japanese_word: '漢字',
      english_translation: 'kanji',
    };
    const { wrapper } = await mountPage({ deck: [noReading] });

    expect(wrapper.text()).toContain('漢字');
    expect(wrapper.find('ruby').exists()).toBe(false);
    expect(wrapper.find('rt').exists()).toBe(false);
  });

  it('hides furigana when the toggle is off and keeps the word visible', async () => {
    const { wrapper } = await mountPage({ deck: deck(1) });

    await wrapper.get('[data-testid="review-furigana-toggle"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('rt').exists()).toBe(false);
    expect(wrapper.find('ruby').exists()).toBe(false);
    expect(wrapper.text()).toContain('ことば-vocab-01');
  });

  it('shows a read error and retries with a fresh GET', async () => {
    const getDueCards = vi
      .fn<MobileSrsService['getDueCards']>()
      .mockRejectedValueOnce(new MobileApiError('network'))
      .mockResolvedValue(deck(1));
    const { wrapper } = await mountPage({ getDueCards });

    const alert = wrapper.get('[role="alert"]');
    expect(alert.text()).toContain("couldn't load your review");

    await wrapper.get('[data-testid="review-retry"]').trigger('click');
    await flushPromises();

    expect(getDueCards).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain('1 / 1');
  });

  it('keeps the revealed answer visible and disables ratings while saving', async () => {
    const write = deferred<void>();
    const { wrapper, recordReview } = await mountPage({
      deck: deck(1),
      recordReview: () => write.promise,
    });

    await wrapper.get('[data-testid="review-reveal"]').trigger('click');
    await wrapper.get('[data-testid="review-rate-good"]').trigger('click');
    await flushPromises();

    expect(recordReview).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('Saving…');
    expect(wrapper.get('[role="status"]').text()).toContain('Saving…');
    // Answer stays visible; every rating action is disabled.
    expect(wrapper.find('[data-testid="review-answer"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('meaning-vocab-01');
    for (const id of ['again', 'hard', 'good', 'easy']) {
      expect(wrapper.get(`[data-testid="review-rate-${id}"]`).attributes('disabled')).toBeDefined();
    }

    write.resolve();
    await flushPromises();

    expect(wrapper.text()).toContain('Review complete');
  });

  it('stops with the confirmed count and uncertainty copy when a write fails', async () => {
    const { wrapper, getDueCards, recordReview } = await mountPage({
      deck: deck(2),
      recordReview: vi
        .fn<MobileSrsService['recordReview']>()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new MobileApiError('network')),
    });

    await wrapper.get('[data-testid="review-reveal"]').trigger('click');
    await wrapper.get('[data-testid="review-rate-good"]').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('2 / 2');

    await wrapper.get('[data-testid="review-reveal"]').trigger('click');
    await wrapper.get('[data-testid="review-rate-easy"]').trigger('click');
    await flushPromises();

    expect(recordReview).toHaveBeenCalledTimes(2);
    expect(wrapper.get('[role="alert"]').text()).toContain(
      "We couldn't confirm whether your last rating was saved. Start a new review when you're connected. Saved ratings remain.",
    );
    expect(wrapper.text()).toContain('Confirmed ratings: 1');
    // No rating retry is offered in the stopped state.
    expect(wrapper.find('[data-testid="review-rate-good"]').exists()).toBe(false);

    // An explicit Review again is a safe fresh GET.
    await wrapper.get('[data-testid="review-again"]').trigger('click');
    await flushPromises();

    expect(getDueCards).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain('1 / 2');
  });

  it('returns Home from the summary via existing navigation', async () => {
    const { wrapper, router } = await mountPage({ deck: deck(1) });

    await wrapper.get('[data-testid="review-reveal"]').trigger('click');
    await wrapper.get('[data-testid="review-rate-good"]').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('Review complete');

    await wrapper.get('[data-testid="review-back-home"]').trigger('click');
    await flushPromises();

    expect(router.currentRoute.value.fullPath).toBe('/');
    expect(wrapper.find('[data-testid="review-reveal"]').exists()).toBe(false);
  });

  it('ends the session and returns Home from an active card', async () => {
    const { wrapper, router } = await mountPage({ deck: deck(2) });

    await wrapper.get('[data-testid="review-end-session"]').trigger('click');
    await flushPromises();

    expect(router.currentRoute.value.fullPath).toBe('/');
  });

  it('keeps the furigana choice across Review again and resets it on remount', async () => {
    const { wrapper, router, getDueCards } = await mountPage({ deck: deck(1) });

    await wrapper.get('[data-testid="review-furigana-toggle"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('rt').exists()).toBe(false);

    await wrapper.get('[data-testid="review-reveal"]').trigger('click');
    await wrapper.get('[data-testid="review-rate-good"]').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('Review complete');

    await wrapper.get('[data-testid="review-again"]').trigger('click');
    await flushPromises();

    expect(getDueCards).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain('1 / 1');
    // Page-owned choice survives the fresh deck while mounted.
    expect(wrapper.find('rt').exists()).toBe(false);

    // Leaving and re-entering remounts the page: the preference resets.
    await wrapper.get('[data-testid="review-end-session"]').trigger('click');
    await flushPromises();
    await router.push('/review');
    await flushPromises();

    expect(getDueCards).toHaveBeenCalledTimes(3);
    expect(wrapper.find('rt').exists()).toBe(true);
    expect(wrapper.text()).toContain('1 / 1');
  });

  it('disables review actions while the same-user session recovers', async () => {
    const { wrapper, auth } = await mountPage({ deck: deck(1) });

    Object.assign(auth, { operation: 'refreshing', sessionUsable: false });
    await flushPromises();

    expect(wrapper.text()).toContain('session is recovering');
    expect(wrapper.get('[data-testid="review-reveal"]').attributes('disabled')).toBeDefined();

    Object.assign(auth, { operation: 'idle', sessionUsable: true });
    await flushPromises();

    expect(wrapper.get('[data-testid="review-reveal"]').attributes('disabled')).toBeUndefined();
    expect(wrapper.text()).toContain('ことば-vocab-01');
  });
});
