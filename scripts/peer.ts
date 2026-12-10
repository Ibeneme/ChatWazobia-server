/**
 * Development helper: signs in a second account and chats with a target number, so the
 * mobile app can be exercised against a live peer.
 *   BASE_URL=http://localhost:1008 PEER_PHONE=+2348033334444 TARGET_PHONE=+2348011112222 npx tsx scripts/peer.ts
 * Requires a server started with OTP_DEV_EXPOSE=true.
 */
import { readFileSync } from 'node:fs';
import { io, type Socket } from 'socket.io-client';
import type { Ack, AuthSession, ClientToServerEvents, Conversation, Message, ServerToClientEvents, UploadResult } from '../src/types/shared';

const BASE = process.env.BASE_URL ?? 'http://localhost:1008';
const PEER_PHONE = process.env.PEER_PHONE ?? '+2348033334444';
const TARGET_PHONE = process.env.TARGET_PHONE ?? '';
const VOICE_FILE = process.env.VOICE_FILE;

async function call<T>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await response.json()) as { success: boolean; message: string; data: T };
  if (!json.success) throw new Error(`${path}: ${json.message}`);
  return json.data;
}

async function main(): Promise<void> {
  if (!TARGET_PHONE) throw new Error('Set TARGET_PHONE to the number signed in on the app.');
  const ticket = await call<{ phoneNumber: string; devOtp?: string }>('POST', '/api/auth/send-otp', { phoneNumber: PEER_PHONE });
  if (!ticket.devOtp) throw new Error('Server must run with OTP_DEV_EXPOSE=true.');
  const session = await call<AuthSession>('POST', '/api/auth/verify-otp', { phoneNumber: ticket.phoneNumber, otp: ticket.devOtp });
  const token = session.accessToken;
  await call('PUT', '/api/auth/update', { username: 'Ada Obi', translationLanguage: 'fr', autoTranslate: true }, token);
  const { conversation } = await call<{ conversation: Conversation }>('POST', '/api/messages/conversations/direct', { phoneNumber: TARGET_PHONE }, token);
  const groupId = conversation.messagesArrayID;
  console.log('peer ready, conversation', groupId);

  const socket: Socket<ServerToClientEvents, ClientToServerEvents> = io(BASE, { auth: { token }, transports: ['websocket'] });
  const send = (payload: Parameters<ClientToServerEvents['sendMessage']>[0]) =>
    new Promise<Message>((resolve, reject) =>
      socket.emit('sendMessage', payload, (ack: Ack<Message>) => (ack.ok ? resolve(ack.data) : reject(new Error(ack.message)))),
    );

  socket.on('connect', async () => {
    socket.emit('joinGroup', { groupId });
    await send({ messageId: crypto.randomUUID(), groupId, type: 'text', message: "Bonjour ! Comment vas-tu aujourd'hui ?" });
    if (VOICE_FILE) {
      const form = new FormData();
      form.append('kind', 'voice');
      form.append('file', new Blob([readFileSync(VOICE_FILE)], { type: 'audio/mp4' }), 'note.m4a');
      const response = await fetch(`${BASE}/api/uploads`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
      const upload = ((await response.json()) as { data: UploadResult }).data;
      const waveform = Array.from({ length: 40 }, (_, i) => Number((0.25 + 0.7 * Math.abs(Math.sin(i * 0.6))).toFixed(2)));
      await send({ messageId: crypto.randomUUID(), groupId, type: 'voice', media: { path: upload.path, durationMs: 4000, waveform } });
    }
    console.log('sent opening messages');
  });

  socket.on('newMessage', (message) => {
    if (message.senderId === session.user._id) return;
    console.log('received:', message.type, JSON.stringify(message.text), 'translations:', Object.keys(message.translations).join(','));
    if (message.status !== 'read') {
      socket.emit('markRead', { groupId });
      if (message.reactions.length === 0 && message.type === 'text') {
        socket.emit('typing', { groupId, isTyping: true });
        setTimeout(() => {
          socket.emit('reactToMessage', { messageId: message.messageId, reaction: '👍' });
          socket.emit('typing', { groupId, isTyping: false });
          void send({ messageId: crypto.randomUUID(), groupId, type: 'text', message: 'Merci, bien reçu.', repliedMessageId: message.messageId });
        }, 1500);
      }
    }
  });
  socket.on('call:incoming', (call) => {
    console.log('incoming call', call.type, '- declining');
    socket.emit('call:reject', { callId: call.callId });
  });
  socket.on('connect_error', (error) => console.log('connect error', error.message));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
