import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { App, cert, getApps, initializeApp } from 'firebase-admin/app';
import { Messaging, getMessaging } from 'firebase-admin/messaging';
import { AppEnv } from '../config/env';
import { PushBatchResult, PushContent } from './push.types';

/** Firebase's most tokens per call. */
export const MULTICAST_LIMIT = 500;

/** The Android channel the app creates for these pushes. */
export const ANDROID_CHANNEL_ID = 'updates';

/** Firebase errors meaning the token itself is gone, not a passing failure. */
const STALE_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

/** Sends one push to many phones. Swapped for a fake in tests. */
export abstract class PushTransport {
  /** False when the service account is not set: nothing is sent. */
  abstract readonly enabled: boolean;
  abstract send(tokens: string[], content: PushContent): Promise<PushBatchResult>;
}

/** Firebase Cloud Messaging, from the service account in the environment. */
@Injectable()
export class FirebasePushTransport extends PushTransport {
  private static readonly appName = 'friends-push';
  private readonly logger = new Logger(FirebasePushTransport.name);
  private readonly messaging: Messaging | null;

  constructor(config: ConfigService<AppEnv, true>) {
    super();
    const projectId = config.get('FIREBASE_PROJECT_ID', { infer: true });
    const clientEmail = config.get('FIREBASE_CLIENT_EMAIL', { infer: true });
    const privateKey = config.get('FIREBASE_PRIVATE_KEY', { infer: true });
    if (!projectId || !clientEmail || !privateKey) {
      this.messaging = null;
      this.logger.log('push_off reason=no_firebase_service_account');
      return;
    }
    try {
      const app: App =
        getApps().find((existing) => existing.name === FirebasePushTransport.appName) ??
        initializeApp(
          {
            credential: cert({
              projectId,
              clientEmail,
              privateKey: privateKey.replace(/\\n/g, '\n'),
            }),
            projectId,
          },
          FirebasePushTransport.appName,
        );
      this.messaging = getMessaging(app);
      this.logger.log(`push_on project=${projectId}`);
    } catch (error) {
      // A broken key must not stop the server: push stays off, and says why.
      this.messaging = null;
      this.logger.error(
        `push_off reason=bad_firebase_service_account error=${(error as Error).message}`,
      );
    }
  }

  get enabled(): boolean {
    return this.messaging !== null;
  }

  async send(tokens: string[], content: PushContent): Promise<PushBatchResult> {
    if (!this.messaging || tokens.length === 0)
      return { sent: 0, failed: 0, staleTokens: [], failureCodes: {} };
    if (tokens.length > MULTICAST_LIMIT)
      throw new Error(`At most ${MULTICAST_LIMIT} tokens per Firebase call.`);

    const response = await this.messaging.sendEachForMulticast({
      tokens,
      notification: { title: content.title, body: content.body },
      data: content.data,
      android: {
        priority: 'high',
        ttl: content.ttlSeconds * 1000,
        collapseKey: content.tag,
        notification: { channelId: ANDROID_CHANNEL_ID, tag: content.tag, defaultSound: true },
      },
      apns: {
        headers: {
          'apns-collapse-id': content.tag.slice(0, 64),
          'apns-expiration': String(Math.floor(Date.now() / 1000) + content.ttlSeconds),
        },
        payload: { aps: { sound: 'default', threadId: content.tag } },
      },
    });

    const staleTokens: string[] = [];
    const failureCodes: Record<string, number> = {};
    response.responses.forEach((result, index) => {
      if (result.success) return;
      const code = result.error?.code ?? 'unknown';
      failureCodes[code] = (failureCodes[code] ?? 0) + 1;
      if (STALE_TOKEN_CODES.has(code)) staleTokens.push(tokens[index]);
    });
    return {
      sent: response.successCount,
      failed: response.failureCount,
      staleTokens,
      failureCodes,
    };
  }
}
