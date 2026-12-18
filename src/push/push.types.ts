/** The app's languages: each phone gets its pushes in the one it uses. */
export const PUSH_LANGUAGES = ['en', 'am', 'ti', 'om'] as const;
export type PushLanguage = (typeof PUSH_LANGUAGES)[number];

/** Phones register with one of these. */
export const PUSH_PLATFORMS = ['android', 'ios'] as const;
export type PushPlatform = (typeof PUSH_PLATFORMS)[number];

/**
 * What happened, with what its text needs. The app opens the right screen
 * from `kind` and the ids; it never follows a path sent in a push.
 */
export type PushNotice =
  | {
      kind: 'DEPOSIT_APPROVED' | 'DEPOSIT_REJECTED' | 'WITHDRAWAL_PAID' | 'WITHDRAWAL_REJECTED';
      entityId: string;
    }
  | { kind: 'MATCH_RESULT'; matchId: string; outcome: 'WON' | 'DRAW' | 'FINISHED' }
  | { kind: 'CHAT_MESSAGE'; senderId: string; senderName: string; text: string }
  | { kind: 'BROADCAST'; broadcastId: string; title: string; body: string }
  | { kind: 'SUPPORT_REPLY'; feedbackId: string };

/** One push, ready for Firebase. */
export interface PushContent {
  title: string;
  body: string;
  /** For the app on tap: `kind` and the ids (strings only, as Firebase wants). */
  data: Record<string, string>;
  /** A newer push with the same tag replaces the older one on the phone. */
  tag: string;
  /** Not delivered after this (a phone that stays off). */
  ttlSeconds: number;
}

/** What one Firebase call did. */
export interface PushBatchResult {
  sent: number;
  failed: number;
  /** Tokens Firebase says are gone (app removed, data cleared): delete them. */
  staleTokens: string[];
  failureCodes: Record<string, number>;
}
