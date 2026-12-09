import type { SRSStats } from '@vela/common';
import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent, ref } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Quasar, QLayout, QPageContainer } from 'quasar';
import { createMemoryHistory, createRouter } from 'vue-router';
import { MobileApiError } from '@/services/mobile-api-client';
import { NETWORK_MESSAGE, STALE_MESSAGE } from '@/components/home/due-review-view';
import { dueReviewStats as stats } from '@/components/home/stats-fixture';
import HomePage from './HomePage.vue';

const dueReview = {
  stats: ref<SRSStats | undefined>(),
  error: ref<MobileApiError | null>(null),
  isInitialPending: ref(false),
  isFetching: ref(false),
  sessionRecoveryPending: ref(false),
  manualRetryPending: ref(false),
  retry: vi.fn<() => Promise<void>>().mockResolvedValue(),
};

vi.mock('@/composables/useDueReviewCount', () => ({
  useDueReviewCount: () => dueReview,
}));

const Host = defineComponent({
  components: { QLayout, QPageContainer, HomePage },
  template:
    '<q-layout view="hHh Lpr fFf"><q-page-container><home-page/></q-page-container></q-layout>',
});

function mountPage(options: { blockReviewNavigation?: boolean } = {}) {
  const blockReviewNavigation = options.blockReviewNavigation ?? false;
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      {
        path: '/review',
        component: { template: '<div />' },
        ...(blockReviewNavigation ? { beforeEnter: () => false } : {}),
      },
    ],
  });
  const wrapper = mount(Host, { global: { plugins: [Quasar, router] } });
  return { wrapper, router };
}

function setDueReview(overrides: Partial<typeof dueReview> = {}) {
  dueReview.stats.value = undefined;
  dueReview.error.value = null;
  dueReview.isInitialPending.value = false;
  dueReview.isFetching.value = false;
  dueReview.sessionRecoveryPending.value = false;
  dueReview.manualRetryPending.value = false;
  Object.assign(dueReview, overrides);
}

describe('HomePage', () => {
  afterEach(() => {
    setDueReview();
    dueReview.retry.mockClear();
    vi.restoreAllMocks();
  });

  it('announces loading accessibly', () => {
    dueReview.isInitialPending.value = true;
    const { wrapper } = mountPage();

    expect(wrapper.get('h1').text()).toBe('Today’s review');
    expect(wrapper.get('[role="status"]').text()).toContain('Loading your review count…');
    expect(wrapper.get('[role="status"]').attributes('aria-live')).toBe('polite');
  });

  it('announces session recovery loading accessibly', () => {
    dueReview.sessionRecoveryPending.value = true;
    const { wrapper } = mountPage();

    expect(wrapper.get('[role="status"]').text()).toContain('Refreshing your session…');
  });

  it('shows a caught-up zero count', () => {
    dueReview.stats.value = stats(0);
    const { wrapper } = mountPage();

    expect(wrapper.get('.due-review__count').text()).toBe('0');
    expect(wrapper.text()).toContain('You’re caught up for now.');
  });

  it.each([
    [1, '1 word is due for review.'],
    [3, '3 words are due for review.'],
  ])('uses the correct due-count copy for %i word(s)', (count, copy) => {
    dueReview.stats.value = stats(count);
    const { wrapper } = mountPage();

    expect(wrapper.get('.due-review__count').text()).toBe(String(count));
    expect(wrapper.text()).toContain(copy);
  });

  it('retains the count while it refreshes in the background', () => {
    dueReview.stats.value = stats(3);
    dueReview.isFetching.value = true;
    const { wrapper } = mountPage();

    expect(wrapper.get('.due-review__count').text()).toBe('3');
    expect(wrapper.get('[role="status"]').text()).toContain('Refreshing review count…');
  });

  it('offers Start Review on a positive count and navigates to Review', async () => {
    dueReview.stats.value = stats(3);
    const { wrapper, router } = mountPage();

    const startReview = wrapper.get('[data-testid="start-review"]');
    expect(startReview.text()).toBe('Start Review');

    await startReview.trigger('click');
    await flushPromises();

    expect(router.currentRoute.value.fullPath).toBe('/review');
  });

  it.each([
    [
      'zero count',
      () => {
        dueReview.stats.value = stats(0);
      },
    ],
    [
      'loading',
      () => {
        dueReview.isInitialPending.value = true;
      },
    ],
    [
      'cached error',
      () => {
        dueReview.stats.value = stats(3);
        dueReview.error.value = new MobileApiError('server');
      },
    ],
    [
      'blocking error',
      () => {
        dueReview.error.value = new MobileApiError('network');
      },
    ],
  ])('does not offer Start Review in the %s state', (_label, arrange) => {
    arrange();
    const { wrapper } = mountPage();

    expect(wrapper.find('[data-testid="start-review"]').exists()).toBe(false);
  });

  it('logs a console error when Start Review navigation fails', async () => {
    dueReview.stats.value = stats(3);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { wrapper, router } = mountPage({ blockReviewNavigation: true });

    await wrapper.get('[data-testid="start-review"]').trigger('click');
    await flushPromises();

    expect(consoleError).toHaveBeenCalledWith('Start Review navigation failed', expect.anything());
    expect(router.currentRoute.value.fullPath).toBe('/');
  });

  it('shows a blocking network error and retries', async () => {
    dueReview.error.value = new MobileApiError('network');
    const { wrapper } = mountPage();

    expect(wrapper.get('[role="alert"]').text()).toContain(NETWORK_MESSAGE);
    await wrapper.get('button').trigger('click');
    expect(dueReview.retry).toHaveBeenCalledOnce();
  });

  it.each([0, 3])('keeps the cached %i count with a stale-error warning', (count) => {
    dueReview.stats.value = stats(count);
    dueReview.error.value = new MobileApiError('server');
    const { wrapper } = mountPage();

    expect(wrapper.get('[role="alert"] .due-review__count').text()).toBe(String(count));
    expect(wrapper.get('[role="alert"]').text()).toContain(STALE_MESSAGE);
  });

  it('disables and relabels retry while a manual retry is pending', () => {
    dueReview.error.value = new MobileApiError('network');
    dueReview.manualRetryPending.value = true;
    const { wrapper } = mountPage();
    const retry = wrapper.get('button');

    expect(retry.attributes('aria-label')).toBe('Retrying review count');
    expect(retry.attributes('disabled')).toBeDefined();
  });

  it('does not offer retry for an invalid request', () => {
    dueReview.error.value = new MobileApiError('invalid_request');
    const { wrapper } = mountPage();

    expect(wrapper.get('[role="alert"]').text()).toContain('Please try again.');
    expect(wrapper.find('button').exists()).toBe(false);
  });

  it('does not render the scaffold, environment, or version copy', () => {
    dueReview.stats.value = stats(3);
    const { wrapper } = mountPage();
    const text = wrapper.text();

    expect(text).not.toContain('M1 Scaffold');
    expect(text).not.toContain('Development');
    expect(text).not.toContain('Production');
    expect(text).not.toContain('Version');
  });
});
