import type { Request } from 'express';
import type { ZodType } from 'zod';
import { badRequest } from '../utils/errors';

function parse<T>(schema: ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    const field = issue?.path.join('.');
    throw badRequest('VALIDATION_ERROR', field ? `${field}: ${issue?.message}` : issue?.message ?? 'Invalid request');
  }
  return result.data;
}

export const parseBody = <T>(req: Request, schema: ZodType<T>): T => parse(schema, req.body ?? {});
export const parseQuery = <T>(req: Request, schema: ZodType<T>): T => parse(schema, req.query);
export const parseParams = <T>(req: Request, schema: ZodType<T>): T => parse(schema, req.params);
export const parsePayload = <T>(schema: ZodType<T>, payload: unknown): T => parse(schema, payload);
