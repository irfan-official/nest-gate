import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { BlockList, isIP } from 'node:net';
import { request as httpRequest, Agent as HttpAgent } from 'node:http';
import { request as httpsRequest, Agent as HttpsAgent } from 'node:https';
import { connect as http2Connect, type ClientHttp2Session } from 'node:http2';
import type { Http2ServerRequest, Http2ServerResponse } from 'node:http2';
import { TLSSocket } from 'node:tls';
import { Readable, Transform } from 'node:stream';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import type { RedisClientType } from 'redis';
import { GATEWAY_CONFIG, REDIS_CLIENT, POSTGRES_POOL } from '../tokens.js';
import type { GatewayConfig, RouteConfig } from '../config/types.js';
import {
  loadConfig,
  validateAdminRouteConfig,
  validateRouteConfig,
} from '../config/config.loader.js';
import { isValidAdminToken } from '../config/admin-token.js';
import { serializeRoute } from '../config/route-serializer.js';
import { PostgresRouteStore } from '../store/postgres-route.store.js';
import type { Pool } from 'pg';

type BackendState = {
  url: URL;
  healthy: boolean;
  active: number;
  failures: number;
  openUntil: number;
  halfOpen: boolean;
  probingFailures: number;
};

type RouteRuntime = {
  config: RouteConfig;
  backends: BackendState[];
  next: number;
  healthTimer?: NodeJS.Timeout;
};

type BufferedRequest = Request & {
  rawBody?: Buffer;
  gatewaySecurityChecked?: boolean;
};
type CacheEntry = {
  status: number;
  headers: Record<string, string | string[]>;
  body: string;
};
type UpstreamResponse = {
  stream: Readable;
  status: number;
  headers: Record<string, string | string[] | number | undefined>;
  onTrailers?: (
    listener: (
      trailers: Record<string, string | string[] | number | undefined>,
    ) => void,
  ) => void;
};

const RATE_LIMIT_SCRIPT = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then redis.call("PEXPIRE", KEYS[1], ARGV[1]) end
return {count, redis.call("PTTL", KEYS[1])}
`;
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function mediaType(value: string | undefined): string {
  return (value ?? '').split(';', 1)[0].trim().toLowerCase();
}

function hasBody(request: Request): boolean {
  const contentLength = Number(request.headers['content-length'] ?? 0);
  return contentLength > 0 || Boolean(request.headers['transfer-encoding']);
}

function routePathMatches(pattern: string, path: string): boolean {
  if (pattern.endsWith('/*')) {
    const prefix = pattern.slice(0, -2);
    return path === prefix || path.startsWith(`${prefix}/`);
  }
  return pattern === path;
}

function methodsOverlap(left: string[], right: string[]): boolean {
  return (
    left.length === 0 ||
    right.length === 0 ||
    left.some((method) => right.includes(method))
  );
}

@Injectable()
export class GatewayService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GatewayService.name);
  private routesTable: RouteRuntime[] = [];
  private readonly httpAgent = new HttpAgent({
    keepAlive: true,
    maxSockets: 256,
  });
  private readonly httpsAgent = new HttpsAgent({
    keepAlive: true,
    maxSockets: 256,
  });
  private readonly grpcSessions = new Map<string, ClientHttp2Session>();
  private syncTimer?: NodeJS.Timeout;
  private readonly allowedIps = new BlockList();
  private readonly adminAllowedIps = new BlockList();
  private readonly deniedIps = new BlockList();

  constructor(
    @Inject(GATEWAY_CONFIG) private readonly config: GatewayConfig,
    @Inject(REDIS_CLIENT) private readonly redis: RedisClientType | null,
    @Inject(POSTGRES_POOL) private readonly postgres: Pool | null,
    private readonly routeStore: PostgresRouteStore,
  ) {
    this.addIpRanges(this.allowedIps, config.security.allowedIps);
    this.addIpRanges(this.adminAllowedIps, config.security.adminAllowedIps);
    this.addIpRanges(this.deniedIps, config.security.deniedIps);
  }

  async onModuleInit(): Promise<void> {
    let active = this.config.routes;
    const stored = await this.routeStore.load();
    if (stored.length) active = stored;
    await this.replaceRoutes(active);
    if (this.postgres) {
      this.syncTimer = setInterval(() => {
        void this.synchronizeRoutes();
      }, 5000);
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.syncTimer) clearInterval(this.syncTimer);
    for (const route of this.routesTable) {
      if (route.healthTimer) clearInterval(route.healthTimer);
    }
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
    for (const session of this.grpcSessions.values()) session.close();
    this.grpcSessions.clear();
    if (this.redis?.isOpen) await this.redis.quit();
  }

  routes(): RouteConfig[] {
    return structuredClone(this.routesTable.map((route) => route.config));
  }

  middleware(): RequestHandler {
    return (request: Request, response: Response, next: NextFunction) => {
      const path = request.path;
      const remote =
        request.socket.remoteAddress?.replace(/^::ffff:/, '') ?? '';

      const contentLength = Number(request.header('content-length') ?? 0);
      if (
        this.config.server.maxBodyBytes > 0 &&
        Number.isFinite(contentLength) &&
        contentLength > this.config.server.maxBodyBytes
      ) {
        response.status(413).send('request body too large');
        return;
      }

      if (path.startsWith('/admin/')) {
        if (!this.checkAdminIpAccess(remote, response)) return;
        next();
        return;
      }
      if (!path.startsWith('/api/')) {
        next();
        return;
      }

      void this.handleApiRequest(
        request as BufferedRequest,
        response,
        remote,
      ).catch((error: unknown) => {
        this.logger.error(
          'unhandled gateway request failure',
          error instanceof Error ? error.stack : String(error),
        );
        if (!response.headersSent)
          response.status(502).send('gateway request failed');
        else response.destroy(error instanceof Error ? error : undefined);
      });
    };
  }

  securityMiddleware(): RequestHandler {
    return (request: Request, response: Response, next: NextFunction) => {
      const path = request.path;
      const remote =
        request.socket.remoteAddress?.replace(/^::ffff:/, '') ?? '';
      const contentLength = Number(request.header('content-length') ?? 0);
      if (
        this.config.server.maxBodyBytes > 0 &&
        Number.isFinite(contentLength) &&
        contentLength > this.config.server.maxBodyBytes
      ) {
        response.status(413).send('request body too large');
        return;
      }
      if (path.startsWith('/admin/')) {
        if (this.checkAdminIpAccess(remote, response)) next();
        return;
      }
      if (!path.startsWith('/api/')) {
        next();
        return;
      }
      void (async () => {
        if (
          !(await this.authorizeApiRequest(
            request as BufferedRequest,
            response,
            remote,
          ))
        )
          return;
        (request as BufferedRequest).gatewaySecurityChecked = true;
        next();
      })().catch((error: unknown) => {
        this.logger.error(
          'request security middleware failed',
          error instanceof Error ? error.stack : String(error),
        );
        if (!response.headersSent)
          response.status(503).send('request security checks unavailable');
        else response.destroy(error instanceof Error ? error : undefined);
      });
    };
  }

  handleHttp2Request(
    nativeRequest: Http2ServerRequest,
    nativeResponse: Http2ServerResponse,
  ): void {
    const requestPath = new URL(
      nativeRequest.url ?? '/',
      'http://gateway.local',
    ).pathname;
    const request = new Proxy(nativeRequest, {
      get(target, property) {
        if (property === 'path') return requestPath;
        if (property === 'originalUrl') return target.url ?? '/';
        if (property === 'header') {
          return (name: string) => {
            const value = target.headers[name.toLowerCase()];
            return Array.isArray(value) ? value.join(', ') : value;
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as unknown as BufferedRequest;

    const response = nativeResponse as unknown as Response;
    if (this.config.server.tls?.hsts) {
      nativeResponse.setHeader('strict-transport-security', 'max-age=31536000');
    }
    Object.assign(nativeResponse, {
      set: (
        field: string | Record<string, string | string[]>,
        value?: string | string[],
      ) => {
        if (typeof field === 'string') {
          if (value !== undefined) nativeResponse.setHeader(field, value);
        } else {
          for (const [name, headerValue] of Object.entries(field)) {
            nativeResponse.setHeader(name, headerValue);
          }
        }
        return nativeResponse;
      },
      status: (status: number) => {
        nativeResponse.statusCode = status;
        return nativeResponse;
      },
      send: (body?: Buffer | string) => {
        if (body === undefined) nativeResponse.end();
        else nativeResponse.end(body);
        return nativeResponse;
      },
    });

    if (request.path === '/healthz') {
      void Promise.all([this.redis?.ping(), this.routeStore.ping()])
        .then(() => nativeResponse.writeHead(200).end())
        .catch((error: unknown) => {
          this.logger.error(`health check failed: ${String(error)}`);
          nativeResponse.writeHead(503).end('dependency unavailable');
        });
      return;
    }

    if (request.path.startsWith('/admin/')) {
      const remote =
        request.socket.remoteAddress?.replace(/^::ffff:/, '') ?? '';
      if (!this.checkAdminIpAccess(remote, response)) return;
      void this.handleHttp2AdminRequest(request, nativeResponse).catch(
        (error: unknown) => {
          this.logger.error(`HTTP/2 admin request failed: ${String(error)}`);
          if (!nativeResponse.headersSent)
            nativeResponse.writeHead(500).end('admin request failed');
          else
            nativeResponse.destroy(error instanceof Error ? error : undefined);
        },
      );
      return;
    }

    if (!request.path.startsWith('/api/')) {
      nativeResponse.writeHead(404).end('Not Found');
      return;
    }

    const remote = request.socket.remoteAddress?.replace(/^::ffff:/, '') ?? '';
    void (async () => {
      if (!(await this.authorizeApiRequest(request, response, remote))) return;
      request.gatewaySecurityChecked = true;
      const method = request.method.toUpperCase();
      const selected = this.findRoute(request.path, method);
      const shouldValidateJson =
        this.config.security.requireJson ||
        this.config.security.allowedContentTypes.length > 0 ||
        Boolean(selected?.config.requireJson);
      const content = mediaType(request.header('content-type'));
      if (
        shouldValidateJson &&
        content === 'application/json' &&
        ['POST', 'PUT', 'PATCH'].includes(method)
      ) {
        request.rawBody = await this.readRequestBody(request);
      }
      await this.handleApiRequest(request, response, remote);
    })().catch((error: unknown) => {
      if (
        error instanceof Error &&
        error.message === 'request body too large'
      ) {
        nativeResponse.writeHead(413).end('request body too large');
        return;
      }
      this.logger.error(
        'unhandled h2c gateway request failure',
        error instanceof Error ? error.stack : String(error),
      );
      if (!nativeResponse.headersSent)
        nativeResponse.writeHead(502).end('gateway request failed');
      else nativeResponse.destroy(error instanceof Error ? error : undefined);
    });
  }

  private async handleHttp2AdminRequest(
    request: BufferedRequest,
    response: Http2ServerResponse,
  ): Promise<void> {
    const method = request.method.toUpperCase();
    const routesPath = request.path === '/admin/routes';
    const deleteRoute = /^\/admin\/routes\/([^/]+)$/.exec(request.path);
    const reload = request.path === '/admin/reload' && method === 'POST';
    if (!(
      (routesPath && ['GET', 'POST'].includes(method)) ||
      (deleteRoute && method === 'DELETE') ||
      reload
    )) {
      response.writeHead(404).end('Not Found');
      return;
    }

    if (
      !isValidAdminToken(
        request.header('x-admin-token'),
        this.config.adminToken,
      )
    ) {
      response.writeHead(401).end('valid X-Admin-Token required');
      return;
    }

    if (method === 'GET') {
      this.sendHttp2Json(response, 200, this.routes().map(serializeRoute));
      return;
    }

    if (routesPath) {
      try {
        const body = await this.readRequestBody(request);
        const route = validateAdminRouteConfig(JSON.parse(body.toString()));
        await this.upsertRoute(route);
        this.sendHttp2Json(response, 201, serializeRoute(route));
      } catch (error) {
        response
          .writeHead(
            error instanceof Error && error.message === 'request body too large'
              ? 413
              : 400,
          )
          .end(error instanceof Error ? error.message : 'invalid route');
      }
      return;
    }

    if (deleteRoute) {
      try {
        await this.deleteRoute(decodeURIComponent(deleteRoute[1]));
        response.writeHead(204).end();
      } catch (error) {
        const notFound =
          error instanceof Error && error.message === 'route not found';
        response
          .writeHead(notFound ? 404 : 500)
          .end(notFound ? 'Not Found' : 'route update failed');
      }
      return;
    }

    try {
      const loaded = await loadConfig(
        process.env.NESTGATE_CONFIG ?? 'configs/gateway.yaml',
      );
      await this.replaceRoutes(loaded.routes);
      this.sendHttp2Json(response, 201, { status: 'reloaded' });
    } catch (error) {
      response
        .writeHead(400)
        .end(
          error instanceof Error
            ? error.message
            : 'configuration reload failed',
        );
    }
  }

  private sendHttp2Json(
    response: Http2ServerResponse,
    status: number,
    body: unknown,
  ): void {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  }

  async replaceRoutes(routes: RouteConfig[]): Promise<void> {
    const validated = routes.map((route) =>
      validateRouteConfig(serializeRoute(route)),
    );
    this.assertUniqueRoutes(validated);
    await this.routeStore.replace(validated);
    this.applyRoutes(validated);
  }

  private applyRoutes(validated: RouteConfig[]): void {
    const replacement: RouteRuntime[] = validated.map((config) => ({
      config,
      backends: config.backends.map(({ url }) => ({
        url: new URL(url),
        healthy: true,
        active: 0,
        failures: 0,
        openUntil: 0,
        halfOpen: false,
        probingFailures: 0,
      })),
      next: 0,
    }));
    for (const runtime of replacement) {
      if (runtime.config.healthCheck.interval > 0) {
        runtime.healthTimer = setInterval(() => {
          void this.checkBackends(runtime);
        }, runtime.config.healthCheck.interval);
      }
    }
    const previous = this.routesTable;
    this.routesTable = replacement;
    for (const runtime of previous) {
      if (runtime.healthTimer) clearInterval(runtime.healthTimer);
    }
  }

  async upsertRoute(route: RouteConfig): Promise<void> {
    const routes = this.routes();
    const existing = routes.findIndex((entry) => entry.id === route.id);
    if (existing < 0) routes.push(route);
    else routes[existing] = route;
    await this.replaceRoutes(routes);
  }

  async deleteRoute(id: string): Promise<void> {
    const routes = this.routes();
    const filtered = routes.filter((route) => route.id !== id);
    if (filtered.length === routes.length) throw new Error('route not found');
    await this.replaceRoutes(filtered);
  }

  private async handleApiRequest(
    request: BufferedRequest,
    response: Response,
    remote: string,
  ): Promise<void> {
    if (
      !request.gatewaySecurityChecked &&
      !(await this.authorizeApiRequest(request, response, remote))
    )
      return;
    if (
      request.gatewaySecurityChecked &&
      !(await this.validateContentType(request, response))
    )
      return;

    const versionMatch = /^\/api\/(v[0-9]+)(\/.*)?$/.exec(request.path);
    if (!versionMatch) {
      response.status(404).send('Not Found');
      return;
    }
    const forwardPath = versionMatch[2] || '/';
    const method = request.method.toUpperCase();
    const selected = this.findRoute(request.path, method);
    if (!selected) {
      response.status(404).send('Not Found');
      return;
    }

    for (const name of selected.config.requiredHeaders) {
      if (!request.header(name)?.trim()) {
        response.status(400).send(`required header missing: ${name}`);
        return;
      }
    }
    const body = request.rawBody ?? this.getParsedBody(request);
    const requestHasBody =
      body !== undefined ? body.length > 0 : hasBody(request);
    const isJson =
      mediaType(request.header('content-type')) === 'application/json';
    const isGrpc = mediaType(request.header('content-type')).startsWith(
      'application/grpc',
    );
    if (
      !isGrpc &&
      (this.config.security.requireJson ||
        this.config.security.allowedContentTypes.length > 0) &&
      requestHasBody &&
      ['POST', 'PUT', 'PATCH'].includes(method)
    ) {
      if (
        (this.config.security.requireJson || selected.config.requireJson) &&
        !isJson
      ) {
        response.status(415).send('Content-Type must be application/json');
        return;
      }
      if (
        this.config.security.allowedContentTypes.length > 0 &&
        !this.config.security.allowedContentTypes.some(
          (type) =>
            type.toLowerCase() === mediaType(request.header('content-type')),
        )
      ) {
        response.status(415).send('unsupported Content-Type');
        return;
      }
    } else if (
      selected.config.requireJson &&
      requestHasBody &&
      ['POST', 'PUT', 'PATCH'].includes(method)
    ) {
      if (!isJson) {
        response.status(415).send('Content-Type must be application/json');
        return;
      }
      if (body && body.length > 0) {
        try {
          JSON.parse(body.toString('utf8'));
        } catch {
          response.status(400).send('request body contains invalid JSON');
          return;
        }
      }
    }

    const cacheTtl =
      selected.config.cacheTtl ||
      (this.config.cache.enabled ? this.config.cache.ttl : 0);
    const canCache =
      cacheTtl > 0 &&
      Boolean(this.redis) &&
      method === 'GET' &&
      selected.config.protocol !== 'grpc' &&
      !mediaType(request.header('content-type')).startsWith(
        'application/grpc',
      ) &&
      !request.header('accept')?.toLowerCase().includes('text/event-stream');
    const key = canCache ? this.cacheKey(request, forwardPath) : '';
    if (canCache && this.redis) {
      try {
        const data = await this.redis.get(key);
        if (data) {
          const cached = JSON.parse(data) as CacheEntry;
          response.set(cached.headers);
          response.set('X-GoGate-Cache', 'HIT');
          response
            .status(cached.status)
            .send(Buffer.from(cached.body, 'base64'));
          return;
        }
      } catch (error) {
        this.logger.warn(`Redis cache read failed: ${String(error)}`);
      }
    }
    await this.forwardRequest(
      request,
      response,
      selected,
      forwardPath,
      body,
      canCache,
      key,
      cacheTtl,
    );
  }

  private async forwardRequest(
    request: BufferedRequest,
    response: Response,
    runtime: RouteRuntime,
    forwardPath: string,
    body: Buffer | undefined,
    cacheEnabled: boolean,
    cacheKey: string,
    cacheTtl: number,
  ): Promise<void> {
    const retryable =
      body === undefined &&
      !hasBody(request) &&
      ['GET', 'HEAD', 'OPTIONS', 'TRACE'].includes(
        request.method.toUpperCase(),
      ) &&
      runtime.config.protocol !== 'grpc';
    const attempts = retryable ? runtime.config.retry.maxAttempts : 1;
    let lastError: unknown;

    for (let attempt = 0; attempt < attempts; attempt++) {
      const backend = this.acquireBackend(runtime);
      if (!backend) {
        response.status(503).send('no healthy upstream backend');
        return;
      }
      try {
        const upstreamResponse =
          runtime.config.protocol === 'grpc'
            ? await this.sendHttp2(
                request,
                backend,
                runtime.config,
                forwardPath,
                body,
              )
            : await this.sendHttp(
                request,
                backend,
                runtime.config,
                forwardPath,
                body,
              );
        const status = upstreamResponse.status;
        const failed = status >= 500;
        this.releaseBackend(runtime.config, backend, failed);
        if (failed && retryable && attempt + 1 < attempts) {
          upstreamResponse.stream.resume();
          await new Promise<void>((resolve) => {
            upstreamResponse.stream.once('end', resolve);
            upstreamResponse.stream.once('error', resolve);
          });
          if (runtime.config.retry.backoff > 0) {
            await new Promise((resolve) =>
              setTimeout(resolve, runtime.config.retry.backoff),
            );
          }
          continue;
        }
        await this.sendResponse(
          upstreamResponse,
          response,
          runtime.config,
          cacheEnabled,
          cacheKey,
          cacheTtl,
        );
        return;
      } catch (error) {
        lastError = error;
        this.releaseBackend(runtime.config, backend, true);
        if (
          error instanceof Error &&
          error.message === 'request body too large'
        ) {
          response.status(413).send('request body too large');
          return;
        }
        if (!retryable || attempt + 1 >= attempts) break;
        if (runtime.config.retry.backoff > 0) {
          await new Promise((resolve) =>
            setTimeout(resolve, runtime.config.retry.backoff),
          );
        }
      }
    }
    if (
      lastError instanceof Error &&
      (lastError.name === 'TimeoutError' ||
        lastError.message === 'upstream timeout')
    ) {
      response.status(504).send('upstream request timed out');
    } else {
      this.logger.warn(
        `upstream request failed for ${request.path}: ${String(lastError)}`,
      );
      response.status(502).send('upstream request failed');
    }
  }

  private sendHttp(
    request: BufferedRequest,
    backend: BackendState,
    route: RouteConfig,
    forwardPath: string,
    body?: Buffer,
  ): Promise<UpstreamResponse> {
    const target = new URL(backend.url);
    target.pathname =
      `${target.pathname.replace(/\/$/, '')}${forwardPath}` || '/';
    target.search = new URL(request.originalUrl, 'http://gateway.local').search;
    const headers = this.forwardHeaders(
      request,
      route.requestHeaders,
      target.host,
    );
    if (body !== undefined) headers['content-length'] = String(body.length);
    const clientRequest = (
      target.protocol === 'https:' ? httpsRequest : httpRequest
    )(target, {
      method: request.method,
      headers,
      agent: target.protocol === 'https:' ? this.httpsAgent : this.httpAgent,
    });
    const timeout = route.timeout;
    if (timeout > 0) {
      clientRequest.setTimeout(timeout, () => {
        const error = new Error('upstream timeout');
        error.name = 'TimeoutError';
        clientRequest.destroy(error);
      });
    }
    const abort = () => clientRequest.destroy(new Error('client disconnected'));
    request.once('aborted', abort);
    clientRequest.once('close', () => request.removeListener('aborted', abort));
    return new Promise((resolve, reject) => {
      clientRequest.once('response', (incoming) =>
        resolve({
          stream: incoming,
          status: incoming.statusCode ?? 502,
          headers: incoming.headers,
        }),
      );
      clientRequest.once('error', reject);
      if (body !== undefined) clientRequest.end(body);
      else if (request.body !== undefined) clientRequest.end();
      else {
        const limiter = this.bodyLimiter();
        limiter.once('error', (error) => clientRequest.destroy(error));
        request.pipe(limiter).pipe(clientRequest);
      }
    });
  }

  private sendHttp2(
    request: BufferedRequest,
    backend: BackendState,
    route: RouteConfig,
    forwardPath: string,
    body?: Buffer,
  ): Promise<UpstreamResponse> {
    const target = new URL(backend.url);
    const session = this.getGrpcSession(target);
    const path = `${target.pathname.replace(/\/$/, '')}${forwardPath}${new URL(request.originalUrl, 'http://gateway.local').search}`;
    const headers = this.forwardHeaders(
      request,
      route.requestHeaders,
      target.host,
    );
    const stream = session.request({
      ':method': request.method,
      ':path': path || '/',
      ':authority': target.host,
      ':scheme': target.protocol === 'https:' ? 'https' : 'http',
      ...headers,
    });
    const timeout = route.timeout;
    if (timeout > 0) {
      stream.setTimeout(timeout, () => {
        const error = new Error('upstream timeout');
        error.name = 'TimeoutError';
        stream.close();
        stream.emit('error', error);
      });
    }
    const abort = () => stream.close();
    request.once('aborted', abort);
    stream.once('close', () => request.removeListener('aborted', abort));
    return new Promise((resolve, reject) => {
      stream.once('response', (headers) =>
        resolve({
          stream,
          status: Number(headers[':status'] ?? 502),
          headers,
          onTrailers: (listener) => {
            stream.once('trailers', listener);
          },
        }),
      );
      stream.once('error', reject);
      if (body !== undefined) stream.end(body);
      else if (request.body !== undefined) stream.end();
      else {
        const limiter = this.bodyLimiter();
        limiter.once('error', (error) => {
          stream.close();
          stream.emit('error', error);
        });
        request.pipe(limiter).pipe(stream);
      }
    });
  }

  private async sendResponse(
    upstream: UpstreamResponse,
    response: Response,
    route: RouteConfig,
    cacheEnabled: boolean,
    key: string,
    ttl: number,
  ): Promise<void> {
    const status = upstream.status;
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(upstream.headers)) {
      if (
        !value ||
        typeof value === 'number' ||
        name.startsWith(':') ||
        HOP_BY_HOP_HEADERS.has(name.toLowerCase())
      ) {
        continue;
      }
      headers[name] = value;
    }
    for (const [name, value] of Object.entries(route.responseHeaders))
      headers[name] = value;
    if (route.protocol === 'grpc') {
      headers.trailer = 'grpc-status, grpc-message, grpc-status-details-bin';
    }

    if (!cacheEnabled || !this.redis) {
      response.set(headers);
      response.status(status);
      upstream.onTrailers?.((trailers) => {
        const forwarded: Record<string, string | string[] | number> = {};
        for (const [name, value] of Object.entries(trailers)) {
          if (value !== undefined && !name.startsWith(':'))
            forwarded[name] = value;
        }
        response.addTrailers(forwarded);
      });
      upstream.stream.pipe(response);
      return new Promise((resolve) => {
        upstream.stream.once('end', () => resolve());
        upstream.stream.once('error', (error) => {
          this.logger.warn(`upstream response stream failed: ${String(error)}`);
          if (!response.headersSent) response.status(502).end();
          else response.destroy(error);
          resolve();
        });
      });
    }

    const chunks: Buffer[] = [];
    let bytes = 0;
    let passthrough = false;
    const maxBytes =
      this.config.cache.maxBytes > 0 ? this.config.cache.maxBytes : 1 << 20;
    const cacheableStatus = status >= 200 && status < 300;
    const canStore =
      cacheableStatus &&
      !headers['set-cookie'] &&
      !String(headers['cache-control'] ?? '')
        .toLowerCase()
        .includes('no-store');
    return new Promise((resolve) => {
      upstream.stream.on('data', (value: Buffer | string) => {
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        bytes += chunk.length;
        if (!passthrough && bytes <= maxBytes) {
          chunks.push(chunk);
          return;
        }
        if (!passthrough) {
          passthrough = true;
          response.set(headers);
          response.set('X-GoGate-Cache', 'BYPASS');
          response.status(status);
          for (const buffered of chunks) response.write(buffered);
          chunks.length = 0;
        }
        response.write(chunk);
      });
      upstream.stream.once('end', () => {
        if (!passthrough) {
          const body = Buffer.concat(chunks);
          response.set(headers);
          response.set('X-GoGate-Cache', 'MISS');
          response.status(status).end(body);
          if (canStore) {
            const entry: CacheEntry = {
              status,
              headers,
              body: body.toString('base64'),
            };
            void this.redis
              ?.set(key, JSON.stringify(entry), { PX: ttl })
              .catch((error: unknown) =>
                this.logger.warn(`Redis cache write failed: ${String(error)}`),
              );
          }
        } else {
          response.end();
        }
        resolve();
      });
      upstream.stream.once('error', (error) => {
        this.logger.warn(`upstream response stream failed: ${String(error)}`);
        if (!response.headersSent) response.status(502).end();
        else response.destroy(error);
        resolve();
      });
    });
  }

  private async validateContentType(
    request: BufferedRequest,
    response: Response,
  ): Promise<boolean> {
    const method = request.method.toUpperCase();
    const isApiRequest = request.path.startsWith('/api/');
    const content = mediaType(request.header('content-type'));
    const grpc = content.startsWith('application/grpc');
    if (
      !isApiRequest ||
      !['POST', 'PUT', 'PATCH'].includes(method) ||
      (!hasBody(request) && !request.rawBody?.length) ||
      grpc
    ) {
      return true;
    }
    if (this.config.security.requireJson && content !== 'application/json') {
      response.status(415).send('Content-Type must be application/json');
      return false;
    }
    if (
      this.config.security.allowedContentTypes.length &&
      !this.config.security.allowedContentTypes.some(
        (type) => type.toLowerCase() === content,
      )
    ) {
      response.status(415).send('unsupported Content-Type');
      return false;
    }
    if (content === 'application/json' && request.rawBody) {
      try {
        JSON.parse(request.rawBody.toString('utf8'));
      } catch {
        response.status(400).send('request body contains invalid JSON');
        return false;
      }
    }
    return true;
  }

  private async authorizeApiRequest(
    request: BufferedRequest,
    response: Response,
    remote: string,
  ): Promise<boolean> {
    if (!this.checkIpAccess(remote, response)) return false;
    if (
      this.config.rateLimit.enabled &&
      !(await this.checkRateLimit(remote, response))
    )
      return false;
    if (
      (this.config.security.apiKeys.length > 0 ||
        this.config.security.jwtSecret.length > 0) &&
      !this.authenticate(request)
    ) {
      response.status(401).send('valid API key or bearer token required');
      return false;
    }
    return this.validateContentType(request, response);
  }

  private findRoute(path: string, method: string): RouteRuntime | undefined {
    const versionMatch = /^\/api\/(v[0-9]+)(\/.*)?$/.exec(path);
    if (!versionMatch) return undefined;
    const forwardPath = versionMatch[2] || '/';
    return this.routesTable
      .filter(
        ({ config }) =>
          config.version === versionMatch[1] &&
          (config.methods.length === 0 || config.methods.includes(method)) &&
          routePathMatches(config.path, forwardPath),
      )
      .sort(
        (left, right) => right.config.path.length - left.config.path.length,
      )[0];
  }

  private async readRequestBody(request: Request): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += data.length;
      if (
        this.config.server.maxBodyBytes > 0 &&
        size > this.config.server.maxBodyBytes
      ) {
        throw new Error('request body too large');
      }
      chunks.push(data);
    }
    return Buffer.concat(chunks);
  }

  private async checkRateLimit(
    remote: string,
    response: Response,
  ): Promise<boolean> {
    if (!this.redis) {
      response.status(503).send('rate limiter unavailable');
      return false;
    }
    try {
      const result = (await this.redis.eval(RATE_LIMIT_SCRIPT, {
        keys: [`gogate:rate:${remote}`],
        arguments: [String(this.config.rateLimit.window)],
      })) as [number | bigint, number | bigint];
      const count = Number(result[0]);
      if (!Number.isFinite(count))
        throw new Error('Redis returned an invalid rate-limit count');
      if (count > this.config.rateLimit.requests) {
        const ttl = Number(result[1]);
        response.set('Retry-After', String(Math.max(1, Math.ceil(ttl / 1000))));
        response.status(429).send('rate limit exceeded');
        return false;
      }
      return true;
    } catch (error) {
      this.logger.error(`rate limiter unavailable: ${String(error)}`);
      response.status(503).send('rate limiter unavailable');
      return false;
    }
  }

  private authenticate(request: Request): boolean {
    const apiKey = request.header('x-api-key') ?? '';
    let apiKeyValid = false;
    for (const configured of this.config.security.apiKeys) {
      const providedBytes = Buffer.from(apiKey);
      const configuredBytes = Buffer.from(configured);
      if (
        providedBytes.length === configuredBytes.length &&
        timingSafeEqual(providedBytes, configuredBytes)
      ) {
        apiKeyValid = true;
      }
    }
    if (apiKeyValid) return true;

    const authorization =
      request.header('authorization')?.trim().split(/\s+/) ?? [];
    if (
      this.config.security.jwtSecret &&
      authorization.length === 2 &&
      authorization[0].toLowerCase() === 'bearer'
    ) {
      try {
        const claims = jwt.verify(
          authorization[1],
          this.config.security.jwtSecret,
          {
            algorithms: ['HS256'],
          },
        );
        return typeof claims !== 'string' && typeof claims.exp === 'number';
      } catch {
        return false;
      }
    }
    return false;
  }

  private checkIpAccess(remote: string, response: Response): boolean {
    if (!remote || isIP(remote) === 0) {
      response.status(403).send('client IP could not be determined');
      return false;
    }
    const family = isIP(remote) === 4 ? 'ipv4' : 'ipv6';
    if (this.deniedIps.check(remote, family)) {
      response.status(403).send('client IP is denied');
      return false;
    }
    if (
      this.config.security.allowedIps.length > 0 &&
      !this.allowedIps.check(remote, family)
    ) {
      response.status(403).send('client IP is not allowed');
      return false;
    }
    return true;
  }

  private checkAdminIpAccess(remote: string, response: Response): boolean {
    if (!this.checkIpAccess(remote, response)) return false;
    if (
      this.config.security.adminAllowedIps.length > 0 &&
      !this.adminAllowedIps.check(remote, isIP(remote) === 4 ? 'ipv4' : 'ipv6')
    ) {
      response.status(403).send('client IP is not allowed to access admin API');
      return false;
    }
    return true;
  }

  private addIpRanges(block: BlockList, values: string[]): void {
    for (const value of values) {
      const [address, bits] = value.split('/');
      const family = isIP(address);
      if (!family) throw new Error(`invalid IP range ${JSON.stringify(value)}`);
      try {
        if (bits === undefined)
          block.addAddress(address, family === 4 ? 'ipv4' : 'ipv6');
        else
          block.addSubnet(
            address,
            Number(bits),
            family === 4 ? 'ipv4' : 'ipv6',
          );
      } catch (error) {
        throw new Error(`invalid IP range ${JSON.stringify(value)}`, {
          cause: error,
        });
      }
    }
  }

  private getParsedBody(request: BufferedRequest): Buffer | undefined {
    if (request.body === undefined) return undefined;
    return request.rawBody ?? Buffer.from(JSON.stringify(request.body));
  }

  private forwardHeaders(
    request: Request,
    overrides: Record<string, string>,
    host: string,
  ): Record<string, string | string[]> {
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (
        !value ||
        name.startsWith(':') ||
        HOP_BY_HOP_HEADERS.has(name.toLowerCase()) ||
        name.toLowerCase() === 'host'
      ) {
        continue;
      }
      headers[name] = value;
    }
    headers.host = host;
    for (const [name, value] of Object.entries(overrides))
      headers[name.toLowerCase()] = value;
    headers['x-forwarded-proto'] =
      request.socket instanceof TLSSocket ? 'https' : 'http';
    return headers;
  }

  private bodyLimiter(): Transform {
    let size = 0;
    const limit = this.config.server.maxBodyBytes;
    return new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (limit > 0 && size > limit)
          callback(new Error('request body too large'));
        else callback(null, chunk);
      },
    });
  }

  private cacheKey(request: Request, forwardPath: string): string {
    const identity = `${request.header('authorization') ?? ''}\0${request.header('x-api-key') ?? ''}`;
    const digest = createHash('sha256').update(identity).digest('hex');
    return `gogate:cache:${digest}:${forwardPath}${new URL(request.originalUrl, 'http://gateway.local').search}`;
  }

  private acquireBackend(runtime: RouteRuntime): BackendState | undefined {
    const now = Date.now();
    const available = runtime.backends.filter(
      (backend) =>
        backend.healthy &&
        now >= backend.openUntil &&
        (backend.openUntil === 0 || !backend.halfOpen),
    );
    let selected: BackendState | undefined;
    if (runtime.config.strategy === 'least_connections') {
      selected = available.sort((left, right) => left.active - right.active)[0];
    } else if (available.length) {
      for (let offset = 0; offset < runtime.backends.length; offset++) {
        const candidate =
          runtime.backends[(runtime.next + offset) % runtime.backends.length];
        if (available.includes(candidate)) {
          selected = candidate;
          runtime.next =
            (runtime.backends.indexOf(candidate) + 1) % runtime.backends.length;
          break;
        }
      }
    }
    if (selected) {
      selected.active++;
      if (selected.openUntil > 0) selected.halfOpen = true;
    }
    return selected;
  }

  private releaseBackend(
    route: RouteConfig,
    backend: BackendState,
    failed: boolean,
  ): void {
    backend.active = Math.max(0, backend.active - 1);
    backend.halfOpen = false;
    if (!failed) {
      backend.failures = 0;
      backend.openUntil = 0;
      return;
    }
    backend.failures++;
    if (
      route.circuitBreaker.failureThreshold > 0 &&
      backend.failures >= route.circuitBreaker.failureThreshold
    ) {
      backend.openUntil =
        Date.now() + (route.circuitBreaker.openDuration || 15_000);
    }
  }

  private async checkBackends(runtime: RouteRuntime): Promise<void> {
    for (const backend of runtime.backends) {
      const target = new URL(backend.url);
      target.pathname = `${target.pathname.replace(/\/$/, '')}${runtime.config.healthCheck.path}`;
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        runtime.config.healthCheck.timeout || 3000,
      );
      let failed = false;
      try {
        const result = await fetch(target, { signal: controller.signal });
        failed = result.status >= 400;
        await result.body?.cancel();
      } catch {
        failed = true;
      } finally {
        clearTimeout(timeout);
      }
      if (!failed) {
        backend.healthy = true;
        backend.probingFailures = 0;
        backend.failures = 0;
        backend.openUntil = 0;
        backend.halfOpen = false;
      } else {
        backend.probingFailures++;
        if (
          backend.probingFailures >=
          runtime.config.healthCheck.unhealthyThreshold
        ) {
          backend.healthy = false;
        }
      }
    }
  }

  private getGrpcSession(target: URL): ClientHttp2Session {
    const key = target.origin;
    const existing = this.grpcSessions.get(key);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const session = http2Connect(key);
    session.on('error', (error) =>
      this.logger.warn(`gRPC upstream session error: ${String(error)}`),
    );
    session.on('close', () => {
      if (this.grpcSessions.get(key) === session) this.grpcSessions.delete(key);
    });
    this.grpcSessions.set(key, session);
    return session;
  }

  private assertUniqueRoutes(routes: RouteConfig[]): void {
    for (let i = 0; i < routes.length; i++) {
      for (let j = 0; j < i; j++) {
        const current = routes[i];
        const previous = routes[j];
        if (
          current.id === previous.id ||
          (current.version === previous.version &&
            current.path === previous.path &&
            methodsOverlap(current.methods, previous.methods))
        ) {
          throw new Error(`duplicate route ${current.id}`);
        }
      }
    }
  }

  private async synchronizeRoutes(): Promise<void> {
    try {
      const stored = await this.routeStore.load();
      if (
        JSON.stringify(
          this.routes().sort((a, b) => a.id.localeCompare(b.id)),
        ) === JSON.stringify(stored.sort((a, b) => a.id.localeCompare(b.id)))
      ) {
        return;
      }
      const validated = stored.map((route) =>
        validateRouteConfig(serializeRoute(route)),
      );
      this.assertUniqueRoutes(validated);
      this.applyRoutes(validated);
    } catch (error) {
      this.logger.error(
        `refresh routes from PostgreSQL failed: ${String(error)}`,
      );
    }
  }
}
