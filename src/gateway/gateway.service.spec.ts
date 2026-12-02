import { Test } from '@nestjs/testing';
import express from 'express';
import { createServer, type Server } from 'node:http';
import { createServer as createH2Server } from 'node:http2';
import { connect as http2Connect } from 'node:http2';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GatewayService } from './gateway.service.js';
import { GATEWAY_CONFIG, POSTGRES_POOL, REDIS_CLIENT } from '../tokens.js';
import { PostgresRouteStore } from '../store/postgres-route.store.js';
import type { GatewayConfig, RouteConfig } from '../config/types.js';
import type { AddressInfo } from 'node:net';
import { createProtocolMultiplexer } from '../server/protocol-multiplexer.js';

const config: GatewayConfig = {
  server: {
    listen: ':8080',
    readHeaderTimeout: 5000,
    shutdownTimeout: 10_000,
    maxBodyBytes: 1024 * 1024,
  },
  redis: { address: '', password: '', db: 0 },
  postgres: { dsn: '' },
  adminToken: 'admin-test',
  security: {
    apiKeys: ['test-key'],
    jwtSecret: '',
    allowedIps: [],
    adminAllowedIps: [],
    deniedIps: [],
    requireTlsUpstreams: false,
    requireStrongSecrets: false,
    corsAllowedOrigins: [],
    requireJson: false,
    allowedContentTypes: [],
  },
  rateLimit: { enabled: false, requests: 0, window: 60_000 },
  cache: { enabled: false, ttl: 30_000, maxBytes: 1024 },
  observability: {
    metricsPath: '/metrics',
    otlpEndpoint: '',
    serviceName: 'nestgate-test',
  },
  routes: [],
};

const route = (
  target: string,
  extra: Partial<RouteConfig> = {},
): RouteConfig => ({
  id: 'v1-test',
  version: 'v1',
  path: '/items/*',
  methods: [],
  backends: [{ url: target }],
  strategy: 'round_robin',
  protocol: 'http',
  requestHeaders: { 'X-Gateway': 'nestgate' },
  responseHeaders: { 'X-API-Version': 'v1' },
  timeout: 1000,
  retry: { maxAttempts: 1, backoff: 0 },
  healthCheck: {
    path: '/healthz',
    interval: 0,
    timeout: 3000,
    unhealthyThreshold: 3,
  },
  circuitBreaker: { failureThreshold: 0, openDuration: 15_000 },
  cacheTtl: 0,
  requireJson: false,
  requiredHeaders: [],
  ...extra,
});

async function createGateway(routes: RouteConfig[]) {
  const store = {
    load: vi.fn(async () => []),
    replace: vi.fn(async () => undefined),
    ping: vi.fn(async () => undefined),
    onModuleDestroy: vi.fn(async () => undefined),
  };
  const module = await Test.createTestingModule({
    providers: [
      GatewayService,
      { provide: GATEWAY_CONFIG, useValue: config },
      { provide: REDIS_CLIENT, useValue: null },
      { provide: POSTGRES_POOL, useValue: null },
      { provide: PostgresRouteStore, useValue: store },
    ],
  }).compile();
  const gateway = module.get(GatewayService);
  await gateway.replaceRoutes(routes);
  const app = express();
  app.use(gateway.securityMiddleware());
  app.use(
    express.json({
      strict: false,
      verify: (incoming, _response, body) => {
        (incoming as typeof incoming & { rawBody?: Buffer }).rawBody =
          Buffer.from(body);
      },
    }),
  );
  app.use(gateway.middleware());
  return { app, gateway, module };
}

describe('GatewayService', () => {
  let upstream: Server;
  let upstreamUrl: string;

  beforeAll(async () => {
    upstream = createServer((incoming, response) => {
      response.setHeader('content-type', 'application/json');
      response.setHeader('x-upstream', incoming.headers['x-gateway'] ?? '');
      response.end(
        JSON.stringify({ method: incoming.method, path: incoming.url }),
      );
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, '127.0.0.1', resolve),
    );
    upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      upstream.close((error) => (error ? reject(error) : resolve())),
    );
  });

  it('authenticates API keys and forwards a version-stripped request with header overrides', async () => {
    const { app, module } = await createGateway([route(upstreamUrl)]);
    try {
      const unauthorized = await request(app).get('/api/v1/items/42');
      expect(unauthorized.status).toBe(401);
      const unauthorizedInvalidJson = await request(app)
        .post('/api/v1/items/42')
        .set('Content-Type', 'application/json')
        .send('{');
      expect(unauthorizedInvalidJson.status).toBe(401);
      const invalidJson = await request(app)
        .post('/api/v1/items/42')
        .set('X-API-Key', 'test-key')
        .set('Content-Type', 'application/json')
        .send('{');
      expect(invalidJson.status).toBe(400);

      const forwarded = await request(app)
        .get('/api/v1/items/42?active=true')
        .set('X-API-Key', 'test-key');
      expect(forwarded.status).toBe(200);
      expect(forwarded.body).toEqual({
        method: 'GET',
        path: '/items/42?active=true',
      });
      expect(forwarded.headers['x-upstream']).toBe('nestgate');
      expect(forwarded.headers['x-api-version']).toBe('v1');
    } finally {
      await module.close();
    }
  });

  it('proxies gRPC routes to an h2c upstream', async () => {
    const backend = createH2Server();
    backend.on('stream', (stream, headers) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        stream.respond(
          { ':status': 200, 'content-type': 'application/grpc' },
          { waitForTrailers: true },
        );
        stream.once('wantTrailers', () =>
          stream.sendTrailers({ 'grpc-status': '0' }),
        );
        stream.end(Buffer.concat(chunks));
      });
      expect(headers[':path']).toBe('/grpc.health.v1.Health/Check');
    });
    await new Promise<void>((resolve) =>
      backend.listen(0, '127.0.0.1', resolve),
    );
    const target = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;
    const grpcRoute = route(target, {
      id: 'v1-grpc',
      path: '/grpc.health.v1.Health/*',
      protocol: 'grpc',
      requestHeaders: {},
      responseHeaders: {},
    });
    const { app, module } = await createGateway([grpcRoute]);
    const payload = Buffer.from([0, 0, 0, 0, 2, 0x7b, 0x7d]);
    try {
      const response = await request(app)
        .post('/api/v1/grpc.health.v1.Health/Check')
        .set('Content-Type', 'application/grpc')
        .set('X-API-Key', 'test-key')
        .buffer(true)
        .parse((incoming, callback) => {
          const chunks: Buffer[] = [];
          incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
          incoming.on('end', () => callback(null, Buffer.concat(chunks)));
        })
        .send(payload);
      expect(response.status).toBe(200);
      expect(response.body).toEqual(payload);
    } finally {
      await module.close();
      await new Promise<void>((resolve) => backend.close(() => resolve()));
    }
  });

  it('accepts inbound h2c gRPC requests on the HTTP listener', async () => {
    const backend = createH2Server();
    backend.on('stream', (stream, headers) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        stream.respond(
          { ':status': 200, 'content-type': 'application/grpc' },
          { waitForTrailers: true },
        );
        stream.once('wantTrailers', () =>
          stream.sendTrailers({ 'grpc-status': '0' }),
        );
        stream.end(Buffer.concat(chunks));
      });
      expect(headers[':path']).toBe('/grpc.health.v1.Health/Check');
    });
    await new Promise<void>((resolve) =>
      backend.listen(0, '127.0.0.1', resolve),
    );
    const target = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;
    const { gateway, module } = await createGateway([
      route(target, {
        id: 'v1-grpc',
        path: '/grpc.health.v1.Health/*',
        protocol: 'grpc',
        requestHeaders: {},
        responseHeaders: {},
      }),
    ]);
    const multiplexer = createProtocolMultiplexer(
      express(),
      5000,
      (incoming, outgoing) => gateway.handleHttp2Request(incoming, outgoing),
    );
    await new Promise<void>((resolve) =>
      multiplexer.server.listen(0, '127.0.0.1', resolve),
    );
    const port = (multiplexer.server.address() as AddressInfo).port;
    const session = http2Connect(`http://127.0.0.1:${port}`);
    const payload = Buffer.from([0, 0, 0, 0, 2, 0x7b, 0x7d]);
    const requestH2 = (
      path: string,
      method: string,
      headers: Record<string, string> = {},
      body?: Buffer | string,
    ) =>
      new Promise<{
        status: number;
        body: Buffer;
        trailers: Record<string, string | string[] | number | undefined>;
      }>((resolve, reject) => {
        const stream = session.request({
          ':method': method,
          ':path': path,
          ...headers,
        });
        const chunks: Buffer[] = [];
        let status = 0;
        let trailers: Record<string, string | string[] | number | undefined> =
          {};
        stream.on('response', (responseHeaders) => {
          status = Number(responseHeaders[':status']);
        });
        stream.on('trailers', (responseTrailers) => {
          trailers = responseTrailers;
        });
        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('end', () =>
          resolve({ status, body: Buffer.concat(chunks), trailers }),
        );
        stream.on('error', reject);
        stream.end(body);
      });

    try {
      const result = await requestH2(
        '/api/v1/grpc.health.v1.Health/Check',
        'POST',
        {
          'content-type': 'application/grpc',
          'x-api-key': 'test-key',
        },
        payload,
      );
      expect(result.status).toBe(200);
      expect(result.body).toEqual(payload);
      expect(result.trailers['grpc-status']).toBe('0');

      const unauthorized = await requestH2('/admin/routes', 'GET');
      expect(unauthorized.status).toBe(401);

      const routes = await requestH2('/admin/routes', 'GET', {
        'x-admin-token': 'admin-test',
      });
      expect(routes.status).toBe(200);
      expect(JSON.parse(routes.body.toString())).toHaveLength(1);

      const created = await requestH2(
        '/admin/routes',
        'POST',
        {
          'content-type': 'application/json',
          'x-admin-token': 'admin-test',
        },
        JSON.stringify({
          id: 'v1-admin',
          version: 'v1',
          path: '/admin-test',
          target,
        }),
      );
      expect(created.status).toBe(201);
      expect(JSON.parse(created.body.toString()).id).toBe('v1-admin');

      const deleted = await requestH2('/admin/routes/v1-admin', 'DELETE', {
        'x-admin-token': 'admin-test',
      });
      expect(deleted.status).toBe(204);
    } finally {
      await new Promise<void>((resolve) => {
        if (session.closed) resolve();
        else {
          session.once('close', resolve);
          session.close();
        }
      });
      multiplexer.closeConnections();
      await new Promise<void>((resolve) =>
        multiplexer.server.close(() => resolve()),
      );
      await module.close();
      await new Promise<void>((resolve) => backend.close(() => resolve()));
    }
  });
});
