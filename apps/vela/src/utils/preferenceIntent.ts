import type { LlmEffort, LlmModelPair, LlmPreferences } from '@vela/common';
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

const isSameJsonValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => isSameJsonValue(item, b[index]))
    );
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  return (
    Object.keys(aRecord).every((key) => isSameJsonValue(aRecord[key], bRecord[key])) &&
    Object.keys(bRecord).every((key) => isSameJsonValue(aRecord[key], bRecord[key]))
  );
};

/** Deep clone for JSON values; `undefined` passes through unchanged. */
const cloneJsonValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) out[key] = cloneJsonValue(value[key]);
    return out;
  }
  return value;
};

const isValidModelPair = (value: unknown): value is LlmModelPair =>
  isPlainRecord(value) && typeof value.provider === 'string' && typeof value.model === 'string';

const diffSubtreeLeaves = (
  baseline: unknown,
  desired: unknown,
  path: readonly string[],
  leaves: FrozenLeaf[],
): void => {
  if (isSameJsonValue(baseline, desired)) return;
  if (isPlainRecord(desired) && (baseline === undefined || isPlainRecord(baseline))) {
    // A plain-object parent absent in the baseline is treated as {} so
    // additions become leaves instead of one wholesale replacement.
    const base = isPlainRecord(baseline) ? baseline : {};
    for (const key of new Set([...Object.keys(base), ...Object.keys(desired)])) {
      diffSubtreeLeaves(base[key], desired[key], [...path, key], leaves);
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
): FrozenLeaf[] => {
  const baseline = baselinePreferences ?? {};
  const leaves: FrozenLeaf[] = [];
  for (const key of Object.keys(resolved)) {
    const desired = resolved[key];
    if (key === 'llm') {
      if (!isPlainRecord(desired)) continue;
      // The effective baseline for an absent or invalid stored subtree is the
      // registry default, so a UI-materialized default pair never becomes
      // false intent. Cloned: the leaves must not reference the snapshot.
      const baselineLlm = isLlmPreferences(baseline.llm)
        ? cloneLlm(baseline.llm)
        : createEmptyLlmPreferences();
      if (
        isValidModelPair(desired.defaultModel) &&
        !isSameJsonValue(baselineLlm.defaultModel, desired.defaultModel)
      ) {
        leaves.push({
          path: ['llm', 'defaultModel'],
          original: baselineLlm.defaultModel,
          desired: cloneJsonValue(desired.defaultModel),
        });
      }
      const desiredThinking = isPlainRecord(desired.thinking) ? desired.thinking : {};
      for (const modelId of new Set([
        ...Object.keys(baselineLlm.thinking),
        ...Object.keys(desiredThinking),
      ])) {
        const desiredEffort = desiredThinking[modelId];
        const baselineEffort = baselineLlm.thinking[modelId];
        if (desiredEffort === null || desiredEffort === undefined) {
          // null ≡ absent: deleting something already absent is no intent.
          if (baselineEffort !== undefined && baselineEffort !== null) {
            leaves.push({
              path: ['llm', 'thinking', modelId],
              original: baselineEffort,
              desired: undefined,
            });
          }
          continue;
        }
        if (!isSameJsonValue(baselineEffort, desiredEffort)) {
          leaves.push({
            path: ['llm', 'thinking', modelId],
            original: baselineEffort,
            desired: cloneJsonValue(desiredEffort),
          });
        }
      }
      continue;
    }
    diffSubtreeLeaves(baseline[key], desired, [key], leaves);
  }
  return leaves;
};

const readPath = (node: unknown, path: readonly string[]): unknown => {
  let current = node;
  for (const key of path) {
    if (!isPlainRecord(current)) return undefined;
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
      const child = node[key];
      if (isPlainRecord(child)) {
        node = child;
      } else if (child === undefined && leaf.desired !== undefined) {
        const created: Record<string, unknown> = {};
        node[key] = created;
        node = created;
      } else {
        failed = true; // non-object in the way, or nothing to delete
        break;
      }
    }
    if (failed) return false;
    const lastKey = leaf.path[leaf.path.length - 1] as string;
    if (leaf.desired === undefined) delete node[lastKey];
    else node[lastKey] = leaf.desired;
  }
  return true;
};

const applyLlmLeaves = (seed: LlmPreferences, leaves: readonly FrozenLeaf[]): void => {
  for (const leaf of leaves) {
    if (leaf.path[0] !== 'llm' || leaf.path.length === 1) continue;
    if (leaf.path[1] === 'defaultModel') {
      seed.defaultModel = leaf.desired as LlmModelPair;
    } else if (leaf.path[1] === 'thinking') {
      const modelId = String(leaf.path[2]);
      if (leaf.desired === undefined) delete seed.thinking[modelId];
      else seed.thinking[modelId] = leaf.desired as LlmEffort;
    }
  }
};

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
  freshPreferences: Record<string, unknown> | undefined;
  freshPreferencesVersion: string | null | undefined;
  freshMarked: boolean;
}): RetryPlan => {
  const {
    leaves,
    submittedScalars,
    originalScalars,
    freshPreferences,
    freshPreferencesVersion,
    freshMarked,
  } = input;
  if (!freshMarked && leaves.some((leaf) => leaf.path[0] === 'llm')) {
    // Never replay an LLM change derived from an incomplete read.
    return { kind: 'refuse', message: LLM_RELOAD_REQUIRED_MESSAGE };
  }
  const freshEffectiveLlm = isLlmPreferences(freshPreferences?.llm)
    ? freshPreferences.llm
    : createEmptyLlmPreferences();
  const outstanding: FrozenLeaf[] = [];
  for (const leaf of leaves) {
    const freshValue =
      leaf.path[0] === 'llm'
        ? readPath(freshEffectiveLlm, leaf.path.slice(1))
        : readPath(freshPreferences, leaf.path);
    if (isSameJsonValue(freshValue, leaf.desired)) continue; // already satisfied
    if (!isSameJsonValue(freshValue, leaf.original)) {
      // The remote moved this leaf to a third value: refuse rather than
      // overwrite a concurrent edit.
      return { kind: 'refuse', message: PREFERENCES_CONFLICT_MESSAGE };
    }
    outstanding.push(leaf);
  }
  const changedScalars: Record<string, unknown> = {};
  for (const key of RETRY_SCALAR_KEYS) {
    if (!Object.hasOwn(submittedScalars, key)) continue;
    if (!isSameJsonValue(submittedScalars[key], originalScalars[key])) {
      changedScalars[key] = submittedScalars[key];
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
    preferences.llm = seed;
  } else {
    // Unrelated writes omit llm so the API keeps the raw stored subtree.
    delete preferences.llm;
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
