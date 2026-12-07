import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '@vela/common';
import { withQueryClient } from '@/test-utils/withQueryClient';

const mockLookupWord = vi.fn();
const mockAddFlashcard = vi.fn();

vi.mock('@/services/vocabularyService', () => ({
  lookupWord: mockLookupWord,
  addFlashcard: mockAddFlashcard,
}));

describe('useVocabularyQueries', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('builds dictionary lookup query options with a stable key', async () => {
    mockLookupWord.mockResolvedValue(null);
    const { dictionaryLookupQueryOptions } = await import('./useVocabularyQueries');

    const options = dictionaryLookupQueryOptions('猫');
    expect(options.queryKey).toEqual(['dictionary', 'lookup', '猫']);

    await options.queryFn();
    expect(mockLookupWord).toHaveBeenCalledWith('猫', undefined);
  });

  it('includes reading in query key and passes it to lookupWord', async () => {
    mockLookupWord.mockResolvedValue(null);
    const { dictionaryLookupQueryOptions } = await import('./useVocabularyQueries');

    const options = dictionaryLookupQueryOptions('今日', 'キョウ');
    expect(options.queryKey).toEqual(['dictionary', 'lookup', '今日', 'キョウ']);

    await options.queryFn();
    expect(mockLookupWord).toHaveBeenCalledWith('今日', 'キョウ');
  });

  it('calls addFlashcard through the mutation wrapper', async () => {
    mockAddFlashcard.mockResolvedValue({
      vocabulary_id: 'vocab-123',
      created: true,
      alreadyInSRS: false,
    });
    const { useAddFlashcardMutation } = await import('./useVocabularyQueries');
    const { result } = withQueryClient(() => useAddFlashcardMutation());

    await result.mutateAsync({
      japanese_word: '猫',
      reading: 'ねこ',
      english_translation: 'cat',
    });

    expect(mockAddFlashcard).toHaveBeenCalledWith({
      japanese_word: '猫',
      reading: 'ねこ',
      english_translation: 'cat',
    });
  });

  it('retries addFlashcard once after a transient failure', async () => {
    mockAddFlashcard.mockRejectedValueOnce(new Error('cold start')).mockResolvedValue({
      vocabulary_id: 'vocab-123',
      created: false,
      alreadyInSRS: true,
    });
    const { useAddFlashcardMutation } = await import('./useVocabularyQueries');
    const client = createQueryClient();
    const defaults = client.getDefaultOptions();
    client.setDefaultOptions({
      ...defaults,
      mutations: { ...defaults.mutations, retryDelay: 0 },
    });
    const { result, cleanup } = withQueryClient(() => useAddFlashcardMutation(), client);

    try {
      const resultValue = await result.mutateAsync({
        japanese_word: '猫',
        reading: 'ねこ',
        english_translation: 'cat',
      });

      expect(resultValue).toEqual({
        vocabulary_id: 'vocab-123',
        created: false,
        alreadyInSRS: true,
      });
      expect(mockAddFlashcard).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
    }
  });
});
