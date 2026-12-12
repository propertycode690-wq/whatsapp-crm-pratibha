import type { Prisma, PrismaClient } from '@prisma/client';
import { getPrismaClient } from '../../config/database';
import type { UpdateBrandingDto } from './settings.dto';

export interface SettingsActorContext {
  userId: string;
  ipAddress?: string;
  userAgent?: string;
}

export const DEFAULT_PLATFORM_BRANDING = {
  appName: 'WhatsApp CRM',
  tagline: 'Multi-Tenant WhatsApp Growth & Support Platform',
  logoUrl: null as string | null,
  primaryColor: '#0085F5',
  accentColor: '#8B5CF6',
  supportEmail: null as string | null,
};

export class SettingsService {
  constructor(private readonly getPrisma: () => PrismaClient = getPrismaClient) {}

  async getBranding() {
    const prisma = this.getPrisma();
    const setting = await prisma.platformSetting.findUnique({
      where: { key: 'branding' },
    });
    const stored =
      setting && typeof setting.value === 'object' && setting.value !== null
        ? (setting.value as Record<string, unknown>)
        : {};
    return {
      ...DEFAULT_PLATFORM_BRANDING,
      ...stored,
    };
  }

  async updateBranding(dto: UpdateBrandingDto, actor: SettingsActorContext) {
    const prisma = this.getPrisma();
    const current = await this.getBranding();
    const nextValue = {
      ...current,
      ...dto,
    };

    return prisma.$transaction(async (tx) => {
      await tx.platformSetting.upsert({
        where: { key: 'branding' },
        update: { value: nextValue as Prisma.InputJsonValue },
        create: { key: 'branding', value: nextValue as Prisma.InputJsonValue },
      });

      await tx.auditLog.create({
        data: {
          customerId: null,
          actorUserId: actor.userId,
          action: 'SETTINGS_BRANDING_UPDATE',
          resourceType: 'PlatformSetting',
          resourceId: 'branding',
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          beforeState: current as Prisma.InputJsonValue,
          afterState: nextValue as Prisma.InputJsonValue,
        },
      });

      return nextValue;
    });
  }
}
