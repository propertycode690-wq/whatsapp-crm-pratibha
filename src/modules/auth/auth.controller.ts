import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import type { AppEnv } from '../../config/env';
import { changePasswordDtoSchema, loginDtoSchema, updateProfileDtoSchema } from './auth.dto';
import {
  AuthService,
  buildRefreshCookieOptions,
  REFRESH_TOKEN_COOKIE_NAME,
} from './auth.service';

function getRequestMeta(req: Request) {
  return {
    ipAddress: req.ip,
    userAgent: req.get('user-agent') ?? undefined,
  };
}

export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly env: AppEnv
  ) {}

  login = async (req: Request, res: Response): Promise<void> => {
    const dto = loginDtoSchema.parse(req.body);
    const result = await this.authService.login(dto, getRequestMeta(req));

    res.cookie(REFRESH_TOKEN_COOKIE_NAME, result.refreshToken, buildRefreshCookieOptions(this.env, req));
    sendSuccess(res, {
      accessToken: result.accessToken,
      user: result.user,
    });
  };

  refresh = async (req: Request, res: Response): Promise<void> => {
    const rawCookie = req.cookies?.[REFRESH_TOKEN_COOKIE_NAME] as string | undefined;
    const result = await this.authService.refresh(rawCookie, getRequestMeta(req));

    res.cookie(REFRESH_TOKEN_COOKIE_NAME, result.refreshToken, buildRefreshCookieOptions(this.env, req));
    sendSuccess(res, {
      accessToken: result.accessToken,
      user: result.user,
    });
  };

  logout = async (req: Request, res: Response): Promise<void> => {
    const rawCookie = req.cookies?.[REFRESH_TOKEN_COOKIE_NAME] as string | undefined;
    await this.authService.logout(rawCookie);

    const cookieOptions = buildRefreshCookieOptions(this.env, req);
    res.clearCookie(REFRESH_TOKEN_COOKIE_NAME, {
      httpOnly: cookieOptions.httpOnly,
      secure: cookieOptions.secure,
      sameSite: cookieOptions.sameSite,
      path: cookieOptions.path,
    });
    sendSuccess(res, { loggedOut: true });
  };

  me = async (req: Request, res: Response): Promise<void> => {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required');
    }
    const user = await this.authService.getMe(req.user.userId);
    sendSuccess(res, { user });
  };

  updateProfile = async (req: Request, res: Response): Promise<void> => {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required');
    }
    const dto = updateProfileDtoSchema.parse(req.body);
    const user = await this.authService.updateProfile(req.user.userId, dto);
    sendSuccess(res, { user });
  };

  changePassword = async (req: Request, res: Response): Promise<void> => {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required');
    }
    const dto = changePasswordDtoSchema.parse(req.body);
    await this.authService.changePassword(req.user.userId, dto, getRequestMeta(req));

    const cookieOptions = buildRefreshCookieOptions(this.env, req);
    res.clearCookie(REFRESH_TOKEN_COOKIE_NAME, {
      httpOnly: cookieOptions.httpOnly,
      secure: cookieOptions.secure,
      sameSite: cookieOptions.sameSite,
      path: cookieOptions.path,
    });
    sendSuccess(res, { passwordChanged: true });
  };
}
