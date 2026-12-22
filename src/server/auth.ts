import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Role, UserPublic } from '../shared/types.js';
import { sendError } from './errors.js';

export interface AuthTokenPayload {
  sub: string;
  email: string;
  name: string;
  role: Role;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: UserPublic;
  }
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function signToken(user: UserPublic, secret: string): string {
  const payload: AuthTokenPayload = {
    sub: user.id,
    email: user.email,
    name: user.name,
    role: user.role
  };
  return jwt.sign(payload, secret, { expiresIn: '7d' });
}

export function verifyToken(token: string, secret: string): UserPublic | null {
  try {
    const decoded = jwt.verify(token, secret) as AuthTokenPayload;
    if (!decoded || !decoded.sub || !decoded.email || !decoded.role) return null;
    if (decoded.role !== 'fan' && decoded.role !== 'admin') return null;
    return {
      id: decoded.sub,
      email: decoded.email,
      name: decoded.name,
      role: decoded.role
    };
  } catch {
    return null;
  }
}

function extractBearer(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const parts = header.split(' ');
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') return null;
  return parts[1].trim() || null;
}

export function createAuthMiddleware(jwtSecret: string) {
  async function requireAuth(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const token = extractBearer(req);
    if (!token) {
      sendError(reply, 401, 'UNAUTHORIZED', 'Authentication token required');
      return;
    }
    const user = verifyToken(token, jwtSecret);
    if (!user) {
      sendError(reply, 401, 'UNAUTHORIZED', 'Invalid or expired token');
      return;
    }
    req.user = user;
  }

  async function requireAdmin(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    await requireAuth(req, reply);
    if (reply.sent) return;
    if (!req.user || req.user.role !== 'admin') {
      sendError(reply, 403, 'FORBIDDEN', 'Admin role required');
    }
  }

  function optionalAuth(req: FastifyRequest): UserPublic | null {
    const token = extractBearer(req);
    if (!token) return null;
    const user = verifyToken(token, jwtSecret);
    if (user) req.user = user;
    return user;
  }

  return { requireAuth, requireAdmin, optionalAuth };
}

export class SlidingWindowLimiter {
  private buckets = new Map<string, number[]>();

  constructor(private readonly maxRequests: number, private readonly windowMs: number) {}

  allow(key: string, now = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    const timestamps = (this.buckets.get(key) || []).filter((t) => t > cutoff);
    if (timestamps.length >= this.maxRequests) {
      this.buckets.set(key, timestamps);
      return false;
    }
    timestamps.push(now);
    this.buckets.set(key, timestamps);
    return true;
  }

  reset(key?: string): void {
    if (key) {
      this.buckets.delete(key);
    } else {
      this.buckets.clear();
    }
  }
}
