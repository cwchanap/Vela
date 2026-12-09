import { SRS_QUALITY_RATINGS, type SrsQualityRating, type SrsReviewCard } from '@vela/common';
import { describe, expect, it } from 'vitest';
import {
  beginReviewRating,
  confirmReviewRating,
  createReviewRun,
  revealReviewAnswer,
  selectReviewCard,
  selectReviewSummary,
  stopReviewRun,
  type ReviewRun,
} from './model';

const RATING = SRS_QUALITY_RATINGS;

function card(id: string): SrsReviewCard {
  return {
    id,
    japanese_word: `ことば-${id}`,
    english_translation: `meaning-${id}`,
    hiragana: `よみ-${id}`,
  };
}

function deck(size: number): SrsReviewCard[] {
  return Array.from({ length: size }, (_, index) => card(`vocab-${index + 1}`));
}

function asSaving(run: ReviewRun) {
  if (run.phase !== 'saving') {
    throw new Error(`expected saving phase, got ${run.phase}`);
  }
  return run;
}

function ratedRun(
  cards: readonly SrsReviewCard[],
  ratings: readonly SrsQualityRating[],
): ReviewRun {
  let run = createReviewRun(cards);
  for (const quality of ratings) {
    run = revealReviewAnswer(run);
    run = beginReviewRating(run, quality);
    run = confirmReviewRating(run);
  }
  return run;
}

describe('createReviewRun', () => {
  it('starts at the first unanswered question', () => {
    const cards = deck(3);
    const run = createReviewRun(cards);

    expect(run.phase).toBe('question');
    expect(run.index).toBe(0);
    expect(run.confirmed).toEqual([]);
    expect(run.cards).toBe(cards);
    expect(selectReviewCard(run)).toBe(cards[0]);
    expect(selectReviewSummary(run)).toBeNull();
  });
});

describe('revealReviewAnswer', () => {
  it('moves question to revealed without mutating the original', () => {
    const run = createReviewRun(deck(2));

    const revealed = revealReviewAnswer(run);

    expect(revealed).not.toBe(run);
    expect(revealed.phase).toBe('revealed');
    expect(run.phase).toBe('question');
    expect(selectReviewCard(revealed)).toBe(selectReviewCard(run));
  });

  it('is a no-op outside the question phase', () => {
    const revealed = revealReviewAnswer(createReviewRun(deck(1)));
    const saving = beginReviewRating(revealed, RATING.GOOD);
    const summary = confirmReviewRating(saving);
    const stopped = stopReviewRun(createReviewRun(deck(1)));

    expect(revealReviewAnswer(revealed)).toBe(revealed);
    expect(revealReviewAnswer(saving)).toBe(saving);
    expect(revealReviewAnswer(summary)).toBe(summary);
    expect(revealReviewAnswer(stopped)).toBe(stopped);
  });
});

describe('beginReviewRating', () => {
  it('is a no-op before the answer is revealed', () => {
    const run = createReviewRun(deck(2));

    expect(beginReviewRating(run, RATING.GOOD)).toBe(run);
    expect(run.phase).toBe('question');
  });

  it('captures the pending card and quality in the saving state', () => {
    const cards = deck(3);
    const revealed = revealReviewAnswer(createReviewRun(cards));

    const saving = asSaving(beginReviewRating(revealed, RATING.HARD));

    expect(saving.phase).toBe('saving');
    expect(saving.pendingCard).toBe(cards[0]);
    expect(saving.pendingQuality).toBe(RATING.HARD);
    expect(saving.index).toBe(0);
    expect(saving.confirmed).toEqual([]);
    // The revealed run is untouched.
    expect(revealed.phase).toBe('revealed');
  });

  it('is a no-op while a rating is already saving', () => {
    const revealed = revealReviewAnswer(createReviewRun(deck(2)));
    const saving = beginReviewRating(revealed, RATING.GOOD);

    expect(beginReviewRating(saving, RATING.EASY)).toBe(saving);
  });

  it('is a no-op in terminal phases', () => {
    const summary = ratedRun(deck(1), [RATING.GOOD]);
    const stopped = stopReviewRun(createReviewRun(deck(1)));

    expect(beginReviewRating(summary, RATING.GOOD)).toBe(summary);
    expect(beginReviewRating(stopped, RATING.GOOD)).toBe(stopped);
  });
});

describe('confirmReviewRating', () => {
  it('advances to the next unanswered question and records the rating', () => {
    const cards = deck(3);
    let run = createReviewRun(cards);
    run = revealReviewAnswer(run);
    run = beginReviewRating(run, RATING.GOOD);

    const next = confirmReviewRating(run);

    expect(next.phase).toBe('question');
    expect(next.index).toBe(1);
    expect(next.confirmed).toEqual([RATING.GOOD]);
    expect(selectReviewCard(next)).toBe(cards[1]);
    // The saving run keeps its pending capture untouched.
    expect(asSaving(run).pendingQuality).toBe(RATING.GOOD);
  });

  it('ends in summary after the last card is confirmed', () => {
    let run = createReviewRun(deck(1));
    run = revealReviewAnswer(run);
    run = beginReviewRating(run, RATING.EASY);

    const done = confirmReviewRating(run);

    expect(done.phase).toBe('summary');
    expect(done.index).toBe(1);
    expect(done.confirmed).toEqual([RATING.EASY]);
    expect(selectReviewCard(done)).toBeNull();
  });

  it('is a no-op outside the saving phase', () => {
    const question = createReviewRun(deck(2));
    const revealed = revealReviewAnswer(question);
    const summary = ratedRun(deck(1), [RATING.GOOD]);
    const stopped = stopReviewRun(createReviewRun(deck(1)));

    expect(confirmReviewRating(question)).toBe(question);
    expect(confirmReviewRating(revealed)).toBe(revealed);
    expect(confirmReviewRating(summary)).toBe(summary);
    expect(confirmReviewRating(stopped)).toBe(stopped);
  });
});

describe('stopReviewRun', () => {
  it('stops an in-progress run and keeps only confirmed ratings', () => {
    const cards = deck(3);
    let run = createReviewRun(cards);
    run = revealReviewAnswer(run);
    run = beginReviewRating(run, RATING.GOOD);
    run = confirmReviewRating(run);
    // Second card revealed and rated; the write is still in flight.
    run = revealReviewAnswer(run);
    run = beginReviewRating(run, RATING.AGAIN);

    const stopped = stopReviewRun(run);

    expect(stopped.phase).toBe('stopped');
    expect(stopped.index).toBe(1);
    expect(stopped.confirmed).toEqual([RATING.GOOD]);
    expect(selectReviewCard(stopped)).toBeNull();
    expect(selectReviewSummary(stopped)).toBeNull();
  });

  it('stops from question and revealed phases', () => {
    const question = createReviewRun(deck(2));
    const revealed = revealReviewAnswer(question);

    expect(stopReviewRun(question).phase).toBe('stopped');
    expect(stopReviewRun(revealed).phase).toBe('stopped');
    expect(stopReviewRun(question).confirmed).toEqual([]);
  });

  it('is a no-op on summary and already stopped', () => {
    const summary = ratedRun(deck(1), [RATING.GOOD]);
    const stopped = stopReviewRun(createReviewRun(deck(1)));

    expect(stopReviewRun(summary)).toBe(summary);
    expect(stopReviewRun(stopped)).toBe(stopped);
  });
});

describe('selectReviewSummary', () => {
  it('reports the confirmed total and four rating counts', () => {
    const run = ratedRun(deck(4), [RATING.GOOD, RATING.EASY, RATING.AGAIN, RATING.HARD]);

    expect(run.phase).toBe('summary');
    expect(selectReviewSummary(run)).toEqual({
      confirmed: 4,
      again: 1,
      hard: 1,
      good: 1,
      easy: 1,
    });
  });
});

describe('full runs', () => {
  it.each([
    [1, { again: 1, hard: 0, good: 0, easy: 0 }],
    [3, { again: 1, hard: 1, good: 1, easy: 0 }],
    [10, { again: 3, hard: 3, good: 2, easy: 2 }],
  ] as const)('completes a %i-card deck with matching progress and counts', (size, expected) => {
    const cards = deck(size);
    const ratings = [RATING.AGAIN, RATING.HARD, RATING.GOOD, RATING.EASY];
    let run = createReviewRun(cards);

    for (let index = 0; index < size; index += 1) {
      expect(run.phase).toBe('question');
      expect(run.index).toBe(index);
      expect(run.confirmed).toHaveLength(index);
      expect(selectReviewCard(run)).toBe(cards[index]);

      run = revealReviewAnswer(run);
      expect(run.phase).toBe('revealed');
      const quality = ratings[index % ratings.length];
      if (quality === undefined) throw new Error('rating cycle out of bounds');
      run = beginReviewRating(run, quality);
      expect(run.phase).toBe('saving');
      run = confirmReviewRating(run);
    }

    expect(run.phase).toBe('summary');
    expect(run.confirmed).toHaveLength(size);
    expect(selectReviewSummary(run)).toEqual({ confirmed: size, ...expected });
  });
});
