import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import express from 'express';
import { readFile } from 'node:fs/promises';
import { AppModule } from './app.module.js';
import { loadConfig } from './config/config.loader.js';
import { GatewayService } from './gateway/gateway.service.js';
import { MetricsService } from './observability/metrics.service.js';
import { startTracing } from './observability/tracing.js';
import type { GatewayConfig } from './config/types.js';
import { GATEWAY_CONFIG } from './tokens.js';
import {
  createTlsProtocolServer,
  createProtocolMultiplexer,
  listenAddress,
} from './server/protocol-multiplexer.js';

type RequestWithRawBody = express.Request & { rawBody?: Buffer };

async function bootstrap(): Promise<void> {
  const configPath = process.env.NESTGATE_CONFIG ?? 'configs/gateway.yaml';
  const tracingConfig = await loadConfig(configPath);
  const tracing = await startTracing(
    tracingConfig.observability.otlpEndpoint,
    tracingConfig.observability.serviceName,
  );
  const app = await NestFactory.create(AppModule, { bodyParser: false });
  const config = app.get<GatewayConfig>(GATEWAY_CONFIG);
  const metrics = app.get(MetricsService);
  const gateway = app.get(GatewayService);
  const adapter = app.getHttpAdapter().getInstance() as express.Express;

  app.use(
    (
      request: express.Request,
      response: express.Response,
      next: express.NextFunction,
    ) => {
      const start = process.hrtime.bigint();
      response.once('finish', () => {
        const path = request.path.startsWith('/api/')
          ? '/api/:version/*'
          : request.path.startsWith('/admin/')
            ? '/admin/*'
            : request.path === '/healthz'
              ? '/healthz'
              : request.path === config.observability.metricsPath
                ? config.observability.metricsPath
                : 'unmatched';
        metrics.requests.inc({
          method: request.method,
          route: path,
          status: String(response.statusCode),
        });
        metrics.latency.observe(
          { method: request.method, route: path },
          Number(process.hrtime.bigint() - start) / 1e9,
        );
      });
      next();
    },
  );

  app.enableCors({
    origin: config.security.corsAllowedOrigins,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Authorization',
      'Content-Type',
      'X-API-Key',
      'X-Admin-Token',
    ],
  });
  if (config.server.tls?.hsts) {
    app.use(
      (
        _request: express.Request,
        response: express.Response,
        next: express.NextFunction,
      ) => {
        response.setHeader('strict-transport-security', 'max-age=31536000');
        next();
      },
    );
  }
  app.use(gateway.securityMiddleware());
  app.use(
    express.json({
      limit:
        config.server.maxBodyBytes > 0
          ? config.server.maxBodyBytes
          : Number.MAX_SAFE_INTEGER,
      strict: false,
      verify: (request, _response, body) => {
        (request as RequestWithRawBody).rawBody = Buffer.from(body);
      },
    }),
  );
  if (config.observability.metricsPath) {
    app.use(
      config.observability.metricsPath,
      async (_request: express.Request, response: express.Response) => {
        response.type(metrics.registry.contentType);
        response.send(await metrics.registry.metrics());
      },
    );
  }
  app.use(gateway.middleware());
  await app.init();

  const handleHttp2Request = (
    request: import('node:http2').Http2ServerRequest,
    response: import('node:http2').Http2ServerResponse,
  ): void => {
    const path = new URL(request.url ?? '/', 'http://gateway.local').pathname;
    const start = process.hrtime.bigint();
    const route = path.startsWith('/api/')
      ? '/api/:version/*'
      : path.startsWith('/admin/')
        ? '/admin/*'
        : path === '/healthz'
          ? '/healthz'
          : config.observability.metricsPath &&
              path === config.observability.metricsPath
            ? config.observability.metricsPath
            : 'unmatched';
    response.once('finish', () => {
      metrics.requests.inc({
        method: request.method,
        route,
        status: String(response.statusCode),
      });
      metrics.latency.observe(
        { method: request.method, route },
        Number(process.hrtime.bigint() - start) / 1e9,
      );
    });
    if (
      config.observability.metricsPath &&
      path === config.observability.metricsPath
    ) {
      response.setHeader('content-type', metrics.registry.contentType);
      void metrics.registry
        .metrics()
        .then((body) => response.end(body))
        .catch((error: unknown) => {
          console.error('metrics collection failed:', error);
          response.writeHead(500).end('metrics unavailable');
        });
      return;
    }
    gateway.handleHttp2Request(request, response);
  };
  const multiplexer = config.server.tls
    ? createTlsProtocolServer(adapter, handleHttp2Request, {
        key: await readFile(config.server.tls.keyFile),
        cert: await readFile(config.server.tls.certFile),
        hsts: config.server.tls.hsts,
      })
    : createProtocolMultiplexer(
        adapter,
        config.server.readHeaderTimeout,
        handleHttp2Request,
      );
  const server = multiplexer.server;
  const address = listenAddress(config.server.listen);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(address.port, address.host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  console.log(`NestGate listening on ${config.server.listen}`);

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceClose = setTimeout(() => {
      multiplexer.closeConnections();
      process.exitCode = 1;
    }, config.server.shutdownTimeout);
    forceClose.unref();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearTimeout(forceClose);
    await app.close();
    await tracing?.shutdown();
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

void bootstrap().catch((error: unknown) => {
  console.error('NestGate startup failed:', error);
  process.exitCode = 1;
});
