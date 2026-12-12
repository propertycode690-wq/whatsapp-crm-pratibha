import { z } from 'zod';

const HEX_COLOR_REGEX = /^#[0-9A-Fa-f]{6}$/;

export const updateBrandingDtoSchema = z
  .object({
    appName: z.string().trim().min(2).max(120).optional(),
    companyName: z.string().trim().min(1).max(120).optional(),
    tagline: z.string().trim().max(255).optional(),
    logoUrl: z.string().trim().max(512).nullable().optional(),
    logoDataUrl: z
      .string()
      .trim()
      .max(2_000_000)
      .refine(
        (v) => v.startsWith('data:image/') || v.startsWith('https://') || v.startsWith('http://'),
        'Logo must be a valid image data URI or URL'
      )
      .nullable()
      .optional(),
    primaryColor: z.string().trim().regex(HEX_COLOR_REGEX, 'Must be a valid hex color (#RRGGBB)').optional(),
    accentColor: z.string().trim().regex(HEX_COLOR_REGEX, 'Must be a valid hex color (#RRGGBB)').optional(),
    supportEmail: z.string().trim().email().max(191).nullable().optional(),
  })
  .strict()
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one branding field must be provided',
  });

export type UpdateBrandingDto = z.infer<typeof updateBrandingDtoSchema>;
