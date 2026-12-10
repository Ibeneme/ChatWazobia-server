import type { ErrorRequestHandler, RequestHandler } from 'express';
import multer from 'multer';
import { AppError } from '../utils/errors';
import { logger } from '../utils/logger';
import { sendError } from '../utils/response';

export const notFoundHandler: RequestHandler = (req, res) => {
  sendError(res, 404, 'NOT_FOUND', `Route ${req.method} ${req.path} not found`);
};

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  if (error instanceof AppError) {
    sendError(res, error.statusCode, error.code, error.message);
    return;
  }
  if (error instanceof multer.MulterError) {
    const tooLarge = error.code === 'LIMIT_FILE_SIZE';
    sendError(res, tooLarge ? 413 : 400, tooLarge ? 'UPLOAD_TOO_LARGE' : 'UPLOAD_INVALID', tooLarge ? 'File is too large.' : error.message);
    return;
  }
  if (error instanceof SyntaxError && 'body' in error) {
    sendError(res, 400, 'VALIDATION_ERROR', 'Malformed JSON body');
    return;
  }
  if (typeof error === 'object' && error !== null && (error as { type?: string }).type === 'entity.too.large') {
    sendError(res, 413, 'UPLOAD_TOO_LARGE', 'Request body is too large.');
    return;
  }
  logger.error('Unhandled request error', error);
  sendError(res, 500, 'INTERNAL_ERROR', 'Internal server error');
};
