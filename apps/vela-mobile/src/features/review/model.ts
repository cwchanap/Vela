import { SRS_QUALITY_RATINGS, type SrsQualityRating, type SrsReviewCard } from '@vela/common';

/**
 * Pure immutable state for one online SRS review run.
 *
 * Phases: `question` (answer hidden) → `revealed` → `saving` (write in
 * flight) → next `question` or `summary`. `stopped` is the terminal failure
 * phase: it keeps the confirmed ratings and drops the pending write, which
 * may or may not have committed server-side — aborting observation is not
 * rollback.
 *
 * No Vue, IO, persistence, SM-2, or shared review engine lives here; every
 * transition returns a new run or the same reference on a no-op.
 */
export type ReviewRun = {
  readonly cards: readonly SrsReviewCard[];
  readonly index: number;
  readonly confirmed: readonly SrsQualityRating[];
} & (
  | { readonly phase: 'question' | 'revealed' | 'summary' | 'stopped' }
  | {
      readonly phase: 'saving';
      readonly pendingCard: SrsReviewCard;
      readonly pendingQuality: SrsQualityRating;
    }
);

export type ReviewSummary = {
  readonly confirmed: number;
  readonly again: number;
  readonly hard: number;
  readonly good: number;
  readonly easy: number;
};

export function createReviewRun(cards: readonly SrsReviewCard[]): ReviewRun {
  return { phase: 'question', cards, index: 0, confirmed: [] };
}

export function revealReviewAnswer(run: ReviewRun): ReviewRun {
  if (run.phase !== 'question') return run;
  return { ...run, phase: 'revealed' };
}

export function beginReviewRating(run: ReviewRun, quality: SrsQualityRating): ReviewRun {
  if (run.phase !== 'revealed') return run;
  const pendingCard = run.cards[run.index];
  if (pendingCard === undefined) return run;
  return {
    ...run,
    phase: 'saving',
    pendingCard,
    pendingQuality: quality,
  };
}

export function confirmReviewRating(run: ReviewRun): ReviewRun {
  if (run.phase !== 'saving') return run;
  const confirmed = [...run.confirmed, run.pendingQuality];
  const index = run.index + 1;
  return {
    phase: index >= run.cards.length ? 'summary' : 'question',
    cards: run.cards,
    index,
    confirmed,
  };
}

export function stopReviewRun(run: ReviewRun): ReviewRun {
  if (run.phase === 'summary' || run.phase === 'stopped') return run;
  return { phase: 'stopped', cards: run.cards, index: run.index, confirmed: run.confirmed };
}

export function selectReviewCard(run: ReviewRun): SrsReviewCard | null {
  if (run.phase === 'summary' || run.phase === 'stopped') return null;
  return run.cards[run.index] ?? null;
}

export function selectReviewSummary(run: ReviewRun): ReviewSummary | null {
  if (run.phase !== 'summary') return null;

  const summary = { confirmed: run.confirmed.length, again: 0, hard: 0, good: 0, easy: 0 };
  for (const rating of run.confirmed) {
    switch (rating) {
      case SRS_QUALITY_RATINGS.AGAIN:
        summary.again += 1;
        break;
      case SRS_QUALITY_RATINGS.HARD:
        summary.hard += 1;
        break;
      case SRS_QUALITY_RATINGS.GOOD:
        summary.good += 1;
        break;
      case SRS_QUALITY_RATINGS.EASY:
        summary.easy += 1;
        break;
    }
  }
  return summary;
}
