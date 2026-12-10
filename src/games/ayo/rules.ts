/**
 * Ayò Olópón (the Yoruba ayo game), played the abapa way. Shared word for word by the app and the
 * server, which referees online games with it.
 *
 * - Twelve pits, four seeds each. Player 0 owns pits 0 to 5 (the near row, left to right) and
 *   player 1 owns pits 6 to 11 (the far row, right to left), so seeds always travel anticlockwise.
 * - A move lifts every seed from one of your pits and sows them one per pit. A pit holding twelve or
 *   more seeds skips itself on the way round.
 * - If the last seed lands in an opponent's pit and makes it two or three, those seeds are captured,
 *   and so are the pits just before it on the opponent's side while they also hold two or three.
 * - A capture that would take every seed the opponent has is not made.
 * - When the opponent's row is empty you must sow seeds into it if you can. If you cannot, the game
 *   ends and you keep every seed still on the board.
 * - The first to hold more than 24 of the 48 seeds wins; 24 each is a draw.
 */

export type Player = 0 | 1;

export interface AyoState {
  pits: number[];
  stores: [number, number];
  turn: Player;
  /** Moves made in the game so far. */
  plies: number;
  /** Moves since the last capture; a long run without one ends the game. */
  sinceCapture: number;
  winner: Player | 'draw' | null;
}

export interface AyoMove {
  state: AyoState;
  pit: number;
  /** Every pit a seed was dropped into, in order. */
  sown: number[];
  /** Pits emptied by the capture, in the order taken. */
  captured: number[];
  capturedSeeds: number;
}

export const PITS = 12;
export const SEEDS = 4;
const TOTAL = PITS * SEEDS;
/** Without a capture for this many moves the seeds left are shared out and the game ends. */
const STALL_LIMIT = 100;

export function newAyoGame(first: Player = 0): AyoState {
  return { pits: Array(PITS).fill(SEEDS), stores: [0, 0], turn: first, plies: 0, sinceCapture: 0, winner: null };
}

export const ownsPit = (player: Player, pit: number) => (player === 0 ? pit < 6 : pit >= 6);
const rowSeeds = (pits: number[], player: Player) => pits.slice(player * 6, player * 6 + 6).reduce((a, b) => a + b, 0);

/** Sows from `pit` without checking whose turn it is. */
function sow(state: AyoState, pit: number): AyoMove {
  const pits = [...state.pits];
  const stores: [number, number] = [...state.stores];
  const mover = state.turn;
  let seeds = pits[pit]!;
  pits[pit] = 0;
  const sown: number[] = [];
  let at = pit;
  while (seeds > 0) {
    at = (at + 1) % PITS;
    if (at === pit) continue;
    pits[at]! += 1;
    sown.push(at);
    seeds -= 1;
  }

  const captured: number[] = [];
  let capturedSeeds = 0;
  const opponent: Player = mover === 0 ? 1 : 0;
  if (ownsPit(opponent, at)) {
    let check = at;
    const taken: number[] = [];
    while (ownsPit(opponent, check) && (pits[check] === 2 || pits[check] === 3)) {
      taken.push(check);
      check -= 1;
      if (check < 0) break;
    }
    const takenSeeds = taken.reduce((sum, p) => sum + pits[p]!, 0);
    // No grand slam: taking every seed the opponent has is not allowed.
    if (taken.length > 0 && takenSeeds < rowSeeds(pits, opponent)) {
      for (const p of taken) {
        capturedSeeds += pits[p]!;
        pits[p] = 0;
        captured.push(p);
      }
      stores[mover] += capturedSeeds;
    }
  }

  const next: AyoState = {
    pits,
    stores,
    turn: opponent,
    plies: state.plies + 1,
    sinceCapture: capturedSeeds > 0 ? 0 : state.sinceCapture + 1,
    winner: null,
  };
  return { state: settle(next), pit, sown, captured, capturedSeeds };
}

/** Pits the player to move may sow from. */
export function legalMoves(state: AyoState): number[] {
  if (state.winner !== null) return [];
  const mine = Array.from({ length: 6 }, (_, i) => state.turn * 6 + i).filter((p) => state.pits[p]! > 0);
  const opponent: Player = state.turn === 0 ? 1 : 0;
  if (rowSeeds(state.pits, opponent) > 0) return mine;
  // The opponent is empty: only moves that give them seeds are allowed.
  return mine.filter((p) => reaches(state.pits, p, opponent));
}

/** Decides whether the game is over and, if so, who won. */
function settle(state: AyoState): AyoState {
  const [a, b] = state.stores;
  if (a > TOTAL / 2 || b > TOTAL / 2) return { ...state, winner: a > b ? 0 : 1 };
  if (a === TOTAL / 2 && b === TOTAL / 2) return { ...state, winner: 'draw' };
  if (state.sinceCapture >= STALL_LIMIT) return finish(state, 'share');
  const mover = state.turn;
  const moverHas = rowSeeds(state.pits, mover);
  const opponent: Player = mover === 0 ? 1 : 0;
  if (moverHas === 0) {
    // Nothing to sow: the opponent keeps what is on their side.
    return finish(state, opponent);
  }
  if (rowSeeds(state.pits, opponent) === 0) {
    const feeding = Array.from({ length: 6 }, (_, i) => mover * 6 + i).filter((p) => state.pits[p]! > 0 && reaches(state.pits, p, opponent));
    if (feeding.length === 0) return finish(state, mover);
  }
  return state;
}

/** Whether sowing from `pit` drops at least one seed on `player`'s side. */
function reaches(pits: number[], pit: number, player: Player): boolean {
  let seeds = pits[pit]!;
  let at = pit;
  while (seeds > 0) {
    at = (at + 1) % PITS;
    if (at === pit) continue;
    if (ownsPit(player, at)) return true;
    seeds -= 1;
  }
  return false;
}

/** Ends the game, giving the seeds left on the board to `keeper` or back to each side's owner. */
function finish(state: AyoState, keeper: Player | 'share'): AyoState {
  const stores: [number, number] = [...state.stores];
  if (keeper === 'share') {
    stores[0] += rowSeeds(state.pits, 0);
    stores[1] += rowSeeds(state.pits, 1);
  } else {
    stores[keeper] += state.pits.reduce((sum, n) => sum + n, 0);
  }
  const winner: AyoState['winner'] = stores[0] === stores[1] ? 'draw' : stores[0] > stores[1] ? 0 : 1;
  return { ...state, pits: Array(PITS).fill(0), stores, winner };
}

/** Plays `pit` for the player whose turn it is, or returns null when that move is not allowed. */
export function playAyo(state: AyoState, pit: number): AyoMove | null {
  if (!legalMoves(state).includes(pit)) return null;
  return sow(state, pit);
}

export type AyoLevel = 'easy' | 'medium' | 'hard';

const DEPTH: Record<AyoLevel, number> = { easy: 1, medium: 4, hard: 9 };

/** How good `state` is for `me`: seeds held, plus a little for seeds still on my side. */
function evaluate(state: AyoState, me: Player): number {
  if (state.winner === me) return 1000;
  if (state.winner === 'draw') return 0;
  if (state.winner !== null) return -1000;
  const them: Player = me === 0 ? 1 : 0;
  return (state.stores[me] - state.stores[them]) * 10 + (rowSeeds(state.pits, me) - rowSeeds(state.pits, them));
}

function search(state: AyoState, depth: number, alpha: number, beta: number, me: Player): number {
  const moves = legalMoves(state);
  if (depth === 0 || moves.length === 0) return evaluate(state, me);
  if (state.turn === me) {
    let best = -Infinity;
    for (const pit of moves) {
      best = Math.max(best, search(sow(state, pit).state, depth - 1, alpha, beta, me));
      alpha = Math.max(alpha, best);
      if (alpha >= beta) break;
    }
    return best;
  }
  let best = Infinity;
  for (const pit of moves) {
    best = Math.min(best, search(sow(state, pit).state, depth - 1, alpha, beta, me));
    beta = Math.min(beta, best);
    if (alpha >= beta) break;
  }
  return best;
}

/** The computer's choice. Easy sometimes plays at random so it can be beaten while learning. */
export function chooseAyoMove(state: AyoState, level: AyoLevel, random: () => number = Math.random): number {
  const moves = legalMoves(state);
  if (moves.length === 0) throw new Error('No legal move');
  if (level === 'easy' && random() < 0.45) return moves[Math.floor(random() * moves.length)]!;
  const me = state.turn;
  let bestScore = -Infinity;
  let best: number[] = [];
  for (const pit of moves) {
    const score = search(sow(state, pit).state, DEPTH[level] - 1, -Infinity, Infinity, me);
    if (score > bestScore) {
      bestScore = score;
      best = [pit];
    } else if (score === bestScore) best.push(pit);
  }
  return best[Math.floor(random() * best.length)]!;
}
