import { useMutation, useQuery } from '@tanstack/vue-query';
import { dictionaryKeys } from '@vela/common';
import { addFlashcard, lookupWord, type AddFlashcardPayload } from '@/services/vocabularyService';

export function dictionaryLookupQueryOptions(dictionaryForm: string, reading?: string) {
  const baseKey: string[] = [...dictionaryKeys.lookup(dictionaryForm)];
  const queryKey = reading ? [...baseKey, reading] : baseKey;
  return {
    queryKey,
    queryFn: () => lookupWord(dictionaryForm, reading),
  };
}

export function useDictionaryLookupQuery(dictionaryForm: string) {
  return useQuery(dictionaryLookupQueryOptions(dictionaryForm));
}

export function useAddFlashcardMutation() {
  return useMutation({
    // Safe to repeat: the API uses deterministic vocabulary ids and a
    // conditional SRS-progress write, so a retry after a lost response or
    // cold-start failure converges on the existing row.
    retry: 1,
    mutationFn: (payload: AddFlashcardPayload) => addFlashcard(payload),
  });
}
