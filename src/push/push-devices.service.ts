import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RegisterPushDeviceDto } from './push-devices.dto';

/** Phones kept per player (the most recently seen); older ones are dropped. */
export const MAX_DEVICES_PER_USER = 5;

@Injectable()
export class PushDevicesService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Save this phone for the player, or move it to them (another account
   * signed in on it last). Also refreshes its language.
   */
  async register(userId: string, input: RegisterPushDeviceDto): Promise<{ registered: true }> {
    const now = new Date();
    await this.prisma.pushDevice.upsert({
      where: { token: input.token },
      create: { userId, token: input.token, platform: input.platform, language: input.language },
      update: { userId, platform: input.platform, language: input.language, lastSeenAt: now },
    });
    const extra = await this.prisma.pushDevice.findMany({
      where: { userId },
      orderBy: { lastSeenAt: 'desc' },
      skip: MAX_DEVICES_PER_USER,
      select: { id: true },
    });
    if (extra.length > 0)
      await this.prisma.pushDevice.deleteMany({
        where: { id: { in: extra.map((row) => row.id) } },
      });
    return { registered: true };
  }

  /** Signing out: this phone stops getting the player's pushes. */
  async remove(userId: string, token: string): Promise<{ removed: boolean }> {
    const result = await this.prisma.pushDevice.deleteMany({ where: { userId, token } });
    return { removed: result.count > 0 };
  }
}
