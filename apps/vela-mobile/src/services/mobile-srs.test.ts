import { SRS_QUALITY_RATINGS } from '@vela/common';
import { describe, expect, it, vi } from 'vitest';
import { MobileApiError, type MobileApiClient } from './mobile-api-client';
import { createMobileSrsService } from './mobile-srs';

const stats = {
  total_items: 12,
  due_today: 4,
  mastery_breakdown: { new: 1, learning: 2, reviewing: 3, mastered: 6 },
  average_ease_factor: 2.5,
  total_reviews: 21,
  accuracy_rate: 80,
};

const dueResponse = {
  items: [
    {
      progress: { vocabulary_id: 'vocab-1' },
      vocabulary: {
        id: 'vocab-1',
        japanese_word: '猫',
        hiragana: 'ねこ',
        english_translation: 'cat',
        jlpt_level: 5,
      },
    },
    { progress: { vocabulary_id: 'vocab-missing' }, vocabulary: null },
  ],
  total: 2,
};

describe('mobile SRS service', () => {
  it('loads stats through the exact authenticated SRS path and caller options', async () => {
    const signal = new AbortController().signal;
    const apiClient: MobileApiClient = {
      getJson: vi.fn().mockResolvedValue(stats),
      postJson: vi.fn(),
    };

    await expect(
      createMobileSrsService(apiClient).getStats({ signal, timeoutMs: 4_000 }),
    ).resolves.toEqual(stats);
    expect(apiClient.getJson).toHaveBeenCalledWith('srs/stats', {
      signal,
      timeoutMs: 4_000,
    });
  });

  it('maps malformed stats to invalid_response', async () => {
    const apiClient: MobileApiClient = {
      getJson: vi.fn().mockResolvedValue({ due_today: -1 }),
      postJson: vi.fn(),
    };

    await expect(createMobileSrsService(apiClient).getStats()).rejects.toMatchObject({
      code: 'invalid_response',
    });
  });

  it('loads due cards through the exact path and forwards request options', async () => {
    const signal = new AbortController().signal;
    const apiClient: MobileApiClient = {
      getJson: vi.fn().mockResolvedValue(dueResponse),
      postJson: vi.fn(),
    };

    await expect(
      createMobileSrsService(apiClient).getDueCards({ signal, timeoutMs: 3_000 }),
    ).resolves.toEqual([
      { id: 'vocab-1', japanese_word: '猫', english_translation: 'cat', hiragana: 'ねこ' },
    ]);
    expect(apiClient.getJson).toHaveBeenCalledWith('srs/due?limit=10', {
      signal,
      timeoutMs: 3_000,
    });
  });

  it('maps malformed due-card payloads to invalid_response', async () => {
    const apiClient: MobileApiClient = {
      getJson: vi.fn().mockResolvedValue({ items: 'not-an-array' }),
      postJson: vi.fn(),
    };

    await expect(createMobileSrsService(apiClient).getDueCards()).rejects.toMatchObject({
      code: 'invalid_response',
    });
  });

  it('posts the review payload to the exact path and resolves void', async () => {
    const signal = new AbortController().signal;
    const postJson = vi
      .fn()
      .mockResolvedValue({ progress: { vocabulary_id: 'vocab-1', interval: 1 } });
    const apiClient: MobileApiClient = { getJson: vi.fn(), postJson };

    await expect(
      createMobileSrsService(apiClient).recordReview(
        { vocabularyId: 'vocab-1', quality: SRS_QUALITY_RATINGS.GOOD },
        { signal, timeoutMs: 2_000 },
      ),
    ).resolves.toBeUndefined();
    expect(postJson).toHaveBeenCalledWith(
      'srs/review',
      { vocabulary_id: 'vocab-1', quality: 4 },
      { signal, timeoutMs: 2_000 },
    );
  });

  it('propagates postJson rejection as a write failure', async () => {
    const failure = new MobileApiError('invalid_response');
    const apiClient: MobileApiClient = {
      getJson: vi.fn(),
      postJson: vi.fn().mockRejectedValue(failure),
    };

    await expect(
      createMobileSrsService(apiClient).recordReview({
        vocabularyId: 'vocab-1',
        quality: SRS_QUALITY_RATINGS.AGAIN,
      }),
    ).rejects.toBe(failure);
  });
});
