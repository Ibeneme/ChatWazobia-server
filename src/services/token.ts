import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import { env } from '../config/env';
import { RefreshTokenModel } from '../models/RefreshToken';
import { AppError, unauthorized } from '../utils/errors';

const ISSUER = 'chatwazobia';

interface AccessPayload {
  userId: string;
}

interface RefreshPayload {
  userId: string;
  jti: string;
  family: string;
}

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

export function generateAccessToken(userId: string): string {
  return jwt.sign({ userId }, env.JWT_ACCESS_TOKEN_SECRET, {
    expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
    issuer: ISSUER,
    audience: 'access',
  });
}

export function verifyAccessToken(token: string): AccessPayload {
  try {
    const decoded = jwt.verify(token, env.JWT_ACCESS_TOKEN_SECRET, {
      issuer: ISSUER,
      audience: 'access',
      algorithms: ['HS256'],
    });
    if (typeof decoded === 'string' || typeof decoded.userId !== 'string' || !Types.ObjectId.isValid(decoded.userId)) {
      throw unauthorized('Invalid access token');
    }
    return { userId: decoded.userId };
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error instanceof jwt.TokenExpiredError) throw unauthorized('Access token expired', 'TOKEN_EXPIRED');
    throw unauthorized('Invalid access token');
  }
}

export async function issueRefreshToken(userId: string, family: string = crypto.randomUUID()): Promise<string> {
  const jti = crypto.randomUUID();
  await RefreshTokenModel.create({
    userId,
    tokenHash: sha256(jti),
    family,
    expiresAt: new Date(Date.now() + env.REFRESH_TOKEN_TTL_SECONDS * 1000),
  });
  return jwt.sign({ userId, jti, family }, env.JWT_REFRESH_TOKEN_SECRET, {
    expiresIn: env.REFRESH_TOKEN_TTL_SECONDS,
    issuer: ISSUER,
    audience: 'refresh',
  });
}

function decodeRefreshToken(token: string): RefreshPayload {
  try {
    const decoded = jwt.verify(token, env.JWT_REFRESH_TOKEN_SECRET, {
      issuer: ISSUER,
      audience: 'refresh',
      algorithms: ['HS256'],
    });
    if (
      typeof decoded === 'string' ||
      typeof decoded.userId !== 'string' ||
      typeof decoded.jti !== 'string' ||
      typeof decoded.family !== 'string'
    ) {
      throw unauthorized('Invalid refresh token');
    }
    return { userId: decoded.userId, jti: decoded.jti, family: decoded.family };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw unauthorized('Invalid or expired refresh token');
  }
}

/**
 * Rotates a refresh token. Presenting a token that was already used means it
 * leaked, so every token in that login family is revoked.
 */
export async function rotateRefreshToken(token: string): Promise<{ userId: string; accessToken: string; refreshToken: string }> {
  const payload = decodeRefreshToken(token);
  const stored = await RefreshTokenModel.findOneAndUpdate(
    { tokenHash: sha256(payload.jti), revokedAt: null },
    { revokedAt: new Date() },
  );
  if (!stored) {
    await RefreshTokenModel.updateMany({ family: payload.family, revokedAt: null }, { revokedAt: new Date() });
    throw unauthorized('Refresh token is no longer valid');
  }
  return {
    userId: payload.userId,
    accessToken: generateAccessToken(payload.userId),
    refreshToken: await issueRefreshToken(payload.userId, payload.family),
  };
}

/** Ends a sign-in session. Returns whose it was, or null for a token that isn't valid. */
export async function revokeRefreshToken(token: string): Promise<string | null> {
  try {
    const payload = decodeRefreshToken(token);
    await RefreshTokenModel.updateMany({ family: payload.family, revokedAt: null }, { revokedAt: new Date() });
    return payload.userId;
  } catch {
    // Logging out with an invalid token is not an error.
    return null;
  }
}
