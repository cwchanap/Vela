// Shared types used across the application
// Canonical defaults for optional UserPreferences fields
export { DEFAULT_DAILY_LESSON_GOAL, DEFAULT_LESSON_DURATION_MINUTES } from '@vela/common';

import type { LlmPreferences } from '@vela/common';
export type { LlmPreferences } from '@vela/common';

export interface UserPreferences {
  dailyGoal: number;
  /**
   * Optional daily lesson count goal.
   * When undefined, use DEFAULT_DAILY_LESSON_GOAL.
   */
  dailyLessonGoal?: number;
  /**
   * Optional preferred lesson duration in minutes.
   * When undefined, use DEFAULT_LESSON_DURATION_MINUTES.
   */
  lessonDurationMinutes?: number;
  difficulty: 'Beginner' | 'Intermediate' | 'Advanced';
  notifications: boolean;
  todayStudyTime?: number;
  // Theme preferences
  darkMode?: boolean;
  // Per-user LLM preferences; the provider union is the shared LLM_PROVIDERS tuple
  llm?: LlmPreferences;
}

export interface ChatContext {
  [key: string]: unknown;
}

export interface Profile {
  id: string;
  username: string | null;
  email: string | null;
  avatar_url: string | null;
  native_language: string;
  current_level: number;
  total_experience: number;
  learning_streak: number;
  last_activity: string | null;
  preferences: UserPreferences;
  preferences_version?: string | null;
  /**
   * Server-owned monotonic snapshot counter. Orders client-visible profile
   * snapshots; clients must never send it (the API rejects it with 400).
   */
  profile_revision: number;
  /** Client-internal rollback marker: the API response omitted the revision. */
  profile_revision_unavailable?: boolean | undefined;
  // Response-only rollout marker: this snapshot is a complete sanitized LLM
  // view. Never sent as a stored preference.
  preferences_read_contract?: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProfileInsert {
  id: string;
  username?: string | null;
  email?: string | null;
  avatar_url?: string | null;
  native_language?: string;
  current_level?: number;
  total_experience?: number;
  learning_streak?: number;
  last_activity?: string | null;
  preferences?: UserPreferences;
  created_at?: string;
  updated_at?: string;
}
