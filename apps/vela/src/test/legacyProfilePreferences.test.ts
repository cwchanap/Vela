import { describe, expect, test } from 'vitest';
import { legacyLlmMatchesReadSnapshot } from '../../e2e/fixtures/legacyProfilePreferences';

describe('legacyLlmMatchesReadSnapshot', () => {
  test('compares only the stored llm subtree when unrelated preferences are invalid', () => {
    const llm = {
      thinking: { 'gemini-3.8-flash': 'high' },
      defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
      keys: {},
    };

    expect(
      legacyLlmMatchesReadSnapshot(llm, {
        llm,
        difficulty: { nonsense: true },
      }),
    ).toBe(true);
  });

  test('still rejects an actual llm change', () => {
    const stored = {
      thinking: { 'gemini-3.8-flash': 'high' },
      defaultModel: { provider: 'google', model: 'gemini-3.8-flash' },
      keys: {},
    };

    expect(
      legacyLlmMatchesReadSnapshot(
        { ...stored, thinking: { 'gemini-3.8-flash': 'low' } },
        { llm: stored },
      ),
    ).toBe(false);
  });
});
