import type { PrismaClient } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MetaGraphClient } from '../../src/common/services/metaGraphClient';
import { isWhatsAppUserId, normalizeWhatsAppRecipient } from '../../src/common/utils/whatsappRecipient';
import { parseEnv } from '../../src/config/env';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { CampaignsService } from '../../src/modules/campaigns/campaigns.service';
import { ConversationsService } from '../../src/modules/conversations/conversations.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
});
const CUSTOMER = '11111111-1111-4111-8111-111111111111';
const USER_ID = 'US.13491208655302741918';
const PHONE = '919876500001';

type Row = Record<string, unknown>;

function createMock() {
  const conversations: Row[] = [];
  const messages: Row[] = [];
  const contactCreate = vi.fn(async ({ data }: { data: Row }) => data);
  const contactUpdateMany = vi.fn(async () => ({ count: 0 }));
  const prisma = {
    channelAccount: { findFirst: async () => ({ id: 'ch-1', customerId: CUSTOMER, status: 'connected' }) },
    conversation: {
      findFirst: async ({ where }: { where: Row }) =>
        conversations.find((c) => c.externalContactId === where.externalContactId) ?? null,
      update: async ({ where, data }: { where: Row; data: Row }) =>
        Object.assign(conversations.find((c) => c.id === where.id)!, data),
      upsert: async ({ where, create, update }: { where: { customerId_channel_externalContactId: Row }; create: Row; update: Row }) => {
        const id = where.customerId_channel_externalContactId.externalContactId;
        const found = conversations.find((c) => c.externalContactId === id);
        if (found) return Object.assign(found, { ...update, unreadCount: 2 });
        const row = { id: `conv-${conversations.length + 1}`, ...create };
        conversations.push(row);
        return row;
      },
    },
    message: {
      findUnique: async ({ where }: { where: Row }) =>
        messages.find((m) => m.externalMessageId === where.externalMessageId) ?? null,
      findFirst: async ({ where }: { where: { metadata: { equals: string } } }) => {
        const found = messages.find((m) => (m.metadata as Row | undefined)?.waUserId === where.metadata.equals);
        return found ? { conversation: conversations.find((c) => c.id === found.conversationId) } : null;
      },
      create: async ({ data }: { data: Row }) => {
        const row = { id: `msg-${messages.length + 1}`, ...data };
        messages.push(row);
        return row;
      },
    },
    contact: { findFirst: async () => null, create: contactCreate, updateMany: contactUpdateMany },
    auditLog: { create: async () => ({}) },
  } as unknown as PrismaClient;
  return { prisma, conversations, messages, contactCreate, contactUpdateMany };
}

const inbound = (id: string, opts: { phone?: string; text?: string }) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: 'waba-1',
      changes: [
        {
          field: 'messages',
          value: {
            metadata: { phone_number_id: 'pn-1' },
            contacts: [
              {
                ...(opts.phone ? { wa_id: opts.phone } : {}),
                user_id: USER_ID,
                profile: { name: 'Asha', username: 'asha.k' },
              },
            ],
            messages: [
              {
                id,
                ...(opts.phone ? { from: opts.phone } : {}),
                from_user_id: USER_ID,
                timestamp: '1766600000',
                type: 'text',
                text: { body: opts.text ?? 'Hi' },
              },
            ],
          },
        },
      ],
    },
  ],
});

describe('WhatsApp users who hide their phone number', () => {
  let mock: ReturnType<typeof createMock>;
  let service: WebhooksService;
  const onMessage = vi.fn(async () => {});
  const onReply = vi.fn(async () => {});
  const receive = (payload: unknown) =>
    (service as unknown as { processMetaWebhook: (p: unknown) => Promise<unknown> }).processMetaWebhook(payload);

  beforeEach(() => {
    vi.clearAllMocks();
    mock = createMock();
    service = new WebhooksService(() => mock.prisma, env);
    service.setInboundMessageHandler(onMessage);
    service.setInboundReplyHandler(onReply);
  });

  it('keeps the message, lets the AI answer and never stores the ID as a phone', async () => {
    await receive(inbound('wamid.1', {}));
    expect(mock.conversations).toHaveLength(1);
    expect(mock.conversations[0]!.externalContactId).toBe(USER_ID);
    expect(mock.messages[0]!.metadata).toMatchObject({
      waUserId: USER_ID,
      contactName: 'Asha',
      contactUsername: 'asha.k',
    });
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ fromPhone: USER_ID }));
    expect(onReply).not.toHaveBeenCalled();
    expect(mock.contactCreate).not.toHaveBeenCalled();
  });

  it('stays in the phone conversation when the number becomes hidden, and STOP still works', async () => {
    await receive(inbound('wamid.1', { phone: PHONE }));
    await receive(inbound('wamid.2', { text: 'STOP' }));
    expect(mock.conversations).toHaveLength(1);
    expect(mock.conversations[0]).toMatchObject({ externalContactId: PHONE, optedOut: true });
    expect(mock.contactUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { consentStatus: 'Opted_Out' } })
    );
  });

  it('moves the conversation to the phone number once Meta shares it', async () => {
    await receive(inbound('wamid.1', {}));
    await receive(inbound('wamid.2', { phone: PHONE }));
    expect(mock.conversations).toHaveLength(1);
    expect(mock.conversations[0]!.externalContactId).toBe(PHONE);
  });

  it('recognises user IDs and leaves phone numbers as digits', () => {
    expect(isWhatsAppUserId('US.ENT.11815799212886844830')).toBe(true);
    expect(isWhatsAppUserId('+91 98765 00001')).toBe(false);
    expect(normalizeWhatsAppRecipient(USER_ID)).toBe(USER_ID);
    expect(normalizeWhatsAppRecipient('+91 98765 00001')).toBe(PHONE);
  });

  it.each([
    [USER_ID, { recipient: USER_ID }, 'to'],
    ['+91 98765 00001', { to: PHONE }, 'recipient'],
  ])('sends to %s with the field Meta expects on v27.0', async (to, expected, absent) => {
    const fetchMock = vi.fn(async (_url: string, _init: { body: string }) =>
      new Response(JSON.stringify({ messages: [{ id: 'wamid.out' }] }), { status: 200 })
    );
    const client = new MetaGraphClient(env, fetchMock as unknown as typeof fetch);
    await client.sendWhatsAppMessage({ phoneNumberId: 'pn-1', accessToken: 'token', to, type: 'text', body: 'Hello' });
    const [url, init] = fetchMock.mock.calls[0]!;
    const body = JSON.parse(init.body);
    expect(String(url)).toContain('/v27.0/');
    expect(body).toMatchObject(expected);
    expect(body).not.toHaveProperty(absent);
  });

  it('does not turn the ID into a contact phone when the chat is opened', async () => {
    const conversations = new ConversationsService(() => mock.prisma, env);
    const result = await (
      conversations as unknown as {
        ensureTenantContactForConversation: (p: PrismaClient, params: Row) => Promise<unknown>;
      }
    ).ensureTenantContactForConversation(mock.prisma, {
      customerId: CUSTOMER,
      channel: 'WhatsApp',
      externalContactId: USER_ID,
      assignedTo: null,
    });
    expect(result).toBeNull();
    expect(mock.contactCreate).not.toHaveBeenCalled();
  });
});

describe('Template values in test sends and automations', () => {
  const imageTemplate = {
    id: '33333333-3333-4333-8333-333333333333',
    customerId: CUSTOMER,
    name: 'offer',
    language: 'en',
    category: 'Marketing',
    status: 'Approved',
    body: 'Hello there',
    header: { format: 'IMAGE' },
    buttons: null,
    variables: [],
  };
  const link = 'https://cdn.example.com/a.png';
  const imageComponents = [{ type: 'header', parameters: [{ type: 'image', image: { link } }] }];
  const actor = { userId: 'u-1', role: 'CUSTOMER_ADMIN' as const, tenantCustomerId: CUSTOMER };

  const setup = (template: Row) => {
    const send = vi.fn(async (_params: Row) => ({ ok: true, externalMessageId: 'wamid.t' }));
    const prisma = {
      whatsAppTemplate: { findFirst: async () => template },
      customer: { findFirst: async () => ({ id: CUSTOMER }) },
      conversation: { findFirst: async () => null },
      contact: { findFirst: async () => null },
      auditLog: { create: async () => ({}) },
    } as unknown as PrismaClient;
    const dispatch = { sendDirectMessage: send } as unknown as WhatsAppDispatchService;
    return { send, prisma, dispatch };
  };

  it('test send passes no values to a template without variables', async () => {
    const { send, prisma, dispatch } = setup({ ...imageTemplate, header: null });
    await new CampaignsService(() => prisma, dispatch).testSend(
      { templateId: imageTemplate.id, phone: '+919876500001', name: 'Test Recipient' },
      actor
    );
    expect(send.mock.calls[0]![0].templateComponents).toBeUndefined();
  });

  it('test send uses the header link from the form and refuses when it is missing', async () => {
    const { send, prisma, dispatch } = setup(imageTemplate);
    const service = new CampaignsService(() => prisma, dispatch);
    const dto = { templateId: imageTemplate.id, phone: '+919876500001', name: 'Test Recipient' };
    await expect(service.testSend(dto, actor)).rejects.toThrow(/image link/);
    expect(send).not.toHaveBeenCalled();

    await service.testSend(
      { ...dto, variableMappings: { mappings: [{ key: 'header_media', source: 'custom', customValue: link }] } },
      actor
    );
    expect(send.mock.calls[0]![0].templateComponents).toEqual(imageComponents);
  });

  it('automations build the same components and ignore extra keys for the body', () => {
    const { prisma, dispatch } = setup(imageTemplate);
    const service = new AutomationsService(() => prisma, dispatch) as unknown as {
      resolveTemplateParameters: (p: Row) => string[];
      buildTemplateComponents: (p: Row) => unknown;
    };
    const variableMappings = { header_media: { source: 'custom', customValue: link } };
    const vars = { name: 'Asha' };
    const bodyParameters = service.resolveTemplateParameters({
      variableMappings,
      templateBody: imageTemplate.body,
      vars,
    });
    expect(bodyParameters).toEqual([]);
    expect(
      service.buildTemplateComponents({ template: imageTemplate, bodyParameters, variableMappings, vars })
    ).toEqual({ ok: true, components: imageComponents });
  });
});
