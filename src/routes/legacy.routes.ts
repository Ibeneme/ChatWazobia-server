import crypto from 'crypto';
import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { env } from '../config/env';
import { authLimiter } from '../middleware/rateLimit';
import { parseBody } from '../middleware/validate';
import { AdminModel, WaitlistModel } from '../models/Admin';
import { REPORT_REASONS, ReportModel } from '../models/Moderation';
import { warnUser } from '../services/moderation';
import { sendWaitlistConfirmation } from '../services/email';
import { AppError, badRequest, forbidden, unauthorized } from '../utils/errors';
import { logger } from '../utils/logger';
import { asyncHandler, sendSuccess } from '../utils/response';

/** Routes carried over from the original server: landing-page waitlist and admin accounts. */

export const waitlistRouter = Router();

waitlistRouter.post(
  '/subscribe',
  authLimiter,
  asyncHandler(async (req, res) => {
    const { email } = parseBody(req, z.object({ email: z.string().trim().toLowerCase().email().max(254) }));
    if (await WaitlistModel.exists({ email })) {
      // Same shape as the original endpoint, which the landing page relies on.
      res.status(200).json({ success: false, message: 'Email already exists in waitlist.' });
      return;
    }
    await WaitlistModel.create({ email });
    sendWaitlistConfirmation(email).catch((error: unknown) => logger.error('Waitlist email failed', error));
    res.status(201).json({ success: true, message: 'Successfully subscribed to waitlist.' });
  }),
);

export const adminRouter = Router();
adminRouter.use(authLimiter);

const credentials = z.object({ email: z.string().trim().toLowerCase().email(), password: z.string().min(10).max(200) });

function adminSecret(): string {
  if (!env.JWT_SECRET) throw new AppError(503, 'INTERNAL_ERROR', 'Admin access is not configured (JWT_SECRET).');
  return env.JWT_SECRET;
}

adminRouter.post(
  '/register',
  asyncHandler(async (req, res) => {
    // The original endpoint let anyone create an admin; it now needs the server-side key.
    const provided = req.get('x-admin-key') ?? '';
    const expected = env.ADMIN_REGISTRATION_KEY ?? '';
    const matches =
      expected.length > 0 &&
      provided.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
    if (!matches) throw forbidden('Admin registration is disabled.');

    const body = parseBody(req, credentials);
    if (await AdminModel.exists({ email: body.email })) throw badRequest('VALIDATION_ERROR', 'Admin already exists');
    await AdminModel.create(body);
    sendSuccess(res, 'Admin created successfully', { email: body.email }, 201);
  }),
);

adminRouter.post(
  '/login',
  asyncHandler(async (req, res) => {
    const body = parseBody(req, credentials.extend({ password: z.string().min(1).max(200) }));
    const admin = await AdminModel.findOne({ email: body.email });
    if (!admin || !(await admin.comparePassword(body.password))) throw unauthorized('Invalid credentials');
    const token = jwt.sign({ id: String(admin._id), role: 'admin' }, adminSecret(), { expiresIn: '1h' });
    res.json({ token });
  }),
);

adminRouter.put(
  '/update-password',
  asyncHandler(async (req, res) => {
    const body = parseBody(
      req,
      z.object({ email: z.string().trim().toLowerCase().email(), oldPassword: z.string().min(1), newPassword: z.string().min(10).max(200) }),
    );
    const admin = await AdminModel.findOne({ email: body.email });
    if (!admin || !(await admin.comparePassword(body.oldPassword))) throw unauthorized('Old password is incorrect');
    admin.password = body.newPassword;
    await admin.save();
    sendSuccess(res, 'Password updated successfully');
  }),
);

/** Admin token from POST /api/admin/login, sent as "Authorization: Bearer …". */
const requireAdmin: import('express').RequestHandler = (req, _res, next) => {
  const token = (req.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  try {
    const claims = jwt.verify(token, adminSecret(), { algorithms: ['HS256'] }) as { role?: string };
    if (claims.role !== 'admin') throw new Error('not admin');
    next();
  } catch {
    next(unauthorized('Admin sign-in required.'));
  }
};

/** GET /api/admin/reports?status=open → newest reports for review. */
adminRouter.get(
  '/reports',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const status = req.query.status === 'reviewed' ? 'reviewed' : 'open';
    const reports = await ReportModel.find({ status }).sort({ createdAt: -1 }).limit(200).lean();
    sendSuccess(res, 'Reports', { reports });
  }),
);

/** POST /api/admin/reports/:id/reviewed → mark a report as handled. */
adminRouter.post(
  '/reports/:id/reviewed',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const id = String(req.params.id ?? '');
    if (!/^[a-f0-9]{24}$/.test(id)) throw badRequest('VALIDATION_ERROR', 'Bad report id.');
    await ReportModel.updateOne({ _id: id }, { $set: { status: 'reviewed' } });
    sendSuccess(res, 'Reviewed');
  }),
);

/** POST /api/admin/warnings { userId, reason, message } → send a user a warning from the team. */
adminRouter.post(
  '/warnings',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, z.object({ userId: z.string().regex(/^[a-f0-9]{24}$/), reason: z.enum(REPORT_REASONS), message: z.string().trim().min(5).max(500) }));
    sendSuccess(res, 'Warning sent', { warning: await warnUser(body.userId, body.reason, body.message, 'team') });
  }),
);
