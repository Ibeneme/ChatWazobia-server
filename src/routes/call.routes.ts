import { Router } from 'express';
import { z } from 'zod';
import { authenticate, userIdOf } from '../middleware/auth';
import { parseBody, parseQuery } from '../middleware/validate';
import { captionToken, hideCalls, iceServers, listCalls } from '../services/calls';
import { cancelScheduled, listScheduled, scheduleCall } from '../services/schedule';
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
