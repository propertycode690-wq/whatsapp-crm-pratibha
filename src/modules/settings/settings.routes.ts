import { Router } from 'express';
import { ACTIVE_ROLES } from '../../common/constants/roles';
import { sendSuccess } from '../../common/responses/apiResponse';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { requireRoles } from '../../middleware/requireRoles';
import { SettingsController } from './settings.controller';
import { SettingsService } from './settings.service';

export interface CreateSettingsRouterOptions {
  env?: AppEnv;
  settingsService?: SettingsService;
}

export function createSettingsRouter(options: CreateSettingsRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const settingsService = options.settingsService ?? new SettingsService(getPrismaClient);
  const controller = new SettingsController(settingsService);
  const authenticate = createAuthenticateJwt(env);

  const router = Router();
  router.use(authenticate);

  router.get('/branding', asyncHandler(controller.getBranding));
  router.put(
    '/branding',
    requireRoles(ACTIVE_ROLES.SUPER_ADMIN),
    asyncHandler(controller.updateBranding)
  );
  router.get(
    '/meta-status',
    requireRoles(ACTIVE_ROLES.SUPER_ADMIN),
    asyncHandler(async (_req, res) => {
      const base = env.APP_PUBLIC_URL.replace(/\/+$/, '');
      sendSuccess(res, {
        architecture: 'OPTION_A_CENTRAL_META_APP',
        graphApiVersion: env.META_GRAPH_API_VERSION,
        appPublicUrl: env.APP_PUBLIC_URL,
        webhookCallbackUrl: `${base}${env.API_PREFIX}/webhooks/meta`,
        oauthRedirectUri: env.META_OAUTH_REDIRECT_URI || null,
        configured: {
          META_APP_ID: Boolean(env.META_APP_ID),
          META_APP_SECRET: Boolean(env.META_APP_SECRET),
          META_WEBHOOK_VERIFY_TOKEN: Boolean(env.META_WEBHOOK_VERIFY_TOKEN),
          META_EMBEDDED_SIGNUP_CONFIG_ID: Boolean(env.META_EMBEDDED_SIGNUP_CONFIG_ID),
          META_OAUTH_REDIRECT_URI: Boolean(env.META_OAUTH_REDIRECT_URI),
        },
        readyForEmbeddedSignup: Boolean(
          env.META_APP_ID && env.META_APP_SECRET && env.META_EMBEDDED_SIGNUP_CONFIG_ID
        ),
        readyForLeadAdsAndWebhooks: Boolean(
          env.META_APP_ID && env.META_APP_SECRET && env.META_WEBHOOK_VERIFY_TOKEN
        ),
      });
    })
  );

  return router;
}
