/**
 * Ludo animation timings the admin can tune (seconds, or × for speeds). The
 * app plays every board moment for this long; `default` is the recommended
 * value, used whenever the admin has not set one. One list, read by the admin
 * page (labels, ranges) and the app (values).
 */
export type LudoMotionField = {
  key: string;
  label: string;
  group: 'Moves' | 'Send-back' | 'Turns' | 'Messages' | 'Catch-up';
  /** Recommended value. */
  default: number;
  min: number;
  max: number;
  unit: 's' | 'x';
  hint: string;
};

export const LUDO_MOTION_FIELDS: readonly LudoMotionField[] = [
  {
    key: 'stepSeconds',
    label: 'One square (hop)',
    group: 'Moves',
    default: 0.13,
    min: 0.08,
    max: 0.6,
    unit: 's',
    hint: 'A 6-square move takes 6 hops plus the landing.',
  },
  {
    key: 'settleSeconds',
    label: 'Landing settle',
    group: 'Moves',
    default: 0.08,
    min: 0,
    max: 0.6,
    unit: 's',
    hint: 'The token settles on its square after the last hop.',
  },
  {
    key: 'diceSeconds',
    label: 'Dice roll',
    group: 'Moves',
    default: 0.5,
    min: 0.3,
    max: 2,
    unit: 's',
    hint: 'The die tumbles before its face shows.',
  },
  {
    key: 'homeSeconds',
    label: 'Token reaches home',
    group: 'Moves',
    default: 0.7,
    min: 0.2,
    max: 2,
    unit: 's',
    hint: 'Older apps only: the burst when a token arrives home. New apps have none.',
  },
  {
    key: 'captureHitSeconds',
    label: 'Send-back: hit and confused',
    group: 'Send-back',
    default: 1,
    min: 0,
    max: 1,
    unit: 's',
    hint: 'The captured token is bumped, then staggers about confused, before it leaves.',
  },
  {
    key: 'captureFlightSeconds',
    label: 'Send-back: flight home',
    group: 'Send-back',
    default: 0.65,
    min: 0.2,
    max: 2,
    unit: 's',
    hint: 'The captured token arcs back to its yard.',
  },
  {
    key: 'turnSeconds',
    label: 'Turn passes',
    group: 'Turns',
    default: 0.25,
    min: 0,
    max: 1.5,
    unit: 's',
    hint: 'A beat before the next player is highlighted.',
  },
  {
    key: 'extraRollSeconds',
    label: 'Extra roll',
    group: 'Turns',
    default: 0.4,
    min: 0,
    max: 1.5,
    unit: 's',
    hint: 'The "+1 roll" after a six, a capture or a token home.',
  },
  {
    key: 'noticeSeconds',
    label: 'No move / three sixes',
    group: 'Messages',
    default: 1.4,
    min: 0.5,
    max: 4,
    unit: 's',
    hint: 'How long the message stays on the board.',
  },
  {
    key: 'outSeconds',
    label: 'Player out',
    group: 'Messages',
    default: 1.8,
    min: 0.5,
    max: 4,
    unit: 's',
    hint: 'Skipped a capture (loses), resigned or forfeited.',
  },
  {
    key: 'catchUpAfterSeconds',
    label: 'Catch up after a backlog of',
    group: 'Catch-up',
    default: 4,
    min: 1,
    max: 15,
    unit: 's',
    hint: 'Only after a reconnect or the app coming back. Messages never speed up.',
  },
  {
    key: 'catchUpSpeed',
    label: 'Catch-up speed',
    group: 'Catch-up',
    default: 1.6,
    min: 1,
    max: 3,
    unit: 'x',
    hint: 'How much faster a backlog plays.',
  },
  {
    key: 'fastModeSpeed',
    label: '"Fast animations" setting',
    group: 'Catch-up',
    default: 0.75,
    min: 0.4,
    max: 1,
    unit: 'x',
    hint: 'Share of normal time for players who turn on fast animations.',
  },
];

export type LudoMotionValues = Record<string, number>;

export const LUDO_MOTION_DEFAULTS: LudoMotionValues = Object.fromEntries(
  LUDO_MOTION_FIELDS.map((field) => [field.key, field.default]),
);

/** Stored values on top of the recommended ones; unknown or out-of-range values are ignored. */
export function resolveLudoMotion(stored: unknown): LudoMotionValues {
  const raw = stored && typeof stored === 'object' ? (stored as Record<string, unknown>) : {};
  const values: LudoMotionValues = { ...LUDO_MOTION_DEFAULTS };
  for (const field of LUDO_MOTION_FIELDS) {
    const value = raw[field.key];
    if (
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= field.min &&
      value <= field.max
    ) {
      values[field.key] = value;
    }
  }
  return values;
}

/** Problems with an admin's update (unknown key or out of range); empty when valid. */
export function ludoMotionProblems(update: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const [key, value] of Object.entries(update)) {
    const field = LUDO_MOTION_FIELDS.find((f) => f.key === key);
    if (!field) {
      problems.push(`Unknown setting: ${key}.`);
    } else if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value < field.min ||
      value > field.max
    ) {
      problems.push(
        `${field.label}: choose ${field.min}–${field.max} ${field.unit === 's' ? 'seconds' : '×'}.`,
      );
    }
  }
  return problems;
}
