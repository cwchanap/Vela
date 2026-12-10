import { describe, expect, it } from 'vitest';
import { parseSrsDueCards, parseSrsStats, SRS_QUALITY_RATINGS, type SRSStats } from './srs';

const validStats: SRSStats = {
  total_items: 12,
  due_today: 3,
  mastery_breakdown: {
    new: 2,
    learning: 4,
    reviewing: 3,
    mastered: 3,
  },
  average_ease_factor: 2.47,
  total_reviews: 31,
  accuracy_rate: 87,
};

describe('parseSrsStats', () => {
  it('parses the complete production response and ignores additive fields', () => {
    expect(parseSrsStats({ ...validStats, generated_at: '2026-07-30T00:00:00Z' })).toEqual(
      validStats,
    );
  });

  it.each([
    ['total_items', { ...validStats, total_items: -1 }],
    ['due_today', { ...validStats, due_today: 1.5 }],
    [
      'mastery_breakdown.new',
      {
        ...validStats,
        mastery_breakdown: { ...validStats.mastery_breakdown, new: Number.NaN },
      },
    ],
    ['average_ease_factor', { ...validStats, average_ease_factor: Number.POSITIVE_INFINITY }],
    ['accuracy_rate', { ...validStats, accuracy_rate: 101 }],
  ])('rejects invalid %s', (field, value) => {
    expect(() => parseSrsStats(value)).toThrow(`invalid_srs_stats:${field}`);
  });

  it('rejects a missing nested field', () => {
    const { mastered: _mastered, ...mastery_breakdown } = validStats.mastery_breakdown;
    void _mastered;
    expect(() => parseSrsStats({ ...validStats, mastery_breakdown })).toThrow(
      'invalid_srs_stats:mastery_breakdown.mastered',
    );
  });
});

function dueItem(vocabulary: unknown) {
  return {
    progress: {
      user_id: 'user-1',
      vocabulary_id: 'vocab-1',
      next_review_date: '2026-12-08T00:00:00.000Z',
      ease_factor: 2.5,
      interval: 0,
      repetitions: 0,
      last_quality: null,
      last_reviewed_at: null,
      first_learned_at: '2026-12-01T00:00:00.000Z',
      total_reviews: 0,
      correct_count: 0,
    },
    vocabulary,
  };
}

function dueVocabulary(overrides: Record<string, unknown> = {}) {
  return {
    id: 'vocab-1',
    japanese_word: '猫',
    hiragana: 'ねこ',
    english_translation: 'cat',
    jlpt_level: 5,
    ...overrides,
  };
}

describe('parseSrsDueCards', () => {
  it('parses usable vocabulary cards and ignores progress and total', () => {
    const value = {
      items: [
        {
          progress: 'not inspected',
          vocabulary: dueVocabulary(),
        },
      ],
      total: 'not inspected either',
    };

    expect(parseSrsDueCards(value)).toEqual([
      { id: 'vocab-1', japanese_word: '猫', english_translation: 'cat', hiragana: 'ねこ' },
    ]);
  });

  it('returns an empty deck for an empty items array', () => {
    expect(parseSrsDueCards({ items: [], total: 0 })).toEqual([]);
  });

  it('skips null vocabulary and keeps usable siblings', () => {
    const cards = parseSrsDueCards({
      items: [
        dueItem(dueVocabulary()),
        dueItem(null),
        dueItem(dueVocabulary({ id: 'vocab-2', japanese_word: '犬', english_translation: 'dog' })),
      ],
      total: 3,
    });

    expect(cards).toEqual([
      { id: 'vocab-1', japanese_word: '猫', english_translation: 'cat', hiragana: 'ねこ' },
      { id: 'vocab-2', japanese_word: '犬', english_translation: 'dog', hiragana: 'ねこ' },
    ]);
  });

  it('returns an empty deck when every vocabulary is null', () => {
    expect(parseSrsDueCards({ items: [dueItem(null), dueItem(null)], total: 2 })).toEqual([]);
  });

  it('skips a malformed vocabulary row and keeps usable siblings', () => {
    const cards = parseSrsDueCards({
      items: [
        dueItem(dueVocabulary()),
        dueItem(
          dueVocabulary({
            id: 'vocab-malformed',
            japanese_word: undefined,
            japanese: '',
          }),
        ),
        dueItem(dueVocabulary({ id: 'vocab-2', japanese_word: '犬', english_translation: 'dog' })),
      ],
      total: 3,
    });

    expect(cards).toEqual([
      { id: 'vocab-1', japanese_word: '猫', english_translation: 'cat', hiragana: 'ねこ' },
      { id: 'vocab-2', japanese_word: '犬', english_translation: 'dog', hiragana: 'ねこ' },
    ]);
  });

  it('rethrows the first row error when no vocabulary row is usable', () => {
    expect(() =>
      parseSrsDueCards({
        items: [
          dueItem(dueVocabulary({ id: '   ' })),
          dueItem(null),
          dueItem(dueVocabulary({ english_translation: 7 })),
        ],
        total: 3,
      }),
    ).toThrow('invalid_srs_due_cards_items[0].vocabulary.id');
  });

  it.each([
    ['absent', { hiragana: undefined }],
    ['null', { hiragana: null }],
    ['empty', { hiragana: '' }],
    ['whitespace-only', { hiragana: '   ' }],
  ])('normalizes %s hiragana to no reading', (_label, overrides) => {
    const [card] = parseSrsDueCards({ items: [dueItem(dueVocabulary(overrides))], total: 1 });

    expect(card).toEqual({ id: 'vocab-1', japanese_word: '猫', english_translation: 'cat' });
    expect(card?.hiragana).toBeUndefined();
  });

  it('trims a padded nonblank reading', () => {
    const [card] = parseSrsDueCards({
      items: [dueItem(dueVocabulary({ hiragana: '  ねこ  ' }))],
      total: 1,
    });

    expect(card?.hiragana).toBe('ねこ');
  });

  it('accepts the legacy japanese field when canonical is absent', () => {
    const [card] = parseSrsDueCards({
      items: [dueItem(dueVocabulary({ japanese_word: undefined, japanese: '猫' }))],
      total: 1,
    });

    expect(card).toEqual({
      id: 'vocab-1',
      japanese_word: '猫',
      english_translation: 'cat',
      hiragana: 'ねこ',
    });
  });

  it('prefers canonical japanese_word when both fields are present', () => {
    const [card] = parseSrsDueCards({
      items: [dueItem(dueVocabulary({ japanese_word: '漢字', japanese: 'かんじ' }))],
      total: 1,
    });

    expect(card?.japanese_word).toBe('漢字');
  });

  it('falls back to legacy japanese when canonical is blank', () => {
    const [card] = parseSrsDueCards({
      items: [dueItem(dueVocabulary({ japanese_word: '   ', japanese: '猫' }))],
      total: 1,
    });

    expect(card?.japanese_word).toBe('猫');
  });

  it('trims the legacy japanese fallback', () => {
    const [card] = parseSrsDueCards({
      items: [dueItem(dueVocabulary({ japanese_word: undefined, japanese: '  犬  ' }))],
      total: 1,
    });

    expect(card?.japanese_word).toBe('犬');
  });

  it('treats null canonical as absent and uses legacy', () => {
    const [card] = parseSrsDueCards({
      items: [dueItem(dueVocabulary({ japanese_word: null, japanese: '猫' }))],
      total: 1,
    });

    expect(card?.japanese_word).toBe('猫');
  });

  it('rejects a malformed legacy field when no usable sibling exists', () => {
    expect(() =>
      parseSrsDueCards({
        items: [dueItem(dueVocabulary({ japanese: 42 }))],
        total: 1,
      }),
    ).toThrow('invalid_srs_due_cards_items[0].vocabulary.japanese');
  });

  it.each([
    ['non-string canonical', { japanese_word: 42, japanese: '猫' }],
    ['non-string legacy fallback', { japanese_word: '  ', japanese: 42 }],
    ['both fields blank', { japanese_word: ' ', japanese: '   ' }],
    ['neither field usable', { japanese_word: undefined, japanese: null }],
  ])('rejects japanese resolution when no usable sibling exists: %s', (_label, overrides) => {
    expect(() =>
      parseSrsDueCards({ items: [dueItem(dueVocabulary(overrides))], total: 1 }),
    ).toThrow('invalid_srs_due_cards');
  });

  it('trims padded required fields', () => {
    const [card] = parseSrsDueCards({
      items: [
        dueItem(
          dueVocabulary({
            id: ' vocab-1 ',
            japanese_word: ' 猫 ',
            english_translation: ' cat ',
          }),
        ),
      ],
      total: 1,
    });

    expect(card).toEqual({
      id: 'vocab-1',
      japanese_word: '猫',
      english_translation: 'cat',
      hiragana: 'ねこ',
    });
  });

  it.each([
    ['number', 42],
    ['object', { reading: 'ねこ' }],
    ['boolean', true],
  ])('rejects %s hiragana when no usable sibling exists', (_label, hiragana) => {
    expect(() =>
      parseSrsDueCards({ items: [dueItem(dueVocabulary({ hiragana }))], total: 1 }),
    ).toThrow('invalid_srs_due_cards_items[0].vocabulary.hiragana');
  });

  it.each([
    ['blank id', { id: '   ' }],
    ['empty japanese_word', { japanese_word: '' }],
    ['non-string english_translation', { english_translation: 7 }],
    ['missing id', { id: undefined }],
  ])('rejects %s when no usable sibling exists', (_label, overrides) => {
    expect(() =>
      parseSrsDueCards({ items: [dueItem(dueVocabulary(overrides))], total: 1 }),
    ).toThrow('invalid_srs_due_cards');
  });

  it.each([
    ['non-object root', 'due'],
    ['null root', null],
    ['missing items', { total: 3 }],
    ['non-array items', { items: {} }],
    ['null items', { items: null }],
  ])('rejects invalid envelope: %s', (_label, value) => {
    expect(() => parseSrsDueCards(value)).toThrow('invalid_srs_due_cards');
  });

  it.each([
    ['string', '猫'],
    ['number', 5],
    ['array', []],
    ['boolean', false],
  ])('rejects malformed nonnull vocabulary: %s', (_label, vocabulary) => {
    expect(() => parseSrsDueCards({ items: [dueItem(vocabulary)], total: 1 })).toThrow(
      'invalid_srs_due_cards_items[0].vocabulary',
    );
  });

  it('rejects malformed item wrappers', () => {
    expect(() => parseSrsDueCards({ items: [{}], total: 1 })).toThrow(
      'invalid_srs_due_cards_items[0].vocabulary',
    );
    expect(() => parseSrsDueCards({ items: [null], total: 1 })).toThrow(
      'invalid_srs_due_cards_items[0]',
    );
  });

  it('returns every usable card without deduplication or a cap', () => {
    const items = Array.from({ length: 12 }, (_, index) =>
      dueItem(
        dueVocabulary({
          id: `vocab-${index}`,
          japanese_word: `word${index}`,
          english_translation: `english${index}`,
          hiragana: null,
        }),
      ),
    );
    items.push(
      dueItem(
        dueVocabulary({
          id: 'vocab-0',
          japanese_word: 'word0',
          english_translation: 'english0',
          hiragana: null,
        }),
      ),
    );

    const cards = parseSrsDueCards({ items, total: 13 });

    expect(cards).toHaveLength(13);
    expect(cards[0]).toEqual(cards[12]);
  });
});

describe('SRS_QUALITY_RATINGS', () => {
  it('exposes the shared four-point rating values', () => {
    expect(SRS_QUALITY_RATINGS).toEqual({ AGAIN: 1, HARD: 3, GOOD: 4, EASY: 5 });
  });
});
