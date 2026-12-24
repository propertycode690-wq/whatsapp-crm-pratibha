import { z } from 'zod';
import { paginationQuerySchema } from '../../common/utils/pagination';

export const channelTypeEnum = z.enum(['WhatsApp', 'Telegram']);
export const messageTypeEnum = z.enum(['text', 'template', 'image', 'document', 'note']);

export const listConversationsQuerySchema = paginationQuerySchema.extend({
  customerId: z.string().uuid().optional(),
  channel: channelTypeEnum.optional(),
  assignedTo: z.string().uuid().optional(),
  handoverStatus: z.enum(['Pending', 'Assigned']).optional(),
});

export const conversationIdParamsSchema = z.object({
  id: z.string().uuid('Valid conversation ID is required'),
});

export const messageIdParamsSchema = z.object({
  id: z.string().uuid('Valid message ID is required'),
});

export const updateConversationDtoSchema = z
  .object({
    assignedTo: z.string().uuid().nullable().optional(),
    tags: z.array(z.string().trim().max(40)).max(20).optional(),
    notes: z.string().trim().max(4000).nullable().optional(),
    optedOut: z.boolean().optional(),
    aiPaused: z.boolean().optional(),
    unreadCount: z.coerce.number().int().min(0).max(10000).optional(),
  })
  .strict()
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one field must be provided to update conversation',
  });

export const ALLOWED_WHATSAPP_MEDIA_MIMES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
  'audio/ogg',
  'audio/mpeg',
  'video/mp4',
] as const;

export const uploadMediaDtoSchema = z
  .object({
    fileName: z.string().trim().min(1).max(191),
    mimeType: z.enum(ALLOWED_WHATSAPP_MEDIA_MIMES),
    dataBase64: z.string().trim().min(4).max(22_000_000),
  })
  .strict();

export const sendMessageDtoSchema = z
  .object({
    messageType: messageTypeEnum.default('text'),
    body: z.string().trim().min(1, 'Message body is required').max(4096),
    mediaUrl: z
      .string()
      .trim()
      .max(512)
      .refine(
        (v) => /^https?:\/\//i.test(v) || v.startsWith('/api/v1/conversations/media/'),
        'mediaUrl must be an HTTP(S) URL or internal WhatsApp media path'
      )
      .nullable()
      .optional(),
    mediaMimeType: z.string().trim().max(64).nullable().optional(),
    isInternalNote: z.boolean().default(false),
  })
  .strict();

export const createConversationDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    leadId: z.string().uuid().nullable().optional(),
    channel: channelTypeEnum.default('WhatsApp'),
    externalContactId: z.string().trim().min(3).max(64),
    assignedTo: z.string().uuid().nullable().optional(),
    tags: z.array(z.string().trim().max(40)).max(20).optional(),
  })
  .strict();

export type ListConversationsQuery = z.infer<typeof listConversationsQuerySchema>;
export type CreateConversationDto = z.infer<typeof createConversationDtoSchema>;
export type UpdateConversationDto = z.infer<typeof updateConversationDtoSchema>;
export type SendMessageDto = z.infer<typeof sendMessageDtoSchema>;
export type UploadMediaDto = z.infer<typeof uploadMediaDtoSchema>;
