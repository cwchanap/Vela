import type { SrsQualityRating } from '@vela/common';
import {
  computed,
  getCurrentInstance,
  onBeforeUnmount,
  ref,
  shallowRef,
  watch,
  type ComputedRef,
  type Ref,
} from 'vue';
import type { MobileAuthState } from '../../auth/mobile-auth-contract';
import {
  selectMobileFeatureSessionStatus,
  type MobileFeatureSessionStatus,
} from '../../auth/mobile-feature-session-status';
import type { MobileSrsService } from '../../services/mobile-srs';
import {
  beginReviewRating,
  confirmReviewRating,
  createReviewRun,
  revealReviewAnswer,
  stopReviewRun,
  type ReviewRun,
} from './model';

export type UseOnlineSrsReviewOptions = {
  authState: Readonly<MobileAuthState>;
  srsService: MobileSrsService;
};

export type OnlineSrsReviewDeckStatus = 'loading' | 'empty' | 'readError' | 'ready';

export type UseOnlineSrsReviewController = {
  sessionStatus: ComputedRef<MobileFeatureSessionStatus>;
  deckStatus: Readonly<Ref<OnlineSrsReviewDeckStatus>>;
  run: Readonly<Ref<ReviewRun | null>>;
  showFurigana: Ref<boolean>;
  reveal(): void;
  beginRating(quality: SrsQualityRating): void;
  retryRead(): void;
  reviewAgain(): void;
  dispose(): void;
};

/**
 * Thin page-owned controller for the online due-card SRS review flow.
 *
 * Owns the deck load lifecycle (loading/empty/read-error), the reactive
 * ReviewRun, one generation token plus AbortController for in-flight work,
 * and the feature-session watch (`flush: 'sync'`, as in Mystery Messenger).
 * A fresh GET runs on mount/first usable session and on explicit Retry /
 * Review again — never on session refresh. Retirement stays synchronous, but
 * the first GET is deferred one microtask so a mid-publish `usable` tuple
 * (the coordinator flips `operation` to 'idle' before the retryable error
 * fields land) is rechecked against the settled session before dispatch.
 * Mid-publish `unavailable` tuples get the same settled-state recheck and
 * are retired if unavailability is real. Same-user transient recovery retains
 * the run and any in-flight request
 * while new actions stay gated on `usable`; terminal identity transitions
 * and unmount retire the generation and abort observation (aborting is not
 * rollback — a pending write may still commit server-side).
 */
export function useOnlineSrsReview(
  options: UseOnlineSrsReviewOptions,
): UseOnlineSrsReviewController {
  const sessionStatus = computed(() => selectMobileFeatureSessionStatus(options.authState));

  // ReviewRun is an immutable value object, so a shallow ref preserves
  // reference identity for stale-transition checks.
  const run = shallowRef<ReviewRun | null>(null);
  const deckStatus = ref<OnlineSrsReviewDeckStatus>('loading');
  // Page-owned view preference kept outside ReviewRun so a fresh deck does
  // not reset it while the page stays mounted; remount starts at true.
  const showFurigana = ref(true);

  let disposed = false;
  let operationGeneration = 0;
  let requestController: AbortController | null = null;
  let activeUserId: string | null = null;

  function isCurrent(generation: number): boolean {
    return !disposed && generation === operationGeneration;
  }

  // The coordinator publishes auth state field-by-field (Object.assign inside
  // applyState, always in phase → operation → sessionUsable → errorCode →
  // retryAction → notice → user order), so this sync watcher can observe
  // transient tuples mid-publish that the selector reports as 'unavailable':
  //   - {authenticated, idle, clean} while operation flips to idle before
  //     sessionUsable flips (enterAuthenticated), and
  //   - {authenticated, idle, errorCode:set, retryAction:null} after
  //     enterSessionFailure assigns errorCode but before retryAction lands.
  // Current authenticated-phase errorCode producers pair retryAction non-null
  // in the same applyState, and real sign-out runs through non-idle
  // signingOut/cleaningUp operations or a non-authenticated phase — but those
  // are mobile-auth invariants this controller should not depend on. Treat
  // these tuples as possibly transient: retain the run synchronously, recheck
  // in a microtask, and retire if the settled selector still reports unavailable.
  function isTransientUsabilityBlip(): boolean {
    const state = options.authState;
    return (
      state.phase === 'authenticated' &&
      state.operation === 'idle' &&
      state.retryAction === null &&
      state.notice === null &&
      state.user !== null &&
      state.user.userId === activeUserId
    );
  }

  function isOwnedOperation(generation: number, userId: string): boolean {
    if (!isCurrent(generation)) return false;
    const status = sessionStatus.value;
    return status.kind !== 'unavailable' && status.userId === userId;
  }

  function retireActiveRequest(): void {
    operationGeneration += 1;
    requestController?.abort();
    requestController = null;
  }

  function retireActiveSession(): void {
    retireActiveRequest();
    run.value = null;
    deckStatus.value = 'loading';
    activeUserId = null;
  }

  function applyOwnedTransition(
    generation: number,
    userId: string,
    transition: (run: ReviewRun) => ReviewRun,
  ): void {
    if (!isOwnedOperation(generation, userId)) return;
    const current = run.value;
    if (current === null) return;
    run.value = transition(current);
  }

  function startLoad(userId: string): void {
    retireActiveRequest();
    const generation = operationGeneration;
    const controller = new AbortController();
    requestController = controller;
    deckStatus.value = 'loading';
    run.value = null;

    void (async () => {
      try {
        const cards = await options.srsService.getDueCards({ signal: controller.signal });
        if (!isOwnedOperation(generation, userId)) return;
        if (cards.length === 0) {
          deckStatus.value = 'empty';
        } else {
          run.value = createReviewRun(cards);
          deckStatus.value = 'ready';
        }
      } catch {
        if (!isOwnedOperation(generation, userId)) return;
        deckStatus.value = 'readError';
      } finally {
        if (requestController === controller) requestController = null;
      }
    })();
  }

  // The sync watcher fires mid-publish, so a `usable` status can be a
  // transient tuple rather than a settled session. Defer the first GET one
  // microtask — after applyState's field-by-field Object.assign completes —
  // and recheck readiness (still usable, same user) plus ownership (the deck
  // slot is still unclaimed and the composable is not disposed) before
  // dispatching. A skipped schedule is safe: the next settled `usable`
  // transition re-enters this path.
  function scheduleDeckLoad(userId: string): void {
    queueMicrotask(() => {
      if (disposed || activeUserId !== null) return;
      const status = sessionStatus.value;
      if (status.kind !== 'usable' || status.userId !== userId) return;
      activeUserId = userId;
      startLoad(userId);
    });
  }

  const stopSessionWatch = watch(
    sessionStatus,
    (status) => {
      if (status.kind === 'usable') {
        if (activeUserId !== status.userId) {
          retireActiveRequest();
          run.value = null;
          deckStatus.value = 'loading';
          activeUserId = null;
          scheduleDeckLoad(status.userId);
        }
        return;
      }
      if (status.kind === 'recovering' && status.userId === activeUserId) {
        // Same-user transient recovery: retain the run and any in-flight
        // request; new actions stay gated on `usable`.
        return;
      }
      if (status.kind === 'unavailable' && isTransientUsabilityBlip()) {
        const generation = operationGeneration;
        queueMicrotask(() => {
          if (!isCurrent(generation)) return;
          if (sessionStatus.value.kind !== 'unavailable') return;
          retireActiveSession();
        });
        return;
      }
      retireActiveSession();
    },
    { immediate: true, flush: 'sync' },
  );

  function reveal(): void {
    if (sessionStatus.value.kind !== 'usable') return;
    const current = run.value;
    if (current === null) return;
    run.value = revealReviewAnswer(current);
  }

  function beginRating(quality: SrsQualityRating): void {
    const status = sessionStatus.value;
    if (status.kind !== 'usable') return;
    const current = run.value;
    if (current === null) return;
    const next = beginReviewRating(current, quality);
    if (next === current || next.phase !== 'saving') return;
    // The saving transition is assigned synchronously before any await, so
    // duplicate taps see `saving` and cannot dispatch a second write.
    run.value = next;

    const generation = operationGeneration;
    const userId = status.userId;
    const controller = new AbortController();
    requestController?.abort();
    requestController = controller;

    void (async () => {
      try {
        await options.srsService.recordReview(
          { vocabularyId: next.pendingCard.id, quality: next.pendingQuality },
          { signal: controller.signal },
        );
        applyOwnedTransition(generation, userId, confirmReviewRating);
      } catch {
        // Every rejection stops the owned run: no retry, no error-class
        // branching, no optimistic rating.
        applyOwnedTransition(generation, userId, stopReviewRun);
      } finally {
        if (requestController === controller) requestController = null;
      }
    })();
  }

  function retryRead(): void {
    if (deckStatus.value !== 'readError') return;
    const status = sessionStatus.value;
    if (status.kind !== 'usable') return;
    startLoad(status.userId);
  }

  function reviewAgain(): void {
    const status = sessionStatus.value;
    if (status.kind !== 'usable') return;
    const current = run.value;
    if (current === null || (current.phase !== 'summary' && current.phase !== 'stopped')) {
      return;
    }
    startLoad(status.userId);
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    retireActiveRequest();
    stopSessionWatch();
    run.value = null;
    deckStatus.value = 'loading';
    activeUserId = null;
  }

  // Pages call this composable from setup, so unmount retires the run;
  // direct (non-component) callers dispose explicitly.
  if (getCurrentInstance()) {
    onBeforeUnmount(dispose);
  }

  return {
    sessionStatus,
    deckStatus,
    run,
    showFurigana,
    reveal,
    beginRating,
    retryRead,
    reviewAgain,
    dispose,
  };
}
