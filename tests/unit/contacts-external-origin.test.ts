import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { ContactsService, type ContactActorContext } from '../../src/modules/contacts/contacts.service';
import { listContactsQuerySchema } from '../../src/modules/contacts/contacts.dto';

const CUST_A = '11111111-1111-4111-8111-111111111111';

function setup() {
  const findMany = vi.fn().mockResolvedValue([]);
  const count = vi.fn().mockResolvedValue(0);
  const prisma = {
    contact: { findMany, count },
    integrationLicense: {
      findUnique: vi.fn().mockResolvedValue({ softwareName: 'Salon Pro' }),
    },
    externalIntegration: {
      findMany: vi.fn().mockResolvedValue([{ softwareName: 'GymDesk' }, { softwareName: 'External Software' }]),
    },
  } as unknown as PrismaClient;
  const service = new ContactsService(() => prisma);
  const actor: ContactActorContext = {
    userId: 'u1',
    role: ACTIVE_ROLES.CUSTOMER_ADMIN as ContactActorContext['role'],
    dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
    tenantCustomerId: CUST_A,
  };
  return { service, actor, findMany, prisma };
}

describe('contacts list origin=external', () => {
  it('adds an external-origin clause scoped to the tenant', async () => {
    const { service, actor, findMany, prisma } = setup();
    await service.list(listContactsQuerySchema.parse({ origin: 'external' }), actor);
    const where = findMany.mock.calls[0]![0].where;
    expect(where.customerId).toBe(CUST_A);
    const clause = where.AND[0].OR;
    expect(clause).toContainEqual({ externalId: { not: null } });
    expect(clause).toContainEqual({ source: { equals: 'External Software API', mode: 'insensitive' } });
    expect(clause).toContainEqual({ source: { equals: 'Salon Pro', mode: 'insensitive' } });
    expect(clause).toContainEqual({ source: { equals: 'GymDesk', mode: 'insensitive' } });
    // generic placeholder name must not match every "External Software" labelled contact
    expect(JSON.stringify(clause)).not.toContain('"External Software"');
    expect((prisma.integrationLicense.findUnique as ReturnType<typeof vi.fn>).mock.calls[0]![0].where).toEqual({
      customerId: CUST_A,
    });
  });

  it('does not add an external clause without origin param', async () => {
    const { service, actor, findMany } = setup();
    await service.list(listContactsQuerySchema.parse({}), actor);
    expect(findMany.mock.calls[0]![0].where.AND).toBeUndefined();
  });

  it('rejects unknown origin values', () => {
    expect(() => listContactsQuerySchema.parse({ origin: 'all' })).toThrow();
  });
});
