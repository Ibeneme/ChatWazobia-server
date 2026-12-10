import { GameScoreModel } from '../models/GameScore';
import { UserModel } from '../models/User';
import { UserContactsModel } from '../models/UserContacts';
import { logger } from '../utils/logger';
import { toPeer } from './chat';

/**
 * Games on the scoreboard and the most a player can honestly reach in each, so a tampered
 * client cannot post absurd numbers. `weight` turns a game's score into overall points.
 */
export const SCORE_GAMES = {
  danfo: { max: 2_000_000, weight: 0.01 }, // best run in metres: 100 m = 1 point
  match: { max: 3 * 200, weight: 5 }, // stars
  puzzle: { max: 3 * 200, weight: 5 }, // stars
  whot: { max: 100_000, weight: 10 }, // wins against the computer
  ludo: { max: 100_000, weight: 10 }, // wins
  ayo: { max: 100_000, weight: 10 }, // wins against the computer
  ayoOnline: { max: 1_000_000, weight: 15 }, // 3 per online win, 1 per draw; written by the server only
  speak: { max: 3 * 2_000, weight: 5 }, // stars
  builder: { max: 10_000_000, weight: 0.1 }, // xp
} as const;

export type ScoreGame = keyof typeof SCORE_GAMES;
export type BoardGame = ScoreGame | 'overall';
export const CLIENT_GAMES = (Object.keys(SCORE_GAMES) as ScoreGame[]).filter((game) => game !== 'ayoOnline');

/** Raises the player's stored scores to the values given; lower values are ignored. */
export async function submitScores(userId: string, scores: Partial<Record<ScoreGame, number>>): Promise<void> {
  const ops = Object.entries(scores)
    .filter(([game, value]) => game !== 'ayoOnline' && game in SCORE_GAMES && Number.isFinite(value))
    .map(([game, value]) => ({
      updateOne: {
        filter: { userId, game },
        update: { $max: { score: Math.max(0, Math.min(Math.floor(value!), SCORE_GAMES[game as ScoreGame].max)) } },
        upsert: true,
      },
    }));
  if (ops.length) await GameScoreModel.bulkWrite(ops, { ordered: false });
}

/** Records a finished online Ayo match: 3 points for a win, 1 each for a draw. */
export function recordAyoResult(seats: string[], winner: 0 | 1 | 'draw' | null): void {
  const awards =
    winner === 'draw' ? seats.map((userId) => [userId, 1] as const) : winner === null ? [] : [[seats[winner]!, 3] as const];
  void Promise.all(
    awards.map(([userId, points]) =>
      GameScoreModel.updateOne({ userId, game: 'ayoOnline' }, { $inc: { score: points } }, { upsert: true }),
    ),
  ).catch((error) => logger.error('Could not record the Ayo result', error));
}

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  profilePictureUrl: string | null;
  score: number;
}

async function contactIdsOf(userId: string): Promise<string[]> {
  const book = await UserContactsModel.findOne({ userId }).select('contacts.contactUserId').lean();
  const ids = (book?.contacts ?? []).map((contact) => contact.contactUserId).filter((id): id is string => Boolean(id));
  return [...new Set([...ids, userId])];
}

/** Every player's score in one game (or overall points), highest first. */
async function ranked(game: BoardGame, among: string[] | null): Promise<{ userId: string; score: number }[]> {
  const match: Record<string, unknown> = {};
  if (among) match.userId = { $in: among };
  if (game !== 'overall') {
    match.game = game;
    match.score = { $gt: 0 };
    return GameScoreModel.find(match).sort({ score: -1, updatedAt: 1 }).select('userId score -_id').lean();
  }
  const weight = { $switch: { branches: Object.entries(SCORE_GAMES).map(([key, { weight: w }]) => ({ case: { $eq: ['$game', key] }, then: w })), default: 0 } };
  const rows = await GameScoreModel.aggregate<{ _id: string; score: number }>([
    { $match: match },
    { $group: { _id: '$userId', score: { $sum: { $multiply: ['$score', weight] } } } },
    { $match: { score: { $gt: 0 } } },
    { $sort: { score: -1, _id: 1 } },
  ]);
  return rows.map((row) => ({ userId: row._id, score: Math.floor(row.score) }));
}

/** The top players and the requester's own place. */
export async function getLeaderboard(
  userId: string,
  game: BoardGame,
  scope: 'everyone' | 'contacts',
  limit = 50,
): Promise<{ entries: LeaderboardEntry[]; me: LeaderboardEntry | null }> {
  const rows = await ranked(game, scope === 'contacts' ? await contactIdsOf(userId) : null);
  // Equal scores share a rank.
  let rank = 0;
  const ranks = rows.map((row, index) => (index > 0 && rows[index - 1]!.score === row.score ? rank : (rank = index + 1)));
  const mine = rows.findIndex((row) => row.userId === userId);
  const wanted = rows.slice(0, limit).map((row, index) => ({ ...row, rank: ranks[index]! }));
  if (mine >= limit) wanted.push({ ...rows[mine]!, rank: ranks[mine]! });
  const users = await UserModel.find({ _id: { $in: wanted.map((row) => row.userId) } }).select('username phoneNumber profilePictureUrl lastSeen');
  const byId = new Map(users.map((user) => [String(user._id), user]));
  const entries = wanted.map((row) => {
    const peer = toPeer(byId.get(row.userId) ?? null, row.userId);
    return { rank: row.rank, userId: row.userId, name: peer.name, profilePictureUrl: peer.profilePictureUrl, score: row.score };
  });
  const me = mine >= 0 ? (entries.find((entry) => entry.userId === userId) ?? null) : null;
  return { entries: entries.slice(0, limit), me };
}
