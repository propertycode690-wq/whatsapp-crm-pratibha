import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import { updateBrandingDtoSchema } from './settings.dto';
import type { SettingsService } from './settings.service';

export class SettingsController {
  constructor(private readonly settingsService: SettingsService) {}

  getBranding = async (_req: Request, res: Response): Promise<void> => {
    const branding = await this.settingsService.getBranding();
    sendSuccess(res, branding);
  };

  updateBranding = async (req: Request, res: Response): Promise<void> => {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required');
    }
    const dto = updateBrandingDtoSchema.parse(req.body);
    const updated = await this.settingsService.updateBranding(dto, {
      userId: req.user.userId,
      ipAddress: req.ip,
      userAgent: req.get('user-agent') ?? undefined,
    });
    sendSuccess(res, updated);
  };
}
