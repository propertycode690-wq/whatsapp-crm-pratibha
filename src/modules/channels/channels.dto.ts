import { z } from 'zod';

export const connectWhatsAppDtoSchema = z
  .object({
    businessName: z.string().trim().min(2).max(191),
    phoneOrUsername: z.string().trim().min(6).max(64),
    wabaId: z.string().trim().min(4).max(64),
    phoneNumberId: z.string().trim().min(4).max(64),
    accessToken: z.string().trim().min(10).max(2048),
    qualityRating: z.string().trim().max(32).optional(),
    messagingLimit: z.string().trim().max(64).optional(),
  })
  .strict();

export const embeddedSignupWhatsAppDtoSchema = z
  .object({
    code: z.string().trim().min(6).max(4096),
    wabaId: z.string().trim().min(4).max(64).optional(),
    phoneNumberId: z.string().trim().min(4).max(64).optional(),
    businessPortfolioId: z.string().trim().min(4).max(64).optional(),
    redirectUri: z.string().trim().url().optional(),
    state: z.string().trim().min(16).max(512).optional(),
    onboardingEvent: z
      .enum(['FINISH', 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'])
      .optional(),
    onboardingMode: z.enum(['CLOUD_API', 'COEXISTENCE']).optional(),
  })
  .strict();

/** Step 1: token from Meta login. Step 2: the account picked from the list step 1 returned. */
export const connectExistingWhatsAppDtoSchema = z.union([
  z
    .object({
      accessToken: z.string().trim().min(10).max(4096),
      state: z.string().trim().min(16).max(512),
    })
    .strict(),
  z
    .object({
      selectionToken: z.string().trim().min(16).max(16384),
      wabaId: z.string().trim().min(4).max(64),
      phoneNumberId: z.string().trim().min(4).max(64),
    })
    .strict(),
]);

export type ConnectExistingWhatsAppDto = z.infer<typeof connectExistingWhatsAppDtoSchema>;

export const requestNumberCodeDtoSchema = z
  .object({ method: z.enum(['SMS', 'VOICE']).default('SMS') })
  .strict();

export const verifyNumberCodeDtoSchema = z
  .object({
    code: z
      .string()
      .trim()
      .transform((v) => v.replace(/[\s-]/g, ''))
      .pipe(z.string().regex(/^\d{6}$/, 'Enter the 6-digit code')),
  })
  .strict();

export const activateNumberDtoSchema = z
  .object({ pin: z.string().trim().regex(/^\d{6}$/, 'The PIN must be 6 digits') })
  .strict();

export const disconnectWhatsAppDtoSchema = z
  .object({
    channelAccountId: z.string().uuid().optional(),
  })
  .strict();

export const connectTelegramDtoSchema = z
  .object({
    botToken: z.string().trim().min(20).max(256),
  })
  .strict();

export const disconnectTelegramDtoSchema = z
  .object({
    channelAccountId: z.string().uuid().optional(),
  })
  .strict();

export type ConnectWhatsAppDto = z.infer<typeof connectWhatsAppDtoSchema>;
export type EmbeddedSignupWhatsAppDto = z.infer<typeof embeddedSignupWhatsAppDtoSchema>;
export type DisconnectWhatsAppDto = z.infer<typeof disconnectWhatsAppDtoSchema>;
export type ConnectTelegramDto = z.infer<typeof connectTelegramDtoSchema>;
export type DisconnectTelegramDto = z.infer<typeof disconnectTelegramDtoSchema>;
