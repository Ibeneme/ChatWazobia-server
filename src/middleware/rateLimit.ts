import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { Request } from 'express';
import { env } from '../config/env';
import { sendError } from '../utils/response';

const noOtpLimits = env.OTP_NO_LIMITS;

function limiter(windowMs: number, limit: number, keyByUser = false, otp = false) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: () => otp && noOtpLimits,
    keyGenerator: (req: Request) => (keyByUser && req.user ? `user:${req.user.id}` : ipKeyGenerator(req.ip ?? '')),
    handler: (_req, res) => sendError(res, 429, 'RATE_LIMITED', 'Too many requests. Please slow down and try again.'),
  });
}

/** Everything under /api. */
export const apiLimiter = limiter(60_000, 300);
/** OTP endpoints: brute-force and SMS-cost protection on top of the per-number limits. */
export const otpLimiter = limiter(15 * 60_000, 20, false, true);
export const authLimiter = limiter(15 * 60_000, 60);
/** Paid AI endpoints, per signed-in user. */
export const aiLimiter = limiter(60_000, 30, true);
export const imageLimiter = limiter(60 * 60_000, 20, true);
export const uploadLimiter = limiter(60_000, 40, true);
