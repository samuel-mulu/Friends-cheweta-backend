import { PUSH_LANGUAGES, PushContent, PushLanguage, PushNotice } from './push.types';

type Texts = Record<PushLanguage, [title: string, body: string]>;

const HOUR = 3600;
const DAY = 24 * HOUR;

/**
 * The fixed texts, in the app's four languages.
 * New wording: Amharic, Tigrinya and Oromo need a native speaker's review.
 */
const TEXTS = {
  DEPOSIT_APPROVED: {
    en: ['Deposit approved', 'Your money is in your wallet.'],
    am: ['ገቢዎ ጸድቋል', 'ገንዘብዎ ቦርሳዎ ውስጥ ገብቷል።'],
    ti: ['ምእታውካ ጸዲቑ', 'ገንዘብካ ናብ ቦርሳኻ ኣትዩ።'],
    om: ["Galchiin keessan mirkanaa'eera", 'Maallaqni keessan waalleetii keessan seeneera.'],
  },
  DEPOSIT_REJECTED: {
    en: ['Deposit not approved', 'Open the app to see why.'],
    am: ['ገቢዎ አልጸደቀም', 'ምክንያቱን ለማየት መተግበሪያውን ይክፈቱ።'],
    ti: ['ምእታውካ ኣይጸደቐን', 'ምኽንያቱ ንምርኣይ ኣፕ ክፈት።'],
    om: ['Galchiin keessan hin mirkanoofne', 'Sababa isaa ilaaluuf appii banaa.'],
  },
  WITHDRAWAL_PAID: {
    en: ['Withdrawal paid', 'Your money has been sent.'],
    am: ['ወጪዎ ተከፍሏል', 'ገንዘብዎ ተልኳል።'],
    ti: ['ምውጻእካ ተኸፊሉ', 'ገንዘብካ ተላኢኹ።'],
    om: ['Baasiin keessan kaffalameera', 'Maallaqni keessan ergameera.'],
  },
  WITHDRAWAL_REJECTED: {
    en: ['Withdrawal not approved', 'The money is back in your wallet.'],
    am: ['ወጪዎ አልጸደቀም', 'ገንዘቡ ወደ ቦርሳዎ ተመልሷል።'],
    ti: ['ምውጻእካ ኣይጸደቐን', 'ገንዘቡ ናብ ቦርሳኻ ተመሊሱ።'],
    om: ['Baasiin keessan hin mirkanoofne', "Maallaqni waalleetii keessanitti deebi'eera."],
  },
  MATCH_WON: {
    en: ['You won!', 'Your winnings are in your wallet.'],
    am: ['አሸንፈዋል!', 'ያሸነፉት ገንዘብ ቦርሳዎ ውስጥ ገብቷል።'],
    ti: ['ተዓዊትካ!', 'ዝተዓወትካዮ ገንዘብ ናብ ቦርሳኻ ኣትዩ።'],
    om: ["Moo'attaniittu!", "Maallaqni moo'attan waalleetii keessan seeneera."],
  },
  MATCH_DRAW: {
    en: ['Match drawn', 'Your stake is back in your wallet.'],
    am: ['ጨዋታው አቻ ተጠናቋል', 'ያስያዙት ገንዘብ ተመልሷል።'],
    ti: ['ጸወታ ማዕረ ተዛዚሙ', 'ዝኣሰርካዮ ገንዘብ ተመሊሱ።'],
    om: ['Taphichi walqixxeen xumurame', "Maallaqni qabsiiftan isiniif deebi'eera."],
  },
  MATCH_FINISHED: {
    en: ['Match finished', 'See how it went.'],
    am: ['ጨዋታው ተጠናቋል', 'ውጤቱን ይመልከቱ።'],
    ti: ['ጸወታ ተዛዚሙ', 'ውጽኢቱ ርአ።'],
    om: ['Taphichi xumurameera', "Bu'aa isaa ilaalaa."],
  },
  SUPPORT_REPLY: {
    en: ['Support replied', 'Open Messages to read the answer.'],
    am: ['ድጋፍ ሰጪ መልስ ሰጥቷል', 'መልሱን ለማንበብ መልዕክቶችን ይክፈቱ።'],
    ti: ['ደገፍ መልሲ ሂቡ', 'መልሲ ንምንባብ መልእኽትታት ክፈት።'],
    om: ['Deeggarsi deebii kenneera', 'Deebii dubbisuuf Ergaawwan banaa.'],
  },
} satisfies Record<string, Texts>;

/** A phone's saved language, or Amharic (the app's first-start language). */
export function pushLanguage(value: string | null | undefined): PushLanguage {
  return (PUSH_LANGUAGES as readonly string[]).includes(value ?? '')
    ? (value as PushLanguage)
    : 'am';
}

/** Long text cut on a character boundary, with an ellipsis. */
function clip(text: string, max: number): string {
  const chars = Array.from(text.trim());
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`;
}

/** The push for one notice in one language. */
export function pushContent(notice: PushNotice, language: PushLanguage): PushContent {
  const fixed = (texts: Texts) => {
    const [title, body] = texts[language];
    return { title, body };
  };
  switch (notice.kind) {
    case 'DEPOSIT_APPROVED':
    case 'DEPOSIT_REJECTED':
    case 'WITHDRAWAL_PAID':
    case 'WITHDRAWAL_REJECTED':
      return {
        ...fixed(TEXTS[notice.kind]),
        data: { kind: notice.kind, entityId: notice.entityId },
        tag: `payment:${notice.entityId}`,
        ttlSeconds: 3 * DAY,
      };
    case 'MATCH_RESULT':
      return {
        ...fixed(TEXTS[`MATCH_${notice.outcome}`]),
        data: { kind: notice.kind, matchId: notice.matchId },
        tag: `match:${notice.matchId}`,
        ttlSeconds: DAY,
      };
    case 'CHAT_MESSAGE':
      // The sender's name and words, as they wrote them.
      return {
        title: clip(notice.senderName, 60),
        body: clip(notice.text, 140),
        data: { kind: notice.kind, senderId: notice.senderId },
        tag: `chat:${notice.senderId}`,
        ttlSeconds: HOUR,
      };
    case 'BROADCAST':
      // The admin's notice, as written.
      return {
        title: clip(notice.title, 80),
        body: clip(notice.body, 180),
        data: { kind: notice.kind, broadcastId: notice.broadcastId },
        tag: `broadcast:${notice.broadcastId}`,
        ttlSeconds: DAY,
      };
    case 'SUPPORT_REPLY':
      return {
        ...fixed(TEXTS.SUPPORT_REPLY),
        data: { kind: notice.kind, feedbackId: notice.feedbackId },
        tag: `support:${notice.feedbackId}`,
        ttlSeconds: 3 * DAY,
      };
  }
}

/**
 * The push for an in-app notification row, when it should have one:
 * payments and match results. Other rows stay in the app only.
 */
export function noticeForNotification(type: string, data: unknown): PushNotice | null {
  const fields = (data ?? {}) as Record<string, unknown>;
  switch (type) {
    case 'DEPOSIT_APPROVED':
    case 'DEPOSIT_REJECTED':
    case 'WITHDRAWAL_PAID':
    case 'WITHDRAWAL_REJECTED':
      return typeof fields.entityId === 'string' ? { kind: type, entityId: fields.entityId } : null;
    case 'MATCH_RESULT': {
      if (typeof fields.matchId !== 'string') return null;
      const outcome = fields.draw === true ? 'DRAW' : fields.position === 1 ? 'WON' : 'FINISHED';
      return { kind: 'MATCH_RESULT', matchId: fields.matchId, outcome };
    }
    default:
      return null;
  }
}
