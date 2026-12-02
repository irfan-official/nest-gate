import express from 'express';
import { request as httpRequest } from 'node:http';
import { connect as http2Connect } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createProtocolMultiplexer } from './protocol-multiplexer.js';

describe('HTTP protocol multiplexer', () => {
  it('serves HTTP/1.1 and h2c requests on the same socket', async () => {
    const app = express();
    app.get('/healthz', (_request, response) => response.send('ready'));
    const multiplexer = createProtocolMultiplexer(
      app,
      5000,
      (_request, response) => {
        response.writeHead(200).end('ready');
      },
    );
    await new Promise<void>((resolve) =>
      multiplexer.server.listen(0, '127.0.0.1', resolve),
    );
    const port = (multiplexer.server.address() as AddressInfo).port;
    const session = http2Connect(`http://127.0.0.1:${port}`);

    try {
      const http1Body = await new Promise<string>((resolve, reject) => {
        const request = httpRequest(
          { host: '127.0.0.1', port, path: '/healthz', agent: false },
          (response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('end', () => resolve(Buffer.concat(chunks).toString()));
          },
        );
        request.on('error', reject);
        request.end();
      });
      expect(http1Body).toBe('ready');

      const h2Body = await new Promise<string>((resolve, reject) => {
        const stream = session.request({
          ':path': '/healthz',
          ':method': 'GET',
        });
        const chunks: Buffer[] = [];
        stream.on('response', (headers) =>
          expect(headers[':status']).toBe(200),
        );
        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('end', () => resolve(Buffer.concat(chunks).toString()));
        stream.on('error', reject);
        stream.end();
      });
      expect(h2Body).toBe('ready');
    } finally {
      await new Promise<void>((resolve) => {
        if (session.closed) resolve();
        else {
          session.once('close', resolve);
          session.close();
        }
      });
      await new Promise<void>((resolve) =>
        multiplexer.server.close(() => resolve()),
      );
    }
  });
});
