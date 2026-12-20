import { Router } from 'express';
import { appVersionOf } from '../utils/appVersion';
import { z } from 'zod';
import { authenticate, userIdOf } from '../middleware/auth';
import { parseBody } from '../middleware/validate';
import { isExpoPushToken, registerPushToken, removePushToken } from '../services/push';
import { asyncHandler, sendSuccess } from '../utils/response';

const router = Router();
router.use(authenticate);

const tokenSchema = z.object({ token: z.string().trim().max(250).refine(isExpoPushToken, 'Not an Expo push token') });

router.post(
  '/token',
  asyncHandler(async (req, res) => {
    const body = parseBody(req, tokenSchema.extend({ platform: z.enum(['ios', 'android']) }));
    await registerPushToken(userIdOf(req), body.token, body.platform, appVersionOf(req));
    sendSuccess(res, 'Push token saved');
  }),
);

router.delete(
  '/token',
  asyncHandler(async (req, res) => {
    const body = parseBody(req, tokenSchema);
    await removePushToken(userIdOf(req), body.token);
    sendSuccess(res, 'Push token removed');
  }),
);

export default router;
