import { MAX_LLM_THINKING_OVERRIDES } from '@vela/common';
import type { LlmModelPair, LlmPreferences } from '@vela/common';
import { cloneLlm, createEmptyLlmPreferences, isLlmPreferences } from './llmPreferences';

export const LLM_RELOAD_REQUIRED_MESSAGE = 'Reload the page before saving LLM settings.';

/**
 * Worded for the negative Notify: reload to see the remote settings, or save
 * again to overwrite them intentionally.
 */
const PREFERENCES_CONFLICT_MESSAGE =
  'Settings changed elsewhere. Reload to see the remote settings, or save again to overwrite them.';

/** Profile scalars a retry may resend; never CAS metadata or preferences. */
const RETRY_SCALAR_KEYS = ['username', 'avatar_url', 'native_language'] as const;

/**
 * One frozen preference change. `desired === undefined` deletes the leaf;
 * `original` is the value the first attempt was written against. Both sides
 * are deep-cloned at freeze time, so later mutations of the caller's patch
 * or snapshot objects cannot change what a 409 replay would write.
 */
export interface FrozenLeaf {
  readonly path: readonly string[];
  readonly original: unknown;
  readonly desired: unknown;
}

export type RetryPlan =
  | { readonly kind: 'refuse'; readonly message: string }
  | {
      readonly kind: 'put';
      /** Present only when outstanding preference leaves remain. */
      readonly preferences?: Record<string, unknown>;
      readonly expectedPreferencesVersion?: string | null;
      /** Echo llm_write_contract: the replay replaces llm from a marked snapshot. */
      readonly llmWriteContract?: boolean;
      readonly scalars: Readonly<Record<string, unknown>>;
    }
  | { readonly kind: 'skip' };

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** R19: existence is own-property only — inherited keys and indices are invisible. */
const readOwn = (container: object, key: PropertyKey): unknown =>
  Object.hasOwn(container, key) ? (container as Record<PropertyKey, unknown>)[key] : undefined;

/**
 * R19: writes create own data properties even for `__proto__`/`constructor`
 * keys — plain assignment would trigger the prototype's `__proto__` setter.
 * ONE helper for records, array clones, scalars and the llm seed; exported
 * so tests can prove setter resistance at the write itself.
 */
export const defineOwn = (target: object, key: string, value: unknown): void => {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
};

/** Guarded delete: `delete` must never follow the prototype chain. */
const deleteOwn = (target: Record<string, unknown>, key: string): void => {
  if (Object.hasOwn(target, key)) delete target[key];
};

const isSameJsonValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    // R19: own indices only — an inherited index is absent and a hole stays
    // a hole; `.every`/`b[index]` would visit the prototype chain.
    for (let i = 0; i < a.length; i += 1) {
      if (!isSameJsonValue(readOwn(a, i), readOwn(b, i))) return false;
    }
    return true;
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  for (const key of new Set([...Object.keys(aRecord), ...Object.keys(bRecord)])) {
    if (!isSameJsonValue(readOwn(aRecord, key), readOwn(bRecord, key))) return false;
  }
  return true;
};

/** Deep clone for JSON values; `undefined` passes through unchanged. */
const cloneJsonValue = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    const out = new Array<unknown>(value.length);
    // R19: own indices only — `.map` would clone an inherited index as own
    // data; a hole stays a hole, and each copied index is written as own
    // data (String(i) is the array-index key form) so no inherited numeric
    // setter can intercept the write. length is pre-sized by `new Array`.
    for (let i = 0; i < value.length; i += 1) {
      if (Object.hasOwn(value, i)) defineOwn(out, String(i), cloneJsonValue(value[i]));
    }
    return out;
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) defineOwn(out, key, cloneJsonValue(readOwn(value, key)));
    return out;
  }
  return value;
};

const isValidModelPair = (value: unknown): value is LlmModelPair =>
  isPlainRecord(value) &&
  typeof readOwn(value, 'provider') === 'string' &&
  typeof readOwn(value, 'model') === 'string';

const diffSubtreeLeaves = (
  baseline: unknown,
  desired: unknown,
  path: readonly string[],
  leaves: FrozenLeaf[],
): void => {
  if (isSameJsonValue(baseline, desired)) return;
  if (isPlainRecord(desired) && (baseline === undefined || isPlainRecord(baseline))) {
    // An absent-to-empty object is structural intent: child-level diffing
    // cannot represent it because there are no child keys. Nonempty object
    // additions still become leaves so remote siblings can survive a retry.
    if (baseline === undefined && Object.keys(desired).length === 0) {
      leaves.push({ path, original: undefined, desired: {} });
      return;
    }
    // A plain-object parent absent in the baseline is treated as {} so
    // additions become leaves instead of one wholesale replacement.
    const base = isPlainRecord(baseline) ? baseline : {};
    for (const key of new Set([...Object.keys(base), ...Object.keys(desired)])) {
      diffSubtreeLeaves(readOwn(base, key), readOwn(desired, key), [...path, key], leaves);
    }
    return;
  }
  leaves.push({ path, original: cloneJsonValue(baseline), desired: cloneJsonValue(desired) });
};

/**
 * Freeze the changed preference leaves between the pre-first-PUT snapshot and
 * the resolved patch. Omitting a top-level patch key is NOT deletion; within
 * a submitted subtree a missing key IS (the subtree is replaced wholesale).
 * `llm` is diffed only at its required leaves — the atomic default pair and
 * per-model thinking overrides (null ≡ absent at that boundary) — so a replay
 * can always rebuild a complete valid llm object; a non-record llm patch is
 * not representable as intent (it ships unchanged on the first PUT).
 * shortcut: llm patch keys other than defaultModel/thinking (e.g. legacy
 * extras) are not frozen intent, upgrade if the contract ever grows.
 */
export const freezePreferenceIntent = (
  resolved: Record<string, unknown>,
  baselinePreferences: Record<string, unknown> | undefined,
  options: { unchangedScalarKeysAreIntent?: boolean } = {},
): FrozenLeaf[] => {
  const baseline = baselinePreferences ?? {};
  const leaves: FrozenLeaf[] = [];
  for (const key of Object.keys(resolved)) {
    const desired = resolved[key];
    if (key === 'llm') {
      if (!isPlainRecord(desired)) continue;
      // The effective baseline for an absent or invalid stored subtree is the
      // registry default, so a UI-materialized default pair never becomes
      // false intent. Deep-cloned BEYOND cloneLlm's shallow copy (R19): leaf
      // originals must not share composites with the snapshot.
      const baselineLlmRaw = readOwn(baseline, 'llm');
      const baselineLlm: LlmPreferences = isLlmPreferences(baselineLlmRaw)
        ? (cloneJsonValue(baselineLlmRaw) as LlmPreferences)
        : createEmptyLlmPreferences();
      const desiredPair = readOwn(desired, 'defaultModel');
      if (
        isValidModelPair(desiredPair) &&
        !isSameJsonValue(baselineLlm.defaultModel, desiredPair)
      ) {
        leaves.push({
          path: ['llm', 'defaultModel'],
          original: baselineLlm.defaultModel,
          desired: cloneJsonValue(desiredPair),
        });
      }
      const desiredThinkingRaw = readOwn(desired, 'thinking');
      const desiredThinking = isPlainRecord(desiredThinkingRaw) ? desiredThinkingRaw : {};
      for (const modelId of new Set([
        ...Object.keys(baselineLlm.thinking),
        ...Object.keys(desiredThinking),
      ])) {
        // R19: thinking values normalize null → undefined on BOTH sides
        // before comparison, so a null baseline value equals absent.
        const desiredEffort = readOwn(desiredThinking, modelId);
        const baselineEffort = readOwn(baselineLlm.thinking, modelId);
        const desiredNorm = desiredEffort === null ? undefined : desiredEffort;
        const baselineNorm = baselineEffort === null ? undefined : baselineEffort;
        if (desiredNorm === undefined) {
          // null ≡ absent: deleting something already absent is no intent.
          if (baselineNorm !== undefined) {
            leaves.push({
              path: ['llm', 'thinking', modelId],
              original: baselineNorm,
              desired: undefined,
            });
          }
          continue;
        }
        if (!isSameJsonValue(baselineNorm, desiredNorm)) {
          leaves.push({
            path: ['llm', 'thinking', modelId],
            original: baselineNorm,
            desired: cloneJsonValue(desiredNorm),
          });
        }
      }
      continue;
    }
    if (
      options.unchangedScalarKeysAreIntent === true &&
      desired !== undefined &&
      !isPlainRecord(desired)
    ) {
      const baselineValue = readOwn(baseline, key);
      if (isSameJsonValue(baselineValue, desired)) {
        // A scalar key in an object patch is complete value intent even when
        // it equals the stale baseline; composites still diff to leaves so
        // remote sibling keys can merge.
        leaves.push({
          path: [key],
          original: cloneJsonValue(baselineValue),
          desired: cloneJsonValue(desired),
        });
        continue;
      }
    }
    diffSubtreeLeaves(readOwn(baseline, key), desired, [key], leaves);
  }
  return leaves;
};

const readPath = (node: unknown, path: readonly string[]): unknown => {
  let current = node;
  for (const key of path) {
    // Own-property descent: an inherited-only parent is absent, never a
    // node to read through or write into.
    if (!isPlainRecord(current) || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return current;
};

/**
 * Apply non-LLM leaves to a PRIVATE deep clone of the fresh preferences;
 * missing parents are created for additions. A non-object in the way fails
 * the apply — reported by the caller, never silently dropped or counted as
 * written.
 */
const applyLeaves = (target: Record<string, unknown>, leaves: readonly FrozenLeaf[]): boolean => {
  for (const leaf of leaves) {
    if (leaf.path[0] === 'llm') continue; // applied to the seeded llm subtree
    let node = target;
    let failed = false;
    for (let depth = 0; depth < leaf.path.length - 1; depth += 1) {
      const key = leaf.path[depth] as string;
      const child = readOwn(node, key);
      if (isPlainRecord(child)) {
        node = child;
      } else if (child === undefined && leaf.desired !== undefined) {
        const created: Record<string, unknown> = {};
        defineOwn(node, key, created);
        node = created;
      } else {
        failed = true; // non-object in the way, or nothing to delete
        break;
      }
    }
    if (failed) return false;
    const lastKey = leaf.path[leaf.path.length - 1] as string;
    if (leaf.desired === undefined) deleteOwn(node, lastKey);
    else defineOwn(node, lastKey, cloneJsonValue(leaf.desired));
  }
  return true;
};

const applyLlmLeaves = (seed: LlmPreferences, leaves: readonly FrozenLeaf[]): void => {
  for (const leaf of leaves) {
    if (leaf.path[0] !== 'llm' || leaf.path.length === 1) continue;
    if (leaf.path[1] === 'defaultModel') {
      defineOwn(seed, 'defaultModel', cloneJsonValue(leaf.desired) as LlmModelPair);
    } else if (leaf.path[1] === 'thinking') {
      const modelId = String(leaf.path[2]);
      if (leaf.desired === undefined) deleteOwn(seed.thinking, modelId);
      else defineOwn(seed.thinking, modelId, cloneJsonValue(leaf.desired));
    }
  }
};

const normalizeFrozenLeafValue = (leaf: FrozenLeaf, value: unknown): unknown =>
  leaf.path[0] === 'llm' && leaf.path[1] === 'thinking' && value === null ? undefined : value;

const freshLeafValue = (
  leaf: FrozenLeaf,
  freshPreferences: Record<string, unknown> | undefined,
): unknown => {
  const freshLlmRaw = freshPreferences === undefined ? undefined : readOwn(freshPreferences, 'llm');
  const freshEffectiveLlm: LlmPreferences = isLlmPreferences(freshLlmRaw)
    ? (cloneJsonValue(freshLlmRaw) as LlmPreferences)
    : createEmptyLlmPreferences();
  const value =
    leaf.path[0] === 'llm'
      ? readPath(freshEffectiveLlm, leaf.path.slice(1))
      : readPath(freshPreferences, leaf.path);
  return normalizeFrozenLeafValue(leaf, value);
};

/** Whether a fresh preference snapshot already carries the frozen leaf's desired value. */
export const isFrozenLeafSatisfied = (
  leaf: FrozenLeaf,
  freshPreferences: Record<string, unknown> | undefined,
): boolean =>
  isSameJsonValue(
    freshLeafValue(leaf, freshPreferences),
    normalizeFrozenLeafValue(leaf, leaf.desired),
  );

/**
 * Decide the one 409 retry from frozen intent against the fresh baseline:
 * refuse LLM intent on an unmarked snapshot before any comparison (its
 * effective default could make the change look satisfied), refuse overlap on
 * a third value, drop satisfied leaves, and emit either a full preferences
 * PUT with a fresh CAS token, a scalar-only PUT, or no PUT at all. Scalars
 * are never overlap-checked: only fields that actually changed against the
 * original pre-first-PUT snapshot are resent.
 */
export const planRetry = (input: {
  leaves: readonly FrozenLeaf[];
  submittedScalars: Record<string, unknown>;
  originalScalars: Record<string, unknown>;
  freshScalars: Record<string, unknown>;
  freshPreferences: Record<string, unknown> | undefined;
  freshPreferencesVersion: string | null | undefined;
  freshMarked: boolean;
}): RetryPlan => {
  const {
    leaves,
    submittedScalars,
    originalScalars,
    freshScalars,
    freshPreferences,
    freshPreferencesVersion,
    freshMarked,
  } = input;
  if (!freshMarked && leaves.some((leaf) => leaf.path[0] === 'llm')) {
    // Never replay an LLM change derived from an incomplete read.
    return { kind: 'refuse', message: LLM_RELOAD_REQUIRED_MESSAGE };
  }
  const freshLlmRaw = freshPreferences === undefined ? undefined : readOwn(freshPreferences, 'llm');
  // Deep-cloned BEYOND cloneLlm's shallow copy (R19): the replayed seed must
  // not share composite entries with the input snapshot.
  const freshEffectiveLlm: LlmPreferences = isLlmPreferences(freshLlmRaw)
    ? (cloneJsonValue(freshLlmRaw) as LlmPreferences)
    : createEmptyLlmPreferences();
  const outstanding: FrozenLeaf[] = [];
  for (const leaf of leaves) {
    // R19: thinking values normalize null → undefined before comparison, so
    // a desired deletion is satisfied by an absent OR null remote value.
    const freshNorm = freshLeafValue(leaf, freshPreferences);
    if (isFrozenLeafSatisfied(leaf, freshPreferences)) continue; // already satisfied
    if (!isSameJsonValue(freshNorm, normalizeFrozenLeafValue(leaf, leaf.original))) {
      // The remote moved this leaf to a third value: refuse rather than
      // overwrite a concurrent edit.
      return { kind: 'refuse', message: PREFERENCES_CONFLICT_MESSAGE };
    }
    outstanding.push(leaf);
  }
  const changedScalars: Record<string, unknown> = {};
  for (const key of RETRY_SCALAR_KEYS) {
    if (!Object.hasOwn(submittedScalars, key)) continue;
    const submitted = readOwn(submittedScalars, key);
    // R22: JSON.stringify drops undefined values, so a submitted undefined
    // scalar (e.g. an empty username input) never reached the wire on the
    // first PUT and is not intent for the replay.
    if (submitted === undefined) continue;
    // R19: originals are read own-property only (an inherited value is
    // absent → changed) and the payload is written as own data so an
    // inherited setter cannot intercept.
    if (
      !isSameJsonValue(submitted, readOwn(originalScalars, key)) &&
      !isSameJsonValue(submitted, readOwn(freshScalars, key))
    ) {
      defineOwn(changedScalars, key, submitted);
    }
  }
  if (outstanding.length === 0) {
    return Object.keys(changedScalars).length > 0
      ? { kind: 'put', scalars: changedScalars }
      : { kind: 'skip' };
  }
  const llmOutstanding = outstanding.some((leaf) => leaf.path[0] === 'llm');
  const preferences = cloneJsonValue(freshPreferences ?? {}) as Record<string, unknown>;
  if (llmOutstanding) {
    // Seed a complete valid llm subtree from the fresh effective view; real
    // LLM intent always replaces it wholesale.
    const seed = cloneLlm(freshEffectiveLlm);
    applyLlmLeaves(seed, outstanding);
    if (Object.keys(seed.thinking).length > MAX_LLM_THINKING_OVERRIDES) {
      // The merged remote state plus explicit intent cannot validate; dropping
      // either side would silently overwrite a concurrent edit.
      return { kind: 'refuse', message: PREFERENCES_CONFLICT_MESSAGE };
    }
    // R19: own-data write so an inherited setter cannot intercept.
    defineOwn(preferences, 'llm', seed);
  } else {
    // Unrelated writes omit llm so the API keeps the raw stored subtree.
    deleteOwn(preferences, 'llm');
  }
  if (!applyLeaves(preferences, outstanding)) {
    return { kind: 'refuse', message: PREFERENCES_CONFLICT_MESSAGE };
  }
  return {
    kind: 'put',
    preferences,
    expectedPreferencesVersion: freshPreferencesVersion ?? null,
    llmWriteContract: freshMarked && llmOutstanding,
    scalars: changedScalars,
  };
};
