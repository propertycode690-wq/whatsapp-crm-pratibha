import { Router } from 'express';
import { z } from 'zod';
import { DASHBOARD_TIERS } from '../../common/constants/roles';
import { UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { enforceTenantScope } from '../../middleware/enforceTenantScope';
import { requireDashboardTiers } from '../../middleware/requireRoles';
import {
  createWorkspaceApiKeyDtoSchema,
  IngestService,
  updateApiKeySigningDtoSchema,
} from '../ingest/ingest.service';
import { enqueueMetaAdsSyncJob } from '../../queues';
import {
  assignIntegrationLicenseDtoSchema,
  connectMetaAdsDtoSchema,
  createExternalIntegrationDtoSchema,
  createInstagramRuleDtoSchema,
  IntegrationsService,
  listExternalMembershipsQuerySchema,
  metaAdsAnalyticsQuerySchema,
  metaConnectPageDtoSchema,
  metaOAuthPagesDtoSchema,
  sendMetaConversionEventDtoSchema,
  syncMetaAdsDtoSchema,
  updateAdCampaignDtoSchema,
  updateExternalIntegrationDtoSchema,
  updateInstagramRuleDtoSchema,
  upsertLeadSourceDtoSchema,
  upsertMetaAdsDtoSchema,
} from './integrations.service';

const uuidParamsSchema = z.object({ id: z.string().uuid() });
const sourceKeyParamsSchema = z.object({ sourceKey: z.string().trim().min(2).max(64) });

export interface CreateIntegrationsRouterOptions {
  env?: AppEnv;
  integrationsService?: IntegrationsService;
  ingestService?: IngestService;
}

function getActor(req: Parameters<Parameters<typeof asyncHandler>[0]>[0]) {
  if (!req.user) throw new UnauthorizedError();
  return {
    userId: req.user.userId,
    role: req.user.role,
    tenantCustomerId: req.tenantCustomerId ?? null,
  };
}

export function createLeadSourcesRouter(options: CreateIntegrationsRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const service = options.integrationsService ?? new IntegrationsService(getPrismaClient, env);
  const router = Router();

  // Google OAuth callback is a browser redirect authenticated by HMAC-signed state
  router.get('/google-sheets/oauth/callback', asyncHandler(async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    if (!code || !state) {
      res.status(400).json({ error: 'Missing Google OAuth code or state' });
      return;
    }
    const result = await service.handleGoogleSheetsOAuthCallback(code, state);
    if (req.accepts('json') && !req.accepts('html')) {
      sendSuccess(res, result);
      return;
    }
    const redirectBase =
      env.GOOGLE_OAUTH_SUCCESS_REDIRECT_URL ||
      `${env.CORS_ORIGINS[0]?.replace(/\/+$/, '') || 'http://localhost:5173'}/admin/lead-sources`;
    const sep = redirectBase.includes('?') ? '&' : '?';
    res.redirect(`${redirectBase}${sep}googleSheets=connected`);
  }));

  router.get('/google-ads/oauth/callback', asyncHandler(async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    if (!code || !state) {
      res.status(400).json({ error: 'Missing Google Ads OAuth code or state' });
      return;
    }
    const result = await service.handleGoogleAdsOAuthCallback(code, state);
    if (req.accepts('json') && !req.accepts('html')) {
      sendSuccess(res, result);
      return;
    }
    const redirectBase =
      env.GOOGLE_OAUTH_SUCCESS_REDIRECT_URL ||
      `${env.CORS_ORIGINS[0]?.replace(/\/+$/, '') || 'http://localhost:5173'}/admin/meta-ads`;
    const sep = redirectBase.includes('?') ? '&' : '?';
    res.redirect(`${redirectBase}${sep}googleAds=connected`);
  }));

  router.get('/meta-ads/oauth/callback', asyncHandler(async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    if (!code || !state) {
      res.status(400).json({ error: 'Missing Meta Ads OAuth code or state' });
      return;
    }
    const result = await service.handleMetaAdsOAuthCallback(code, state);
    if (req.accepts('json') && !req.accepts('html')) {
      sendSuccess(res, result);
      return;
    }
    const redirectBase =
      `${env.CORS_ORIGINS[0]?.replace(/\/+$/, '') || 'http://localhost:5173'}/admin/meta-ads`;
    const sep = redirectBase.includes('?') ? '&' : '?';
    res.redirect(`${redirectBase}${sep}metaAds=connected`);
  }));

  router.use(
    createAuthenticateJwt(env),
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    enforceTenantScope()
  );

  router.get('/', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.listLeadSources(getActor(req)));
  }));
  router.get('/google-sheets/oauth/url', asyncHandler(async (req, res) => {
    sendSuccess(res, service.getGoogleSheetsOAuthUrl(getActor(req)));
  }));
  router.get('/google-sheets/spreadsheets', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.listGoogleSpreadsheets(getActor(req)));
  }));
  router.get('/google-sheets/spreadsheets/:spreadsheetId/tabs', asyncHandler(async (req, res) => {
    const spreadsheetId = String(req.params.spreadsheetId || '').trim();
    const tab = typeof req.query.tab === 'string' ? req.query.tab : undefined;
    sendSuccess(res, await service.listGoogleSpreadsheetTabs(spreadsheetId, tab, getActor(req)));
  }));
  router.post('/google-sheets/sync', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.syncGoogleSheets(getActor(req)));
  }));
  router.get('/meta_ads/oauth/url', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.getFacebookPageOAuthUrl(getActor(req)));
  }));
  router.post('/meta_ads/oauth-pages', asyncHandler(async (req, res) => {
    const dto = metaOAuthPagesDtoSchema.parse(req.body);
    sendSuccess(res, await service.discoverMetaPages(dto, getActor(req)));
  }));
  router.post('/meta_ads/connect-page', asyncHandler(async (req, res) => {
    const dto = metaConnectPageDtoSchema.parse(req.body);
    sendSuccess(res, await service.connectMetaPage(dto, getActor(req)));
  }));
  router.get('/google-ads/webhook-config', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.getOrInitGoogleAdsWebhookConfig(getActor(req)));
  }));
  router.post('/google-ads/regenerate-key', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.regenerateGoogleAdsWebhookKey(getActor(req)));
  }));
  router.post('/:sourceKey/test', asyncHandler(async (req, res) => {
    const { sourceKey } = sourceKeyParamsSchema.parse(req.params);
    sendSuccess(res, await service.testLeadSourceConnection(sourceKey, getActor(req)));
  }));
  router.put('/:sourceKey', asyncHandler(async (req, res) => {
    const { sourceKey } = sourceKeyParamsSchema.parse(req.params);
    const dto = upsertLeadSourceDtoSchema.parse(req.body);
    sendSuccess(res, await service.upsertLeadSource(sourceKey, dto, getActor(req)));
  }));

  return router;
}

export function createMetaAdsRouter(options: CreateIntegrationsRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const service = options.integrationsService ?? new IntegrationsService(getPrismaClient, env);
  const router = Router();
  router.use(
    createAuthenticateJwt(env),
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    enforceTenantScope()
  );

  router.get('/', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.getMetaAds(getActor(req)));
  }));
  router.get('/analytics', asyncHandler(async (req, res) => {
    const query = metaAdsAnalyticsQuerySchema.parse(req.query);
    sendSuccess(res, await service.getMetaAdsAnalytics(getActor(req), query));
  }));
  router.put('/', asyncHandler(async (req, res) => {
    const dto = upsertMetaAdsDtoSchema.parse(req.body);
    sendSuccess(res, await service.upsertMetaAds(dto, getActor(req)));
  }));
  router.post('/connect-meta', asyncHandler(async (req, res) => {
    const dto = connectMetaAdsDtoSchema.parse(req.body);
    sendSuccess(res, await service.connectMetaAdsAccount(dto, getActor(req)));
  }));
  router.get('/meta/oauth/url', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.getMetaAdsMarketingOAuthUrl(getActor(req)));
  }));
  router.get('/google/oauth/url', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.getGoogleAdsOAuthUrl(getActor(req)));
  }));
  router.post('/sync', asyncHandler(async (req, res) => {
    const hasBody = req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0;
    const dto = hasBody ? syncMetaAdsDtoSchema.parse(req.body) : {};
    if (dto.background) {
      const actor = getActor(req);
      if (!actor.tenantCustomerId) {
        throw new UnauthorizedError('Tenant customer context required');
      }
      const result = await enqueueMetaAdsSyncJob({
        customerId: actor.tenantCustomerId,
        startDate: dto.startDate,
        endDate: dto.endDate,
        datePreset: dto.datePreset,
      });
      sendSuccess(res, { ...result, accepted: true }, 202);
      return;
    }
    sendSuccess(res, await service.syncAdsCampaigns(getActor(req), dto));
  }));
  router.patch('/campaigns/:campaignId', asyncHandler(async (req, res) => {
    const campaignId = z.string().trim().min(1).max(128).parse(req.params.campaignId);
    const dto = updateAdCampaignDtoSchema.parse(req.body);
    sendSuccess(res, await service.updateAdCampaign(campaignId, dto, getActor(req)));
  }));
  router.post('/conversions', asyncHandler(async (req, res) => {
    const dto = sendMetaConversionEventDtoSchema.parse(req.body);
    sendSuccess(res, await service.sendMetaConversionEvent(dto, getActor(req)));
  }));

  return router;
}

export function createExternalIntegrationsRouter(
  options: CreateIntegrationsRouterOptions = {}
): Router {
  const env = options.env ?? getEnv();
  const service = options.integrationsService ?? new IntegrationsService(getPrismaClient, env);
  const ingestService = options.ingestService ?? new IngestService(getPrismaClient, env);
  const router = Router();
  router.use(
    createAuthenticateJwt(env),
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    enforceTenantScope()
  );

  router.get('/license', asyncHandler(async (req, res) => {
    const actor = getActor(req);
    if (!actor.tenantCustomerId) throw new UnauthorizedError('Workspace context required');
    sendSuccess(res, await service.getIntegrationLicense(actor.tenantCustomerId, actor));
  }));

  router.get('/licenses', requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN), asyncHandler(async (req, res) => {
    const customerId = typeof req.query.customerId === 'string' ? z.string().uuid().parse(req.query.customerId) : undefined;
    const status = typeof req.query.status === 'string'
      ? z.enum(['Active', 'Inactive', 'Revoked']).parse(req.query.status)
      : undefined;
    sendSuccess(res, await service.listIntegrationLicenses(getActor(req), { customerId, status }));
  }));
  router.get('/licenses/:customerId', requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN), asyncHandler(async (req, res) => {
    const customerId = z.string().uuid().parse(req.params.customerId);
    sendSuccess(res, await service.getIntegrationLicense(customerId, getActor(req)));
  }));
  router.post('/licenses', requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN), asyncHandler(async (req, res) => {
    const dto = assignIntegrationLicenseDtoSchema.parse(req.body);
    sendSuccess(res, await service.assignIntegrationLicense(dto, getActor(req)), 201);
  }));
  router.patch('/licenses/:customerId/activate', requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN), asyncHandler(async (req, res) => {
    const customerId = z.string().uuid().parse(req.params.customerId);
    sendSuccess(res, await service.updateIntegrationLicenseStatus(customerId, 'Active', getActor(req)));
  }));
  router.patch('/licenses/:customerId/deactivate', requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN), asyncHandler(async (req, res) => {
    const customerId = z.string().uuid().parse(req.params.customerId);
    sendSuccess(res, await service.updateIntegrationLicenseStatus(customerId, 'Inactive', getActor(req)));
  }));
  router.patch('/licenses/:customerId/revoke', requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN), asyncHandler(async (req, res) => {
    const customerId = z.string().uuid().parse(req.params.customerId);
    sendSuccess(res, await service.updateIntegrationLicenseStatus(customerId, 'Revoked', getActor(req)));
  }));

  router.get('/logs', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.listExternalSyncLogs(getActor(req)));
  }));
  router.get('/memberships', asyncHandler(async (req, res) => {
    const query = listExternalMembershipsQuerySchema.parse(req.query);
    const result = await service.listExternalMemberships(query, getActor(req));
    sendSuccess(res, result.items, 200, result.meta);
  }));
  router.get('/api-keys', asyncHandler(async (req, res) => {
    const actor = getActor(req);
    if (!actor.tenantCustomerId) throw new UnauthorizedError('Workspace context required');
    sendSuccess(res, await ingestService.listApiKeys(actor.tenantCustomerId));
  }));
  router.post('/api-keys', asyncHandler(async (req, res) => {
    const actor = getActor(req);
    if (!actor.tenantCustomerId) throw new UnauthorizedError('Workspace context required');
    const dto = createWorkspaceApiKeyDtoSchema.parse(req.body);
    sendSuccess(res, await ingestService.createApiKey(actor.tenantCustomerId, dto), 201);
  }));
  router.post('/api-keys/:id/regenerate', asyncHandler(async (req, res) => {
    const actor = getActor(req);
    if (!actor.tenantCustomerId) throw new UnauthorizedError('Workspace context required');
    const { id } = uuidParamsSchema.parse(req.params);
    sendSuccess(res, await ingestService.regenerateApiKey(actor.tenantCustomerId, id), 201);
  }));
  router.put('/api-keys/:id/signing', asyncHandler(async (req, res) => {
    const actor = getActor(req);
    if (!actor.tenantCustomerId) throw new UnauthorizedError('Workspace context required');
    const { id } = uuidParamsSchema.parse(req.params);
    const dto = updateApiKeySigningDtoSchema.parse(req.body);
    sendSuccess(res, await ingestService.updateApiKeySigning(actor.tenantCustomerId, id, dto));
  }));
  router.delete('/api-keys/:id', asyncHandler(async (req, res) => {
    const actor = getActor(req);
    if (!actor.tenantCustomerId) throw new UnauthorizedError('Workspace context required');
    const { id } = uuidParamsSchema.parse(req.params);
    sendSuccess(res, await ingestService.revokeApiKey(actor.tenantCustomerId, id));
  }));

  router.get('/', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.listExternalIntegrations(getActor(req)));
  }));
  router.post('/', asyncHandler(async (req, res) => {
    const dto = createExternalIntegrationDtoSchema.parse(req.body);
    sendSuccess(res, await service.createExternalIntegration(dto, getActor(req)), 201);
  }));
  router.patch('/:id', asyncHandler(async (req, res) => {
    const { id } = uuidParamsSchema.parse(req.params);
    const dto = updateExternalIntegrationDtoSchema.parse(req.body);
    sendSuccess(res, await service.updateExternalIntegration(id, dto, getActor(req)));
  }));
  router.delete('/:id', asyncHandler(async (req, res) => {
    const { id } = uuidParamsSchema.parse(req.params);
    await service.deleteExternalIntegration(id, getActor(req));
    sendSuccess(res, { deleted: true });
  }));
  router.post('/:id/sync', asyncHandler(async (req, res) => {
    const { id } = uuidParamsSchema.parse(req.params);
    sendSuccess(res, await service.triggerExternalSync(id, getActor(req)), 201);
  }));
  router.post('/:id/test', asyncHandler(async (req, res) => {
    const { id } = uuidParamsSchema.parse(req.params);
    sendSuccess(res, await service.testExternalIntegration(id, getActor(req)));
  }));

  return router;
}

export function createInstagramRouter(options: CreateIntegrationsRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const service = options.integrationsService ?? new IntegrationsService(getPrismaClient, env);
  const router = Router();
  router.use(
    createAuthenticateJwt(env),
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    enforceTenantScope()
  );

  router.get('/comment-rules', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.listInstagramRules(getActor(req)));
  }));
  router.post('/comment-rules', asyncHandler(async (req, res) => {
    const dto = createInstagramRuleDtoSchema.parse(req.body);
    sendSuccess(res, await service.createInstagramRule(dto, getActor(req)), 201);
  }));
  router.patch('/comment-rules/:id', asyncHandler(async (req, res) => {
    const { id } = uuidParamsSchema.parse(req.params);
    const dto = updateInstagramRuleDtoSchema.parse(req.body);
    sendSuccess(res, await service.updateInstagramRule(id, dto, getActor(req)));
  }));
  router.delete('/comment-rules/:id', asyncHandler(async (req, res) => {
    const { id } = uuidParamsSchema.parse(req.params);
    await service.deleteInstagramRule(id, getActor(req));
    sendSuccess(res, { deleted: true });
  }));
  router.get('/logs', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.listInstagramLogs(getActor(req)));
  }));

  return router;
}
