import { Router } from 'express';
import { z } from 'zod';
import { isSupportedLanguage } from '../config/languages';
import { authenticate, userIdOf } from '../middleware/auth';
import { aiLimiter } from '../middleware/rateLimit';
import { parseBody, parseParams, parseQuery } from '../middleware/validate';
import { checkHiddenPhrase, probeHiddenPhrase, resetHiddenPhrase, setHiddenPhrase } from '../services/hiddenPhrase';
import { clearChatForMe, hideChatForMe, listHiddenConversations, unhideChatForMe, getMessages, getSharedMessages, muteChat, listConversations, openDirectConversation, speakMessage, translateMessage } from '../services/chat';
import { toUserDto } from '../models/User';
import { asyncHandler, sendSuccess } from '../utils/response';

const router = Router();
router.use(authenticate);

const language = z.string().refine(isSupportedLanguage, 'Unsupported language');
const messageIdParams = z.object({ messageId: z.string().min(8).max(64) });
const languageBody = z.object({ targetLanguage: language.optional() });

const chatParams = z.object({ messagesArrayID: z.string().regex(/^(?:[a-f0-9]{48}|g[a-f0-9]{24})$/) });

/** Mutes a chat's notifications until a time (at most a year ahead), or unmutes with null. */
router.put(
  '/chats/:messagesArrayID/mute',
  asyncHandler(async (req, res) => {
    const { messagesArrayID } = parseParams(req, chatParams);
    const { until } = parseBody(req, z.object({ until: z.coerce.date().nullable() }));
    const latest = Date.now() + 366 * 24 * 60 * 60 * 1000;
    const user = await muteChat(userIdOf(req), messagesArrayID, until && until.getTime() > latest ? new Date(latest) : until);
    sendSuccess(res, until ? 'Chat muted' : 'Chat unmuted', { user: toUserDto(user) });
  }),
);

/** My hidden chats; needs the secret phrase when one is set. */
router.post(
  '/chats/hidden',
  asyncHandler(async (req, res) => {
    const { phrase, probe } = parseBody(req, z.object({ phrase: z.string().max(200).optional(), probe: z.boolean().optional() }));
    // From the chat search: a wrong phrase is just a search, so it answers with nothing instead of an error.
    if (probe) {
      const right = phrase ? await probeHiddenPhrase(userIdOf(req), phrase) : false;
      sendSuccess(res, 'Hidden chats', { conversations: right ? await listHiddenConversations(userIdOf(req)) : [] });
      return;
    }
    await checkHiddenPhrase(userIdOf(req), phrase);
    sendSuccess(res, 'Hidden chats', { conversations: await listHiddenConversations(userIdOf(req)) });
  }),
);

/** Sets, changes or removes the secret phrase for hidden chats. */
router.put(
  '/hidden-phrase',
  asyncHandler(async (req, res) => {
    const body = parseBody(req, z.object({ phrase: z.string().max(200).nullable(), current: z.string().max(200).optional() }));
    const user = await setHiddenPhrase(userIdOf(req), body.phrase, body.current);
    sendSuccess(res, body.phrase ? 'Secret phrase set' : 'Secret phrase removed', { user: toUserDto(user) });
  }),
);

/** Forgot the phrase: removes it and clears every hidden chat for me. */
router.post(
  '/hidden-phrase/reset',
  asyncHandler(async (req, res) => {
    const user = await resetHiddenPhrase(userIdOf(req));
    sendSuccess(res, 'Secret phrase reset', { user: toUserDto(user) });
  }),
);

/** Puts a hidden chat back in my list. */
router.delete(
  '/chats/:messagesArrayID/hide',
  asyncHandler(async (req, res) => {
    const { messagesArrayID } = parseParams(req, chatParams);
    const user = await unhideChatForMe(userIdOf(req), messagesArrayID);
    sendSuccess(res, 'Chat back in the list', { user: toUserDto(user) });
  }),
);

/** Takes a chat off my list; its messages stay. */
router.put(
  '/chats/:messagesArrayID/hide',
  asyncHandler(async (req, res) => {
    const { messagesArrayID } = parseParams(req, chatParams);
    const user = await hideChatForMe(userIdOf(req), messagesArrayID);
    sendSuccess(res, 'Chat hidden', { user: toUserDto(user) });
  }),
);

/** Deletes a chat for me only. */
router.delete(
  '/chats/:messagesArrayID',
  asyncHandler(async (req, res) => {
    const { messagesArrayID } = parseParams(req, chatParams);
    const user = await clearChatForMe(userIdOf(req), messagesArrayID);
    sendSuccess(res, 'Chat deleted', { user: toUserDto(user) });
  }),
);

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
