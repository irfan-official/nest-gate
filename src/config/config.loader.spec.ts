import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadConfig,
  parseDuration,
  validateAdminRouteConfig,
  validateRouteConfig,
} from './config.loader.js';
import { serializeRoute } from './route-serializer.js';

let directory: string | undefined;

afterEach(async () => {
  vi.unstubAllEnvs();
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

describe('gateway configuration', () => {
  it('expands environment values, parses durations, and round-trips Go route JSON', async () => {
    directory = await mkdtemp(join(tmpdir(), 'nestgate-config-'));
    vi.stubEnv('NESTGATE_TEST_BACKEND', 'http://127.0.0.1:9000');
    const apiKeyPath = join(directory, 'api-key');
    await writeFile(apiKeyPath, 'sample:# "api-key\n');
    vi.stubEnv('NESTGATE_TEST_KEY_FILE', apiKeyPath);
    const path = join(directory, 'gateway.yaml');
    await writeFile(
      path,
      `
redis:
  address: "127.0.0.1:6379"
security:
  api_keys:
    - "\${NESTGATE_TEST_KEY}"
routes:
  - id: "v1-items"
    version: "v1"
    path: "/items/*"
    backends:
      - url: "$NESTGATE_TEST_BACKEND"
    timeout: 250ms
    retry:
      max_attempts: 2
      backoff: 10ms
`,
    );

    const config = await loadConfig(path);
    expect(config.security.apiKeys).toEqual(['sample:# "api-key']);
    expect(config.routes[0].timeout).toBe(250);
    expect(config.routes[0].retry.backoff).toBe(10);
    expect(config.routes[0].retry.maxAttempts).toBe(2);
    expect(parseDuration('1m30s', 'timeout', 0)).toBe(90_000);
    const serialized = serializeRoute(config.routes[0]);
    expect(serialized).toMatchObject({
      id: 'v1-items',
      timeout: 250_000_000,
      retry: { max_attempts: 2, backoff: 10_000_000 },
    });
    expect(validateRouteConfig(serialized)).toEqual(config.routes[0]);
  });

  it('rejects rate limiting without Redis and malformed route durations', async () => {
    directory = await mkdtemp(join(tmpdir(), 'nestgate-config-'));
    const path = join(directory, 'gateway.yaml');
    await writeFile(
      path,
      `
rate_limit:
  enabled: true
  requests: 10
  window: 1m
`,
    );
    await expect(loadConfig(path)).rejects.toThrow('Redis address is required');

    await writeFile(
      path,
      `
routes:
  - version: "v1"
    path: "/items"
    target: "http://127.0.0.1:9000"
    timeout: soon
`,
    );
    await expect(loadConfig(path)).rejects.toThrow('invalid duration');
  });

  it('rejects unknown admin route fields and validates target URLs', () => {
    expect(() =>
      validateAdminRouteConfig({
        version: 'v1',
        path: '/items/*',
        target: 'https://backend.example',
        unexpected: true,
      }),
    ).toThrow('unknown field');
    expect(() =>
      validateRouteConfig({
        version: 'v1',
        path: '/items',
        target: 'javascript:alert(1)',
      }),
    ).toThrow('absolute http(s) URL');
  });

  it('requires HTTPS upstreams and strong credentials when production checks are enabled', async () => {
    directory = await mkdtemp(join(tmpdir(), 'nestgate-config-'));
    vi.stubEnv('NESTGATE_ADMIN_TOKEN', 'a'.repeat(32));
    vi.stubEnv('NESTGATE_API_KEY', 'b'.repeat(32));
    vi.stubEnv('JWT_SECRET', 'c'.repeat(32));
    vi.stubEnv('ADMIN_ALLOWED_IP', '203.0.113.10/32');
    vi.stubEnv('API_BACKEND_URL', 'http://backend.example');
    const path = join(directory, 'gateway.yaml');
    const source = `
server:
  tls:
    cert_file: /run/secrets/tls_cert
    key_file: /run/secrets/tls_key
security:
  api_keys:
    - "$NESTGATE_API_KEY"
  jwt_secret: "$JWT_SECRET"
  admin_allowed_ips:
    - "$ADMIN_ALLOWED_IP"
  require_tls_upstreams: true
  require_strong_secrets: true
admin_token: "$NESTGATE_ADMIN_TOKEN"
routes:
  - version: v1
    path: "/*"
    target: "$API_BACKEND_URL"
`;
    await writeFile(path, source);
    await expect(loadConfig(path)).rejects.toThrow(
      'all upstreams must use HTTPS',
    );

    vi.stubEnv('API_BACKEND_URL', 'https://backend.example');
    const config = await loadConfig(path);
    expect(config.server.tls).toMatchObject({
      certFile: '/run/secrets/tls_cert',
      keyFile: '/run/secrets/tls_key',
      hsts: true,
    });
    expect(config.security.requireStrongSecrets).toBe(true);
  });
});
