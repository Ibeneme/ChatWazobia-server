import { Router } from 'express';
import { z } from 'zod';
import { isSupportedLanguage } from '../config/languages';
import { authenticate, userIdOf } from '../middleware/auth';
import { aiLimiter } from '../middleware/rateLimit';
import { parseBody, parseParams, parseQuery } from '../middleware/validate';
import { getMessages, getSharedMessages, listConversations, openDirectConversation, speakMessage, translateMessage } from '../services/chat';
import { asyncHandler, sendSuccess } from '../utils/response';

const router = Router();
router.use(authenticate);

const language = z.string().refine(isSupportedLanguage, 'Unsupported language');
const messageIdParams = z.object({ messageId: z.string().min(8).max(64) });
const languageBody = z.object({ targetLanguage: language.optional() });

router.get(
  '/get-messages/:messagesArrayID',
  asyncHandler(async (req, res) => {
    const { messagesArrayID } = parseParams(req, z.object({ messagesArrayID: z.string().regex(/^(?:[a-f0-9]{48}|g[a-f0-9]{24})$/) }));
    const query = parseQuery(
      req,
      z.object({ before: z.coerce.date().optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }),
    );
    const messages = await getMessages(userIdOf(req), messagesArrayID, query);
    sendSuccess(res, messages.length ? 'Messages retrieved successfully' : 'No messages found.', { messages });
  }),
);

router.get(
  '/shared/:messagesArrayID',
  asyncHandler(async (req, res) => {
    const { messagesArrayID } = parseParams(req, z.object({ messagesArrayID: z.string().regex(/^(?:[a-f0-9]{48}|g[a-f0-9]{24})$/) }));
    const query = parseQuery(
      req,
      z.object({
        kind: z.enum(['media', 'voice', 'links']),
        before: z.coerce.date().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(60),
      }),
    );
    const messages = await getSharedMessages(userIdOf(req), messagesArrayID, query);
    sendSuccess(res, 'Shared items retrieved', { messages });
  }),
);

router.get(
  '/conversations',
  asyncHandler(async (req, res) => {
    sendSuccess(res, 'Conversations retrieved successfully', { conversations: await listConversations(userIdOf(req)) });
  }),
);

router.post(
  '/conversations/direct',
  asyncHandler(async (req, res) => {
    const body = parseBody(
      req,
      z
        .object({ userId: z.string().regex(/^[a-f0-9]{24}$/).optional(), phoneNumber: z.string().min(7).max(20).optional() })
        .refine((value) => Boolean(value.userId) !== Boolean(value.phoneNumber), 'Provide either userId or phoneNumber'),
    );
    sendSuccess(res, 'Conversation ready', { conversation: await openDirectConversation(userIdOf(req), body) });
  }),
);

router.post(
  '/:messageId/translate',
  aiLimiter,
  asyncHandler(async (req, res) => {
    const { messageId } = parseParams(req, messageIdParams);
    const { targetLanguage } = parseBody(req, languageBody);
    sendSuccess(res, 'Message translated', { message: await translateMessage(userIdOf(req), messageId, targetLanguage) });
  }),
);

router.post(
  '/:messageId/speech',
  aiLimiter,
  asyncHandler(async (req, res) => {
    const { messageId } = parseParams(req, messageIdParams);
    const { targetLanguage } = parseBody(req, languageBody);
    sendSuccess(res, 'Audio ready', { message: await speakMessage(userIdOf(req), messageId, targetLanguage) });
  }),
);

export default router;
