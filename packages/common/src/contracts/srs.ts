import { createContractReaders } from './parsers';

export interface SRSStats {
  total_items: number;
  due_today: number;
  mastery_breakdown: {
    new: number;
    learning: number;
    reviewing: number;
    mastered: number;
  };
  average_ease_factor: number;
  total_reviews: number;
  accuracy_rate: number;
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`invalid_srs_stats:${field}`);
  }
  return value as Record<string, unknown>;
}

function nonNegativeInteger(value: unknown, field: string): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new TypeError(`invalid_srs_stats:${field}`);
  }
  return value as number;
}

function finiteNonNegative(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`invalid_srs_stats:${field}`);
  }
  return value;
}

export function parseSrsStats(value: unknown): SRSStats {
  const root = record(value, 'root');
  const mastery = record(root.mastery_breakdown, 'mastery_breakdown');
  const accuracyRate = finiteNonNegative(root.accuracy_rate, 'accuracy_rate');

  if (accuracyRate > 100) {
    throw new TypeError('invalid_srs_stats:accuracy_rate');
  }

  return {
    total_items: nonNegativeInteger(root.total_items, 'total_items'),
    due_today: nonNegativeInteger(root.due_today, 'due_today'),
    mastery_breakdown: {
      new: nonNegativeInteger(mastery.new, 'mastery_breakdown.new'),
      learning: nonNegativeInteger(mastery.learning, 'mastery_breakdown.learning'),
      reviewing: nonNegativeInteger(mastery.reviewing, 'mastery_breakdown.reviewing'),
      mastered: nonNegativeInteger(mastery.mastered, 'mastery_breakdown.mastered'),
    },
    average_ease_factor: finiteNonNegative(root.average_ease_factor, 'average_ease_factor'),
    total_reviews: nonNegativeInteger(root.total_reviews, 'total_reviews'),
    accuracy_rate: accuracyRate,
  };
}

/**
 * Quality ratings for the online SRS review flow (custom 4-point scale).
 * Note: These values (1, 3, 4, 5) are mapped to SM-2 quality ratings (0-5) by the backend.
 */
export const SRS_QUALITY_RATINGS = {
  AGAIN: 1, // Forgot completely - backend maps to SM-2 rating 0-1
  HARD: 3, // Correct but with difficulty - backend maps to SM-2 rating 3
  GOOD: 4, // Correct with some hesitation - backend maps to SM-2 rating 4
  EASY: 5, // Perfect recall - backend maps to SM-2 rating 5
} as const;

export type SrsQualityRating = (typeof SRS_QUALITY_RATINGS)[keyof typeof SRS_QUALITY_RATINGS];

/** Usable due-card projection consumed by online review clients. */
export interface SrsReviewCard {
  id: string;
  japanese_word: string;
  english_translation: string;
  hiragana?: string;
}

const srsDueCardReaders = createContractReaders('invalid_srs_due_cards');

function requiredCardString(value: unknown, field: string): string {
  const trimmed = srsDueCardReaders.requireString(value, field).trim();
  if (trimmed === '') {
    throw new TypeError(`invalid_srs_due_cards_${field}`);
  }
  return trimmed;
}

function optionalCardString(value: unknown, field: string): string | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = srsDueCardReaders.requireString(value, field).trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * Parse the GET srs/due response into the usable review deck.
 *
 * Only the items array and each item's vocabulary object are consumed:
 * progress and total are ignored, explicit null vocabulary is skipped, and
 * malformed fields in one vocabulary row skip only that row when usable
 * siblings remain. Malformed item envelopes always throw; if no usable
 * vocabulary row remains, the first row error throws instead of masquerading
 * as an empty deck. There is no ownership check, deduplication, or cap — the
 * backend already scopes and limits the rows.
 */
export function parseSrsDueCards(value: unknown): SrsReviewCard[] {
  const root = srsDueCardReaders.requireRecord(value, 'root');
  if (!Array.isArray(root.items)) {
    throw new TypeError('invalid_srs_due_cards_items');
  }

  const cards: SrsReviewCard[] = [];
  let firstRowError: TypeError | null = null;
  for (const [index, item] of root.items.entries()) {
    const itemRecord = srsDueCardReaders.requireRecord(item, `items[${index}]`);
    const vocabulary = itemRecord.vocabulary;
    if (vocabulary === null) continue;

    const field = `items[${index}].vocabulary`;
    const record = srsDueCardReaders.requireRecord(vocabulary, field);
    try {
      // Live rows may carry the word in legacy `japanese`; canonical
      // `japanese_word` wins and a blank canonical falls back, matching web
      // normalizeVocabulary precedence. Both candidates are validated before
      // selection so a malformed non-string invalidates the row even when it would lose.
      const canonicalWord = optionalCardString(record.japanese_word, `${field}.japanese_word`);
      const legacyWord = optionalCardString(record.japanese, `${field}.japanese`);
      const japaneseWord = canonicalWord ?? legacyWord;
      if (japaneseWord === undefined) {
        throw new TypeError(`invalid_srs_due_cards_${field}.japanese_word`);
      }
      const card: SrsReviewCard = {
        id: requiredCardString(record.id, `${field}.id`),
        japanese_word: japaneseWord,
        english_translation: requiredCardString(
          record.english_translation,
          `${field}.english_translation`,
        ),
      };
      const hiragana = optionalCardString(record.hiragana, `${field}.hiragana`);
      if (hiragana !== undefined) {
        card.hiragana = hiragana;
      }
      cards.push(card);
    } catch (error) {
      if (!(error instanceof TypeError) || !error.message.startsWith('invalid_srs_due_cards')) {
        throw error;
      }
      firstRowError ??= error;
    }
  }
  if (cards.length === 0 && firstRowError !== null) {
    throw firstRowError;
  }
  return cards;
}
