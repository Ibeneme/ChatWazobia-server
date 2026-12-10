import { randomInt, randomUUID } from 'crypto';

import { env } from '../config/env';
import { newAyoGame, playAyo, type Player } from '../games/ayo/rules';
import { UserModel } from '../models/User';
import { recordAyoResult } from './scores';
import { emitToUser, emitToUsers } from '../socket/hub';
import type { AyoEndReason, AyoMatch, AyoSeat } from '../types/shared';
import { AppError, badRequest, forbidden } from '../utils/errors';

/**
 * Online Ayo. The server referees every game: it holds the board, checks each move with the same
 * rules file the app uses, runs the move clock and decides the result. Games live in memory; a
 * restart ends them, which players see as their opponent leaving.
 */

/** Time each player has for a move. Running out loses the game. */
export const TURN_SECONDS = env.AYO_TURN_SECONDS;
/** How long a player who drops out has to come back before the game is given to the other side. */
const RECONNECT_GRACE_MS = 30_000;
/** Finished games are kept briefly so a player reopening the screen still sees the result. */
const KEEP_FINISHED_MS = 60_000;
/** No 0/O or 1/I, so codes read out over the phone are not misheard. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 5;

interface Match extends AyoMatch {
  turnTimer: NodeJS.Timeout | null;
}

const matches = new Map<string, Match>();
/** The game each player is waiting for or playing. */
const activeOf = new Map<string, string>();
const byCode = new Map<string, string>();
const leftTimers = new Map<string, NodeJS.Timeout>();
/** The open quick-match table, if a player is waiting for a stranger. */
let quickTable: string | null = null;

const gameNotFound = () => new AppError(404, 'GAME_NOT_FOUND', 'This game is no longer available.');

function toWire(match: Match): AyoMatch {
  const { turnTimer: _timer, ...wire } = match;
  return wire;
}

function seatUserIds(match: Match): string[] {
  return match.seats.filter((seat): seat is AyoSeat => seat !== null).map((seat) => seat.userId);
}

function broadcast(match: Match): void {
  emitToUsers(seatUserIds(match), 'ayo:match', toWire(match));
}

async function seatFor(userId: string): Promise<AyoSeat> {
  const user = await UserModel.findById(userId).select('username phoneNumber profilePictureUrl');
  return {
    userId,
    name: user?.username || user?.phoneNumber || 'Player',
    profilePictureUrl: user?.profilePictureUrl ?? null,
  };
}

function newCode(): string {
  for (;;) {
    let code = '';
    for (let i = 0; i < CODE_LENGTH; i += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    if (!byCode.has(code)) return code;
  }
}

function currentMatch(userId: string): Match | null {
  const id = activeOf.get(userId);
  return id ? (matches.get(id) ?? null) : null;
}

function openTable(seat: AyoSeat, privateTable: boolean): Match {
  const match: Match = {
    matchId: randomUUID(),
    code: privateTable ? newCode() : null,
    status: 'waiting',
    seats: [seat, null],
    board: newAyoGame(0),
    lastMove: null,
    turnEndsAt: null,
    turnSeconds: TURN_SECONDS,
    endReason: null,
    turnTimer: null,
  };
  matches.set(match.matchId, match);
  activeOf.set(seat.userId, match.matchId);
  if (match.code) byCode.set(match.code, match.matchId);
  return match;
}

/** Removes a table nobody has joined yet. */
function closeTable(match: Match): void {
  matches.delete(match.matchId);
  if (match.code) byCode.delete(match.code);
  if (quickTable === match.matchId) quickTable = null;
  for (const userId of seatUserIds(match)) if (activeOf.get(userId) === match.matchId) activeOf.delete(userId);
}

function startClock(match: Match): void {
  if (match.turnTimer) clearTimeout(match.turnTimer);
  match.turnEndsAt = new Date(Date.now() + TURN_SECONDS * 1000).toISOString();
  const mover = match.board.turn;
  const plies = match.board.plies;
  match.turnTimer = setTimeout(() => {
    // Only the clock of the move it was started for can end the game.
    if (match.status === 'playing' && match.board.plies === plies) finish(match, 'timeout', mover === 0 ? 1 : 0);
  }, TURN_SECONDS * 1000);
}

/** Synchronous, so two players arriving together cannot both take the same table. */
function seatSecondPlayer(match: Match, guest: AyoSeat): Match {
  // A coin toss decides who sits in seat 0 and moves first.
  const host = match.seats[0];
  match.seats = randomInt(2) === 0 ? [host, guest] : [guest, host];
  match.status = 'playing';
  match.board = newAyoGame(0);
  activeOf.set(guest.userId, match.matchId);
  if (match.code) byCode.delete(match.code);
  if (quickTable === match.matchId) quickTable = null;
  startClock(match);
  broadcast(match);
  return match;
}

function finish(match: Match, reason: AyoEndReason, winner?: Player): void {
  if (match.status === 'over') return;
  if (match.turnTimer) clearTimeout(match.turnTimer);
  match.turnTimer = null;
  match.status = 'over';
  match.endReason = reason;
  match.turnEndsAt = null;
  if (winner !== undefined) match.board = { ...match.board, winner };
  const seated = match.seats.map((seat) => seat?.userId ?? '');
  if (seated.every(Boolean)) recordAyoResult(seated, match.board.winner);
  for (const userId of seatUserIds(match)) {
    if (activeOf.get(userId) === match.matchId) activeOf.delete(userId);
    const timer = leftTimers.get(userId);
    if (timer) clearTimeout(timer);
    leftTimers.delete(userId);
  }
  broadcast(match);
  setTimeout(() => matches.delete(match.matchId), KEEP_FINISHED_MS).unref();
}

function seatOf(match: Match, userId: string): Player {
  if (match.seats[0].userId === userId) return 0;
  if (match.seats[1]?.userId === userId) return 1;
  throw forbidden('You are not playing in this game.');
}

/** Pairs the player with whoever is waiting, or opens a table for the next one to arrive. */
export async function quickMatch(userId: string): Promise<AyoMatch> {
  const seat = await seatFor(userId);
  const mine = currentMatch(userId);
  if (mine && (mine.status === 'playing' || mine.code === null)) return toWire(mine);
  if (mine) closeTable(mine);

  const waiting = quickTable ? matches.get(quickTable) : undefined;
  if (waiting && waiting.status === 'waiting' && waiting.seats[0].userId !== userId) {
    return toWire(seatSecondPlayer(waiting, seat));
  }
  const table = openTable(seat, false);
  quickTable = table.matchId;
  return toWire(table);
}

export async function createTable(userId: string): Promise<AyoMatch> {
  const seat = await seatFor(userId);
  const mine = currentMatch(userId);
  if (mine && mine.status === 'playing') return toWire(mine);
  if (mine && mine.code) return toWire(mine);
  if (mine) closeTable(mine);
  return toWire(openTable(seat, true));
}

/** True while `code` is a table this user opened and nobody has taken the second seat. */
export function isOpenTableOf(userId: string, rawCode: string): boolean {
  const match = matches.get(byCode.get(rawCode.trim().toUpperCase()) ?? '');
  return match !== undefined && match.status === 'waiting' && match.seats[0].userId === userId;
}

export async function joinTable(userId: string, rawCode: string): Promise<AyoMatch> {
  const code = rawCode.trim().toUpperCase();
  const seat = await seatFor(userId);
  const match = matches.get(byCode.get(code) ?? '');
  if (!match) throw gameNotFound();
  if (match.seats[0].userId === userId) return toWire(match);
  if (match.status !== 'waiting') throw badRequest('GAME_FULL', 'Someone already joined this table.');
  const mine = currentMatch(userId);
  if (mine && mine.status === 'playing') throw badRequest('GAME_FULL', 'Finish your current game first.');
  if (mine) closeTable(mine);
  return toWire(seatSecondPlayer(match, seat));
}

export function makeMove(userId: string, matchId: string, pit: number): AyoMatch {
  const match = matches.get(matchId);
  if (!match) throw gameNotFound();
  const seat = seatOf(match, userId);
  if (match.status !== 'playing') throw gameNotFound();
  if (match.board.turn !== seat) throw badRequest('NOT_YOUR_TURN', 'Wait for your turn.');
  const move = playAyo(match.board, pit);
  if (!move) throw badRequest('ILLEGAL_MOVE', 'That pit cannot be played now.');
  match.board = move.state;
  match.lastMove = { by: seat, pit, sown: move.sown, captured: move.captured, capturedSeeds: move.capturedSeeds };
  if (move.state.winner !== null) {
    finish(match, 'score');
  } else {
    startClock(match);
    broadcast(match);
  }
  return toWire(match);
}

/** Stops waiting for an opponent, or resigns a game in progress. */
export function leave(userId: string, matchId: string): void {
  const match = matches.get(matchId);
  if (!match || match.status === 'over') return;
  const seat = seatOf(match, userId);
  if (match.status === 'waiting') closeTable(match);
  else finish(match, 'resigned', seat === 0 ? 1 : 0);
}

export function current(userId: string): AyoMatch | null {
  const match = currentMatch(userId);
  return match ? toWire(match) : null;
}

/** The player's last connection closed: tables they wait at close, games give them time to return. */
export function handleUserOffline(userId: string): void {
  const match = currentMatch(userId);
  if (!match) return;
  if (match.status === 'waiting') {
    closeTable(match);
    return;
  }
  if (leftTimers.has(userId)) return;
  const seat = seatOf(match, userId);
  leftTimers.set(
    userId,
    setTimeout(() => {
      leftTimers.delete(userId);
      if (match.status === 'playing') finish(match, 'left', seat === 0 ? 1 : 0);
    }, RECONNECT_GRACE_MS),
  );
}

export function handleUserOnline(userId: string): void {
  const timer = leftTimers.get(userId);
  if (timer) clearTimeout(timer);
  leftTimers.delete(userId);
  const match = currentMatch(userId);
  if (match) emitToUser(userId, 'ayo:match', toWire(match));
}

/** Clears every clock (server shutdown). */
export function stopAyo(): void {
  for (const match of matches.values()) if (match.turnTimer) clearTimeout(match.turnTimer);
  for (const timer of leftTimers.values()) clearTimeout(timer);
  matches.clear();
  activeOf.clear();
  byCode.clear();
  leftTimers.clear();
  quickTable = null;
}
