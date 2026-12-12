import { z } from 'zod';
import { ACTIVE_ROLES } from '../../common/constants/roles';
import { paginationQuerySchema } from '../../common/utils/pagination';

export const roleCodeEnum = z.enum([
  ACTIVE_ROLES.SUPER_ADMIN,
  ACTIVE_ROLES.ADMIN,
  ACTIVE_ROLES.CUSTOMER_ADMIN,
  ACTIVE_ROLES.AGENT,
  ACTIVE_ROLES.CUSTOMER_SUPPORT,
  ACTIVE_ROLES.SUPPORT,
]);

export const userStatusEnum = z.enum(['Active', 'Inactive']);

export const listUsersQuerySchema = paginationQuerySchema.extend({
  customerId: z.string().uuid().optional(),
  status: userStatusEnum.optional(),
  role: roleCodeEnum.optional(),
});

export const userIdParamsSchema = z.object({
  id: z.string().uuid('Valid user ID is required'),
});

export const createUserDtoSchema = z
  .object({
    name: z.string().trim().min(2).max(191),
    email: z.string().trim().email().max(191),
    password: z.string().min(6).max(128),
    role: roleCodeEnum,
    customerId: z.string().uuid().nullable().optional(),
    country: z.string().trim().max(64).optional(),
  })
  .strict();

export const updateUserDtoSchema = z
  .object({
    name: z.string().trim().min(2).max(191).optional(),
    role: roleCodeEnum.optional(),
    country: z.string().trim().max(64).nullable().optional(),
    presenceStatus: z.enum(['Available', 'Busy', 'Away', 'Offline']).optional(),
  })
  .strict()
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one field must be provided to update user',
  });

export const updateUserStatusDtoSchema = z
  .object({
    status: userStatusEnum,
  })
  .strict();

export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;
export type CreateUserDto = z.infer<typeof createUserDtoSchema>;
export type UpdateUserDto = z.infer<typeof updateUserDtoSchema>;
export type UpdateUserStatusDto = z.infer<typeof updateUserStatusDtoSchema>;
