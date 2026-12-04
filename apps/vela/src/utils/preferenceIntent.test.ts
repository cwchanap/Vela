import { describe, expect, it } from 'vitest';
import { createEmptyLlmPreferences } from './llmPreferences';
import {
  LLM_RELOAD_REQUIRED_MESSAGE,
  freezePreferenceIntent,
  planRetry,
  type FrozenLeaf,
} from './preferenceIntent';

const GOOGLE_PAIR = { ...createEmptyLlmPreferences().defaultModel };
const OPENAI_PAIR = { provider: 'openai', model: 'gpt-6.1-sol' } as const;
const CONFLICT_MESSAGE =
  'Settings changed elsewhere. Reload to see the remote settings, or save again to overwrite them.';

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
};

const planInput = (overrides: Partial<Parameters<typeof planRetry>[0]> = {}) => ({
  leaves: [] as readonly FrozenLeaf[],
  submittedScalars: {} as Record<string, unknown>,
  originalScalars: {} as Record<string, unknown>,
  freshPreferences: {} as Record<string, unknown> | undefined,
  freshPreferencesVersion: 'v6' as string | null | undefined,
  freshMarked: true,
  ...overrides,
});

describe('freezePreferenceIntent', () => {
  it('treats an absent plain-object parent as {} so additions become leaves', () => {
    expect(freezePreferenceIntent({ notifications: { a: 1 } }, {})).toEqual([
      { path: ['notifications', 'a'], original: undefined, desired: 1 },
    ]);
  });

  it('keeps a stale sibling the patch resubmits unchanged out of the leaves', () => {
    expect(
      freezePreferenceIntent(
        { dailyGoal: 60, darkMode: false },
        { dailyGoal: 30, darkMode: false },
      ),
    ).toEqual([{ path: ['dailyGoal'], original: 30, desired: 60 }]);
  });

  it('yields no leaf for a submitted null thinking override that is already absent', () => {
    expect(
      freezePreferenceIntent(
        { llm: { thinking: { 'm-1': null }, defaultModel: { ...GOOGLE_PAIR } } },
        {},
      ),
    ).toEqual([]);
  });

  it('freezes a submitted null thinking override on a present override as deletion', () => {
    expect(
      freezePreferenceIntent(
        { llm: { thinking: { 'm-1': null }, defaultModel: { ...GOOGLE_PAIR } } },
        { llm: { thinking: { 'm-1': 'high' }, defaultModel: { ...GOOGLE_PAIR } } },
      ),
    ).toEqual([{ path: ['llm', 'thinking', 'm-1'], original: 'high', desired: undefined }]);
  });

  it('freezes the default pair as one atomic leaf, never provider/model halves', () => {
    expect(
      freezePreferenceIntent(
        { llm: { thinking: { 'm-1': 'low' }, defaultModel: { ...OPENAI_PAIR } } },
        { llm: { thinking: { 'm-1': 'low' }, defaultModel: { ...GOOGLE_PAIR } } },
      ),
    ).toEqual([{ path: ['llm', 'defaultModel'], original: GOOGLE_PAIR, desired: OPENAI_PAIR }]);
  });

  it('detaches original and desired composite values from the caller objects', () => {
    const patch = {
      dailyGoal: 60,
      llm: { thinking: { 'm-1': 'high' }, defaultModel: { ...OPENAI_PAIR } },
    };
    const baseline = {
      dailyGoal: 30,
      llm: { thinking: { 'm-1': 'low' }, defaultModel: { ...GOOGLE_PAIR } },
    };
    const leaves = freezePreferenceIntent(patch, baseline);
    patch.dailyGoal = 999;
    patch.llm.thinking['m-1'] = 'max';
    patch.llm.defaultModel.model = 'rotated';
    expect(leaves).toEqual([
      { path: ['dailyGoal'], original: 30, desired: 60 },
      { path: ['llm', 'defaultModel'], original: GOOGLE_PAIR, desired: OPENAI_PAIR },
      { path: ['llm', 'thinking', 'm-1'], original: 'low', desired: 'high' },
    ]);
  });
});

describe('planRetry', () => {
  it('skips when nothing is outstanding and no scalar changed', () => {
    expect(planRetry(planInput())).toEqual({ kind: 'skip' });
  });

  it('keeps a remote sibling while applying an outstanding addition into the same subtree', () => {
    const leaves = freezePreferenceIntent({ notifications: { a: 1 } }, {});
    expect(planRetry(planInput({ leaves, freshPreferences: { notifications: { b: 2 } } }))).toEqual(
      {
        kind: 'put',
        preferences: { notifications: { b: 2, a: 1 } },
        expectedPreferencesVersion: 'v6',
        llmWriteContract: false,
        scalars: {},
      },
    );
  });

  it('creates an absent fresh parent for an added child via copy-on-write', () => {
    const leaves = freezePreferenceIntent({ notifications: { a: 1 } }, {});
    expect(planRetry(planInput({ leaves, freshPreferences: {} }))).toEqual({
      kind: 'put',
      preferences: { notifications: { a: 1 } },
      expectedPreferencesVersion: 'v6',
      llmWriteContract: false,
      scalars: {},
    });
  });

  it('refuses when the remote moved the leaf to a third value', () => {
    const leaves = freezePreferenceIntent({ dailyGoal: 60 }, { dailyGoal: 30 });
    expect(planRetry(planInput({ leaves, freshPreferences: { dailyGoal: 90 } }))).toEqual({
      kind: 'refuse',
      message: CONFLICT_MESSAGE,
    });
  });

  it('drops leaves the fresh snapshot already satisfies', () => {
    const leaves = freezePreferenceIntent({ dailyGoal: 60 }, { dailyGoal: 30 });
    expect(planRetry(planInput({ leaves, freshPreferences: { dailyGoal: 60 } }))).toEqual({
      kind: 'skip',
    });
  });

  it.each([
    ['model-only', { provider: 'google', model: 'gemini-4-argon' }],
    ['provider-only', { provider: 'openai', model: 'gemini-3.8-flash' }],
  ])('refuses a %s remote half-move of the atomic pair', (_name, freshPair) => {
    const leaves = freezePreferenceIntent(
      { llm: { thinking: {}, defaultModel: { ...OPENAI_PAIR } } },
      { llm: { thinking: {}, defaultModel: { ...GOOGLE_PAIR } } },
    );
    expect(
      planRetry(
        planInput({
          leaves,
          freshPreferences: { llm: { thinking: {}, defaultModel: freshPair } },
        }),
      ),
    ).toEqual({ kind: 'refuse', message: CONFLICT_MESSAGE });
  });

  it('refuses LLM intent on an unmarked fresh snapshot before the satisfied check', () => {
    // The effective default on an unmarked refetch IS the Google pair, so an
    // OpenAI→Google-default change would look already satisfied.
    const leaves = freezePreferenceIntent(
      { llm: { thinking: {}, defaultModel: { ...GOOGLE_PAIR } } },
      { llm: { thinking: {}, defaultModel: { ...OPENAI_PAIR } } },
    );
    expect(planRetry(planInput({ leaves, freshPreferences: {}, freshMarked: false }))).toEqual({
      kind: 'refuse',
      message: LLM_RELOAD_REQUIRED_MESSAGE,
    });
  });

  it('seeds a complete valid llm object when llm leaves are outstanding on an llm-less fresh snapshot', () => {
    const leaves = freezePreferenceIntent(
      { llm: { thinking: { 'm-1': 'high' }, defaultModel: { ...OPENAI_PAIR } } },
      {},
    );
    expect(planRetry(planInput({ leaves, freshPreferences: { dailyGoal: 30 } }))).toEqual({
      kind: 'put',
      preferences: {
        dailyGoal: 30,
        llm: { thinking: { 'm-1': 'high' }, defaultModel: OPENAI_PAIR },
      },
      expectedPreferencesVersion: 'v6',
      llmWriteContract: true,
      scalars: {},
    });
  });

  it('applies llm deletions inside the seeded subtree and keeps other overrides', () => {
    const leaves = freezePreferenceIntent(
      { llm: { thinking: { 'm-1': null }, defaultModel: { ...GOOGLE_PAIR } } },
      { llm: { thinking: { 'm-1': 'high' }, defaultModel: { ...GOOGLE_PAIR } } },
    );
    expect(
      planRetry(
        planInput({
          leaves,
          freshPreferences: {
            llm: { thinking: { 'm-1': 'high', 'm-2': 'low' }, defaultModel: { ...GOOGLE_PAIR } },
          },
        }),
      ),
    ).toEqual({
      kind: 'put',
      preferences: {
        llm: { thinking: { 'm-2': 'low' }, defaultModel: GOOGLE_PAIR },
      },
      expectedPreferencesVersion: 'v6',
      llmWriteContract: true,
      scalars: {},
    });
  });

  it('omits llm from the replay payload when only non-llm leaves are outstanding', () => {
    const leaves = freezePreferenceIntent({ dailyGoal: 60 }, { dailyGoal: 30 });
    expect(
      planRetry(
        planInput({
          leaves,
          freshPreferences: {
            dailyGoal: 30,
            llm: { thinking: {}, defaultModel: { ...GOOGLE_PAIR } },
          },
        }),
      ),
    ).toEqual({
      kind: 'put',
      preferences: { dailyGoal: 60 },
      expectedPreferencesVersion: 'v6',
      llmWriteContract: false,
      scalars: {},
    });
  });

  it('sends only the scalar fields whose value changed against the original snapshot', () => {
    expect(
      planRetry(
        planInput({
          submittedScalars: { username: 'new', avatar_url: 'same', native_language: 'en' },
          originalScalars: { username: 'old', avatar_url: 'same', native_language: 'en' },
        }),
      ),
    ).toEqual({ kind: 'put', scalars: { username: 'new' } });
  });
});

describe('planRetry purity', () => {
  it('never mutates its input objects, even deep-frozen ones', () => {
    const leaves = freezePreferenceIntent(
      {
        notifications: { a: 1 },
        llm: { thinking: { 'm-1': 'high' }, defaultModel: { ...OPENAI_PAIR } },
      },
      {},
    );
    const fresh = deepFreeze({
      notifications: { b: 2 },
      llm: { thinking: { 'm-2': 'low' }, defaultModel: { ...GOOGLE_PAIR } },
    });
    const before = JSON.parse(JSON.stringify(fresh));
    const plan = planRetry(planInput({ leaves, freshPreferences: fresh }));
    expect(plan.kind).toBe('put');
    expect(fresh).toEqual(before);
    if (plan.kind === 'put' && plan.preferences) {
      expect(plan.preferences).not.toBe(fresh);
    }
  });
});
