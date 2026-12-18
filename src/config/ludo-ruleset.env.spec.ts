import { validateEnv } from './env';

const BASE = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'b'.repeat(32),
};

describe('LUDO_RULESET', () => {
  it('defaults to LEGACY (TRADITIONAL stays off until enabled)', () => {
    expect(validateEnv({ ...BASE }).LUDO_RULESET).toBe('LEGACY');
  });

  it('accepts TRADITIONAL with a start time and rejects anything else', () => {
    const env = validateEnv({
      ...BASE,
      LUDO_RULESET: 'TRADITIONAL',
      LUDO_RULESET_SINCE: '2026-12-10T00:00:00Z',
    });
    expect(env.LUDO_RULESET).toBe('TRADITIONAL');
    expect(env.LUDO_RULESET_SINCE?.toISOString()).toBe('2026-12-10T00:00:00.000Z');
    expect(() => validateEnv({ ...BASE, LUDO_RULESET: 'X' })).toThrow(/LUDO_RULESET/);
  });

  it('TRADITIONAL without a start time is refused (rules must follow from match creation)', () => {
    expect(() => validateEnv({ ...BASE, LUDO_RULESET: 'TRADITIONAL' })).toThrow(
      /LUDO_RULESET_SINCE/,
    );
  });
});

describe('LUDO_FIRST_ENTRY_PRACTICE (practice experiment)', () => {
  it('is off by default and when empty; only true or false is accepted', () => {
    expect(validateEnv({ ...BASE }).LUDO_FIRST_ENTRY_PRACTICE).toBe(false);
    for (const [value, on] of [
      ['', false],
      ['false', false],
      ['true', true],
    ] as const) {
      expect(
        validateEnv({ ...BASE, LUDO_FIRST_ENTRY_PRACTICE: value }).LUDO_FIRST_ENTRY_PRACTICE,
      ).toBe(on);
    }
    expect(() => validateEnv({ ...BASE, LUDO_FIRST_ENTRY_PRACTICE: 'yes' })).toThrow(
      /LUDO_FIRST_ENTRY_PRACTICE/,
    );
  });

  it('live matches can never be configured with the experiment', () => {
    expect(() =>
      validateEnv({
        ...BASE,
        LUDO_RULESET: 'FIRST_ENTRY_V1',
        LUDO_RULESET_SINCE: '2026-12-10T00:00:00Z',
      }),
    ).toThrow(/LUDO_RULESET/);
  });
});
