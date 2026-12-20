import { Router } from 'express';
import { z } from 'zod';
import { authenticate, userIdOf } from '../middleware/auth';
import { parseBody, parseParams, parseQuery } from '../middleware/validate';
import { captionToken, hideCalls, iceServers, listCalls } from '../services/calls';
import { acceptScheduledInvite, cancelScheduled, listScheduled, previewScheduledInvite, scheduleCall, scheduledInviteCode } from '../services/schedule';
import { asyncHandler, sendSuccess } from '../utils/response';

const router = Router();
router.use(authenticate);

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { filter } = parseQuery(req, z.object({ filter: z.enum(['all', 'missed']).default('all') }));
    sendSuccess(res, 'Calls retrieved', { calls: await listCalls(userIdOf(req), filter) });
  }),
);

/** Deletes calls from my log only. */
router.post(
  '/delete',
  asyncHandler(async (req, res) => {
    const body = parseBody(req, z.object({ callIds: z.array(z.string().uuid()).min(1).max(100) }));
    await hideCalls(userIdOf(req), body.callIds);
    sendSuccess(res, 'Calls deleted');
  }),
);

router.get(
  '/ice-servers',
  asyncHandler(async (_req, res) => {
    sendSuccess(res, 'ICE servers', { iceServers: await iceServers() });
  }),
);

router.get(
  '/scheduled',
  asyncHandler(async (req, res) => {
    sendSuccess(res, 'Scheduled calls', { scheduledCalls: await listScheduled(userIdOf(req)) });
  }),
);

const scheduleSchema = z.object({
  type: z.enum(['audio', 'video']),
  at: z.string().datetime({ offset: true }),
  note: z.string().max(200).optional(),
  contactName: z.string().max(120).default(''),
  contactPhone: z.string().max(32).default(''),
  inviteeId: z.string().regex(/^[a-f0-9]{24}$/i).nullable().optional(),
});

router.post(
  '/scheduled',
  asyncHandler(async (req, res) => {
    const scheduledCall = await scheduleCall(userIdOf(req), parseBody(req, scheduleSchema));
    sendSuccess(res, 'Call scheduled', { scheduledCall }, 201);
  }),
);

const inviteCode = z.object({ code: z.string().regex(/^[A-Za-z0-9_-]{8,32}$/) });

/** GET /api/calls/scheduled/invite/:code → what a scheduled call's invite link shows. */
router.get(
  '/scheduled/invite/:code',
  asyncHandler(async (req, res) => {
    const { code } = parseParams(req, inviteCode);
    sendSuccess(res, 'Invite', { invite: await previewScheduledInvite(userIdOf(req), code) });
  }),
);

/** POST /api/calls/scheduled/invite/:code/accept → adds the call to my calls. */
router.post(
  '/scheduled/invite/:code/accept',
  asyncHandler(async (req, res) => {
    const { code } = parseParams(req, inviteCode);
    sendSuccess(res, 'Invitation accepted', { scheduledCall: await acceptScheduledInvite(userIdOf(req), code) });
  }),
);

/** POST /api/calls/scheduled/:id/link → the call's invite link code (organiser only). */
router.post(
  '/scheduled/:id/link',
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, z.object({ id: z.string().regex(/^[a-f0-9]{24}$/) }));
    sendSuccess(res, 'Invite link', { code: await scheduledInviteCode(userIdOf(req), id) });
  }),
);

router.delete(
  '/scheduled/:id',
  asyncHandler(async (req, res) => {
    await cancelScheduled(userIdOf(req), String(req.params.id ?? ''));
    sendSuccess(res, 'Scheduled call cancelled');
  }),
);

router.post(
  '/:callId/captions/token',
  asyncHandler(async (req, res) => {
    const callId = String(req.params.callId ?? '');
    sendSuccess(res, 'Caption token', await captionToken(userIdOf(req), callId));
  }),
);

export default router;
