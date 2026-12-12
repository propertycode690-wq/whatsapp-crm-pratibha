import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { BadRequestError } from '../../common/errors/AppError';
import { encryptSecret } from '../../common/utils/crypto';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';

export const upsertGoogleBusinessDtoSchema = z
  .object({
    status: z.enum(['connected', 'disconnected']).optional(),
    googleEmail: z.string().trim().email().max(191).nullable().optional(),
    placeId: z.string().trim().max(128).nullable().optional(),
    locationName: z.string().trim().max(191).nullable().optional(),
    oauthAccessToken: z.string().trim().min(8).max(2048).optional(),
  })
  .strict();

export const googlePlacesSearchDtoSchema = z
  .object({
    keyword: z.string().trim().min(2).max(191),
    category: z.string().trim().max(128).optional(),
    location: z.string().trim().max(191).optional(),
  })
  .strict();

export class GoogleService {
  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv()
  ) {}

  async getBusinessProfile(customerId: string | null) {
    if (!customerId) throw new BadRequestError('customerId is required');
    const prisma = this.getPrisma();
    const profile = await prisma.googleBusinessProfile.findUnique({
      where: { customerId },
      select: {
        id: true,
        customerId: true,
        status: true,
        googleEmail: true,
        placeId: true,
        locationName: true,
        lastSyncAt: true,
        updatedAt: true,
      },
    });
    return (
      profile ?? {
        customerId,
        status: 'disconnected',
        googleEmail: null,
        placeId: null,
        locationName: null,
        lastSyncAt: null,
      }
    );
  }

  async upsertBusinessProfile(
    customerId: string | null,
    dto: z.infer<typeof upsertGoogleBusinessDtoSchema>
  ) {
    if (!customerId) throw new BadRequestError('customerId is required');
    const prisma = this.getPrisma();
    const encryptedTokens = dto.oauthAccessToken
      ? ({ accessTokenEncrypted: encryptSecret(dto.oauthAccessToken, this.env) } as Prisma.InputJsonValue)
      : undefined;

    return prisma.googleBusinessProfile.upsert({
      where: { customerId },
      update: {
        ...(dto.status !== undefined ? { status: dto.status } : {}),
        ...(dto.googleEmail !== undefined ? { googleEmail: dto.googleEmail } : {}),
        ...(dto.placeId !== undefined ? { placeId: dto.placeId } : {}),
        ...(dto.locationName !== undefined ? { locationName: dto.locationName } : {}),
        ...(encryptedTokens !== undefined ? { tokensEncrypted: encryptedTokens } : {}),
        lastSyncAt: new Date(),
      },
      create: {
        customerId,
        status: dto.status ?? 'connected',
        googleEmail: dto.googleEmail ?? null,
        placeId: dto.placeId ?? null,
        locationName: dto.locationName ?? null,
        ...(encryptedTokens !== undefined ? { tokensEncrypted: encryptedTokens } : {}),
        lastSyncAt: new Date(),
      },
      select: {
        id: true,
        customerId: true,
        status: true,
        googleEmail: true,
        placeId: true,
        locationName: true,
        lastSyncAt: true,
        updatedAt: true,
      },
    });
  }

  async listSearches(customerId: string | null) {
    if (!customerId) throw new BadRequestError('customerId is required');
    const prisma = this.getPrisma();
    return prisma.googlePlacesSearch.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
      take: 25,
    });
  }

  async searchPlaces(
    customerId: string | null,
    dto: z.infer<typeof googlePlacesSearchDtoSchema>
  ) {
    if (!customerId) throw new BadRequestError('customerId is required');
    const prisma = this.getPrisma();
    const apiKey = this.env.GOOGLE_PLACES_API_KEY;

    // Official Google Places API only (no scraping)
    const searchRecord = await prisma.googlePlacesSearch.create({
      data: {
        customerId,
        keyword: dto.keyword,
        category: dto.category ?? null,
        location: dto.location ?? null,
        totalFound: 0,
        status: apiKey ? 'Queued' : 'NotConfigured',
      },
    });

    return {
      search: searchRecord,
      configured: Boolean(apiKey),
      results: [],
    };
  }
}
