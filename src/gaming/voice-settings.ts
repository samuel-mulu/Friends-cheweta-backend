/**
 * Live voice in matches, per game (admin: Voice chat). Stored in
 * `Game.settings.voice`; missing values use the recommended defaults: on for
 * every game, off in 3–4 player Ludo rooms (players there could team up).
 */
export type VoiceSettings = {
  /** Voice in this game's matches. */
  enabled: boolean;
  /** Ludo only: voice in 3–4 player rooms too. */
  rooms: boolean;
};

export const VOICE_DEFAULTS: VoiceSettings = { enabled: true, rooms: false };

export function resolveVoice(stored: unknown): VoiceSettings {
  const raw = stored && typeof stored === 'object' ? (stored as Record<string, unknown>) : {};
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : VOICE_DEFAULTS.enabled,
    rooms: typeof raw.rooms === 'boolean' ? raw.rooms : VOICE_DEFAULTS.rooms,
  };
}

/** Whether a match of this game and size may use voice. */
export function voiceAllowed(settings: VoiceSettings, playerCount: number): boolean {
  return settings.enabled && (playerCount <= 2 || settings.rooms);
}
