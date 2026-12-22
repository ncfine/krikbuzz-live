import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ApiErrorBody } from '../shared/types.js';

export class AppError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function sendError(reply: FastifyReply, statusCode: number, code: string, message: string): FastifyReply {
  const body: ApiErrorBody = { error: { code, message } };
  return reply.code(statusCode).send(body);
}

export function formatErrorHandler(
  err: Error & { statusCode?: number; code?: string },
  _req: FastifyRequest,
  reply: FastifyReply
): void {
  if (err instanceof AppError) {
    sendError(reply, err.statusCode, err.code, err.message);
    return;
  }
  const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
  const code = status === 400 ? 'BAD_REQUEST' : status === 404 ? 'NOT_FOUND' : 'INTERNAL_ERROR';
  const message = status >= 500 ? 'Internal server error' : err.message || 'Request failed';
  sendError(reply, status, code, message);
}
