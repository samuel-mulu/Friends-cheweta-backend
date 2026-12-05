import { ludoRulesetFor, ludoYardTriesOf } from './ludo-ruleset.config';

const config = (values: Record<string, unknown>) => ({ get: (key: string) => values[key] }) as any;
const SINCE = new Date('2026-12-10T00:00:00Z');

describe('ludoRulesetFor (the rule set a new match is created with)', () => {
  it('LEGACY by default and without config', () => {
    expect(ludoRulesetFor(undefined, new Date())).toBe('LEGACY');
    expect(ludoRulesetFor(config({}), new Date())).toBe('LEGACY');
    expect(
      ludoRulesetFor(
        config({ LUDO_RULESET: 'LEGACY', LUDO_RULESET_SINCE: SINCE }),
        new Date('2027-01-01'),
      ),
    ).toBe('LEGACY');
  });

  it('TRADITIONAL only with a start time, and only from that time', () => {
    const on = config({ LUDO_RULESET: 'TRADITIONAL', LUDO_RULESET_SINCE: SINCE });
    expect(ludoRulesetFor(on, new Date('2026-12-09T23:59:59Z'))).toBe('LEGACY');
    expect(ludoRulesetFor(on, SINCE)).toBe('TRADITIONAL');
    expect(ludoRulesetFor(config({ LUDO_RULESET: 'TRADITIONAL' }), new Date('2027-01-01'))).toBe(
      'LEGACY',
    );
  });

  it('yard tries shown in the lobby follow the rule set', () => {
    expect(ludoYardTriesOf('LEGACY')).toBe(3);
    expect(ludoYardTriesOf('TRADITIONAL')).toBe(1);
  });
});
