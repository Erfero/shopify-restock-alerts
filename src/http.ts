import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Logger } from './logger.js';
import type { ProxyContext } from './shopify/verify.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      requestId: string;
      log: Logger;
      /** Set by the app proxy signature check. */
      proxy?: ProxyContext;
      /** Set by the session token check (embedded admin). */
      shop?: string;
    }
  }
}

/**
 * Gives every request an id (taken from X-Request-Id when a proxy sets one) and a child
 * logger, and writes one access-log line when the response is sent. The query string is
 * left out on purpose: on app proxy calls it contains the signature.
 */
export function requestContext(logger: Logger) {
  return (req: Request, res: Response, next: NextFunction) => {
    const incoming = req.get('X-Request-Id');
    req.requestId = incoming && /^[\w-]{8,64}$/.test(incoming) ? incoming : randomUUID();
    req.log = logger.child({ requestId: req.requestId });
    res.setHeader('X-Request-Id', req.requestId);
    const started = performance.now();
    res.on('finish', () => {
      req.log.info(
        { method: req.method, path: req.path, status: res.statusCode, ms: Math.round(performance.now() - started) },
        'request',
      );
    });
    next();
  };
}

/** Last-resort error handler: log everything, show the caller only a request id to quote. */
export function errorHandler(error: unknown, req: Request, res: Response, _next: NextFunction) {
  req.log.error({ err: error }, 'unhandled error');
  if (res.headersSent) return;
  res.status(500).json({ ok: false, error: 'internal_error', requestId: req.requestId });
}
