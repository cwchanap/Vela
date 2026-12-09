import {
  parseSrsDueCards,
  parseSrsStats,
  type SRSStats,
  type SrsQualityRating,
  type SrsReviewCard,
} from '@vela/common';
import {
  MobileApiError,
  type MobileApiClient,
  type MobileApiRequestOptions,
} from './mobile-api-client';

export type MobileSrsService = {
  getStats(options?: MobileApiRequestOptions): Promise<SRSStats>;
  getDueCards(options?: MobileApiRequestOptions): Promise<SrsReviewCard[]>;
  recordReview(
    input: { vocabularyId: string; quality: SrsQualityRating },
    options?: MobileApiRequestOptions,
  ): Promise<void>;
};

export function createMobileSrsService(apiClient: MobileApiClient): MobileSrsService {
  return {
    async getStats(options = {}) {
      const value = await apiClient.getJson('srs/stats', options);
      try {
        return parseSrsStats(value);
      } catch (error) {
        throw new MobileApiError('invalid_response', { cause: error });
      }
    },
    async getDueCards(options = {}) {
      const value = await apiClient.getJson('srs/due?limit=10', options);
      try {
        return parseSrsDueCards(value);
      } catch (error) {
        throw new MobileApiError('invalid_response', { cause: error });
      }
    },
    async recordReview(input, options = {}) {
      // The existing handler returns HTTP 200 JSON after a successful update;
      // postJson already rejects on transport errors and undecodable bodies,
      // so a resolved promise is the only write confirmation — no ack shape
      // is parsed.
      await apiClient.postJson(
        'srs/review',
        { vocabulary_id: input.vocabularyId, quality: input.quality },
        options,
      );
    },
  };
}
