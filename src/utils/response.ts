import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { ApiEnvelope, ErrorCode } from '../types/shared';

export function sendSuccess<T>(res: Response, message: string, data: T | null = null, statusCode = 200): void {
  const body: ApiEnvelope<T> = { success: true, message, data, error: null, code: null, statusCode };
  res.status(statusCode).json(body);
}

export function sendError(res: Response, statusCode: number, code: ErrorCode, message: string): void {
  const body: ApiEnvelope<null> = { success: false, message, data: null, error: message, code, statusCode };
  res.status(statusCode).json(body);
}

/** Forwards rejected promises from async handlers to the error middleware. */
export function asyncHandler(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<void>,
): RequestHandler {
  return (req, res, next) => {
    handler(req, res, next).catch(next);
  };
}
