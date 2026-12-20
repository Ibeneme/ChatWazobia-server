import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { isAppAdmin } from '../config/admins';
import { authenticate, userIdOf } from '../middleware/auth';
import { parseBody, parseQuery } from '../middleware/validate';
import { ReportModel, WarningModel } from '../models/Moderation';
import { PushTokenModel } from '../models/PushToken';
import { UserModel } from '../models/User';
import { draftPushes, getPlan, MAX_PER_DAY, recentAnnouncements, ROUTES, savePlan, sendAnnouncement, suggestedTimes } from '../services/marketing';
import { warnUser } from '../services/moderation';
import { adminSettings, deleteOfficial, sendOfficial, updateSettings } from '../services/official';
import { badRequest, forbidden, notFound } from '../utils/errors';
import { asyncHandler, sendSuccess } from '../utils/response';

/** Admin tools in the app, for people whose account email is on the admin list. */
const router = Router();

const requireAppAdmin: RequestHandler = (req, _res, next) => {
  UserModel.findById(userIdOf(req))
    .select('role email')
    .lean()
    .then((user) => next(user && isAppAdmin(user) ? undefined : forbidden('Admins only.')))
    .catch(next);
};

router.use(authenticate, requireAppAdmin);

const objectId = z.string().regex(/^[a-f0-9]{24}$/);
const route = z.enum(ROUTES);
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** GET /api/admin-app/overview → counts for the admin home. */
router.get(
  '/overview',
  asyncHandler(async (_req, res) => {
    const [users, reachable, openReports, warnings] = await Promise.all([
      UserModel.estimatedDocumentCount(),
      PushTokenModel.distinct('userId').then((ids) => ids.length),
      ReportModel.countDocuments({ status: 'open' }),
      WarningModel.countDocuments({}),
    ]);
    sendSuccess(res, 'Overview', { users, reachable, openReports, warnings, maxPerDay: MAX_PER_DAY, routes: ROUTES });
  }),
);

/** GET /api/admin-app/users?q= → people to pick for a push. */
router.get(
  '/users',
  asyncHandler(async (req, res) => {
    const { q } = parseQuery(req, z.object({ q: z.string().trim().max(40).optional() }));
    const filter = q
      ? { $or: [{ username: { $regex: escape(q), $options: 'i' } }, { handle: { $regex: escape(q.replace(/^@/, '')), $options: 'i' } }, { phoneNumber: { $regex: escape(q.replace(/\s/g, '')) } }] }
      : {};
    const users = await UserModel.find(filter).sort({ updatedAt: -1 }).limit(50).select('username handle phoneNumber profilePictureUrl').lean();
    sendSuccess(res, 'Users', {
      users: users.map((user) => ({ _id: String(user._id), name: user.username ?? '', handle: user.handle ?? null, phoneNumber: user.phoneNumber, profilePictureUrl: user.profilePictureUrl ?? null })),
    });
  }),
);

/** POST /api/admin-app/push { title, body, route, audience, userIds? } → send now. */
router.post(
  '/push',
  asyncHandler(async (req, res) => {
    const body = parseBody(
      req,
      z.object({
        title: z.string().trim().min(1).max(60),
        body: z.string().trim().min(1).max(180),
        route: route.default('/games'),
        audience: z.enum(['all', 'selected']),
        userIds: z.array(objectId).max(500).optional(),
      }),
    );
    if (body.audience === 'selected' && !body.userIds?.length) throw badRequest('VALIDATION_ERROR', 'Pick at least one person.');
    sendSuccess(res, 'Sent', await sendAnnouncement(userIdOf(req), body));
  }),
);

/** GET /api/admin-app/official → the official chat's settings (public, testers). */
router.get('/official', asyncHandler(async (_req, res) => sendSuccess(res, 'Official', await adminSettings())));

/** PUT /api/admin-app/official { public?, testerIds? } */
router.put(
  '/official',
  asyncHandler(async (req, res) => {
    const body = parseBody(req, z.object({ public: z.boolean().optional(), testerIds: z.array(objectId).max(50).optional() }));
    sendSuccess(res, 'Saved', await updateSettings(userIdOf(req), body));
  }),
);

/** POST /api/admin-app/official/messages { text } → sent as ChatWazobia AI. */
router.post(
  '/official/messages',
  asyncHandler(async (req, res) => {
    const body = parseBody(req, z.object({ text: z.string().trim().min(1).max(2000) }));
    sendSuccess(res, 'Sent', await sendOfficial(userIdOf(req), body.text));
  }),
);

/** DELETE /api/admin-app/official/messages/:id */
router.delete(
  '/official/messages/:id',
  asyncHandler(async (req, res) => {
    const id = objectId.parse(req.params.id);
    await deleteOfficial(id);
    sendSuccess(res, 'Deleted', null);
  }),
);

/** GET /api/admin-app/pushes → recent pushes, by admins and the daily plan. */
router.get(
  '/pushes',
  asyncHandler(async (_req, res) => {
    sendSuccess(res, 'Pushes', { pushes: await recentAnnouncements() });
  }),
);

/** GET /api/admin-app/plan → the daily plan. */
router.get(
  '/plan',
  asyncHandler(async (_req, res) => {
    sendSuccess(res, 'Plan', { plan: await getPlan() });
  }),
);

const slotSchema = z.object({
  slotId: z.string().max(64).optional(),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  mode: z.enum(['auto', 'custom']),
  title: z.string().trim().max(60).default(''),
  body: z.string().trim().max(180).default(''),
  route: route.default('/games'),
});

/** PUT /api/admin-app/plan { enabled, slots } → save the daily plan. */
router.put(
  '/plan',
  asyncHandler(async (req, res) => {
    const body = parseBody(req, z.object({ enabled: z.boolean(), slots: z.array(slotSchema).max(MAX_PER_DAY) }));
    sendSuccess(res, 'Saved', { plan: await savePlan(userIdOf(req), body) });
  }),
);

/** POST /api/admin-app/plan/draft { count, theme? } → AI drafts with suggested times, for the admin to edit. */
router.post(
  '/plan/draft',
  asyncHandler(async (req, res) => {
    const { count, theme } = parseBody(req, z.object({ count: z.number().int().min(1).max(MAX_PER_DAY), theme: z.string().trim().max(200).default('') }));
    const drafts = await draftPushes(count, theme);
    const times = suggestedTimes(count);
    sendSuccess(res, 'Drafts', { drafts: drafts.map((draft, index) => ({ ...draft, time: times[index] ?? '18:00' })) });
  }),
);

/** GET /api/admin-app/reports?status=open|reviewed → reports with names. */
router.get(
  '/reports',
  asyncHandler(async (req, res) => {
    const { status } = parseQuery(req, z.object({ status: z.enum(['open', 'reviewed']).default('open') }));
    const reports = await ReportModel.find({ status }).sort({ createdAt: -1 }).limit(100).lean();
    const ids = [...new Set(reports.flatMap((report) => [report.reporterId, report.targetId]))];
    const [users, counts, warned] = await Promise.all([
      UserModel.find({ _id: { $in: ids } }).select('username handle profilePictureUrl').lean(),
      ReportModel.aggregate<{ _id: string; total: number }>([{ $match: { targetId: { $in: ids } } }, { $group: { _id: '$targetId', total: { $sum: 1 } } }]),
      WarningModel.aggregate<{ _id: string; total: number }>([{ $match: { userId: { $in: ids } } }, { $group: { _id: '$userId', total: { $sum: 1 } } }]),
    ]);
    const person = new Map(users.map((user) => [String(user._id), { _id: String(user._id), name: user.username ?? '', handle: user.handle ?? null, profilePictureUrl: user.profilePictureUrl ?? null }]));
    const reportsOf = new Map(counts.map((row) => [row._id, row.total]));
    const warningsOf = new Map(warned.map((row) => [row._id, row.total]));
    sendSuccess(res, 'Reports', {
      reports: reports.map((report) => ({
        _id: String(report._id),
        reason: report.reason,
        note: report.note,
        messageText: report.messageText,
        status: report.status,
        createdAt: report.createdAt.toISOString(),
        reporter: person.get(report.reporterId) ?? { _id: report.reporterId, name: '', handle: null, profilePictureUrl: null },
        target: person.get(report.targetId) ?? { _id: report.targetId, name: '', handle: null, profilePictureUrl: null },
        targetReports: reportsOf.get(report.targetId) ?? 0,
        targetWarnings: warningsOf.get(report.targetId) ?? 0,
      })),
    });
  }),
);

/** POST /api/admin-app/reports/:id { action: dismiss | warn, message? } → handle a report. */
router.post(
  '/reports/:id',
  asyncHandler(async (req, res) => {
    const id = objectId.safeParse(req.params.id);
    if (!id.success) throw badRequest('VALIDATION_ERROR', 'Bad report id.');
    const body = parseBody(req, z.object({ action: z.enum(['dismiss', 'warn']), message: z.string().trim().min(5).max(500).optional() }));
    const report = await ReportModel.findById(id.data);
    if (!report) throw notFound('USER_NOT_FOUND', 'Report not found.');
    if (body.action === 'warn') {
      if (!body.message) throw badRequest('VALIDATION_ERROR', 'Write the warning message.');
      await warnUser(report.targetId, report.reason, body.message, 'team');
    }
    // Every open report about the same message or person is handled together.
    await ReportModel.updateMany(
      { status: 'open', targetId: report.targetId, ...(report.messageId ? { messageId: report.messageId } : {}) },
      { $set: { status: 'reviewed' } },
    );
    report.status = 'reviewed';
    await report.save();
    sendSuccess(res, 'Handled');
  }),
);

export default router;
