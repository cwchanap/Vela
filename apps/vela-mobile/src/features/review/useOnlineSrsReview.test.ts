import { flushPromises } from '@vue/test-utils';
import { reactive } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import { SRS_QUALITY_RATINGS, type SrsReviewCard } from '@vela/common';
import type { MobileAuthState } from '../../auth/mobile-auth-contract';
import { MobileApiError } from '../../services/mobile-api-client';
import type { MobileSrsService } from '../../services/mobile-srs';
import { selectReviewCard, type ReviewRun } from './model';
import { useOnlineSrsReview } from './useOnlineSrsReview';

const RATING = SRS_QUALITY_RATINGS;

function card(id: string): SrsReviewCard {
  return {
    id,
    japanese_word: `ことば-${id}`,
    english_translation: `meaning-${id}`,
    hiragana: `よみ-${id}`,
  };
}

function deck(size: number, prefix = 'vocab'): SrsReviewCard[] {
  return Array.from({ length: size }, (_, index) => card(`${prefix}-${index + 1}`));
}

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

function recoveringAuthState(userId = 'user-1'): MobileAuthState {
  return { ...usableAuthState(userId), operation: 'refreshing', sessionUsable: false };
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

function createService() {
  return {
    getStats: vi.fn<MobileSrsService['getStats']>(),
    getDueCards: vi.fn<MobileSrsService['getDueCards']>(),
    recordReview: vi.fn<MobileSrsService['recordReview']>(),
  };
}

function setup(
  options: {
    state?: MobileAuthState;
    deck?: SrsReviewCard[];
    getDueCards?: MobileSrsService['getDueCards'];
  } = {},
) {
  const auth = reactive(options.state ?? usableAuthState());
  const srs = createService();
  srs.getDueCards.mockImplementation(options.getDueCards ?? (async () => options.deck ?? deck(3)));
  srs.recordReview.mockResolvedValue(undefined);
  const controller = useOnlineSrsReview({ authState: auth, srsService: srs });
  return { auth, srs, controller };
}

function requireRun(controller: ReturnType<typeof useOnlineSrsReview>): ReviewRun {
  const run = controller.run.value;
  if (run === null) throw new Error('expected an active review run');
  return run;
}

async function loadDeck(
  options: Parameters<typeof setup>[0] = {},
): Promise<ReturnType<typeof setup>> {
  const harness = setup(options);
  await flushPromises();
  return harness;
}

describe('useOnlineSrsReview', () => {
  it('loads a fresh due deck when the session is usable', async () => {
    const cards = deck(3);
    const { srs, controller } = setup({ deck: cards });

    expect(controller.deckStatus.value).toBe('loading');

    await flushPromises();

    expect(srs.getDueCards).toHaveBeenCalledTimes(1);
    expect(srs.getDueCards).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(controller.deckStatus.value).toBe('ready');
    expect(requireRun(controller).phase).toBe('question');
    expect(selectReviewCard(requireRun(controller))).toBe(cards[0]);
  });

  it('waits for a usable session before the first load', async () => {
    const { auth, srs, controller } = setup({ state: recoveringAuthState() });
    await flushPromises();

    expect(srs.getDueCards).not.toHaveBeenCalled();
    expect(controller.deckStatus.value).toBe('loading');

    Object.assign(auth, { operation: 'idle', sessionUsable: true });
    await flushPromises();

    expect(srs.getDueCards).toHaveBeenCalledTimes(1);
    expect(controller.deckStatus.value).toBe('ready');
  });

  it('shows the empty state for an empty deck', async () => {
    const { controller } = await loadDeck({ deck: [] });

    expect(controller.deckStatus.value).toBe('empty');
    expect(controller.run.value).toBeNull();
  });

  it('surfaces a read error and retries with a fresh GET', async () => {
    const cards = deck(2);
    const getDueCards = vi
      .fn<MobileSrsService['getDueCards']>()
      .mockRejectedValueOnce(new MobileApiError('network'))
      .mockResolvedValue(cards);
    const { srs, controller } = setup({ getDueCards });
    await flushPromises();

    expect(controller.deckStatus.value).toBe('readError');
    expect(controller.run.value).toBeNull();

    controller.retryRead();

    expect(srs.getDueCards).toHaveBeenCalledTimes(2);
    await flushPromises();
    expect(controller.deckStatus.value).toBe('ready');
    expect(selectReviewCard(requireRun(controller))).toBe(cards[0]);
  });

  it('does not reload when a same-user session recovers', async () => {
    const { auth, srs, controller } = await loadDeck({ deck: deck(2) });
    const runBefore = controller.run.value;

    Object.assign(auth, { operation: 'refreshing', sessionUsable: false });
    expect(controller.sessionStatus.value.kind).toBe('recovering');
    expect(controller.run.value).toBe(runBefore);

    Object.assign(auth, { operation: 'idle', sessionUsable: true });
    await flushPromises();

    expect(srs.getDueCards).toHaveBeenCalledTimes(1);
    expect(controller.run.value).toBe(runBefore);
  });

  it('disables new actions while the same-user session recovers', async () => {
    const { auth, srs, controller } = await loadDeck({ deck: deck(2) });
    const runBefore = controller.run.value;

    Object.assign(auth, { operation: 'refreshing', sessionUsable: false });

    controller.reveal();
    controller.beginRating(RATING.GOOD);
    controller.retryRead();
    controller.reviewAgain();

    expect(controller.run.value).toBe(runBefore);
    expect(srs.recordReview).not.toHaveBeenCalled();
    expect(srs.getDueCards).toHaveBeenCalledTimes(1);

    Object.assign(auth, { operation: 'idle', sessionUsable: true });
    controller.reveal();
    expect(requireRun(controller).phase).toBe('revealed');
  });

  it('keeps an in-flight deck load through same-user recovery', async () => {
    const load = deferred<SrsReviewCard[]>();
    const { auth, srs, controller } = setup({ getDueCards: () => load.promise });
    await flushPromises();
    expect(srs.getDueCards).toHaveBeenCalledTimes(1);

    Object.assign(auth, { operation: 'refreshing', sessionUsable: false });
    load.resolve(deck(2));
    await flushPromises();

    expect(controller.deckStatus.value).toBe('ready');
    expect(requireRun(controller).phase).toBe('question');

    Object.assign(auth, { operation: 'idle', sessionUsable: true });
    await flushPromises();
    expect(srs.getDueCards).toHaveBeenCalledTimes(1);
  });

  it('applies an in-flight write that resolves during same-user recovery', async () => {
    const write = deferred<void>();
    const { auth, srs, controller } = await loadDeck({ deck: deck(2) });
    srs.recordReview.mockImplementation(() => write.promise);

    controller.reveal();
    controller.beginRating(RATING.GOOD);
    expect(srs.recordReview).toHaveBeenCalledTimes(1);
    expect(srs.recordReview).toHaveBeenCalledWith(
      { vocabularyId: 'vocab-1', quality: RATING.GOOD },
      { signal: expect.any(AbortSignal) },
    );

    Object.assign(auth, { operation: 'refreshing', sessionUsable: false });
    write.resolve();
    await flushPromises();

    const run = requireRun(controller);
    expect(run.phase).toBe('question');
    expect(run.index).toBe(1);
    expect(run.confirmed).toEqual([RATING.GOOD]);
  });

  it.each([true, false])(
    'preserves the run and in-flight write through a coordinator-ordered retryable refresh failure (sessionUsable: %s)',
    async (sessionUsable) => {
      const write = deferred<void>();
      const { auth, srs, controller } = await loadDeck({ deck: deck(2) });
      srs.recordReview.mockImplementation(() => write.promise);

      controller.reveal();
      controller.beginRating(RATING.GOOD);
      expect(requireRun(controller).phase).toBe('saving');
      const runBefore = controller.run.value;

      // Publish exactly as mobile-auth.ts does: enterRetryOperation('refresh')
      // then enterSessionFailure(...) — applyState assigns fields in
      // phase → operation → sessionUsable → errorCode → retryAction → notice
      // → user order, so the sync watcher observes each intermediate tuple,
      // including {authenticated, idle, errorCode:set, retryAction:null}.
      const user = { userId: 'user-1', email: null };
      Object.assign(auth, {
        phase: 'authenticated',
        operation: 'refreshing',
        sessionUsable,
        errorCode: null,
        retryAction: null,
        notice: null,
        user,
      });
      expect(controller.sessionStatus.value.kind).toBe('recovering');

      Object.assign(auth, {
        phase: 'authenticated',
        operation: 'idle',
        sessionUsable,
        errorCode: 'session_refresh_failed',
        retryAction: 'refresh',
        notice: null,
        user,
      });

      expect(controller.sessionStatus.value.kind).toBe('recovering');
      expect(controller.run.value).toBe(runBefore);
      expect(requireRun(controller).phase).toBe('saving');
      expect(srs.recordReview).toHaveBeenCalledTimes(1);
      expect(srs.recordReview.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);

      // The in-flight write still confirms while recovery is pending.
      write.resolve();
      await flushPromises();

      const run = requireRun(controller);
      expect(run.phase).toBe('question');
      expect(run.index).toBe(1);
      expect(run.confirmed).toEqual([RATING.GOOD]);

      // Recovery publishes enterAuthenticated field order; same user → the
      // retained run is kept and no fresh GET is issued.
      Object.assign(auth, {
        phase: 'authenticated',
        operation: 'idle',
        sessionUsable: true,
        errorCode: null,
        retryAction: null,
        notice: null,
        user,
      });
      await flushPromises();

      expect(srs.getDueCards).toHaveBeenCalledTimes(1);
      expect(requireRun(controller).index).toBe(1);
    },
  );

  it('defers the first due-card GET past the mid-publish usable blip of a retryable refresh failure', async () => {
    const user = { userId: 'user-1', email: null };
    // Review mounts while a refresh is in flight and the old token is still
    // usable: the coordinator reports `recovering`, so no GET has run yet.
    let sessionRecovered = false;
    const getDueCards = vi
      .fn<MobileSrsService['getDueCards']>()
      .mockImplementation(() =>
        sessionRecovered ? Promise.resolve(deck(2)) : Promise.reject(new MobileApiError('network')),
      );
    const { auth, srs, controller } = setup({
      state: {
        phase: 'authenticated',
        operation: 'refreshing',
        sessionUsable: true,
        errorCode: null,
        retryAction: null,
        notice: null,
        user,
      },
      getDueCards,
    });
    await flushPromises();

    expect(srs.getDueCards).not.toHaveBeenCalled();
    expect(controller.deckStatus.value).toBe('loading');

    // enterSessionFailure publishes operation:'idle' before errorCode and
    // retryAction land, so the sync watcher briefly observes a clean usable
    // tuple. The first GET must wait for the settled state instead of
    // dispatching against the still-recovering session.
    Object.assign(auth, {
      phase: 'authenticated',
      operation: 'idle',
      sessionUsable: true,
      errorCode: 'session_refresh_failed',
      retryAction: 'refresh',
      notice: null,
      user,
    });
    await flushPromises();

    expect(srs.getDueCards).not.toHaveBeenCalled();
    expect(controller.deckStatus.value).toBe('loading');

    // Once recovery settles usable for the same user, exactly one GET runs.
    sessionRecovered = true;
    Object.assign(auth, {
      phase: 'authenticated',
      operation: 'idle',
      sessionUsable: true,
      errorCode: null,
      retryAction: null,
      notice: null,
      user,
    });
    await flushPromises();

    expect(srs.getDueCards).toHaveBeenCalledTimes(1);
    expect(controller.deckStatus.value).toBe('ready');
    expect(requireRun(controller).phase).toBe('question');
  });

  it('retires the run after a same-user authenticated state settles unavailable', async () => {
    const write = deferred<void>();
    const { auth, srs, controller } = await loadDeck({ deck: deck(2) });
    srs.recordReview.mockImplementation(() => write.promise);

    controller.reveal();
    controller.beginRating(RATING.GOOD);
    expect(requireRun(controller).phase).toBe('saving');
    const signal = srs.recordReview.mock.calls[0]?.[1]?.signal;

    Object.assign(auth, {
      phase: 'authenticated',
      operation: 'idle',
      sessionUsable: false,
      errorCode: null,
      retryAction: null,
      notice: null,
      user: { userId: 'user-1', email: null },
    });

    // The sync watcher may be observing a mid-publish blip, so retirement is
    // rechecked and applied after the state settles.
    expect(controller.run.value).not.toBeNull();
    await flushPromises();

    expect(controller.sessionStatus.value.kind).toBe('unavailable');
    expect(controller.run.value).toBeNull();
    expect(controller.deckStatus.value).toBe('loading');
    expect(signal?.aborted).toBe(true);

    write.resolve();
    await flushPromises();
    expect(controller.run.value).toBeNull();
  });

  it('retires the run promptly on terminal sign-out after a retryable failure state', async () => {
    const write = deferred<void>();
    const { auth, srs, controller } = await loadDeck({ deck: deck(2) });
    srs.recordReview.mockImplementation(() => write.promise);

    controller.reveal();
    controller.beginRating(RATING.GOOD);
    expect(requireRun(controller).phase).toBe('saving');

    const user = { userId: 'user-1', email: null };
    // Settled retryable-failure state, published in coordinator field order.
    Object.assign(auth, {
      phase: 'authenticated',
      operation: 'idle',
      sessionUsable: false,
      errorCode: 'session_refresh_failed',
      retryAction: 'refresh',
      notice: null,
      user,
    });
    expect(controller.sessionStatus.value.kind).toBe('recovering');
    expect(requireRun(controller).phase).toBe('saving');

    // enterSignedOut assigns phase first — retirement must not wait for the
    // remaining fields or be held by the transient-blip guard.
    Object.assign(auth, {
      phase: 'signedOut',
      operation: 'idle',
      sessionUsable: false,
      errorCode: null,
      retryAction: null,
      notice: null,
      user: null,
    });

    expect(controller.sessionStatus.value.kind).toBe('unavailable');
    expect(controller.run.value).toBeNull();
    expect(controller.deckStatus.value).toBe('loading');
    expect(srs.recordReview.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);

    write.resolve();
    await flushPromises();

    expect(controller.run.value).toBeNull();
    expect(controller.deckStatus.value).toBe('loading');
  });

  it('ignores ratings before the answer is revealed', async () => {
    const { srs, controller } = await loadDeck({ deck: deck(2) });

    controller.beginRating(RATING.GOOD);

    expect(srs.recordReview).not.toHaveBeenCalled();
    expect(requireRun(controller).phase).toBe('question');
  });

  it('dispatches exactly one write for rapid rating taps and advances once', async () => {
    const write = deferred<void>();
    const { srs, controller } = await loadDeck({ deck: deck(3) });
    srs.recordReview.mockImplementation(() => write.promise);

    controller.reveal();
    controller.beginRating(RATING.GOOD);
    controller.beginRating(RATING.EASY);
    controller.beginRating(RATING.AGAIN);

    expect(srs.recordReview).toHaveBeenCalledTimes(1);
    expect(srs.recordReview).toHaveBeenCalledWith(
      { vocabularyId: 'vocab-1', quality: RATING.GOOD },
      { signal: expect.any(AbortSignal) },
    );
    expect(requireRun(controller).phase).toBe('saving');

    write.resolve();
    await flushPromises();

    const run = requireRun(controller);
    expect(run.phase).toBe('question');
    expect(run.index).toBe(1);
    expect(run.confirmed).toEqual([RATING.GOOD]);
  });

  it.each([
    ['network', new MobileApiError('network')],
    ['server', new MobileApiError('server', { status: 500 })],
    ['client', new MobileApiError('client', { status: 400 })],
    ['unauthorized', new MobileApiError('unauthorized')],
    ['invalid_response', new MobileApiError('invalid_response')],
    ['session_recovery_pending', new MobileApiError('session_recovery_pending')],
    ['generic', new Error('boom')],
  ] as const)('stops the run on %s write rejection without replay', async (_label, failure) => {
    const { srs, controller } = await loadDeck({ deck: deck(2) });
    srs.recordReview.mockRejectedValue(failure);

    controller.reveal();
    controller.beginRating(RATING.GOOD);
    await flushPromises();

    const run = requireRun(controller);
    expect(run.phase).toBe('stopped');
    expect(run.confirmed).toEqual([]);
    expect(srs.recordReview).toHaveBeenCalledTimes(1);

    // No automatic replay and no retry-rating: the run stays stopped.
    controller.beginRating(RATING.EASY);
    await flushPromises();
    expect(srs.recordReview).toHaveBeenCalledTimes(1);
    expect(requireRun(controller).phase).toBe('stopped');

    // An explicit fresh GET is still safe after the stopped state.
    controller.reviewAgain();
    await flushPromises();
    expect(srs.getDueCards).toHaveBeenCalledTimes(2);
    expect(requireRun(controller).phase).toBe('question');
    expect(requireRun(controller).index).toBe(0);
  });

  it('keeps confirmed ratings when a later write fails', async () => {
    const { srs, controller } = await loadDeck({ deck: deck(2) });
    srs.recordReview
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new MobileApiError('network'));

    controller.reveal();
    controller.beginRating(RATING.GOOD);
    await flushPromises();
    expect(requireRun(controller).index).toBe(1);

    controller.reveal();
    controller.beginRating(RATING.EASY);
    await flushPromises();

    const run = requireRun(controller);
    expect(run.phase).toBe('stopped');
    expect(run.confirmed).toEqual([RATING.GOOD]);
  });

  it('clears the deck and aborts the in-flight load on sign-out', async () => {
    const load = deferred<SrsReviewCard[]>();
    const { auth, srs, controller } = setup({ getDueCards: () => load.promise });
    await flushPromises();
    const signal = srs.getDueCards.mock.calls[0]?.[0]?.signal;

    Object.assign(auth, signedOutAuthState());

    expect(controller.deckStatus.value).toBe('loading');
    expect(controller.run.value).toBeNull();
    expect(signal?.aborted).toBe(true);

    load.resolve(deck(2));
    await flushPromises();

    expect(controller.deckStatus.value).toBe('loading');
    expect(controller.run.value).toBeNull();
  });

  it('drops a write result that resolves after sign-out', async () => {
    const write = deferred<void>();
    const { auth, srs, controller } = await loadDeck({ deck: deck(2) });
    srs.recordReview.mockImplementation(() => write.promise);

    controller.reveal();
    controller.beginRating(RATING.GOOD);
    expect(requireRun(controller).phase).toBe('saving');

    Object.assign(auth, signedOutAuthState());
    expect(controller.run.value).toBeNull();
    expect(srs.recordReview.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);

    write.resolve();
    await flushPromises();

    expect(controller.run.value).toBeNull();
    expect(controller.deckStatus.value).toBe('loading');
  });

  it('loads a fresh deck when the same subject signs back in', async () => {
    const { auth, srs, controller } = await loadDeck({ deck: deck(2) });
    const firstRun = controller.run.value;
    controller.showFurigana.value = false;

    Object.assign(auth, signedOutAuthState());
    expect(controller.run.value).toBeNull();

    Object.assign(auth, usableAuthState('user-1'));
    await flushPromises();

    expect(srs.getDueCards).toHaveBeenCalledTimes(2);
    expect(controller.run.value).not.toBe(firstRun);
    expect(requireRun(controller).phase).toBe('question');
    expect(controller.showFurigana.value).toBe(false);
  });

  it('switches to a fresh deck when the authenticated user changes', async () => {
    const deckA = deck(1, 'a-vocab');
    const deckB = deck(1, 'b-vocab');
    const loadA = deferred<SrsReviewCard[]>();
    const loadB = deferred<SrsReviewCard[]>();
    const getDueCards = vi
      .fn<MobileSrsService['getDueCards']>()
      .mockImplementationOnce(() => loadA.promise)
      .mockImplementationOnce(() => loadB.promise);
    const { auth, srs, controller } = setup({ getDueCards });
    // Let user-A's deferred first GET dispatch so it stays in flight (loadA)
    // when the session switches to user-B.
    await flushPromises();
    expect(srs.getDueCards).toHaveBeenCalledTimes(1);

    // User-A load is still in flight when the session switches to user-B.
    Object.assign(auth, usableAuthState('user-2'));
    await flushPromises();
    expect(srs.getDueCards).toHaveBeenCalledTimes(2);
    expect(controller.run.value).toBeNull();

    loadB.resolve(deckB);
    await flushPromises();
    expect(selectReviewCard(requireRun(controller))?.id).toBe('b-vocab-1');

    // The retired user-A load resolving late cannot clobber user-B state.
    loadA.resolve(deckA);
    await flushPromises();
    expect(selectReviewCard(requireRun(controller))?.id).toBe('b-vocab-1');
  });

  it('drops an in-flight write when the authenticated user changes', async () => {
    const write = deferred<void>();
    const deckB = deck(2, 'b-vocab');
    const { auth, srs, controller } = await loadDeck({ deck: deck(2) });
    srs.recordReview.mockImplementation(() => write.promise);

    controller.reveal();
    controller.beginRating(RATING.GOOD);
    expect(requireRun(controller).phase).toBe('saving');

    srs.getDueCards.mockResolvedValue(deckB);
    Object.assign(auth, usableAuthState('user-2'));
    await flushPromises();

    expect(selectReviewCard(requireRun(controller))?.id).toBe('b-vocab-1');

    write.resolve();
    await flushPromises();

    const run = requireRun(controller);
    expect(run.phase).toBe('question');
    expect(run.index).toBe(0);
    expect(run.confirmed).toEqual([]);
  });

  it('retires generation and aborts on dispose so late results cannot apply', async () => {
    const load = deferred<SrsReviewCard[]>();
    const { srs, controller } = setup({ getDueCards: () => load.promise });
    await flushPromises();
    const signal = srs.getDueCards.mock.calls[0]?.[0]?.signal;

    controller.dispose();

    expect(signal?.aborted).toBe(true);
    load.resolve(deck(2));
    await flushPromises();

    expect(controller.deckStatus.value).toBe('loading');
    expect(controller.run.value).toBeNull();
  });

  it('discards an in-flight write on dispose', async () => {
    const write = deferred<void>();
    const { srs, controller } = await loadDeck({ deck: deck(2) });
    srs.recordReview.mockImplementation(() => write.promise);

    controller.reveal();
    controller.beginRating(RATING.GOOD);
    controller.dispose();

    expect(controller.run.value).toBeNull();
    write.resolve();
    await flushPromises();

    expect(controller.run.value).toBeNull();
    expect(controller.deckStatus.value).toBe('loading');
  });

  it('starts a fresh run with default furigana on remount', async () => {
    const first = await loadDeck({ deck: deck(1) });
    first.controller.showFurigana.value = false;
    first.controller.dispose();

    const second = await loadDeck({ state: first.auth, deck: deck(1) });

    expect(second.srs.getDueCards).toHaveBeenCalledTimes(1);
    expect(second.controller.showFurigana.value).toBe(true);
    expect(requireRun(second.controller).phase).toBe('question');
  });

  it('preserves showFurigana across read retry and review again', async () => {
    const getDueCards = vi
      .fn<MobileSrsService['getDueCards']>()
      .mockRejectedValueOnce(new MobileApiError('network'))
      .mockResolvedValue(deck(1));
    const { controller } = setup({ getDueCards });
    await flushPromises();
    expect(controller.deckStatus.value).toBe('readError');

    controller.showFurigana.value = false;
    controller.retryRead();
    await flushPromises();
    expect(controller.deckStatus.value).toBe('ready');

    controller.reveal();
    controller.beginRating(RATING.GOOD);
    await flushPromises();
    expect(requireRun(controller).phase).toBe('summary');

    controller.reviewAgain();
    await flushPromises();

    expect(controller.deckStatus.value).toBe('ready');
    expect(requireRun(controller).phase).toBe('question');
    expect(controller.showFurigana.value).toBe(false);
  });

  it('ignores retryRead unless the deck read failed', async () => {
    const { srs, controller } = await loadDeck({ deck: deck(2) });

    controller.retryRead();

    expect(srs.getDueCards).toHaveBeenCalledTimes(1);
  });

  it('ignores reviewAgain while a run is in progress', async () => {
    const { srs, controller } = await loadDeck({ deck: deck(2) });

    controller.reviewAgain();

    expect(srs.getDueCards).toHaveBeenCalledTimes(1);
    expect(requireRun(controller).phase).toBe('question');
  });

  it('completes a full deck through reveal, rate and confirm', async () => {
    const { srs, controller } = await loadDeck({ deck: deck(2) });

    controller.reveal();
    expect(requireRun(controller).phase).toBe('revealed');
    controller.beginRating(RATING.GOOD);
    await flushPromises();
    expect(requireRun(controller).phase).toBe('question');
    expect(requireRun(controller).index).toBe(1);

    controller.reveal();
    controller.beginRating(RATING.EASY);
    await flushPromises();
    expect(requireRun(controller).phase).toBe('summary');
    expect(srs.recordReview).toHaveBeenCalledTimes(2);
    expect(srs.recordReview).toHaveBeenNthCalledWith(
      2,
      { vocabularyId: 'vocab-2', quality: RATING.EASY },
      { signal: expect.any(AbortSignal) },
    );
  });
});
