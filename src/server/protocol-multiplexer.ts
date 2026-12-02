import { createServer as createHttpServer } from 'node:http';
import {
  createSecureServer,
  createServer as createHttp2Server,
} from 'node:http2';
import { createServer as createTcpServer, type Socket } from 'node:net';
import type { Express, Request, Response } from 'express';
import type {
  Http2SecureServer,
  Http2ServerRequest,
  Http2ServerResponse,
  ServerHttp2Session,
} from 'node:http2';

type Http2Handler = (
  request: Http2ServerRequest,
  response: Http2ServerResponse,
) => void;

export function listenAddress(value: string): { host: string; port: number } {
  const match = /^(?:\[([^\]]+)\]|([^:]*)):(\d+)$/.exec(value);
  if (!match)
    throw new Error(
      `server.listen must be host:port, got ${JSON.stringify(value)}`,
    );
  return { host: match[1] || match[2] || '0.0.0.0', port: Number(match[3]) };
}

export function createProtocolMultiplexer(
  handler: Express,
  headerTimeout: number,
  http2Handler: Http2Handler,
): {
  server: ReturnType<typeof createTcpServer>;
  closeConnections: () => void;
} {
  const http1 = createHttpServer(handler);
  http1.headersTimeout = headerTimeout;
  const http2 = createHttp2Server(http2Handler);
  const preface = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n');
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    let buffered = Buffer.alloc(0);
    const selectProtocol = (): void => {
      const chunk = socket.read(
        preface.length - buffered.length,
      ) as Buffer | null;
      if (!chunk) return;
      buffered = Buffer.concat([buffered, chunk]);
      const compared = Math.min(buffered.length, preface.length);
      const isHttp2Prefix = buffered
        .subarray(0, compared)
        .equals(preface.subarray(0, compared));
      if (isHttp2Prefix && buffered.length < preface.length) return;

      socket.removeListener('readable', selectProtocol);
      socket.setTimeout(0);
      socket.unshift(buffered);
      (isHttp2Prefix ? http2 : http1).emit('connection', socket);
      socket.resume();
    };
    socket.setTimeout(headerTimeout, () => socket.destroy());
    socket.on('readable', selectProtocol);
  });
  http1.on('error', (error) => console.error('HTTP/1 server error:', error));
  http2.on('error', (error) => console.error('HTTP/2 server error:', error));

  return {
    server,
    closeConnections: () => {
      for (const socket of sockets) socket.destroy();
    },
  };
}

export function createTlsProtocolServer(
  handler: Express,
  http2Handler: Http2Handler,
  tls: { key: Buffer; cert: Buffer; hsts: boolean },
): {
  server: Http2SecureServer;
  closeConnections: () => void;
} {
  const sockets = new Set<Socket>();
  const sessions = new Set<ServerHttp2Session>();
  const server = createSecureServer(
    {
      key: tls.key,
      cert: tls.cert,
      allowHTTP1: true,
      minVersion: 'TLSv1.2',
    },
    (request, response) => {
      if (request.httpVersionMajor === 2) {
        if (tls.hsts) {
          response.setHeader('strict-transport-security', 'max-age=31536000');
        }
        http2Handler(request, response);
        return;
      }
      handler(request as unknown as Request, response as unknown as Response);
    },
  );
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('session', (session) => {
    sessions.add(session);
    session.once('close', () => sessions.delete(session));
  });
  server.on('error', (error) => console.error('HTTPS server error:', error));

  return {
    server,
    closeConnections: () => {
      for (const session of sessions) session.destroy();
      for (const socket of sockets) socket.destroy();
    },
  };
}
