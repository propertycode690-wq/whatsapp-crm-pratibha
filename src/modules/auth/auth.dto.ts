import { z } from 'zod';

export const loginDtoSchema = z
  .object({
    email: z.string().trim().email('Valid email is required'),
    password: z.string().min(1, 'Password is required'),
  })
  .strict();

export const updateProfileDtoSchema = z
  .object({
    name: z.string().trim().min(2).max(191).optional(),
    country: z.string().trim().max(64).nullable().optional(),
    presenceStatus: z.enum(['Available', 'Busy', 'Away', 'Offline']).optional(),
  })
  .strict()
  .refine(
    (val) =>
      val.name !== undefined || val.country !== undefined || val.presenceStatus !== undefined,
    { message: 'At least one profile field must be provided' }
  );

export const changePasswordDtoSchema = z
  .object({
    currentPassword: z.string().min(1, 'Current password is required'),
    newPassword: z
      .string()
      .min(8, 'New password must be at least 8 characters')
      .max(128, 'New password must be at most 128 characters'),
  })
  .strict();

export type LoginDto = z.infer<typeof loginDtoSchema>;
export type UpdateProfileDto = z.infer<typeof updateProfileDtoSchema>;
export type ChangePasswordDto = z.infer<typeof changePasswordDtoSchema>;
