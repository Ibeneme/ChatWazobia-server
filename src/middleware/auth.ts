import type { RequestHandler } from 'express';
import { verifyAccessToken } from '../services/token';
import { unauthorized } from '../utils/errors';

export const authenticate: RequestHandler = (req, _res, next) => {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : null;
  if (!token) return next(unauthorized('No access token provided'));
  try {
    req.user = { id: verifyAccessToken(token).userId };
    next();
  } catch (error) {
    next(error);
  }
};

/** For handlers behind `authenticate`. */
export function userIdOf(req: { user?: { id: string } }): string {
  if (!req.user) throw unauthorized();
  return req.user.id;
}
