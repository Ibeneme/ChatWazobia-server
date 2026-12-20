import type { Server as HttpServer } from 'http';
import { Server, type Socket } from 'socket.io';
import { z, type ZodType } from 'zod';
import { env } from '../config/env';
import { isSupportedLanguage } from '../config/languages';
import { parsePayload } from '../middleware/validate';
import { UserModel } from '../models/User';
import { contactsPayloadSchema } from '../routes/contacts.routes';
import * as ayo from '../services/ayo';
import * as calls from '../services/calls';
import * as chat from '../services/chat';
import * as groupCalls from '../services/groupCalls';
import * as tap from '../services/tapconnect';
import { addSocket, isOnline, removeSocket, setForeground } from '../services/presence';
import { verifyAccessToken } from '../services/token';
import type { Ack, AckFn, ClientToServerEvents, ErrorCode, PresencePayload, ServerToClientEvents } from '../types/shared';
import { AppError } from '../utils/errors';
import { logger } from '../utils/logger';
import { setIo, userRoom, type IoServer, type SocketData } from './hub';

type AppSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

const groupRoom = (groupId: string) => `group:${groupId}`;

const id = z.string().regex(/^[a-f0-9]{24}$/);
const groupId = z.string().regex(/^(?:[a-f0-9]{48}|g[a-f0-9]{24})$/);
const messageId = z.string().min(8).max(64);
const callId = z.string().uuid();
const tapSpot = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), accuracy: z.number().min(0).max(100_000) });
const tapFields = z.array(z.enum(['name', 'phone', 'photo', 'username'])).max(4).transform((list) => [...new Set(list)]);

const schemas = {
  group: z.object({ groupId }),
  sendMessage: z.object({
    messageId: z.string().uuid(),
    groupId,
    type: z.enum(['text', 'voice', 'image', 'video']).optional(),
    viewOnce: z.boolean().optional(),
    message: z.string().max(5000).optional(),
    media: z
      .object({
        path: z.string().min(5).max(300),
        durationMs: z.number().int().min(0).max(60 * 60 * 1000).optional(),
        waveform: z.array(z.number().min(0).max(1)).max(128).optional(),
        width: z.number().int().positive().max(20000).optional(),
        height: z.number().int().positive().max(20000).optional(),
      })
      .optional(),
    repliedMessageId: messageId.optional(),
    alsoToParent: z.boolean().optional(),
    gameInvite: z.object({ game: z.literal('ayo'), code: z.string().regex(/^[A-Za-z0-9]{4,8}$/) }).optional(),
    shareProfile: z.boolean().optional(),
    forward: z.object({ messagesArrayID: groupId, messageId }).optional(),
    shareContact: z
      .object({ name: z.string().trim().min(1).max(120), phoneNumber: z.string().trim().max(40).default(''), userId: id.optional() })
      .refine((card) => card.userId || card.phoneNumber.length >= 3)
      .optional(),
  }),
  editMessage: z.object({ messageId, message: z.string().trim().min(1).max(5000) }),
  messageRef: z.object({ messageId }),
  openViewOnce: z.object({ messagesArrayID: groupId, messageId }),
  react: z.object({ messageId, reaction: z.string().min(1).max(16).nullable() }),
  translate: z.object({ messageId, targetLanguage: z.string().refine(isSupportedLanguage).optional() }),
  delivered: z.object({ messageIds: z.array(messageId).min(1).max(200) }),
  typing: z.object({ groupId, isTyping: z.boolean(), activity: z.enum(['typing', 'recording']).optional() }),
  captureAttempt: z.object({ groupId, kind: z.enum(['screenshot', 'recording']) }),
  presence: z.object({ userIds: z.array(id).max(500) }),
  callInitiate: z.object({ callId, calleeId: id, type: z.enum(['audio', 'video']) }),
  callRef: z.object({ callId }),
  callSync: z.object({ callId: callId.nullable() }),
  gcallStart: z.object({ callId, groupId: z.string().regex(/^g[a-f0-9]{24}$/), type: z.enum(['audio', 'video']), memberIds: z.array(id).min(1).max(20) }),
  gcallConference: z.object({ callId, fromCallId: callId, type: z.enum(['audio', 'video']), memberIds: z.array(id).min(1).max(20) }),
  gcallInvite: z.object({ callId, memberIds: z.array(id).min(1).max(20) }),
  gcallCurrent: z.object({ groupId: z.string().regex(/^g[a-f0-9]{24}$/) }),
  gcallMedia: z.object({ callId, muted: z.boolean(), cameraOff: z.boolean() }),
  callSignal: z.object({
    callId,
    signal: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('offer'), sdp: z.string().min(1).max(100_000) }),
      z.object({ kind: z.literal('answer'), sdp: z.string().min(1).max(100_000) }),
      z.object({
        kind: z.literal('candidate'),
        candidate: z.string().max(2000),
        sdpMid: z.string().max(100).nullable(),
        sdpMLineIndex: z.number().int().min(0).max(100).nullable(),
      }),
    ]),
  }),
  callMedia: z.object({ callId, muted: z.boolean(), cameraOff: z.boolean() }),
  // Only the reactions the app offers, so nothing else can be pushed onto someone's call screen.
  callReaction: z.object({ callId, emoji: z.enum(['❤️', '😂', '👍', '👏', '🔥']) }),
  callCaptions: z.object({ callId, on: z.boolean() }),
  callScreen: z.object({ callId, on: z.boolean() }),
  callScreenRequest: z.object({ callId }),
  callVideoAnswer: z.object({ callId, allow: z.boolean() }),
  callScreenAnswer: z.object({ callId, userId: id, allow: z.boolean() }),
  appState: z.object({ active: z.boolean() }),
  tapOpen: z.object({ fields: tapFields, spot: z.lazy(() => tapSpot).optional() }),
  tapHere: z.lazy(() => tapSpot),
  tapRequest: z.object({ to: id, fields: tapFields }),
  tapRespond: z.object({ requestId: z.string().uuid(), accept: z.boolean(), fields: tapFields }),
  tapRef: z.object({ requestId: z.string().uuid() }),
  empty: z.object({}).strict(),
  ayoJoin: z.object({ code: z.string().trim().min(4).max(8) }),
  ayoMove: z.object({ matchId: z.string().uuid(), pit: z.number().int().min(0).max(11) }),
  ayoRef: z.object({ matchId: z.string().uuid() }),
  callCaption: z.object({ callId, segmentId: z.string().min(1).max(100), text: z.string().max(2000), final: z.boolean() }),
};

function failure(error: unknown): { ok: false; code: ErrorCode; message: string } {
  if (error instanceof AppError) return { ok: false, code: error.code, message: error.message };
  logger.error('Socket handler error', error);
  return { ok: false, code: 'INTERNAL_ERROR', message: 'Something went wrong.' };
}

/** Per-socket token bucket so one client cannot flood the server. */
function createThrottle(capacity: number, refillPerSecond: number) {
  let tokens = capacity;
  let last = Date.now();
  return (): boolean => {
    const now = Date.now();
    tokens = Math.min(capacity, tokens + ((now - last) / 1000) * refillPerSecond);
    last = now;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}

export function initializeSocket(server: HttpServer): IoServer {
  const io: IoServer = new Server(server, {
    cors: { origin: env.corsOrigins, methods: ['GET', 'POST'] },
    maxHttpBufferSize: 256 * 1024,
    pingInterval: 20_000,
    pingTimeout: 20_000,
    // Clients that drop briefly get missed events replayed instead of losing them.
    connectionStateRecovery: { maxDisconnectionDuration: 2 * 60_000, skipMiddlewares: false },
  });
  setIo(io);

  io.use((socket, next) => {
    const auth = socket.handshake.auth as { token?: unknown };
    const header = socket.handshake.headers.authorization;
    const token =
      typeof auth.token === 'string' ? auth.token : header?.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return next(new Error('UNAUTHORIZED'));
    try {
      socket.data.userId = verifyAccessToken(token).userId;
      next();
    } catch (error) {
      next(new Error(error instanceof AppError ? error.code : 'UNAUTHORIZED'));
    }
  });

  io.on('connection', (socket: AppSocket) => {
    const userId = socket.data.userId;
    const general = createThrottle(40, 10);
    // Call signalling comes in bursts (a dozen or more connection candidates at once) and must never
    // be dropped mid-call, so it gets its own, roomier bucket.
    const signalling = createThrottle(200, 50);
    const allowFor = (event: string) => (event === 'call:signal' || event === 'gcall:signal' || event === 'call:caption' ? signalling() : general());
    void socket.join(userRoom(userId));

    /** Registers a validated, throttled handler that always answers its acknowledgement. */
    function handle<E extends keyof ClientToServerEvents, P, R>(
      event: E,
      schema: ZodType<P>,
      handler: (payload: P) => Promise<R> | R,
    ): void {
      const listener = async (raw: unknown, ack?: unknown): Promise<void> => {
        const reply = typeof ack === 'function' ? (ack as AckFn<R>) : undefined;
        let response: Ack<R>;
        if (!allowFor(event)) {
          response = { ok: false, code: 'RATE_LIMITED', message: 'You are sending requests too quickly.' };
        } else {
          try {
            response = { ok: true, data: await handler(parsePayload(schema, raw)) };
          } catch (error) {
            response = failure(error);
          }
        }
        reply?.(response);
      };
      (socket as unknown as { on: (name: string, fn: typeof listener) => void }).on(event, listener);
    }

    async function broadcastPresence(online: boolean, lastSeen: Date | null): Promise<void> {
      const payload: PresencePayload = { userId, online, lastSeen: lastSeen ? lastSeen.toISOString() : null };
      const conversations = await chat.listConversations(userId);
      for (const conversation of conversations) io.to(userRoom(conversation.peer._id)).emit('presence', payload);
    }

    if (addSocket(userId, socket.id)) void broadcastPresence(true, null);
    void chat.markAllDelivered(userId).catch((error: unknown) => logger.error('markAllDelivered failed', error));
    calls.handleUserOnline(userId);
    groupCalls.handleUserOnline(userId);
    ayo.handleUserOnline(userId);
    void calls.resendIncoming(userId);

    handle('updateContacts', contactsPayloadSchema, async ({ contacts }) => {
      const entries = await chat.syncContacts(userId, contacts);
      io.to(userRoom(userId)).emit('contactsUpdated', entries);
      return entries;
    });

    handle('joinGroup', schemas.group, async (payload) => {
      const { messagesArrayID } = await chat.resolveConversation(payload.groupId, userId);
      await socket.join(groupRoom(messagesArrayID));
      await chat.markRead(userId, messagesArrayID);
      return undefined;
    });

    handle('leaveGroup', schemas.group, async (payload) => {
      const { messagesArrayID } = await chat.resolveConversation(payload.groupId, userId);
      await socket.leave(groupRoom(messagesArrayID));
    });

    handle('sendMessage', schemas.sendMessage, (payload) => chat.sendMessage(userId, payload));
    handle('editMessage', schemas.editMessage, (payload) => chat.editMessage(userId, payload.messageId, payload.message));
    handle('deleteMessage', schemas.messageRef, async (payload) => {
      await chat.deleteMessage(userId, payload.messageId);
      return undefined;
    });
    handle('recallMessage', schemas.messageRef, (payload) => chat.recallMessage(userId, payload.messageId));
    handle('reactToMessage', schemas.react, (payload) => chat.reactToMessage(userId, payload.messageId, payload.reaction));
    handle('translateMessage', schemas.translate, (payload) =>
      chat.translateMessage(userId, payload.messageId, payload.targetLanguage),
    );
    handle('markDelivered', schemas.delivered, (payload) => chat.markDelivered(userId, payload.messageIds));
    handle('markRead', schemas.group, (payload) => chat.markRead(userId, payload.groupId));
    handle('openViewOnce', schemas.openViewOnce, (payload) => chat.openViewOnce(userId, payload.messagesArrayID, payload.messageId));

    handle('typing', schemas.typing, async (payload) => {
      const { messagesArrayID, recipients } = await chat.resolveConversation(payload.groupId, userId);
      for (const id of recipients) io.to(userRoom(id)).emit('typing', { groupId: messagesArrayID, userId, isTyping: payload.isTyping, activity: payload.activity ?? 'typing' });
    });

    handle('captureAttempt', schemas.captureAttempt, async (payload) => {
      const alert = await chat.reportCaptureAttempt(userId, payload.groupId, payload.kind);
      if (!alert) return;
      for (const id of alert.recipients) io.to(userRoom(id)).emit('captureAttempt', { groupId: alert.groupId, userId, name: alert.name, kind: payload.kind });
    });

    handle('getPresence', schemas.presence, async (payload) => {
      const users = await UserModel.find({ _id: { $in: payload.userIds } }).select('lastSeen');
      const lastSeen = new Map(users.map((user) => [String(user._id), user.lastSeen ?? null]));
      return payload.userIds.map((peerId): PresencePayload => {
        const seen = lastSeen.get(peerId);
        return { userId: peerId, online: isOnline(peerId), lastSeen: seen ? seen.toISOString() : null };
      });
    });

    handle('call:initiate', schemas.callInitiate, (payload) => calls.initiateCall(userId, payload));
    handle('call:accept', schemas.callRef, (payload) => calls.acceptCall(userId, payload.callId));
    handle('call:reject', schemas.callRef, (payload) => calls.rejectCall(userId, payload.callId));
    handle('call:cancel', schemas.callRef, (payload) => calls.cancelCall(userId, payload.callId));
    handle('call:end', schemas.callRef, (payload) => calls.endCall(userId, payload.callId));
    handle('call:heartbeat', schemas.callRef, async (payload) => calls.heartbeat(userId, payload.callId));
    handle('call:sync', schemas.callSync, (payload) => calls.syncCalls(userId, payload.callId));
    handle('call:signal', schemas.callSignal, (payload) => calls.relaySignal(userId, payload.callId, payload.signal));
    handle('call:media', schemas.callMedia, (payload) =>
      calls.relayMediaState(userId, payload.callId, payload.muted, payload.cameraOff),
    );

    handle('gcall:start', schemas.gcallStart, (payload) => groupCalls.startGroupCall(userId, payload));
    handle('gcall:conference', schemas.gcallConference, (payload) => groupCalls.startConference(userId, payload));
    handle('gcall:invite', schemas.gcallInvite, (payload) => groupCalls.inviteToGroupCall(userId, payload));
    handle('gcall:join', schemas.callRef, (payload) => groupCalls.joinGroupCall(userId, payload.callId));
    handle('gcall:decline', schemas.callRef, async (payload) => groupCalls.declineGroupCall(userId, payload.callId));
    handle('gcall:leave', schemas.callRef, async (payload) => groupCalls.leaveGroupCall(userId, payload.callId));
    handle('gcall:signal', schemas.callSignal.extend({ to: id }), async (payload) =>
      groupCalls.relayGroupSignal(userId, payload.callId, payload.to, payload.signal),
    );
    handle('gcall:media', schemas.gcallMedia, async (payload) => groupCalls.relayGroupMedia(userId, payload.callId, payload.muted, payload.cameraOff));
    handle('gcall:current', schemas.gcallCurrent, (payload) => groupCalls.currentGroupCall(userId, payload.groupId));

    handle('call:reaction', schemas.callReaction, async (payload) => calls.relayCallReaction(userId, payload.callId, payload.emoji));
    handle('gcall:reaction', schemas.callReaction, async (payload) => groupCalls.relayGroupReaction(userId, payload.callId, payload.emoji));
    handle('call:screen', schemas.callScreen, async (payload) => calls.relayCallScreen(userId, payload.callId, payload.on));
    handle('gcall:screen', schemas.callScreen, async (payload) => groupCalls.relayGroupScreen(userId, payload.callId, payload.on));
    handle('call:videoRequest', schemas.callScreenRequest, async (payload) => calls.requestCallVideo(userId, payload.callId));
    handle('call:videoAnswer', schemas.callVideoAnswer, async (payload) => calls.answerCallVideo(userId, payload.callId, payload.allow));
    handle('call:screenRequest', schemas.callScreenRequest, async (payload) => calls.requestCallScreen(userId, payload.callId));
    handle('gcall:screenRequest', schemas.callScreenRequest, async (payload) => groupCalls.requestGroupScreen(userId, payload.callId));
    handle('call:screenAnswer', schemas.callScreenAnswer, async (payload) => calls.answerCallScreen(userId, payload.callId, payload.userId, payload.allow));
    handle('gcall:screenAnswer', schemas.callScreenAnswer, async (payload) => groupCalls.answerGroupScreen(userId, payload.callId, payload.userId, payload.allow));
    handle('call:captions', schemas.callCaptions, (payload) => calls.relayCaptionsWanted(userId, payload.callId, payload.on));
    handle('call:caption', schemas.callCaption, (payload) => calls.relayCaption(userId, payload));

    handle('ayo:quick', schemas.empty, () => ayo.quickMatch(userId));
    handle('ayo:create', schemas.empty, () => ayo.createTable(userId));
    handle('ayo:join', schemas.ayoJoin, (payload) => ayo.joinTable(userId, payload.code));
    handle('ayo:move', schemas.ayoMove, (payload) => ayo.makeMove(userId, payload.matchId, payload.pit));
    handle('ayo:leave', schemas.ayoRef, (payload) => ayo.leave(userId, payload.matchId));
    handle('ayo:current', schemas.empty, () => ayo.current(userId));

    // TapConnect: people on the same network (same public address) count as nearby. Render sits
    // behind Cloudflare, which sets cf-connecting-ip itself (a client cannot fake it).
    const header = (name: string) => {
      const value = socket.handshake.headers[name];
      return typeof value === 'string' ? value.split(',')[0]?.trim() : undefined;
    };
    const area = header('cf-connecting-ip') ?? (env.isProduction ? header('x-forwarded-for') : undefined) ?? socket.handshake.address;
    void tap.socketCame(userId, socket.id, area).catch((error) => logger.error('TapConnect presence failed', error));
    handle('tap:open', schemas.tapOpen, (payload) => tap.openTap(userId, socket.id, area, payload.fields, payload.spot));
    handle('tap:here', schemas.tapHere, (payload) => tap.setSpot(userId, payload));
    handle('tap:close', schemas.empty, () => tap.closeTap(userId));
    handle('tap:request', schemas.tapRequest, (payload) => tap.requestTap(userId, payload.to, payload.fields));
    handle('tap:respond', schemas.tapRespond, (payload) => tap.respondTap(userId, payload.requestId, payload.accept, payload.fields));
    handle('tap:cancel', schemas.tapRef, async (payload) => tap.cancelRequest(userId, payload.requestId));

    handle('app:state', schemas.appState, (payload) => setForeground(socket.id, payload.active));

    socket.on('disconnect', () => {
      void tap.socketGone(userId, socket.id).catch((error) => logger.error('TapConnect cleanup failed', error));
      if (!removeSocket(userId, socket.id)) return;
      const lastSeen = new Date();
      void (async () => {
        try {
          await UserModel.updateOne({ _id: userId }, { lastSeen });
          await broadcastPresence(false, lastSeen);
          ayo.handleUserOffline(userId);
          await calls.handleUserOffline(userId);
          groupCalls.handleUserOffline(userId);
        } catch (error) {
          logger.error('Disconnect cleanup failed', error);
        }
      })();
    });
  });

  return io;
}
