/**
 * End-to-end check of calling and push registration against a running server.
 *   1. Start a throwaway server:
 *      PORT=1099 USE_MEMORY_DB=true OTP_DEV_EXPOSE=true OTP_RESEND_COOLDOWN_SECONDS=0 \
 *        CALL_RING_SECONDS=3 CALL_RECONNECT_GRACE_SECONDS=2 npx tsx src/index.ts
 *   2. Run:  BASE_URL=http://localhost:1099 npx tsx scripts/calls.ts
 * Test users (+234800000097x) are deleted at the end.
 */
import { randomUUID } from 'crypto';
import { io, type Socket } from 'socket.io-client';

import type { Ack, ApiEnvelope, AuthSession, CallRecord, CallSession, CallSignal, ClientToServerEvents, ServerToClientEvents } from '../src/types/shared';

const BASE = process.env.BASE_URL ?? 'http://localhost:1099';
type Client = Socket<ServerToClientEvents, ClientToServerEvents>;
type Ended = { callId: string; reason: string; durationSeconds: number };

let passed = 0;
const failures: string[] = [];
function check(name: string, ok: unknown, detail?: unknown) {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failures.push(name);
    console.log(`  ✗ ${name}`, detail === undefined ? '' : JSON.stringify(detail).slice(0, 300));
  }
}
async function api<T>(method: string, path: string, token?: string, body?: unknown): Promise<ApiEnvelope<T> & { status: number }> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(`${BASE}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { ...((await r.json()) as ApiEnvelope<T>), status: r.status };
}
async function signIn(phone: string, name: string): Promise<AuthSession> {
  const sent = await api<{ devOtp?: string }>('POST', '/api/auth/send-otp', undefined, { phoneNumber: phone });
  const v = await api<AuthSession>('POST', '/api/auth/verify-otp', undefined, { phoneNumber: phone, otp: sent.data!.devOtp });
  await api('PUT', '/api/auth/update', v.data!.accessToken, { username: name });
  return v.data!;
}
const connect = (token: string) =>
  new Promise<Client>((resolve, reject) => {
    const s: Client = io(BASE, { transports: ['websocket'], auth: { token }, reconnection: false, forceNew: true });
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
  });
function emit<T>(s: Client, event: string, payload: unknown): Promise<Ack<T>> {
  return new Promise((resolve) => (s as unknown as { emit: (e: string, p: unknown, a: (r: Ack<T>) => void) => void }).emit(event, payload, resolve));
}
function waitFor<T>(s: Client, event: string, pred: (payload: T) => boolean = () => true, ms = 6000): Promise<T> {
  return new Promise((resolve, reject) => {
    const on = (payload: T) => {
      if (!pred(payload)) return;
      clearTimeout(timer);
      (s as unknown as { off: (e: string, f: unknown) => void }).off(event, on);
      resolve(payload);
    };
    const timer = setTimeout(() => {
      (s as unknown as { off: (e: string, f: unknown) => void }).off(event, on);
      reject(new Error(`timeout waiting for ${event}`));
    }, ms);
    (s as unknown as { on: (e: string, f: unknown) => void }).on(event, on);
  });
}
/** Resolves true if `event` does NOT arrive within `ms`. */
function silent(s: Client, event: string, pred: (payload: unknown) => boolean = () => true, ms = 700): Promise<boolean> {
  return waitFor(s, event, pred, ms).then(
    () => false,
    () => true,
  );
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const endedFor = (callId: string) => (p: Ended) => p.callId === callId;
async function history(token: string, callId: string): Promise<CallRecord | undefined> {
  const r = await api<{ calls: CallRecord[] }>('GET', '/api/calls', token);
  return r.data?.calls.find((c) => c.callId === callId);
}

async function main() {
  const a = await signIn('+2348000000971', 'Call Ada');
  const b = await signIn('+2348000000972', 'Call Bola');
  const c = await signIn('+2348000000973', 'Call Chidi');
  let sa = await connect(a.accessToken);
  let sb = await connect(b.accessToken);
  const sb2 = await connect(b.accessToken); // Bola's second device
  const sc = await connect(c.accessToken);

  console.log('Push registration');
  const token = `ExponentPushToken[${randomUUID().slice(0, 22)}]`;
  const reg = await api('POST', '/api/push/token', a.accessToken, { token, platform: 'ios' });
  check('valid Expo token is saved', reg.success, reg);
  const bad = await api('POST', '/api/push/token', a.accessToken, { token: 'not-a-token', platform: 'ios' });
  check('malformed token is refused', !bad.success && bad.status === 400, bad);
  const unauth = await api('POST', '/api/push/token', undefined, { token, platform: 'ios' });
  check('token route needs sign-in', unauth.status === 401, unauth.status);
  const del = await api('DELETE', '/api/push/token', a.accessToken, { token });
  check('token can be removed', del.success, del);
  const state = await emit<undefined>(sa, 'app:state', { active: false });
  check('app:state is accepted', state.ok, state);
  await emit(sa, 'app:state', { active: true });

  console.log('Answered call, hang-up');
  const id1 = randomUUID();
  const incomingB = waitFor<CallSession>(sb, 'call:incoming', (p) => p.callId === id1);
  const incomingB2 = waitFor<CallSession>(sb2, 'call:incoming', (p) => p.callId === id1);
  const init = await emit<CallSession>(sa, 'call:initiate', { callId: id1, calleeId: b.user._id, type: 'audio' });
  check('caller gets the ringing session', init.ok && init.data.status === 'ringing', init);
  const [inc1, inc2] = await Promise.all([incomingB, incomingB2]);
  check('every callee device rings', inc1.peer.name === 'Call Ada' && inc2.callId === id1, inc1);
  const acceptedA = waitFor<{ callId: string }>(sa, 'call:accepted', (p) => p.callId === id1);
  const acceptedB = waitFor<{ callId: string }>(sb, 'call:accepted', (p) => p.callId === id1);
  const acc = await emit<CallSession>(sb2, 'call:accept', { callId: id1 });
  check('callee accepts on one device', acc.ok && acc.data.status === 'active', acc);
  await Promise.all([acceptedA, acceptedB]);
  check('caller and the other device learn it was answered', true);
  const again = await emit<CallSession>(sb, 'call:accept', { callId: id1 });
  check('second accept is refused', !again.ok, again);

  // Signals arrive in order and only at the other side.
  const received: CallSignal[] = [];
  const collect = (p: { callId: string; signal: CallSignal }) => p.callId === id1 && received.push(p.signal);
  sb.on('call:signal', collect);
  const sent: CallSignal[] = [
    { kind: 'offer', sdp: 'v=0 offer' },
    ...Array.from({ length: 15 }, (_, i): CallSignal => ({ kind: 'candidate', candidate: `candidate:${i}`, sdpMid: '0', sdpMLineIndex: 0 })),
  ];
  for (const signal of sent) sa.emit('call:signal', { callId: id1, signal });
  await wait(600);
  sb.off('call:signal', collect);
  check('16 signals relayed in order', received.length === 16 && received.every((s, i) => JSON.stringify(s) === JSON.stringify(sent[i])), received.length);
  const intruder = await emit(sc, 'call:signal', { callId: id1, signal: { kind: 'answer', sdp: 'x' } });
  check('outsider cannot signal into the call', !intruder.ok, intruder);

  const endA = waitFor<Ended>(sa, 'call:ended', endedFor(id1));
  const endB = waitFor<Ended>(sb, 'call:ended', endedFor(id1));
  await wait(1100);
  sb2.emit('call:end', { callId: id1 });
  const [e1, e2] = await Promise.all([endA, endB]);
  check('both sides told: hangup', e1.reason === 'hangup' && e2.reason === 'hangup', e1);
  check('duration counted from answer', e1.durationSeconds >= 1, e1);
  await wait(200);
  check('history says ended', (await history(a.accessToken, id1))?.status === 'ended', await history(a.accessToken, id1));

  console.log('Declined call');
  const id2 = randomUUID();
  const ring2 = waitFor<CallSession>(sb, 'call:incoming', (p) => p.callId === id2);
  await emit(sa, 'call:initiate', { callId: id2, calleeId: b.user._id, type: 'video' });
  await ring2;
  const rejected = waitFor<Ended>(sa, 'call:ended', endedFor(id2));
  sb.emit('call:reject', { callId: id2 });
  check('caller told: rejected', (await rejected).reason === 'rejected');
  await wait(200);
  check('history says rejected', (await history(b.accessToken, id2))?.status === 'rejected');

  console.log('Cancelled by caller');
  const id3 = randomUUID();
  const ring3 = waitFor<CallSession>(sb, 'call:incoming', (p) => p.callId === id3);
  await emit(sa, 'call:initiate', { callId: id3, calleeId: b.user._id, type: 'audio' });
  await ring3;
  const cancelled = waitFor<Ended>(sb, 'call:ended', endedFor(id3));
  sa.emit('call:cancel', { callId: id3 });
  check('callee told: cancelled', (await cancelled).reason === 'cancelled');

  console.log('Cancel races the start of the call');
  const id4 = randomUUID();
  const racing = emit<CallSession>(sa, 'call:initiate', { callId: id4, calleeId: b.user._id, type: 'audio' });
  sa.emit('call:cancel', { callId: id4 });
  await racing;
  await wait(500);
  const raced = await history(a.accessToken, id4);
  check('record is never left ringing', raced && raced.status !== 'ringing', raced);

  console.log('Missed call');
  const id5 = randomUUID();
  const missed = waitFor<Ended>(sb, 'call:ended', endedFor(id5), 8000);
  await emit(sa, 'call:initiate', { callId: id5, calleeId: b.user._id, type: 'audio' });
  check('unanswered call ends as missed', (await missed).reason === 'missed');
  await wait(200);
  const missedList = await api<{ calls: CallRecord[] }>('GET', '/api/calls?filter=missed', b.accessToken);
  check('shows in the missed list', missedList.data?.calls.some((call) => call.callId === id5), missedList.data?.calls.length);

  console.log('Busy');
  const id6 = randomUUID();
  const ring6 = waitFor<CallSession>(sb, 'call:incoming', (p) => p.callId === id6);
  await emit(sa, 'call:initiate', { callId: id6, calleeId: b.user._id, type: 'audio' });
  await ring6;
  await emit(sb, 'call:accept', { callId: id6 });
  const busy = await emit(sc, 'call:initiate', { callId: randomUUID(), calleeId: b.user._id, type: 'audio' });
  check('third person gets CALL_BUSY', !busy.ok && busy.code === 'CALL_BUSY', busy);
  const self = await emit(sa, 'call:initiate', { callId: randomUUID(), calleeId: c.user._id, type: 'audio' });
  check('cannot start a second call while in one', !self.ok && self.code === 'CALL_BUSY', self);

  console.log('Connection drop during a call');
  sb.disconnect();
  sb2.disconnect();
  await wait(500);
  sb = await connect(b.accessToken);
  check('call survives a short drop', await silent(sa, 'call:ended', (p) => (p as Ended).callId === id6, 2600));
  const dropEnd = waitFor<Ended>(sb, 'call:ended', endedFor(id6));
  sa.emit('call:end', { callId: id6 });
  await dropEnd;
  check('ends normally after reconnecting', true);

  const id7 = randomUUID();
  const ring7 = waitFor<CallSession>(sb, 'call:incoming', (p) => p.callId === id7);
  await emit(sa, 'call:initiate', { callId: id7, calleeId: b.user._id, type: 'audio' });
  await ring7;
  await emit(sb, 'call:accept', { callId: id7 });
  const gone = waitFor<Ended>(sa, 'call:ended', endedFor(id7), 8000);
  sb.disconnect();
  check('lost callee ends the call after the grace period', (await gone).reason === 'disconnected');

  console.log('Callee comes online while it rings');
  const id8 = randomUUID();
  await emit(sa, 'call:initiate', { callId: id8, calleeId: b.user._id, type: 'audio' });
  sb = await connect(b.accessToken);
  const late = await waitFor<CallSession>(sb, 'call:incoming', (p) => p.callId === id8, 3000).catch(() => null);
  check('ringing call re-delivered on connect (push tap path)', late?.callId === id8, late);
  const lateEnd = waitFor<Ended>(sb, 'call:ended', endedFor(id8));
  sa.emit('call:cancel', { callId: id8 });
  await lateEnd;

  console.log('Caller drops while ringing');
  const id9 = randomUUID();
  const ring9 = waitFor<CallSession>(sb, 'call:incoming', (p) => p.callId === id9);
  await emit(sa, 'call:initiate', { callId: id9, calleeId: b.user._id, type: 'audio' });
  await ring9;
  const dropped = waitFor<Ended>(sb, 'call:ended', endedFor(id9));
  sa.disconnect();
  check('callee told the caller went away', (await dropped).reason === 'cancelled');
  sa = await connect(a.accessToken);

  for (const s of [sa, sb, sc]) s.disconnect();
  for (const user of [a, b, c]) await api('DELETE', '/api/auth/me', user.accessToken);
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.log('Failed:', failures.join('; '));
    process.exit(1);
  }
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
