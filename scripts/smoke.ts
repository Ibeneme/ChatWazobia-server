/**
 * End-to-end check against a running server.
 *   1. Start the server:  USE_MEMORY_DB=true OTP_DEV_EXPOSE=true OTP_RESEND_COOLDOWN_SECONDS=0 npm run dev
 *   2. Run:               BASE_URL=http://localhost:1008 npm run smoke
 * AI steps run only when the server reports OpenAI as configured. Pass VOICE_FILE=/path/to/note.m4a
 * to exercise the voice-note pipeline.
 */
import crypto from 'crypto';
import fs from 'fs';
import { io, type Socket } from 'socket.io-client';
import type {
  ApiEnvelope,
  AuthSession,
  CallSession,
  ClientToServerEvents,
  ContactEntry,
  Conversation,
  Message,
  ServerToClientEvents,
  UploadResult,
} from '../src/types/shared';

const BASE = process.env.BASE_URL ?? 'http://localhost:1008';
type Client = Socket<ServerToClientEvents, ClientToServerEvents>;

let passed = 0;
const failures: string[] = [];

function check(name: string, condition: unknown, detail?: unknown): void {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failures.push(name);
    console.log(`  ✗ ${name}`, detail === undefined ? '' : JSON.stringify(detail).slice(0, 400));
  }
}

async function api<T>(method: string, path: string, options: { token?: string; body?: unknown; form?: FormData } = {}): Promise<ApiEnvelope<T>> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: options.form ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined),
  });
  return (await response.json()) as ApiEnvelope<T>;
}

async function signIn(phoneNumber: string, username: string): Promise<AuthSession> {
  const sent = await api<{ devOtp?: string }>('POST', '/api/auth/send-otp', { body: { phoneNumber } });
  const otp = sent.data?.devOtp;
  if (!otp) throw new Error('Server must run with OTP_DEV_EXPOSE=true for the smoke test');
  const verified = await api<AuthSession>('POST', '/api/auth/verify-otp', { body: { phoneNumber, otp } });
  if (!verified.data) throw new Error(`verify-otp failed: ${verified.message}`);
  const updated = await api<{ user: AuthSession['user'] }>('PUT', '/api/auth/update', { token: verified.data.accessToken, body: { username } });
  return { ...verified.data, user: updated.data?.user ?? verified.data.user };
}

function connect(token: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const socket: Client = io(BASE, { transports: ['websocket'], auth: { token }, reconnection: false });
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', (error) => reject(error));
  });
}

function waitFor<E extends keyof ServerToClientEvents>(
  socket: Client,
  event: E,
  predicate: (...args: Parameters<ServerToClientEvents[E]>) => boolean = () => true,
  timeoutMs = 8000,
): Promise<Parameters<ServerToClientEvents[E]>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, listener as never);
      reject(new Error(`Timed out waiting for "${event}"`));
    }, timeoutMs);
    const listener = (...args: Parameters<ServerToClientEvents[E]>): void => {
      if (!predicate(...args)) return;
      clearTimeout(timer);
      socket.off(event, listener as never);
      resolve(args);
    };
    socket.on(event, listener as never);
  });
}

const emitAck = <T>(run: (ack: (response: { ok: boolean; data?: T; code?: string; message?: string }) => void) => void) =>
  new Promise<{ ok: boolean; data?: T; code?: string; message?: string }>((resolve) => run(resolve));

const suffix = String(Date.now()).slice(-7);
const phoneA = `0803${suffix}`;
const phoneB = `0805${suffix}`;
const phoneC = `0807${suffix}`;

async function main(): Promise<void> {
  console.log(`Smoke test against ${BASE}\n\nHTTP + auth`);
  const health = (await (await fetch(`${BASE}/health`)).json()) as { status: string; ai: boolean; storage: string };
  check('GET /health', health.status === 'ok', health);

  const badPhone = await api('POST', '/api/auth/send-otp', { body: { phoneNumber: 'abc' } });
  check('send-otp rejects invalid phone (400)', badPhone.statusCode === 400 && !badPhone.success, badPhone);
  const noToken = await api('GET', '/api/auth/me');
  check('protected route without token → 401', noToken.statusCode === 401 && noToken.code === 'UNAUTHORIZED', noToken);
  const garbage = await api('GET', '/api/auth/me', { token: 'not-a-token' });
  check('protected route with bad token → 401', garbage.statusCode === 401, garbage);
  const missing = await api('GET', '/api/nope');
  check('unknown route → 404 envelope', missing.statusCode === 404 && missing.code === 'NOT_FOUND', missing);

  const sent = await api<{ devOtp?: string; phoneNumber: string }>('POST', '/api/auth/send-otp', { body: { phoneNumber: phoneA } });
  check('send-otp normalises to E.164', sent.statusCode === 200 && sent.data?.phoneNumber === `+234${phoneA.slice(1)}`, sent);
  const wrong = await api('POST', '/api/auth/verify-otp', { body: { phoneNumber: phoneA, otp: sent.data?.devOtp === '000000' ? '111111' : '000000' } });
  check('verify-otp rejects wrong code (OTP_INVALID)', wrong.statusCode === 400 && wrong.code === 'OTP_INVALID', wrong);
  const resent = await api<{ devOtp?: string }>('POST', '/api/auth/resend-otp', { body: { phoneNumber: phoneA } });
  check('resend-otp', resent.statusCode === 200, resent);

  const a = await signIn(phoneA, 'Ada Smoke');
  const b = await signIn(phoneB, 'Bola Smoke');
  const c = await signIn(phoneC, 'Chidi Smoke');
  check('verify-otp returns accessToken, refreshToken and user', Boolean(a.accessToken && a.refreshToken && a.user._id));
  check('PUT /api/auth/update sets username and clears newUser', a.user.name === 'Ada Smoke' && a.user.username === 'Ada Smoke' && a.user.newUser === false, a.user);

  const shortName = await api('PUT', '/api/auth/update', { token: a.accessToken, body: { username: 'x' } });
  check('update rejects short username (VALIDATION_ERROR)', shortName.code === 'VALIDATION_ERROR', shortName);
  const prefs = await api<{ user: AuthSession['user'] }>('PUT', '/api/auth/update', { token: b.accessToken, body: { language: 'fr', translationLanguage: 'fr' } });
  check('update language preferences', prefs.data?.user.language === 'fr' && prefs.data.user.translationLanguage === 'fr', prefs);
  const me = await api<{ user: AuthSession['user'] }>('GET', '/api/auth/me', { token: a.accessToken });
  check('GET /api/auth/me', me.data?.user._id === a.user._id, me);

  const refreshed = await api<AuthSession>('POST', '/api/auth/refresh-token', { body: { refreshToken: a.refreshToken } });
  check('refresh-token rotates tokens', refreshed.statusCode === 200 && Boolean(refreshed.data?.refreshToken) && refreshed.data?.refreshToken !== a.refreshToken, refreshed);
  const reused = await api('POST', '/api/auth/refresh-token', { body: { refreshToken: a.refreshToken } });
  check('reusing a rotated refresh token → 401', reused.statusCode === 401, reused);
  const afterReuse = await api('POST', '/api/auth/refresh-token', { body: { refreshToken: refreshed.data?.refreshToken } });
  check('token reuse revokes the whole family', afterReuse.statusCode === 401, afterReuse);
  const tokenA = refreshed.data?.accessToken ?? a.accessToken;

  const languages = await api<{ languages: unknown[] }>('GET', '/api/meta/languages');
  check('GET /api/meta/languages (50+ languages)', (languages.data?.languages.length ?? 0) >= 50, languages.data?.languages.length);

  console.log('\nContacts + conversations');
  const contacts = await api<{ contacts: ContactEntry[] }>('POST', '/api/contacts', {
    token: tokenA,
    body: {
      userId: a.user._id,
      contacts: [
        { contactName: 'Bola', phoneNumber: phoneB, recordID: 'r1' },
        { contactName: 'Nobody', phoneNumber: '08099990000', recordID: 'r2' },
      ],
    },
  });
  const linked = contacts.data?.contacts.find((entry) => entry.recordID === 'r1');
  const unlinked = contacts.data?.contacts.find((entry) => entry.recordID === 'r2');
  check('POST /api/contacts links registered numbers', linked?.contactUserId === b.user._id && linked?.messagesArrayID?.length === 48, contacts);
  check('unregistered contact has no user id', unlinked?.contactUserId === null, unlinked);
  const fetched = await api<{ contacts: ContactEntry[] }>('GET', `/api/contacts/${a.user._id}`, { token: tokenA });
  check('GET /api/contacts/:userId', fetched.data?.contacts.length === 2, fetched);
  const foreign = await api('GET', `/api/contacts/${b.user._id}`, { token: tokenA });
  check("reading someone else's contacts → 403", foreign.statusCode === 403, foreign);

  const direct = await api<{ conversation: Conversation }>('POST', '/api/messages/conversations/direct', { token: tokenA, body: { phoneNumber: phoneB } });
  const groupId = direct.data?.conversation.messagesArrayID ?? '';
  check('open direct conversation by phone number', groupId.length === 48 && direct.data?.conversation.peer._id === b.user._id, direct);
  const unknown = await api('POST', '/api/messages/conversations/direct', { token: tokenA, body: { phoneNumber: '08011112222' } });
  check('direct conversation with unregistered number → NOT_ON_CHATWAZOBIA', unknown.code === 'NOT_ON_CHATWAZOBIA', unknown);

  console.log('\nSockets: messaging');
  const rejected = await connect('bad-token').then(() => false, () => true);
  check('socket with invalid token is rejected', rejected);
  const sa = await connect(tokenA);
  const sb = await connect(b.accessToken);
  const sc = await connect(c.accessToken);
  check('authenticated sockets connect', sa.connected && sb.connected && sc.connected);

  const presence = await emitAck<{ userId: string; online: boolean }[]>((ack) => sa.emit('getPresence', { userIds: [b.user._id] }, ack as never));
  check('getPresence reports B online', presence.ok && presence.data?.[0]?.online === true, presence);

  const messageId = crypto.randomUUID();
  const incoming = waitFor(sb, 'newMessage', (m) => m.messageId === messageId);
  const conversationPush = waitFor(sb, 'conversationUpdated', (conv) => conv.messagesArrayID === groupId);
  const sentAck = await emitAck<Message>((ack) => sa.emit('sendMessage', { messageId, groupId, message: 'How far bro, how you dey?' }, ack as never));
  check('sendMessage acknowledged with stored message', sentAck.ok && sentAck.data?.messageId === messageId, sentAck);
  check('message to an online user is marked delivered', sentAck.data?.status === 'delivered', sentAck.data?.status);
  const [received] = await incoming;
  check('recipient receives newMessage in real time', received.text === 'How far bro, how you dey?' && received.senderId === a.user._id);
  const [pushed] = await conversationPush;
  check('recipient conversation shows 1 unread', pushed.unreadCount === 1 && pushed.lastMessage?.messageId === messageId, pushed);

  const duplicate = await emitAck<Message>((ack) => sa.emit('sendMessage', { messageId, groupId, message: 'How far bro, how you dey?' }, ack as never));
  check('re-sending the same messageId is idempotent', duplicate.ok && duplicate.data?._id === sentAck.data?._id, duplicate);
  const invalid = await emitAck((ack) => sa.emit('sendMessage', { messageId: 'nope', groupId, message: 'x' }, ack as never));
  check('sendMessage validates payload', !invalid.ok && invalid.code === 'VALIDATION_ERROR', invalid);
  const outsider = await emitAck((ack) => sc.emit('sendMessage', { messageId: crypto.randomUUID(), groupId, message: 'intruder' }, ack as never));
  check('a third user cannot post into the conversation', !outsider.ok && outsider.code === 'FORBIDDEN', outsider);
  const outsiderRead = await api('GET', `/api/messages/get-messages/${groupId}`, { token: c.accessToken });
  check('a third user cannot read the conversation (403)', outsiderRead.statusCode === 403, outsiderRead);

  const typing = waitFor(sb, 'typing', (payload) => payload.userId === a.user._id && payload.isTyping);
  sa.emit('typing', { groupId, isTyping: true });
  check('typing indicator reaches the other user', (await typing)[0].groupId === groupId);

  const readReceipt = waitFor(sa, 'messageStatus', (payload) => payload.status === 'read' && payload.messageIds.includes(messageId));
  sb.emit('markRead', { groupId });
  check('read receipt reaches the sender', (await readReceipt)[0].messagesArrayID === groupId);

  const reactionSeen = waitFor(sa, 'newMessage', (m) => m.messageId === messageId && m.reactions.length === 1);
  const reactAck = await emitAck<Message>((ack) => sb.emit('reactToMessage', { messageId, reaction: '❤️' }, ack as never));
  check('reaction stored', reactAck.ok && reactAck.data?.reactions[0]?.reactorId === b.user._id, reactAck);
  check('reaction pushed to the sender in real time', (await reactionSeen)[0].reactions[0]?.reaction === '❤️');
  const swapAck = await emitAck<Message>((ack) => sb.emit('reactToMessage', { messageId, reaction: '😂' }, ack as never));
  check('changing a reaction replaces it', swapAck.data?.reactions.length === 1 && swapAck.data.reactions[0]?.reaction === '😂', swapAck);
  const clearAck = await emitAck<Message>((ack) => sb.emit('reactToMessage', { messageId, reaction: null }, ack as never));
  check('reaction can be removed', clearAck.data?.reactions.length === 0, clearAck);

  const replyId = crypto.randomUUID();
  const replySeen = waitFor(sa, 'newMessage', (m) => m.messageId === replyId);
  await emitAck<Message>((ack) => sb.emit('sendMessage', { messageId: replyId, groupId, message: 'I dey fine o', repliedMessageId: messageId }, ack as never));
  const [reply] = await replySeen;
  check('reply carries the quoted message', reply.replyTrue && reply.repliedMessageId === messageId && reply.repliedMessage === 'How far bro, how you dey?', reply);

  const editSeen = waitFor(sb, 'newMessage', (m) => m.messageId === messageId && m.editingTrue);
  const editAck = await emitAck<Message>((ack) => sa.emit('editMessage', { messageId, message: 'How far my guy?' }, ack as never));
  check('edit acknowledged', editAck.ok && editAck.data?.text === 'How far my guy?', editAck);
  check('edit pushed to the other user', (await editSeen)[0].text === 'How far my guy?');
  const foreignEdit = await emitAck((ack) => sb.emit('editMessage', { messageId, message: 'hacked' }, ack as never));
  check("editing someone else's message is forbidden", !foreignEdit.ok && foreignEdit.code === 'FORBIDDEN', foreignEdit);

  const throwawayId = crypto.randomUUID();
  await emitAck((ack) => sa.emit('sendMessage', { messageId: throwawayId, groupId, message: 'delete me' }, ack as never));
  const deletedSeen = waitFor(sb, 'messageDeleted', (payload) => payload.messageId === throwawayId);
  const deleteAck = await emitAck((ack) => sa.emit('deleteMessage', { messageId: throwawayId }, ack as never));
  check('delete acknowledged and pushed', deleteAck.ok && (await deletedSeen)[0].messagesArrayID === groupId, deleteAck);

  console.log('\nUploads');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const imageForm = new FormData();
  imageForm.append('kind', 'image');
  imageForm.append('file', new Blob([png], { type: 'image/png' }), 'pixel.png');
  const imageUpload = await api<UploadResult>('POST', '/api/uploads', { token: tokenA, form: imageForm });
  check('image upload stored', imageUpload.statusCode === 201 && Boolean(imageUpload.data?.url), imageUpload);
  const served = imageUpload.data ? await fetch(imageUpload.data.url) : null;
  check('uploaded file is downloadable from its URL', served?.status === 200 && (await served.arrayBuffer()).byteLength === png.length);

  const fakeForm = new FormData();
  fakeForm.append('kind', 'image');
  fakeForm.append('file', new Blob([Buffer.from('<script>alert(1)</script> padding padding')], { type: 'image/png' }), 'evil.png');
  const fake = await api('POST', '/api/uploads', { token: tokenA, form: fakeForm });
  check('upload with spoofed content type is rejected', fake.statusCode === 400 && fake.code === 'UPLOAD_INVALID', fake);
  const anonForm = new FormData();
  anonForm.append('kind', 'image');
  anonForm.append('file', new Blob([png], { type: 'image/png' }), 'pixel.png');
  check('upload without a token → 401', (await api('POST', '/api/uploads', { form: anonForm })).statusCode === 401);

  const imageMessageId = crypto.randomUUID();
  const imageSeen = waitFor(sb, 'newMessage', (m) => m.messageId === imageMessageId);
  const imageAck = await emitAck<Message>((ack) =>
    sa.emit('sendMessage', { messageId: imageMessageId, groupId, type: 'image', media: { path: imageUpload.data?.path ?? '', width: 1, height: 1 } }, ack as never),
  );
  check('image message sent', imageAck.ok && imageAck.data?.media?.url === imageUpload.data?.url, imageAck);
  check('image message delivered with media', (await imageSeen)[0].media?.mimeType === 'image/png');
  const stolen = await emitAck((ack) =>
    sb.emit('sendMessage', { messageId: crypto.randomUUID(), groupId, type: 'image', media: { path: imageUpload.data?.path ?? '' } }, ack as never),
  );
  check("cannot attach another user's upload", !stolen.ok && stolen.code === 'UPLOAD_INVALID', stolen);

  const avatar = await api<{ user: AuthSession['user'] }>('PUT', '/api/auth/update', { token: tokenA, body: { profilePictureUrl: imageUpload.data?.url } });
  check('uploaded picture can be set as profile photo', avatar.data?.user.profilePictureUrl === imageUpload.data?.url, avatar);
  const foreignAvatar = await api('PUT', '/api/auth/update', { token: tokenA, body: { profilePictureUrl: 'https://example.com/x.png' } });
  check('arbitrary URLs are rejected as profile photo', foreignAvatar.code === 'UPLOAD_INVALID', foreignAvatar);

  console.log('\nHistory');
  const history = await api<{ messages: Message[] }>('GET', `/api/messages/get-messages/${groupId}`, { token: b.accessToken });
  check('GET get-messages returns the conversation in order', (history.data?.messages.length ?? 0) === 4 && history.data?.messages[0]?.messageId === messageId, history.data?.messages.length);
  check('deleted message is blanked in history', history.data?.messages.find((m) => m.messageId === throwawayId)?.deleteTrue === true);
  const reversedId = groupId.slice(24) + groupId.slice(0, 24);
  const legacy = await api<{ messages: Message[] }>('GET', `/api/messages/get-messages/${reversedId}`, { token: b.accessToken });
  check('legacy (reversed) conversation id resolves to the same chat', legacy.data?.messages.length === 4, legacy.data?.messages.length);
  const conversations = await api<{ conversations: Conversation[] }>('GET', '/api/messages/conversations', { token: tokenA });
  check('GET conversations lists the chat with last message', conversations.data?.conversations[0]?.messagesArrayID === groupId && Boolean(conversations.data.conversations[0].lastMessage), conversations);

  console.log('\nCalls');
  const callId = crypto.randomUUID();
  const ringing = waitFor(sb, 'call:incoming', (session) => session.callId === callId);
  const initiated = await emitAck<CallSession>((ack) => sa.emit('call:initiate', { callId, calleeId: b.user._id, type: 'video' }, ack as never));
  check('call:initiate → ringing', initiated.ok && initiated.data?.status === 'ringing', initiated);
  const [incomingCall] = await ringing;
  check('callee receives call:incoming with caller details', incomingCall.type === 'video' && incomingCall.peer._id === a.user._id && incomingCall.peer.name === 'Ada Smoke', incomingCall);
  const busy = await emitAck((ack) => sc.emit('call:initiate', { callId: crypto.randomUUID(), calleeId: b.user._id, type: 'audio' }, ack as never));
  check('calling someone already ringing → CALL_BUSY', !busy.ok && busy.code === 'CALL_BUSY', busy);

  const accepted = waitFor(sa, 'call:accepted', (payload) => payload.callId === callId);
  const acceptAck = await emitAck<CallSession>((ack) => sb.emit('call:accept', { callId }, ack as never));
  await accepted;
  check('call:accept → active on both sides', acceptAck.ok && acceptAck.data?.status === 'active', acceptAck);

  const offer = waitFor(sb, 'call:signal', (payload) => payload.signal.kind === 'offer');
  sa.emit('call:signal', { callId, signal: { kind: 'offer', sdp: 'v=0 test-offer' } });
  check('SDP offer relayed to callee', (await offer)[0].fromUserId === a.user._id);
  const answer = waitFor(sa, 'call:signal', (payload) => payload.signal.kind === 'answer');
  sb.emit('call:signal', { callId, signal: { kind: 'answer', sdp: 'v=0 test-answer' } });
  check('SDP answer relayed to caller', (await answer)[0].fromUserId === b.user._id);
  const candidate = waitFor(sb, 'call:signal', (payload) => payload.signal.kind === 'candidate');
  sa.emit('call:signal', { callId, signal: { kind: 'candidate', candidate: 'candidate:1 1 udp 1 127.0.0.1 9 typ host', sdpMid: '0', sdpMLineIndex: 0 } });
  check('ICE candidate relayed', (await candidate)[0].callId === callId);
  const media = waitFor(sb, 'call:media', (payload) => payload.muted && payload.cameraOff);
  sa.emit('call:media', { callId, muted: true, cameraOff: true });
  check('mute / camera state relayed', (await media)[0].userId === a.user._id);
  let leaked = false;
  sc.once('call:signal', () => (leaked = true));
  sc.emit('call:signal', { callId, signal: { kind: 'offer', sdp: 'intruder' } });

  await new Promise((resolve) => setTimeout(resolve, 1100));
  const endedA = waitFor(sa, 'call:ended', (payload) => payload.callId === callId);
  const endedB = waitFor(sb, 'call:ended', (payload) => payload.callId === callId);
  sb.emit('call:end', { callId });
  const [[endA], [endB]] = await Promise.all([endedA, endedB]);
  check('call:end notifies both users with duration', endA.reason === 'hangup' && endB.durationSeconds >= 1, endA);
  check('outsiders cannot inject call signalling', !leaked);

  const rejectedId = crypto.randomUUID();
  const ring2 = waitFor(sb, 'call:incoming', (session) => session.callId === rejectedId);
  await emitAck((ack) => sa.emit('call:initiate', { callId: rejectedId, calleeId: b.user._id, type: 'audio' }, ack as never));
  await ring2;
  const rejectedEvent = waitFor(sa, 'call:ended', (payload) => payload.callId === rejectedId);
  sb.emit('call:reject', { callId: rejectedId });
  check('call:reject → caller sees "rejected"', (await rejectedEvent)[0].reason === 'rejected');

  const cancelledId = crypto.randomUUID();
  const ring3 = waitFor(sb, 'call:incoming', (session) => session.callId === cancelledId);
  await emitAck((ack) => sa.emit('call:initiate', { callId: cancelledId, calleeId: b.user._id, type: 'audio' }, ack as never));
  await ring3;
  const cancelledEvent = waitFor(sb, 'call:ended', (payload) => payload.callId === cancelledId);
  sa.emit('call:cancel', { callId: cancelledId });
  check('call:cancel → callee sees "cancelled"', (await cancelledEvent)[0].reason === 'cancelled');

  await new Promise((resolve) => setTimeout(resolve, 300));
  const callLog = await api<{ calls: { status: string; direction: string; durationSeconds: number }[] }>('GET', '/api/calls', { token: b.accessToken });
  const statuses = callLog.data?.calls.map((call) => call.status).sort().join(',');
  check('GET /api/calls records ended, rejected and cancelled calls', statuses === 'busy,cancelled,ended,rejected', statuses);
  const ice = await api<{ iceServers: unknown[] }>('GET', '/api/calls/ice-servers', { token: tokenA });
  check('GET /api/calls/ice-servers', (ice.data?.iceServers.length ?? 0) >= 1, ice);

  if (health.ai) {
    console.log('\nAI: translation');
    const frenchSeen = waitFor(sb, 'newMessage', (m) => m.messageId === messageId && Boolean(m.translations.fr), 30000);
    const translated = await emitAck<Message>((ack) => sb.emit('translateMessage', { messageId }, ack as never));
    check("translateMessage uses the recipient's language (fr)", translated.ok && Boolean(translated.data?.translations.fr?.text), translated);
    console.log(`    "How far my guy?" → fr: ${translated.data?.translations.fr?.text}`);
    await frenchSeen;
    for (const language of ['es', 'de', 'yo']) {
      const result = await api<{ message: Message }>('POST', `/api/messages/${messageId}/translate`, { token: b.accessToken, body: { targetLanguage: language } });
      check(`REST translate → ${language}`, Boolean(result.data?.message.translations[language]?.text), result);
      console.log(`    → ${language}: ${result.data?.message.translations[language]?.text}`);
    }
    const cached = await api<{ message: Message }>('POST', `/api/messages/${messageId}/translate`, { token: b.accessToken, body: { targetLanguage: 'es' } });
    check('translations are cached on the message', Object.keys(cached.data?.message.translations ?? {}).length === 4, cached.data?.message.translations);
    const free = await api<{ text: string }>('POST', '/api/ai/translate', { token: tokenA, body: { text: 'Good morning, how did you sleep?', targetLanguage: 'ig' } });
    check('POST /api/ai/translate (free text → Igbo)', Boolean(free.data?.text), free);
    const unsupported = await api('POST', '/api/ai/translate', { token: tokenA, body: { text: 'hi', targetLanguage: 'klingon' } });
    check('unsupported language rejected', unsupported.code === 'VALIDATION_ERROR', unsupported);

    const spoken = await api<{ message: Message }>('POST', `/api/messages/${messageId}/speech`, { token: b.accessToken, body: { targetLanguage: 'fr' } });
    const audioUrl = spoken.data?.message.translations.fr?.audioUrl;
    const audio = audioUrl ? await fetch(audioUrl) : null;
    check('speech synthesis of a translation returns playable audio', audio?.status === 200 && (await audio.arrayBuffer()).byteLength > 1000, spoken);

    const voiceFile = process.env.VOICE_FILE;
    if (voiceFile && fs.existsSync(voiceFile)) {
      console.log('\nAI: voice notes');
      const voiceForm = new FormData();
      voiceForm.append('kind', 'voice');
      voiceForm.append('file', new Blob([fs.readFileSync(voiceFile)], { type: 'audio/m4a' }), 'note.m4a');
      const voiceUpload = await api<UploadResult>('POST', '/api/uploads', { token: tokenA, form: voiceForm });
      check('voice note upload stored', voiceUpload.statusCode === 201, voiceUpload);
      const voiceId = crypto.randomUUID();
      const transcribed = waitFor(sb, 'newMessage', (m) => m.messageId === voiceId && m.transcription?.status !== 'pending', 60000);
      const voiceAck = await emitAck<Message>((ack) =>
        sa.emit('sendMessage', { messageId: voiceId, groupId, type: 'voice', media: { path: voiceUpload.data?.path ?? '', durationMs: 4000, waveform: [0.1, 0.6, 0.9, 0.4] } }, ack as never),
      );
      check('voice message sent with waveform and pending transcription', voiceAck.ok && voiceAck.data?.media?.waveform.length === 4 && voiceAck.data.transcription?.status === 'pending', voiceAck);
      const [voice] = await transcribed;
      check('voice note transcribed and pushed in real time', voice.transcription?.status === 'done' && (voice.transcription.text.length ?? 0) > 5, voice.transcription);
      console.log(`    transcript: ${voice.transcription?.text}`);
      const voiceTranslated = await api<{ message: Message }>('POST', `/api/messages/${voiceId}/translate`, { token: b.accessToken, body: { targetLanguage: 'fr' } });
      check('voice note transcript translated', Boolean(voiceTranslated.data?.message.translations.fr?.text), voiceTranslated);
      console.log(`    → fr: ${voiceTranslated.data?.message.translations.fr?.text}`);
      const voiceSpoken = await api<{ message: Message }>('POST', `/api/messages/${voiceId}/speech`, { token: b.accessToken, body: { targetLanguage: 'fr' } });
      check('translated voice note available as audio', Boolean(voiceSpoken.data?.message.translations.fr?.audioUrl), voiceSpoken);
    }

    console.log('\nAI: Aunty Sabi');
    const topics = await api<{ threads: { _id: string; title: string }[] }>('GET', '/api/ai/assistant/threads', { token: tokenA });
    const topicId = topics.data?.threads[0]?._id ?? '';
    check('a first topic exists', Boolean(topicId), topics);
    const assistant = await api<{ messages: { role: string; content: string }[]; thread: { title: string } }>('POST', '/api/ai/assistant', {
      token: tokenA,
      body: { threadId: topicId, message: 'How do I greet an elder in Yoruba in the morning?' },
    });
    check('assistant replies', assistant.data?.messages[1]?.role === 'assistant' && (assistant.data.messages[1].content.length ?? 0) > 10, assistant);
    check('topic named after the first question', (assistant.data?.thread.title.length ?? 0) > 0, assistant);
    const assistantHistory = await api<{ messages: unknown[] }>('GET', `/api/ai/assistant?threadId=${topicId}`, { token: tokenA });
    check('assistant history persisted', assistantHistory.data?.messages.length === 2, assistantHistory);
    const secondTopic = await api<{ thread: { _id: string } }>('POST', '/api/ai/assistant/threads', { token: tokenA, body: {} });
    const secondHistory = await api<{ messages: unknown[] }>('GET', `/api/ai/assistant?threadId=${secondTopic.data?.thread._id}`, { token: tokenA });
    check('a new topic starts empty', secondHistory.data?.messages.length === 0, secondHistory);
    const dropped = await api('DELETE', `/api/ai/assistant/threads/${secondTopic.data?.thread._id}`, { token: tokenA });
    check('topic deleted', dropped.statusCode === 200, dropped);

    if (process.env.TEST_IMAGES === 'true') {
      console.log('\nAI: images');
      const finished = waitFor(sa, 'studio:done', () => true, 180_000);
      const image = await api<{ job: { _id: string } }>('POST', '/api/ai/images/generate', { token: tokenA, body: { prompt: 'A simple flat green speech-bubble icon on a white background' } });
      check('image job accepted at once', image.statusCode === 202 && Boolean(image.data?.job._id), image);
      const [done] = await finished;
      const generated = await fetch(done.creation.url);
      check('image finished in the background and stored', done.jobId === image.data?.job._id && generated.status === 200, done);
      const jobs = await api<{ jobs: unknown[] }>('GET', '/api/ai/images/jobs', { token: tokenA });
      check('no job left running', jobs.data?.jobs.length === 0, jobs);
      const list = await api<{ creations: unknown[] }>('GET', '/api/ai/images', { token: tokenA });
      check('creation listed', list.data?.creations.length === 1, list);
      const removed = await api('DELETE', `/api/ai/images/${done.creation._id}`, { token: tokenA });
      check('creation deleted', removed.statusCode === 200, removed);
    }
  } else {
    console.log('\nAI checks skipped: the server has no OPENAI_API_KEY.');
  }

  console.log('\nPresence + logout');
  const offline = waitFor(sa, 'presence', (payload) => payload.userId === b.user._id && !payload.online);
  sb.disconnect();
  check('disconnect broadcasts offline presence with lastSeen', Boolean((await offline)[0].lastSeen));
  const queuedId = crypto.randomUUID();
  const queued = await emitAck<Message>((ack) => sa.emit('sendMessage', { messageId: queuedId, groupId, message: 'see this later' }, ack as never));
  check('message to an offline user stays "sent"', queued.data?.status === 'sent', queued.data?.status);
  const deliveredLater = waitFor(sa, 'messageStatus', (payload) => payload.status === 'delivered' && payload.messageIds.includes(queuedId));
  const sb2 = await connect(b.accessToken);
  check('reconnecting delivers queued messages and notifies the sender', (await deliveredLater)[0].messagesArrayID === groupId);

  const logout = await api('POST', '/api/auth/logout', { body: { refreshToken: b.refreshToken } });
  const afterLogout = await api('POST', '/api/auth/refresh-token', { body: { refreshToken: b.refreshToken } });
  check('logout revokes the refresh token', logout.statusCode === 200 && afterLogout.statusCode === 401, afterLogout);

  for (const socket of [sa, sb2, sc]) socket.disconnect();
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.log(failures.map((name) => `  ✗ ${name}`).join('\n'));
    process.exit(1);
  }
}

main().catch((error: unknown) => {
  console.error('Smoke test crashed:', error);
  process.exit(1);
});
