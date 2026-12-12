import argon2 from 'argon2';
import dotenv from 'dotenv';
import { DashboardTier, PricingCategory, PrismaClient, RoleCode, UserStatus } from '@prisma/client';

dotenv.config({ quiet: true } as Parameters<typeof dotenv.config>[0]);

const prisma = new PrismaClient();

const ROLE_SEEDS: Array<{
  code: RoleCode;
  dashboardTier: DashboardTier;
  name: string;
  description: string;
}> = [
  {
    code: RoleCode.SUPER_ADMIN,
    dashboardTier: DashboardTier.SUPER_ADMIN,
    name: 'Super Admin',
    description: 'Platform owner with cross-tenant management and global billing access.',
  },
  {
    code: RoleCode.ADMIN,
    dashboardTier: DashboardTier.CUSTOMER_ADMIN,
    name: 'Admin',
    description: 'Tenant administrator role mapped to the Customer Admin dashboard.',
  },
  {
    code: RoleCode.CUSTOMER_ADMIN,
    dashboardTier: DashboardTier.CUSTOMER_ADMIN,
    name: 'Customer Admin',
    description: 'Canonical tenant administrator managing workspace CRM, wallet, and agents.',
  },
  {
    code: RoleCode.AGENT,
    dashboardTier: DashboardTier.AGENT,
    name: 'Agent',
    description: 'Canonical workspace sales/support agent.',
  },
  {
    code: RoleCode.CUSTOMER_SUPPORT,
    dashboardTier: DashboardTier.AGENT,
    name: 'Customer Support',
    description: 'Support role mapped to the Agent operations dashboard.',
  },
  {
    code: RoleCode.SUPPORT,
    dashboardTier: DashboardTier.AGENT,
    name: 'Support',
    description: 'Support alias role mapped to the Agent operations dashboard.',
  },
];

const PRICING_SEEDS: Array<{
  category: PricingCategory;
  unitPrice: string;
  description: string;
}> = [
  {
    category: PricingCategory.Marketing,
    unitPrice: '0.0450',
    description: 'Promotional broadcast campaigns and festival offers',
  },
  {
    category: PricingCategory.Utility,
    unitPrice: '0.0180',
    description: 'Appointment reminders, payment alerts, and order updates',
  },
  {
    category: PricingCategory.Authentication,
    unitPrice: '0.0120',
    description: 'OTP verification and security alerts',
  },
  {
    category: PricingCategory.Service,
    unitPrice: '0.0080',
    description: '1-to-1 agent inbox replies and customer support chats',
  },
  {
    category: PricingCategory.AI_Chat,
    unitPrice: '0.0150',
    description: 'Automated AI Sales Agent conversational responses',
  },
  {
    category: PricingCategory.LeadFinder_Search,
    unitPrice: '0.2500',
    description: 'Google Places lead discovery searches',
  },
];

async function main() {
  for (const role of ROLE_SEEDS) {
    await prisma.role.upsert({
      where: { code: role.code },
      update: {
        dashboardTier: role.dashboardTier,
        name: role.name,
        description: role.description,
      },
      create: role,
    });
  }

  for (const pricing of PRICING_SEEDS) {
    await prisma.messagePricing.upsert({
      where: { category: pricing.category },
      update: {
        unitPrice: pricing.unitPrice,
        description: pricing.description,
      },
      create: pricing,
    });
  }

  const superAdminRole = await prisma.role.findUniqueOrThrow({
    where: { code: RoleCode.SUPER_ADMIN },
  });

  const adminEmail = (process.env.SEED_SUPERADMIN_EMAIL || 'superadmin@whatsappcrm.local').trim().toLowerCase();
  const rawPassword = process.env.SEED_SUPERADMIN_PASSWORD;

  if (process.env.NODE_ENV === 'production' && (!rawPassword || rawPassword.length < 12)) {
    throw new Error('SEED_SUPERADMIN_PASSWORD (min 12 chars) is required when seeding in production.');
  }

  const passwordToHash = rawPassword && rawPassword.length >= 8 ? rawPassword : 'ChangeMe@12345';
  const passwordHash = await argon2.hash(passwordToHash, {
    type: argon2.argon2id,
  });

  await prisma.user.upsert({
    where: { email: adminEmail },
    update: {
      roleId: superAdminRole.id,
      status: UserStatus.Active,
      ...(process.env.NODE_ENV !== 'production' ? { passwordHash } : {}),
    },
    create: {
      name: 'Platform Super Admin',
      email: adminEmail,
      passwordHash,
      roleId: superAdminRole.id,
      customerId: null,
      status: UserStatus.Active,
      country: 'Global',
    },
  });

  // Seed default development Customer Workspace + Customer Admin + Agent for 3-dashboard testing
  if (process.env.NODE_ENV !== 'production') {
    const [customerAdminRole, agentRole] = await Promise.all([
      prisma.role.findUniqueOrThrow({ where: { code: RoleCode.CUSTOMER_ADMIN } }),
      prisma.role.findUniqueOrThrow({ where: { code: RoleCode.AGENT } }),
    ]);

    const demoWorkspace = await prisma.customer.upsert({
      where: { workspaceCode: 'acme-demo' },
      update: { status: 'Active' },
      create: {
        workspaceCode: 'acme-demo',
        companyName: 'Acme Corp',
        contactPerson: 'Acme Admin',
        email: 'admin@whatsappcrm.local',
        adminEmail: 'admin@whatsappcrm.local',
        phone: '+919999999900',
        planTier: 'Growth',
        status: 'Active',
        industry: 'B2B SaaS',
        country: 'India',
        activeSeats: 5,
        monthlyQuota: 5000,
      },
    });

    await prisma.user.upsert({
      where: { email: 'admin@whatsappcrm.local' },
      update: {
        roleId: customerAdminRole.id,
        customerId: demoWorkspace.id,
        status: UserStatus.Active,
        passwordHash,
      },
      create: {
        name: 'Workspace Customer Admin',
        email: 'admin@whatsappcrm.local',
        passwordHash,
        roleId: customerAdminRole.id,
        customerId: demoWorkspace.id,
        status: UserStatus.Active,
        country: 'India',
      },
    });

    await prisma.user.upsert({
      where: { email: 'agent@whatsappcrm.local' },
      update: {
        roleId: agentRole.id,
        customerId: demoWorkspace.id,
        status: UserStatus.Active,
        passwordHash,
      },
      create: {
        name: 'Workspace Sales Agent',
        email: 'agent@whatsappcrm.local',
        passwordHash,
        roleId: agentRole.id,
        customerId: demoWorkspace.id,
        status: UserStatus.Active,
        country: 'India',
      },
    });
  }

  const [roleCount, pricingCount, userCount] = await Promise.all([
    prisma.role.count(),
    prisma.messagePricing.count(),
    prisma.user.count(),
  ]);

  console.log(
    JSON.stringify({
      seeded: true,
      roles: roleCount,
      messagePricing: pricingCount,
      users: userCount,
      superAdminEmail: adminEmail,
    })
  );
}

main()
  .catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
