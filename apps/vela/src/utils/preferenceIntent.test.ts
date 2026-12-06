import { describe, expect, it, vi } from 'vitest';
import { createEmptyLlmPreferences } from './llmPreferences';
import {
  LLM_RELOAD_REQUIRED_MESSAGE,
  defineOwn,
  freezePreferenceIntent,
  planRetry,
  type FrozenLeaf,
  type RetryPlan,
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
  freshScalars: {} as Record<string, unknown>,
  freshPreferences: {} as Record<string, unknown> | undefined,
  freshPreferencesVersion: 'v6' as string | null | undefined,
  freshMarked: true,
  ...overrides,
});

/** Type guard: throws unless `plan` is a PUT carrying preferences; narrows via control flow, no casts. */
const putPreferences = (plan: RetryPlan): Record<string, unknown> => {
  if (plan.kind !== 'put' || plan.preferences === undefined) {
    throw new Error(`expected a preference PUT, got ${plan.kind}`);
  }
  return plan.preferences;
};

describe('freezePreferenceIntent', () => {
  it('treats an absent plain-object parent as {} so additions become leaves', () => {
    expect(freezePreferenceIntent({ notifications: { a: 1 } }, {})).toEqual([
      { path: ['notifications', 'a'], original: undefined, desired: 1 },
    ]);
  });

  it('freezes an absent-to-empty object addition as structural intent', () => {
    expect(freezePreferenceIntent({ notifications: {} }, {})).toEqual([
      { path: ['notifications'], original: undefined, desired: {} },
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

  it('freezes an unchanged scalar key as intent only when the patch shape opts in', () => {
    expect(
      freezePreferenceIntent(
        { darkMode: false },
        { darkMode: false },
        { unchangedScalarKeysAreIntent: true },
      ),
    ).toEqual([{ path: ['darkMode'], original: false, desired: false }]);
    expect(freezePreferenceIntent({ darkMode: false }, { darkMode: false })).toEqual([]);
  });

  it('does not freeze an unchanged composite key as wholesale intent', () => {
    expect(
      freezePreferenceIntent(
        { notifications: { a: 1 } },
        { notifications: { a: 1 } },
        { unchangedScalarKeysAreIntent: true },
      ),
    ).toEqual([]);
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
      // Literal (not the const-asserted pair) so the post-freeze mutation
      // below type-checks: the mutation is the point of the detachment check.
      llm: {
        thinking: { 'm-1': 'high' },
        defaultModel: { provider: 'openai', model: 'gpt-6.1-sol' },
      },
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

  it('treats a submitted undefined scalar as not intent and skips when nothing else remains', () => {
    // UserProfile submits `username: undefined` for an empty input; JSON
    // drops it on the wire, so the first PUT never carried it — it is not
    // intent for the replay either (R22).
    expect(
      planRetry(
        planInput({
          submittedScalars: { username: undefined },
          originalScalars: { username: 'former-name' },
        }),
      ),
    ).toEqual({ kind: 'skip' });
  });

  it('resends only defined changed scalars when an undefined sibling is submitted', () => {
    expect(
      planRetry(
        planInput({
          submittedScalars: { username: undefined, native_language: 'ja' },
          originalScalars: { username: 'former-name', native_language: 'en' },
        }),
      ),
    ).toEqual({ kind: 'put', scalars: { native_language: 'ja' } });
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

  it('refuses the replay when merged thinking overrides exceed the API cap', () => {
    const remoteThinking = Object.fromEntries(
      Array.from({ length: 128 }, (_, index) => [`remote-${index}`, 'low']),
    );
    const leaves = freezePreferenceIntent(
      { llm: { thinking: { 'm-new': 'high' }, defaultModel: { ...GOOGLE_PAIR } } },
      { llm: { thinking: {}, defaultModel: { ...GOOGLE_PAIR } } },
    );
    expect(
      planRetry(
        planInput({
          leaves,
          freshPreferences: {
            llm: { thinking: remoteThinking, defaultModel: { ...GOOGLE_PAIR } },
          },
        }),
      ),
    ).toEqual({ kind: 'refuse', message: CONFLICT_MESSAGE });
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

  it('omits a scalar the fresh profile already satisfies and keeps outstanding scalars', () => {
    expect(
      planRetry(
        planInput({
          submittedScalars: { username: 'new', native_language: 'ja' },
          originalScalars: { username: 'old', native_language: 'en' },
          freshScalars: { username: 'new', native_language: 'en' },
        }),
      ),
    ).toEqual({ kind: 'put', scalars: { native_language: 'ja' } });
  });

  it('sends no scalar-only PUT when the fresh profile already satisfies the scalar intent', () => {
    expect(
      planRetry(
        planInput({
          submittedScalars: { native_language: 'ja' },
          originalScalars: { native_language: 'en' },
          freshScalars: { native_language: 'ja' },
        }),
      ),
    ).toEqual({ kind: 'skip' });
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

describe('own-property semantics, arrays, and scalars (fix rounds 2-3)', () => {
  it('treats a fresh null thinking value as satisfying a frozen deletion', () => {
    const leaves = freezePreferenceIntent(
      { llm: { thinking: { 'm-1': null }, defaultModel: { ...GOOGLE_PAIR } } },
      { llm: { thinking: { 'm-1': 'high' }, defaultModel: { ...GOOGLE_PAIR } } },
    );
    expect(leaves).toEqual([
      { path: ['llm', 'thinking', 'm-1'], original: 'high', desired: undefined },
    ]);
    // The remote cleared the override to null (≡ absent): the deletion is
    // satisfied, not a third-value conflict.
    expect(
      planRetry(
        planInput({
          leaves,
          freshPreferences: {
            llm: { thinking: { 'm-1': null }, defaultModel: { ...GOOGLE_PAIR } },
          },
        }),
      ),
    ).toEqual({ kind: 'skip' });
  });

  it('yields no leaf when the baseline thinking value is null and the patch clears it', () => {
    expect(
      freezePreferenceIntent(
        { llm: { thinking: { 'm-1': null }, defaultModel: { ...GOOGLE_PAIR } } },
        { llm: { thinking: { 'm-1': null }, defaultModel: { ...GOOGLE_PAIR } } },
      ),
    ).toEqual([]);
  });

  it('normalizes a null baseline thinking value to absent when freezing an override', () => {
    const leaves = freezePreferenceIntent(
      { llm: { thinking: { 'm-1': 'high' }, defaultModel: { ...GOOGLE_PAIR } } },
      { llm: { thinking: { 'm-1': null }, defaultModel: { ...GOOGLE_PAIR } } },
    );
    expect(leaves).toEqual([
      { path: ['llm', 'thinking', 'm-1'], original: undefined, desired: 'high' },
    ]);
    // A fresh null (≡ absent) still matches the normalized original, so the
    // override applies instead of reporting a conflict.
    expect(
      planRetry(
        planInput({
          leaves,
          freshPreferences: {
            llm: { thinking: { 'm-1': null }, defaultModel: { ...GOOGLE_PAIR } },
          },
        }),
      ),
    ).toEqual({
      kind: 'put',
      preferences: { llm: { thinking: { 'm-1': 'high' }, defaultModel: GOOGLE_PAIR } },
      expectedPreferencesVersion: 'v6',
      llmWriteContract: true,
      scalars: {},
    });
  });

  it('keeps an own __proto__ JSON key as data through freeze and apply', () => {
    const patch = JSON.parse(
      '{"__proto__":{"polluted":1},"meta":{"__proto__":{"deep":true}},"a":1}',
    ) as Record<string, unknown>;
    expect(Object.hasOwn(patch, '__proto__')).toBe(true);
    // A scalar baseline under `meta` keeps the whole composite as ONE leaf
    // value, so the desired clone itself carries an own `__proto__` key.
    const baseline = { meta: 'scalar' } as Record<string, unknown>;
    const leaves = freezePreferenceIntent(patch, baseline);
    expect(leaves.map((leaf) => leaf.path)).toEqual([['__proto__', 'polluted'], ['meta'], ['a']]);
    // The FRESH snapshot is also JSON.parse'd and carries its own __proto__
    // record plus the scalar `meta` the leaf was frozen against.
    const freshPreferences = JSON.parse(
      '{"__proto__":{"remote":1},"meta":"scalar","dailyGoal":30}',
    ) as Record<string, unknown>;
    expect(Object.hasOwn(freshPreferences, '__proto__')).toBe(true);
    const plan = planRetry(planInput({ leaves, freshPreferences }));
    const prefs = putPreferences(plan);
    expect(prefs['a']).toBe(1);
    expect(prefs['dailyGoal']).toBe(30);
    expect(Object.hasOwn(prefs, '__proto__')).toBe(true);
    expect((prefs['__proto__'] as Record<string, unknown>)['remote']).toBe(1);
    expect((prefs['__proto__'] as Record<string, unknown>)['polluted']).toBe(1);
    expect(Object.getPrototypeOf(prefs)).toBe(Object.prototype);
    // The composite desired leaf keeps its own __proto__ key after apply.
    const meta = prefs['meta'] as Record<string, unknown>;
    expect(Object.hasOwn(meta, '__proto__')).toBe(true);
    expect((meta['__proto__'] as Record<string, unknown>)['deep']).toBe(true);
    expect(Object.getPrototypeOf(meta)).toBe(Object.prototype);
    expect(JSON.parse(JSON.stringify(prefs))).toEqual(
      JSON.parse(
        '{"__proto__":{"remote":1,"polluted":1},"meta":{"__proto__":{"deep":true}},"dailyGoal":30,"a":1}',
      ),
    );
    // Neither freeze nor apply polluted Object.prototype.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).deep).toBeUndefined();
  });

  it('treats an inherited array index as absent when deciding satisfaction', () => {
    // The desired array keeps a real hole at index 1 while the fresh array
    // has only an INHERITED value there; own-index comparison reads both as
    // absent (undefined), so the leaf is already satisfied, not a third value.
    const desiredTags = ['own'] as unknown[];
    desiredTags.length = 2; // own index 0, a hole at index 1
    const leaves: FrozenLeaf[] = [{ path: ['tags'], original: undefined, desired: desiredTags }];
    // A prototype ROOTED IN Array.prototype keeps methods intact, so the old
    // `.every`/`b[index]` compare actually visits the inherited index.
    const inheritedProto = Object.create(Array.prototype, {
      1: { value: 'x', writable: true, enumerable: true, configurable: true },
    });
    const freshTags = Object.setPrototypeOf(['own'], inheritedProto) as unknown[];
    freshTags.length = 2; // own index 0, a hole at 1, an inherited index 1
    expect(planRetry(planInput({ leaves, freshPreferences: { tags: freshTags } }))).toEqual({
      kind: 'skip',
    });
  });

  it('clones fresh arrays with own indices only, dropping inherited indices', () => {
    const leaves: FrozenLeaf[] = [{ path: ['dailyGoal'], original: 30, desired: 60 }];
    const inheritedProto = Object.create(Array.prototype, {
      1: { value: 'inherited', writable: true, enumerable: true, configurable: true },
    });
    const freshTags = Object.setPrototypeOf(['own'], inheritedProto) as unknown[];
    freshTags.length = 2; // own index 0, a hole at 1, an inherited index 1
    const plan = planRetry(
      planInput({ leaves, freshPreferences: { dailyGoal: 30, tags: freshTags } }),
    );
    const tags = putPreferences(plan)['tags'] as unknown[];
    expect(tags[0]).toBe('own');
    // The inherited index never became own data; the hole stays a hole.
    expect(Object.hasOwn(tags, 1)).toBe(false);
    expect(tags.length).toBe(2);
    // A hole serializes as null (never the inherited value).
    expect(JSON.stringify(tags)).toBe('["own",null]');
  });

  it('clones a REAL array with an inherited numeric setter without invoking it', () => {
    const setter = vi.fn();
    const proto = Object.create(Array.prototype);
    Object.defineProperty(proto, '1', { set: setter, configurable: true });
    const source = Object.setPrototypeOf(['own', 'x'], proto) as unknown[];
    // A prototype rooted in Array.prototype keeps this a genuine array, so
    // the clone below exercises the real array branch of the deep clone.
    expect(Array.isArray(source)).toBe(true);
    const leaves = freezePreferenceIntent({ tags: source }, { tags: [] });
    const plan = planRetry(planInput({ leaves, freshPreferences: { tags: [] } }));
    const tags = putPreferences(plan)['tags'] as unknown[];
    expect(Array.isArray(tags)).toBe(true);
    expect(Object.hasOwn(tags, 0)).toBe(true);
    expect(Object.hasOwn(tags, 1)).toBe(true);
    expect(tags[1]).toBe('x');
    expect(tags.length).toBe(2);
    expect(setter).not.toHaveBeenCalled();
  });

  it('counts a submitted scalar as changed when its original exists only on the prototype', () => {
    const originalScalars = Object.create({ username: 'inherited' }) as Record<string, unknown>;
    // A plain `originalScalars[key]` read would see the inherited value and
    // wrongly suppress the retry as unchanged.
    const plan = planRetry(
      planInput({ submittedScalars: { username: 'inherited' }, originalScalars }),
    );
    expect(plan).toEqual({ kind: 'put', scalars: { username: 'inherited' } });
    if (plan.kind === 'put') {
      expect(Object.hasOwn(plan.scalars, 'username')).toBe(true);
    }
  });

  it('writes the replayed llm seed as an own data property past an inherited setter', () => {
    const leaves = freezePreferenceIntent(
      { llm: { thinking: { 'm-1': 'high' }, defaultModel: { ...OPENAI_PAIR } } },
      {},
    );
    const proto: Record<string, unknown> = {};
    Object.defineProperty(proto, 'llm', {
      get: () => undefined,
      set: () => {
        throw new Error('inherited llm setter must not intercept the replay');
      },
      enumerable: true,
      configurable: true,
    });
    const freshPreferences = Object.create(proto) as Record<string, unknown>;
    freshPreferences['dailyGoal'] = 30;
    const plan = planRetry(planInput({ leaves, freshPreferences, freshMarked: true }));
    const prefs = putPreferences(plan);
    expect(Object.hasOwn(prefs, 'llm')).toBe(true);
    expect(prefs['llm']).toEqual({
      thinking: { 'm-1': 'high' },
      defaultModel: OPENAI_PAIR,
    });
    expect(prefs['dailyGoal']).toBe(30);
  });

  it('does not follow an inherited-only parent during replay', () => {
    const leaves = freezePreferenceIntent({ nested: { a: 1 } }, {});
    const inheritedFresh = Object.create({ nested: { remote: 'keep', a: 0 } }) as Record<
      string,
      unknown
    >;
    const plan = planRetry(planInput({ leaves, freshPreferences: inheritedFresh }));
    // The inherited parent is treated as absent: the leaf stays outstanding
    // and the parent is created INSIDE the private clone.
    expect(putPreferences(plan)).toEqual({ nested: { a: 1 } });
    // Nothing was written through to the inherited object.
    expect(inheritedFresh.nested as Record<string, unknown>).toEqual({ remote: 'keep', a: 0 });
  });

  it('deep-clones composite llm baseline values into leaf originals', () => {
    const baseline = {
      llm: {
        thinking: { 'm-1': { level: 'high', note: { deep: 1 } } },
        defaultModel: { provider: 'google', model: 'gemini-3.8-flash', extra: { region: 'eu' } },
      },
    };
    const patch = {
      llm: { thinking: { 'm-1': 'low' }, defaultModel: { ...OPENAI_PAIR } },
    };
    const leaves = freezePreferenceIntent(patch, baseline);
    baseline.llm.thinking['m-1'].level = 'max';
    baseline.llm.thinking['m-1'].note.deep = 999;
    baseline.llm.defaultModel.extra.region = 'hacked';
    baseline.llm.defaultModel.model = 'rotated';
    expect(leaves).toEqual([
      {
        path: ['llm', 'defaultModel'],
        original: { provider: 'google', model: 'gemini-3.8-flash', extra: { region: 'eu' } },
        desired: OPENAI_PAIR,
      },
      {
        path: ['llm', 'thinking', 'm-1'],
        original: { level: 'high', note: { deep: 1 } },
        desired: 'low',
      },
    ]);
  });

  it('detaches the replayed llm seed from the fresh snapshot objects', () => {
    const leaves = freezePreferenceIntent(
      { llm: { thinking: { 'm-1': 'high' }, defaultModel: { ...OPENAI_PAIR } } },
      { llm: { thinking: { 'm-1': 'low' }, defaultModel: { ...GOOGLE_PAIR } } },
    );
    const fresh = {
      dailyGoal: 30,
      llm: {
        thinking: { 'm-1': 'low', 'm-2': { level: 'mid', note: { x: 1 } } },
        defaultModel: { ...GOOGLE_PAIR },
      },
    };
    const plan = planRetry(planInput({ leaves, freshPreferences: fresh }));
    fresh.llm.thinking['m-1'] = 'rotated';
    fresh.llm.thinking['m-2'].note.x = 999;
    fresh.llm.thinking['m-2'].level = 'hacked';
    expect(putPreferences(plan)).toEqual({
      dailyGoal: 30,
      llm: {
        thinking: { 'm-1': 'high', 'm-2': { level: 'mid', note: { x: 1 } } },
        defaultModel: { provider: 'openai', model: 'gpt-6.1-sol' },
      },
    });
  });
});

describe('planRetry purity', () => {
  it('detaches applied composite desired values from the frozen leaves', () => {
    const desired = { nested: { copy: 1 } };
    const desiredPair = { provider: 'openai', model: 'gpt-6.1-sol' };
    const leaves: FrozenLeaf[] = [
      { path: ['notifications'], original: undefined, desired },
      { path: ['llm', 'defaultModel'], original: GOOGLE_PAIR, desired: desiredPair },
    ];
    const plan = planRetry(
      planInput({
        leaves,
        freshPreferences: { llm: { thinking: {}, defaultModel: { ...GOOGLE_PAIR } } },
      }),
    );
    const prefs = putPreferences(plan);
    const llm = prefs['llm'] as { defaultModel: unknown };

    expect(prefs['notifications']).not.toBe(desired);
    expect(llm.defaultModel).not.toBe(desiredPair);
    desired.nested.copy = 999;
    desiredPair.model = 'rotated';
    expect((prefs['notifications'] as typeof desired).nested.copy).toBe(1);
    expect((llm.defaultModel as typeof desiredPair).model).toBe('gpt-6.1-sol');
  });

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
    expect(putPreferences(plan)).not.toBe(fresh);
  });
});

describe('defineOwn (own-write helper)', () => {
  it('writes a record key as an own data property without invoking an inherited setter', () => {
    const setter = vi.fn();
    const proto: Record<string, unknown> = {};
    Object.defineProperty(proto, 'llm', {
      get: () => undefined,
      set: setter,
      enumerable: true,
      configurable: true,
    });
    const target = Object.create(proto) as Record<string, unknown>;
    defineOwn(target, 'llm', { data: true });
    expect(setter).not.toHaveBeenCalled();
    expect(Object.hasOwn(target, 'llm')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(target, 'llm')).toEqual({
      value: { data: true },
      writable: true,
      enumerable: true,
      configurable: true,
    });
  });

  it('writes an array index as an own data property without invoking an inherited numeric setter', () => {
    const setter = vi.fn();
    const proto = Object.create(Array.prototype, {
      1: {
        get: () => undefined,
        set: setter,
        enumerable: true,
        configurable: true,
      },
    });
    const target = Object.setPrototypeOf(new Array<unknown>(2), proto) as unknown[];
    expect(Array.isArray(target)).toBe(true);
    defineOwn(target, String(1), 'own');
    expect(setter).not.toHaveBeenCalled();
    expect(Object.hasOwn(target, 1)).toBe(true);
    expect(target[1]).toBe('own');
    // defineProperty never disturbs length; the array clone pre-sizes it.
    expect(target.length).toBe(2);
    expect(Object.getOwnPropertyDescriptor(target, '1')).toEqual({
      value: 'own',
      writable: true,
      enumerable: true,
      configurable: true,
    });
  });
});
