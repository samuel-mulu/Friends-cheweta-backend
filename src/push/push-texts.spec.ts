import { noticeForNotification, pushContent, pushLanguage } from './push-texts';
import { PUSH_LANGUAGES, PushNotice } from './push.types';

describe('push texts', () => {
  const notices: PushNotice[] = [
    { kind: 'DEPOSIT_APPROVED', entityId: 'd1' },
    { kind: 'DEPOSIT_REJECTED', entityId: 'd1' },
    { kind: 'WITHDRAWAL_PAID', entityId: 'w1' },
    { kind: 'WITHDRAWAL_REJECTED', entityId: 'w1' },
    { kind: 'MATCH_RESULT', matchId: 'm1', outcome: 'WON' },
    { kind: 'MATCH_RESULT', matchId: 'm1', outcome: 'DRAW' },
    { kind: 'MATCH_RESULT', matchId: 'm1', outcome: 'FINISHED' },
    { kind: 'SUPPORT_REPLY', feedbackId: 'f1' },
  ];

  it.each(PUSH_LANGUAGES)('has a title and body for every fixed notice in %s', (language) => {
    for (const notice of notices) {
      const content = pushContent(notice, language);
      expect(content.title.length).toBeGreaterThan(0);
      expect(content.body.length).toBeGreaterThan(0);
      expect(content.data.kind).toBe(notice.kind);
    }
  });

  it('writes each language in its own words', () => {
    const notice: PushNotice = { kind: 'DEPOSIT_APPROVED', entityId: 'd1' };
    const titles = PUSH_LANGUAGES.map((language) => pushContent(notice, language).title);
    expect(new Set(titles).size).toBe(4);
    expect(pushContent(notice, 'am').title).toBe('ገቢዎ ጸድቋል');
  });

  it('sends ids, never a screen path, and only strings', () => {
    const content = pushContent({ kind: 'MATCH_RESULT', matchId: 'm1', outcome: 'WON' }, 'en');
    expect(content.data).toEqual({ kind: 'MATCH_RESULT', matchId: 'm1' });
    expect(content.tag).toBe('match:m1');
  });

  it('keeps chat and notices as written, cut short on a character boundary', () => {
    const chat = pushContent(
      { kind: 'CHAT_MESSAGE', senderId: 'u1', senderName: 'Selam', text: 'ሰላም '.repeat(60) },
      'en',
    );
    expect(chat.title).toBe('Selam');
    expect(Array.from(chat.body)).toHaveLength(140);
    expect(chat.body.endsWith('…')).toBe(true);
    expect(chat.tag).toBe('chat:u1');

    const notice = pushContent(
      { kind: 'BROADCAST', broadcastId: 'b1', title: 'New games', body: 'Bingo soon' },
      'om',
    );
    expect(notice).toMatchObject({ title: 'New games', body: 'Bingo soon', tag: 'broadcast:b1' });
  });

  it('falls back to Amharic for an unknown language', () => {
    expect(pushLanguage('fr')).toBe('am');
    expect(pushLanguage(null)).toBe('am');
    expect(pushLanguage('ti')).toBe('ti');
  });

  describe('which in-app notifications also push', () => {
    it('payments, by their own type', () => {
      expect(noticeForNotification('WITHDRAWAL_PAID', { entityId: 'w1' })).toEqual({
        kind: 'WITHDRAWAL_PAID',
        entityId: 'w1',
      });
      expect(noticeForNotification('DEPOSIT_APPROVED', {})).toBeNull();
    });

    it('match results: won only for first place without a draw', () => {
      expect(
        noticeForNotification('MATCH_RESULT', { matchId: 'm', position: 1, draw: false }),
      ).toMatchObject({ outcome: 'WON' });
      expect(
        noticeForNotification('MATCH_RESULT', { matchId: 'm', position: 1, draw: true }),
      ).toMatchObject({ outcome: 'DRAW' });
      expect(
        noticeForNotification('MATCH_RESULT', { matchId: 'm', position: 3, draw: false }),
      ).toMatchObject({ outcome: 'FINISHED' });
    });

    it('nothing else', () => {
      expect(noticeForNotification('SOMETHING_NEW', { entityId: 'x' })).toBeNull();
    });
  });
});
