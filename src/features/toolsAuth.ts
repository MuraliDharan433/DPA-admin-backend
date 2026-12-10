import { Router, type Response } from 'express';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.middleware';
import { validate } from '../middleware/validate.middleware';
import { authRateLimiter } from '../middleware/rateLimiter.middleware';
import { asyncHandler } from '../utils/asyncHandler';
import { ok, ApiError } from '../utils/apiResponse';
import { comparePassword, hashPassword } from '../utils/password';
import {
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
  msFromDuration,
  type AccessTokenPayload,
  type RefreshTokenPayload,
} from '../utils/jwt';
import { env } from '../config/env';
import { UserStatus, AuditAction } from '../constants/enums.constant';
import type { IUser } from '../models/User.model';
import {
  getUserOrFail,
  findUserByEmailWithSecrets,
  getEffectivePermissions,
  recordSuccessfulLogin,
  recordFailedLogin,
  setToolsRefreshTokenHash,
} from './user';
import { writeAuditLog } from './auditLog';

/**
 * Login for the DPA Tools app (served at /auth/tools/*).
 *
 * Same accounts, passwords, lock-out and permissions as the dashboard login, but it keeps its OWN refresh token
 * (toolsRefreshTokenHash). The dashboard's refresh token is never read or changed here, so being signed in to both
 * at once works. Nothing in the existing /auth routes behaves differently.
 */
const TOOLS_COOKIE = 'toolsRefreshToken';

const loginSchema = z.object({ email: z.string().email(), password: z.string().min(1) });

function setCookie(res: Response, token: string, maxAgeMs: number) {
  res.cookie(TOOLS_COOKIE, token, {
    httpOnly: true,
    secure: env.nodeEnv === 'production',
    sameSite: env.cookieSameSite,
    maxAge: maxAgeMs,
    path: '/',
  });
}

function view(user: IUser) {
  const role = user.role as unknown as { id: string; name: string };
  return {
    userId: user.id,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    roleId: role.id,
    roleName: role.name,
    permissions: getEffectivePermissions(user),
  };
}

async function issue(user: IUser) {
  const role = user.role as unknown as { id: string; name: string };
  const payload: AccessTokenPayload = {
    sub: user.id,
    email: user.email,
    roleId: role.id,
    roleName: role.name,
    permissions: getEffectivePermissions(user),
  };
  const refreshToken = signRefreshToken({ sub: user.id, jti: randomBytes(16).toString('hex') } as RefreshTokenPayload, env.jwt.refreshExpiresIn);
  await setToolsRefreshTokenHash(user.id, await hashPassword(refreshToken));
  return { accessToken: signAccessToken(payload), refreshToken, maxAgeMs: msFromDuration(env.jwt.refreshExpiresIn) };
}

const router = Router();

router.post(
  '/login',
  authRateLimiter,
  validate(loginSchema),
  asyncHandler(async (req, res) => {
    const { email, password } = req.body;
    const user = await findUserByEmailWithSecrets(email);
    if (!user) throw ApiError.unauthorized('Invalid email or password');

    if (user.lockUntil && user.lockUntil.getTime() > Date.now()) {
      const minutesLeft = Math.ceil((user.lockUntil.getTime() - Date.now()) / 60000);
      throw new ApiError(403, `Account temporarily locked due to failed login attempts. Try again in ${minutesLeft} minute(s).`, 'FORBIDDEN');
    }
    if (!(await comparePassword(password, user.passwordHash))) {
      await recordFailedLogin(user.id);
      throw ApiError.unauthorized('Invalid email or password');
    }
    if (user.status !== UserStatus.ACTIVE) {
      throw new ApiError(403, `Your account is ${user.status.toLowerCase()}. Contact your administrator.`, 'FORBIDDEN');
    }

    await recordSuccessfulLogin(user.id);
    const t = await issue(user);
    await writeAuditLog({
      userId: user.id,
      action: AuditAction.LOGIN,
      module: 'tools',
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    setCookie(res, t.refreshToken, t.maxAgeMs);
    return ok(res, 'Login successful', { accessToken: t.accessToken, user: view(user) });
  }),
);

router.post(
  '/refresh',
  asyncHandler(async (req, res) => {
    const token = req.cookies?.[TOOLS_COOKIE];
    if (!token) throw ApiError.unauthorized('Session expired, please log in again');

    let payload: RefreshTokenPayload;
    try {
      payload = verifyRefreshToken(token);
    } catch {
      throw ApiError.unauthorized('Session expired, please log in again');
    }

    const user = await getUserOrFail(payload.sub);
    const withSecrets = await findUserByEmailWithSecrets(user.email);
    if (!withSecrets?.toolsRefreshTokenHash) throw ApiError.unauthorized('Session expired, please log in again');
    if (!(await comparePassword(token, withSecrets.toolsRefreshTokenHash))) {
      await setToolsRefreshTokenHash(user.id, null);
      throw ApiError.unauthorized('Session expired, please log in again');
    }
    if (user.status !== UserStatus.ACTIVE) throw new ApiError(403, 'Your account is no longer active', 'FORBIDDEN');

    const t = await issue(user);
    setCookie(res, t.refreshToken, t.maxAgeMs);
    return ok(res, 'Token refreshed', { accessToken: t.accessToken, user: view(user) });
  }),
);

router.post(
  '/logout',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (req.user) {
      await setToolsRefreshTokenHash(req.user.userId, null);
      await writeAuditLog({
        userId: req.user.userId,
        action: AuditAction.LOGOUT,
        module: 'tools',
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      });
    }
    res.clearCookie(TOOLS_COOKIE, { path: '/' });
    return ok(res, 'Logged out successfully', null);
  }),
);

export default router;
