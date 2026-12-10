/**
 * Online Ayo check against a running server.
 *   1. Start the server:  USE_MEMORY_DB=true OTP_DEV_EXPOSE=true OTP_RESEND_COOLDOWN_SECONDS=0 AYO_TURN_SECONDS=5 npm run dev
 *   2. Run:               BASE_URL=http://localhost:1008 npx tsx scripts/ayo.ts
 */
import { io, type Socket } from 'socket.io-client';

import { chooseAyoMove, legalMoves, newAyoGame, playAyo } from '../src/games/ayo/rules';
import type {
  Ack,
  ApiEnvelope,
  AuthSession,
  AyoMatch,
  ClientToServerEvents,
  ServerToClientEvents,
} from '../src/types/shared';

const BASE = process.env.BASE_URL ?? 'http://localhost:1099';
type Client = Socket<ServerToClientEvents, ClientToServerEvents>;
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
async function api<T>(method: string, path: string, token?: string, body?: unknown): Promise<ApiEnvelope<T>> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(`${BASE}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  return (await r.json()) as ApiEnvelope<T>;
}
async function signIn(phone: string, name: string): Promise<AuthSession> {
  const sent = await api<{ devOtp?: string }>('POST', '/api/auth/send-otp', undefined, { phoneNumber: phone });
  const v = await api<AuthSession>('POST', '/api/auth/verify-otp', undefined, { phoneNumber: phone, otp: sent.data!.devOtp });
  await api('PUT', '/api/auth/update', v.data!.accessToken, { username: name });
  return v.data!;
}
const connect = (token: string) =>
  new Promise<Client>((resolve, reject) => {
    const s: Client = io(BASE, { transports: ['websocket'], auth: { token }, reconnection: false });
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
  });
function emit<T>(s: Client, event: string, payload: unknown): Promise<Ack<T>> {
  return new Promise((resolve) => (s as unknown as { emit: (e: string, p: unknown, a: (r: Ack<T>) => void) => void }).emit(event, payload, resolve));
}
function next(s: Client, pred: (m: AyoMatch) => boolean, ms = 8000): Promise<AyoMatch> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      s.off('ayo:match', on);
      reject(new Error('timeout waiting for ayo:match'));
    }, ms);
    const on = (m: AyoMatch) => {
      if (pred(m)) {
        clearTimeout(t);
        s.off('ayo:match', on);
        resolve(m);
      }
    };
    s.on('ayo:match', on);
  });
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const a = await signIn('+2348000000981', 'Ayo Ada');
  const b = await signIn('+2348000000982', 'Ayo Bola');
  const c = await signIn('+2348000000983', 'Ayo Chidi');
  let sa = await connect(a.accessToken);
  const sb = await connect(b.accessToken);
  const sc = await connect(c.accessToken);

  console.log('Quick match');
  const q1 = await emit<AyoMatch>(sa, 'ayo:quick', {});
  check('first player waits at a quick table', q1.ok && q1.data.status === 'waiting' && q1.data.code === null, q1);
  const again = await emit<AyoMatch>(sa, 'ayo:quick', {});
  check('asking again returns the same table', again.ok && q1.ok && again.data.matchId === q1.data.matchId);
  const aStarted = next(sa, (m) => m.status === 'playing');
  const q2 = await emit<AyoMatch>(sb, 'ayo:quick', {});
  const started = await aStarted;
  check('second player is paired at once', q2.ok && q2.data.status === 'playing' && started.matchId === q2.data.matchId, q2);
  check('both seats have names', started.seats.every((s) => s && s.name.startsWith('Ayo ')), started.seats);
  check('move clock is running', !!started.turnEndsAt && started.turnSeconds > 0);
  check('board is the opening position', JSON.stringify(started.board.pits) === JSON.stringify(newAyoGame(0).pits));

  const matchId = started.matchId;
  const seatOfA = started.seats[0]!.userId === a.user._id ? 0 : 1;
  const mover = seatOfA === 0 ? sa : sb;
  const waiter = seatOfA === 0 ? sb : sa;
  const wrong = await emit<AyoMatch>(waiter, 'ayo:move', { matchId, pit: 6 });
  check('moving out of turn is refused', !wrong.ok && wrong.code === 'NOT_YOUR_TURN', wrong);
  const notMine = await emit<AyoMatch>(mover, 'ayo:move', { matchId, pit: 8 });
  check("sowing from the opponent's row is refused", !notMine.ok && notMine.code === 'ILLEGAL_MOVE', notMine);
  const outsider = await emit<AyoMatch>(sc, 'ayo:move', { matchId, pit: 0 });
  check('a stranger cannot move', !outsider.ok && outsider.code === 'FORBIDDEN', outsider);
  const bad = await emit<AyoMatch>(mover, 'ayo:move', { matchId, pit: 99 });
  check('nonsense input is rejected', !bad.ok && bad.code === 'VALIDATION_ERROR', bad);

  console.log('Playing a whole game');
  let local = newAyoGame(0);
  const sockets = [seatOfA === 0 ? sa : sb, seatOfA === 0 ? sb : sa];
  let latest = started;
  let agree = true;
  while (latest.status === 'playing') {
    // Paced like a person, well inside the server's per-connection limit.
    await wait(150);
    const pit = chooseAyoMove(local, 'medium');
    const move = playAyo(local, pit)!;
    local = move.state;
    const otherSees = next(sockets[latest.board.turn === 0 ? 1 : 0]!, (m) => m.board.plies === local.plies || m.status === 'over');
    const r = await emit<AyoMatch>(sockets[latest.board.turn]!, 'ayo:move', { matchId, pit });
    if (!r.ok) {
      agree = false;
      console.log('move failed', r);
      break;
    }
    latest = r.data;
    await otherSees;
    if (JSON.stringify(latest.board) !== JSON.stringify(local)) {
      agree = false;
      console.log('boards differ', latest.board, local);
      break;
    }
  }
  check('server and app rules agree on every move', agree);
  check('game ends with a result', latest.status === 'over' && latest.endReason === 'score' && latest.board.winner !== null, latest);
  check('no seed is lost (board plus stores is 48)', latest.board.stores[0] + latest.board.stores[1] + latest.board.pits.reduce((x, y) => x + y, 0) === 48, latest.board);
  check('the winner holds more than half', latest.board.winner === 'draw' || latest.board.stores[latest.board.winner as 0 | 1] >= 24, latest.board);
  check('last move is reported', latest.lastMove !== null && latest.lastMove.sown.length > 0);

  console.log('Private table');
  const made = await emit<AyoMatch>(sa, 'ayo:create', {});
  check('a private table has a five-letter code', made.ok && /^[A-HJ-NP-Z2-9]{5}$/.test(made.data.code ?? ''), made);
  const code = made.ok ? made.data.code! : '';
  const missing = await emit<AyoMatch>(sb, 'ayo:join', { code: 'ZZZZZ' });
  check('an unknown code is refused', !missing.ok && missing.code === 'GAME_NOT_FOUND', missing);
  const aSeated = next(sa, (m) => m.status === 'playing');
  const joined = await emit<AyoMatch>(sb, 'ayo:join', { code: code.toLowerCase() });
  check('a friend joins with the code (any case)', joined.ok && joined.data.status === 'playing', joined);
  await aSeated;
  const late = await emit<AyoMatch>(sc, 'ayo:join', { code });
  check('the code stops working once the table is full', !late.ok && late.code === 'GAME_NOT_FOUND', late);
  const privateId = joined.ok ? joined.data.matchId : '';

  console.log('Leaving and coming back');
  sa.disconnect();
  await wait(400);
  const aBack = await connect(a.accessToken);
  const resumed = await next(aBack, (m) => m.matchId === privateId, 4000).catch(() => null);
  check('a returning player is sent the game', resumed?.status === 'playing', resumed);
  sa = aBack;
  const cur = await emit<AyoMatch | null>(sa, 'ayo:current', {});
  check('ayo:current returns the game', cur.ok && cur.data?.matchId === privateId, cur);

  const bSees = next(sb, (m) => m.status === 'over');
  const resign = await emit(sa, 'ayo:leave', { matchId: privateId });
  const over = await bSees;
  const aSeat = over.seats[0]!.userId === a.user._id ? 0 : 1;
  check('resigning gives the game to the other player', resign.ok && over.endReason === 'resigned' && over.board.winner === (aSeat === 0 ? 1 : 0), over);

  console.log('Move clock');
  const t1 = await emit<AyoMatch>(sa, 'ayo:create', {});
  const tCode = t1.ok ? t1.data.code! : '';
  const tj = await emit<AyoMatch>(sc, 'ayo:join', { code: tCode });
  const timedId = tj.ok ? tj.data.matchId : '';
  const secs = tj.ok ? tj.data.turnSeconds : 0;
  const timedOut = await next(sc, (m) => m.matchId === timedId && m.status === 'over', (secs + 3) * 1000).catch(() => null);
  const firstSeat = tj.ok ? tj.data.board.turn : 0;
  check('running out of time loses the game', timedOut?.endReason === 'timeout' && timedOut.board.winner === (firstSeat === 0 ? 1 : 0), timedOut);

  console.log('Dropping out');
  const w = await emit<AyoMatch>(sb, 'ayo:quick', {});
  sb.disconnect();
  await wait(400);
  const pair = await emit<AyoMatch>(sc, 'ayo:quick', {});
  check("a waiting table closes when its player's app goes", w.ok && pair.ok && pair.data.status === 'waiting' && pair.data.matchId !== w.data.matchId, pair);
  await emit(sc, 'ayo:leave', { matchId: pair.ok ? pair.data.matchId : '' });
  check('a few legal moves exist at the start', legalMoves(newAyoGame(0)).length === 6);

  for (const s of [sa, sc]) s.disconnect();
  for (const user of [a, b, c]) await api('DELETE', '/api/auth/me', user.accessToken).catch(() => undefined);
  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
