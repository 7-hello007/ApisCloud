import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  createAuthMiddleware,
  createJwt,
  createRateLimiter,
  type Logger,
  type RedisWrapper,
} from '@apiscloud/libs';

export interface GuardContext {
  req: IncomingMessage;
  res: ServerResponse;
  pathname: string;
  method: string;
}

export type RequestGuard = (ctx: GuardContext) => Promise<boolean> | boolean;

export interface AuthGuardOptions {
  enabled: boolean;
  jwtSecret: string;
  publicPaths: string[];
  rbacEnabled?: boolean;
  proxyPrefix?: string;
  logger: Logger;
}

/**
 * JWT 认证 guard。
 * 未启用时直接通过。
 * 白名单路径直接通过。
 * 其他路径需要 Authorization: Bearer <token>。
 */
export function createAuthGuard(options: AuthGuardOptions): RequestGuard {
  const jwt = createJwt({ secret: options.jwtSecret });
  // Gateway owns the public-path decision. The shared middleware's prefix
  // rule is broader and must not independently bypass this guard.
  const auth = createAuthMiddleware({ jwt });
  const proxy = options.proxyPrefix ?? '/api/proxy';
  const task = `${proxy}/dispatch-core/api/tasks`;
  const uplink = `${proxy}/ingest/api/v2`;
  const queries = `${proxy}/data-writer/api/query/`;
  const ingressWrites = new Set(
    ['telemetry', 'heartbeats', 'environment', 'command-acks'].map((name) => `${uplink}/${name}`),
  );
  const reports = new Set([
    '/api/reporting/summary',
    '/api/reporting/vehicles',
    '/api/reporting/alerts',
  ]);

  function allowed(role: string | undefined, method: string, pathname: string): boolean {
    if (role === 'admin') return true;
    if (role === 'ingest') return method === 'POST' && ingressWrites.has(pathname);
    if (role !== 'viewer' && role !== 'operator') return false;
    if (method === 'GET') {
      const query = pathname.startsWith(queries) ? pathname.slice(queries.length) : '';
      return (
        reports.has(pathname) ||
        query === 'alerts/recent' ||
        /^(vehicles|commands)\/[^/]+$/.test(query)
      );
    }
    return (
      role === 'operator' &&
      ((method === 'POST' && (pathname === task || pathname === `${uplink}/tasks`)) ||
        (method === 'DELETE' && pathname === task))
    );
  }

  return (ctx) => {
    if (!options.enabled) return true;

    // 白名单前缀匹配
    for (const prefix of options.publicPaths) {
      if (ctx.pathname === prefix || ctx.pathname.startsWith(`${prefix}/`)) {
        return true;
      }
    }

    const result = auth.guard(ctx.req);
    if (result.ok) {
      if (!options.rbacEnabled || allowed(result.user?.role, ctx.method, ctx.pathname)) return true;
      ctx.res.writeHead(403, { 'Content-Type': 'application/json' });
      ctx.res.end(JSON.stringify({ error: 'forbidden' }));
      options.logger.warn({ path: ctx.pathname, method: ctx.method }, '角色权限不足');
      return false;
    }

    ctx.res.writeHead(401, { 'Content-Type': 'application/json' });
    ctx.res.end(
      JSON.stringify({
        error: 'unauthorized',
        reason: result.error ?? 'missing or invalid token',
      }),
    );
    options.logger.warn({ path: ctx.pathname, reason: result.error }, '认证失败');
    return false;
  };
}

export interface RateLimitGuardOptions {
  enabled: boolean;
  maxRequests: number;
  windowSec: number;
  /** 白名单路径（不过限流） */
  exemptPaths: string[];
  logger: Logger;
  redis?: RedisWrapper;
  trustForwardedFor?: boolean;
}

/**
 * 每 IP 限流 guard。
 * 使用 Redis 时，共用同一 Redis 的网关实例共享每个客户端的配额。
 */
export function createRateLimitGuard(options: RateLimitGuardOptions): RequestGuard {
  const limiter = createRateLimiter({
    maxRequests: options.maxRequests,
    windowSec: options.windowSec,
  });

  return async (ctx) => {
    if (!options.enabled) return true;

    for (const prefix of options.exemptPaths) {
      if (ctx.pathname === prefix || ctx.pathname.startsWith(`${prefix}/`)) {
        return true;
      }
    }

    const ip = getClientIp(ctx.req, options.trustForwardedFor);
    const key = `apiscloud:gateway:rate:${ip}`;
    let result;
    try {
      if (options.redis) {
        const reply = (await options.redis.raw().eval(
          `
          local count = redis.call('INCR', KEYS[1])
          local ttl = redis.call('PTTL', KEYS[1])
          if ttl < 0 then
            ttl = tonumber(ARGV[1])
            redis.call('PEXPIRE', KEYS[1], ttl)
          end
          return { count, ttl }
        `,
          1,
          key,
          options.windowSec * 1000,
        )) as [number, number];
        result = {
          allowed: reply[0] <= options.maxRequests,
          remaining: Math.max(0, options.maxRequests - reply[0]),
          resetAt: Date.now() + reply[1],
        };
      } else {
        result = limiter.tryConsume(key);
      }
    } catch (err) {
      options.logger.error({ err }, '限流存储不可用');
      ctx.res.writeHead(503, { 'Content-Type': 'application/json' });
      ctx.res.end(JSON.stringify({ error: 'rate_limit_unavailable' }));
      return false;
    }

    // 写入限流头
    ctx.res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    ctx.res.setHeader('X-RateLimit-Remaining', String(result.remaining));
    ctx.res.setHeader('X-RateLimit-Reset', String(Math.floor(result.resetAt / 1000)));

    if (result.allowed) return true;

    ctx.res.writeHead(429, { 'Content-Type': 'application/json' });
    ctx.res.end(
      JSON.stringify({
        error: 'too_many_requests',
        retry_after_sec: Math.ceil((result.resetAt - Date.now()) / 1000),
      }),
    );
    options.logger.warn({ path: ctx.pathname, ip }, '限流触发');
    return false;
  };
}

function getClientIp(req: IncomingMessage, trustForwardedFor?: boolean): string {
  const xff = req.headers['x-forwarded-for'];
  if (trustForwardedFor && typeof xff === 'string' && xff.length > 0) {
    return xff.split(',')[0].trim();
  }
  return req.socket.remoteAddress ?? 'unknown';
}
