import type { PrismaClient } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../../src/config/env';
import { IngestService } from '../../src/modules/ingest/ingest.service';

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
});

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
type Row = Record<string, any>;
let seq = 0;
const uid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

/** Minimal in-memory store for the real IngestService (receipts, contacts, leads). */
function createStore() {
  const receipts: Row[] = [];
  const contacts: Row[] = [];
  const leads: Row[] = [];
  const m = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (v === undefined) return true;
      if (k === 'OR') return (v as Row[]).some((w) => m(row, w));
      if (v && typeof v === 'object' && !(v instanceof Date)) return true;
      return (row[k] ?? null) === v;
    });
  const prisma = {
    inboundEventReceipt: {
      findUnique: async ({ where }: Row) => {
        const k = where.customerId_externalEventId;
        return receipts.find((r) => r.customerId === k.customerId && r.externalEventId === k.externalEventId) ?? null;
      },
      create: async ({ data }: Row) => (receipts.push({ id: uid(), ...data }), receipts.at(-1)),
    },
    externalIntegration: { findFirst: async () => null, update: async () => ({}) },
    contact: {
      findFirst: async ({ where }: Row) => contacts.find((c) => m(c, where)) ?? null,
      create: async ({ data }: Row) => (contacts.push({ id: uid(), leadId: null, ...data }), contacts.at(-1)),
      update: async ({ where, data }: Row) => Object.assign(contacts.find((c) => c.id === where.id)!, data),
    },
    lead: {
      findFirst: async ({ where }: Row) => leads.find((l) => m(l, where)) ?? null,
      create: async ({ data }: Row) => (leads.push({ id: uid(), deletedAt: null, ...data }), leads.at(-1)),
      update: async ({ where, data }: Row) => Object.assign(leads.find((l) => l.id === where.id)!, data),
    },
    externalSyncLog: { create: async () => ({}) },
  } as unknown as PrismaClient;
  return { prisma, receipts, contacts, leads };
}

const event = (leadgenId: string, phone: string, extra: Row = {}) => ({
  externalEventId: `meta_leadgen_${leadgenId}`,
  eventType: 'lead.created' as const,
  data: { name: 'Asha Rao', phone, source: 'Instagram Lead Ads', externalLeadId: leadgenId, ...extra },
});

describe('IngestService with Instagram Lead Ads events', () => {
  let store: ReturnType<typeof createStore>;
  let automations: { fireEventTrigger: ReturnType<typeof vi.fn> };
  let ingest: IngestService;

  beforeEach(() => {
    seq = 0;
    store = createStore();
    automations = { fireEventTrigger: vi.fn().mockResolvedValue({}) };
    ingest = new IngestService(() => store.prisma, env, automations as never);
  });

  it('creates the contact + lead as Consent_Pending (no assumed consent) and fires lead.created once', async () => {
    const res = await ingest.processInboundEvent({ customerId: A, dto: event('lg1', '+919876543210') });
    expect(res.duplicate).toBe(false);
    expect((res as any).summary).toMatchObject({ leadCreated: true });
    expect(store.contacts[0]).toMatchObject({ customerId: A, consentStatus: 'Consent_Pending', source: 'Instagram Lead Ads' });
    expect(store.leads[0]).toMatchObject({ customerId: A, consentStatus: 'Consent_Pending', source: 'Instagram Lead Ads' });
    expect(store.leads[0]!.consentDate ?? null).toBeNull();
    expect(automations.fireEventTrigger).toHaveBeenCalledTimes(1);
    expect(automations.fireEventTrigger).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: A, eventType: 'lead.created', duplicateKey: `lead.created:${store.leads[0]!.id}` })
    );
  });

  it('deduplicates a redelivered lead per workspace without a second lead or automation', async () => {
    await ingest.processInboundEvent({ customerId: A, dto: event('lg1', '+919876543210') });
    const again = await ingest.processInboundEvent({ customerId: A, dto: event('lg1', '+919876543210') });
    expect(again.duplicate).toBe(true);
    expect(store.leads).toHaveLength(1);
    expect(automations.fireEventTrigger).toHaveBeenCalledTimes(1);

    // the same leadgen id in another workspace is an independent lead (tenant-safe key)
    const other = await ingest.processInboundEvent({ customerId: B, dto: event('lg1', '+919876543210') });
    expect(other.duplicate).toBe(false);
    expect(store.leads.map((l) => l.customerId).sort()).toEqual([A, B]);
  });

  it('persists an explicit WhatsApp opt-out on the contact and lead', async () => {
    await ingest.processInboundEvent({ customerId: A, dto: event('lg2', '+919000000001', { whatsappOptIn: false }) });
    expect(store.contacts[0]!.consentStatus).toBe('Opted_Out');
    expect(store.leads[0]!.consentStatus).toBe('Opted_Out');
  });

  it('honours an opt-out on an existing contact and never upgrades an earlier opt-out', async () => {
    await ingest.processInboundEvent({ customerId: A, dto: event('lg3', '+919000000002') });
    expect(store.contacts[0]!.consentStatus).toBe('Consent_Pending');
    await ingest.processInboundEvent({ customerId: A, dto: event('lg4', '+919000000002', { whatsappOptIn: false }) });
    expect(store.contacts[0]!.consentStatus).toBe('Opted_Out');
    await ingest.processInboundEvent({ customerId: A, dto: event('lg5', '+919000000002', { whatsappOptIn: true }) });
    expect(store.contacts[0]!.consentStatus).toBe('Opted_Out');
  });

  it('persists Meta Lead Ads consent text, timestamp, and attribution evidence for the workspace', async () => {
    const ts = '2026-12-20T10:15:30.000Z';
    const res = await ingest.processInboundEvent({
      consentSource: 'meta_lead_ads',
      customerId: A,
      dto: event('lg6', '+919000000003', {
        whatsappOptIn: true,
        consentField: 'whatsapp_opt_in',
        consentRawValue: 'I agree to receive WhatsApp updates',
        consentText: 'whatsapp_opt_in: I agree to receive WhatsApp updates',
        consentTimestamp: ts,
      }),
    });
    expect(res.duplicate).toBe(false);
    expect(store.leads[0]).toMatchObject({
      customerId: A,
      consentStatus: 'Opted_In',
      consentDate: new Date(ts),
    });
    expect((store.leads[0]!.attributionMeta as Row).latestMeta).toEqual({
      consentEvidence: {
        status: 'Opted_In',
        fieldName: 'whatsapp_opt_in',
        rawValue: 'I agree to receive WhatsApp updates',
        consentText: 'whatsapp_opt_in: I agree to receive WhatsApp updates',
        consentTimestamp: ts,
        verified: true,
        source: 'Instagram Lead Ads',
      },
    });
  });

  it('handles an invalid consent timestamp safely without fabricating a date', async () => {
    await ingest.processInboundEvent({
      consentSource: 'meta_lead_ads',
      customerId: A,
      dto: event('lg7', '+919000000004', {
        whatsappOptIn: true,
        consentTimestamp: 'not-a-date',
      }),
    });
    expect(store.leads[0]!.consentStatus).toBe('Opted_In');
    expect(store.leads[0]!.consentDate ?? null).toBeNull();
    const ev = ((store.leads[0]!.attributionMeta as Row).latestMeta as Row).consentEvidence;
    expect(ev).toMatchObject({ status: 'Opted_In', consentTimestamp: null, verified: true });
  });

  it('missing consent -> Consent_Pending with no consentDate and no evidence', async () => {
    await ingest.processInboundEvent({ consentSource: 'meta_lead_ads', customerId: A, dto: event('c1', '+919000000010') });
    expect(store.leads[0]).toMatchObject({ consentStatus: 'Consent_Pending' });
    expect(store.leads[0]!.consentDate ?? null).toBeNull();
    expect(store.contacts[0]).toMatchObject({ consentStatus: 'Consent_Pending' });
    expect((store.leads[0]!.attributionMeta as Row | undefined)?.latestMeta?.consentEvidence).toBeUndefined();
  });

  it('ambiguous consent value stays Consent_Pending', async () => {
    await ingest.processInboundEvent({
      consentSource: 'meta_lead_ads',
      customerId: A,
      dto: event('c2', '+919000000011', { whatsappOptIn: 'maybe', consentTimestamp: '2026-12-20T10:00:00.000Z' }),
    });
    expect(store.leads[0]).toMatchObject({ consentStatus: 'Consent_Pending' });
    expect(store.leads[0]!.consentDate ?? null).toBeNull();
    expect(store.contacts[0]).toMatchObject({ consentStatus: 'Consent_Pending' });
  });

  it('explicit trusted opt-in keeps the real Meta timestamp; opt-out records no opt-in date', async () => {
    const ts = '2026-12-20T10:15:30.000Z';
    await ingest.processInboundEvent({
      consentSource: 'meta_lead_ads',
      customerId: A,
      dto: event('c3', '+919000000012', { whatsappOptIn: true, consentTimestamp: ts }),
    });
    expect(store.leads[0]).toMatchObject({ consentStatus: 'Opted_In', consentDate: new Date(ts) });
    await ingest.processInboundEvent({
      consentSource: 'meta_lead_ads',
      customerId: A,
      dto: event('c4', '+919000000013', { whatsappOptIn: false, consentTimestamp: ts }),
    });
    expect(store.leads[1]).toMatchObject({ consentStatus: 'Opted_Out' });
    expect(store.leads[1]!.consentDate ?? null).toBeNull();
    expect(store.contacts[1]).toMatchObject({ consentStatus: 'Opted_Out' });
  });

  it('rejects future and pre-2000 consent timestamps', async () => {
    await ingest.processInboundEvent({
      consentSource: 'meta_lead_ads',
      customerId: A,
      dto: event('c5', '+919000000014', { whatsappOptIn: true, consentTimestamp: '2999-01-01T00:00:00Z' }),
    });
    await ingest.processInboundEvent({
      consentSource: 'meta_lead_ads',
      customerId: A,
      dto: event('c6', '+919000000015', { whatsappOptIn: true, consentTimestamp: '1990-01-01T00:00:00Z' }),
    });
    expect(store.leads[0]!.consentDate ?? null).toBeNull();
    expect(store.leads[1]!.consentDate ?? null).toBeNull();
    expect(store.leads[0]!.consentStatus).toBe('Opted_In');
  });

  it('external API clients cannot forge verified Meta consent evidence or timestamps', async () => {
    await ingest.processInboundEvent({
      customerId: A,
      dto: event('c7', '+919000000016', {
        whatsappOptIn: true,
        consentField: 'whatsapp_opt_in',
        consentRawValue: 'yes',
        consentText: 'Forged Meta consent',
        consentTimestamp: '2026-12-20T10:15:30.000Z',
      }),
    });
    expect(store.leads[0]!.consentDate ?? null).toBeNull();
    const ev = ((store.leads[0]!.attributionMeta as Row).latestMeta as Row).consentEvidence;
    expect(ev).toMatchObject({ status: 'Opted_In', verified: false, consentText: null, fieldName: null, consentTimestamp: null });
  });

  it('a trusted opt-in upgrades Consent_Pending but never an Opted_Out lead/contact', async () => {
    await ingest.processInboundEvent({ consentSource: 'meta_lead_ads', customerId: A, dto: event('c8', '+919000000017') });
    expect(store.contacts[0]!.consentStatus).toBe('Consent_Pending');
    await ingest.processInboundEvent({
      consentSource: 'meta_lead_ads',
      customerId: A,
      dto: event('c9', '+919000000017', { whatsappOptIn: true, consentTimestamp: '2026-12-20T10:15:30.000Z' }),
    });
    expect(store.contacts[0]!.consentStatus).toBe('Opted_In');
    expect(store.leads[0]!.consentStatus).toBe('Opted_In');
    await ingest.processInboundEvent({
      consentSource: 'meta_lead_ads',
      customerId: A,
      dto: event('c10', '+919000000017', { whatsappOptIn: false }),
    });
    await ingest.processInboundEvent({
      consentSource: 'meta_lead_ads',
      customerId: A,
      dto: event('c11', '+919000000017', { whatsappOptIn: true, consentTimestamp: '2026-12-21T10:15:30.000Z' }),
    });
    expect(store.contacts[0]!.consentStatus).toBe('Opted_Out');
    expect(store.leads[0]!.consentStatus).toBe('Opted_Out');
  });
});
