import { JwtService } from '@nestjs/jwt';
import { MatchSource, MatchStatus } from '../../generated/prisma/enums';
import { VoiceService } from './voice.service';

const SECRET = 'livekit-test-secret-livekit-test-secret';

function harness(match: Record<string, unknown> | null, env: Record<string, string | undefined> = {}) {
  const values: Record<string, string | undefined> = {
    LIVEKIT_URL: 'wss://voice.example.com',
    LIVEKIT_API_KEY: 'APIkey',
    LIVEKIT_API_SECRET: SECRET,
    ...env,
  };
  const prisma = { match: { findUnique: jest.fn(async () => match) } };
  const config = { get: (key: string) => values[key] };
  return new VoiceService(prisma as any, config as any);
}

const match = (over: Record<string, unknown> = {}) => ({
  status: MatchStatus.PLAYING,
  source: MatchSource.CHALLENGE,
  game: { settings: null },
  gameMode: { playerCount: 2, rulesVersion: 'LUDO_CLASSIC_V3' },
  participants: [{ userId: 'a' }, { userId: 'b' }],
  ...over,
});

const me = { id: 'a', fullName: 'Abel Tesfaye' };

describe('VoiceService (LiveKit tickets)', () => {
  it('a player gets a ticket to speak and listen in the match room', async () => {
    const ticket = await harness(match()).ticket(me, 'm1');
    expect(ticket).toMatchObject({ url: 'wss://voice.example.com', room: 'match-m1', canSpeak: true });
    const claims = new JwtService().verify(ticket.token, { secret: SECRET });
    expect(claims).toMatchObject({
      iss: 'APIkey',
      sub: 'a',
      name: 'Abel Tesfaye',
      video: { room: 'match-m1', roomJoin: true, canSubscribe: true, canPublish: true },
    });
  });

  it('a player gets a ticket before their socket joined the room; a stranger does not', async () => {
    expect((await harness(match()).ticket(me, 'm1', false)).canSpeak).toBe(true);
    await expect(harness(match()).ticket({ id: 'x', fullName: 'X' }, 'm1', false)).rejects.toMatchObject({
      response: { code: 'PLAYER_NOT_IN_MATCH' },
    });
  });

  it('a Karta table watcher only listens', async () => {
    const table = match({ gameMode: { playerCount: 4, rulesVersion: 'KARTA_TABLE_V1' } });
    const ticket = await harness(table).ticket({ id: 'c', fullName: 'Chala' }, 'm1');
    expect(ticket.canSpeak).toBe(false);
    expect(new JwtService().verify(ticket.token, { secret: SECRET }).video.canPublish).toBe(false);
  });

  it('no voice without the LiveKit settings, in practice, after the match, or when the admin turned it off', async () => {
    await expect(harness(match(), { LIVEKIT_API_SECRET: undefined }).ticket(me, 'm1')).rejects.toMatchObject({
      response: { code: 'VOICE_NOT_CONFIGURED' },
    });
    for (const off of [
      match({ source: MatchSource.PRACTICE }),
      match({ status: MatchStatus.FINISHED }),
      match({ game: { settings: { voice: { enabled: false } } } }),
    ]) {
      await expect(harness(off).ticket(me, 'm1')).rejects.toMatchObject({ response: { code: 'VOICE_OFF' } });
    }
  });

  it('3–4 player Ludo rooms: off by default, on when the admin allows rooms', async () => {
    const room = (voice?: unknown) =>
      match({ gameMode: { playerCount: 4, rulesVersion: 'LUDO_CLASSIC_V3' }, game: { settings: voice ? { voice } : null } });
    await expect(harness(room()).ticket(me, 'm1')).rejects.toMatchObject({ response: { code: 'VOICE_OFF' } });
    expect((await harness(room({ rooms: true })).ticket(me, 'm1')).canSpeak).toBe(true);
  });
});
