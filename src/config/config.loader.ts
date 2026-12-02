import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { parse as parseYaml } from 'yaml';
import type { GatewayConfig, RouteConfig } from './types.js';

type UnknownRecord = Record<string, unknown>;

const record = (value: unknown, name: string): UnknownRecord => {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  return value as UnknownRecord;
};

const stringValue = (value: unknown, fallback = ''): string => {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') throw new Error('expected a string');
  return value;
};

const integerValue = (
  value: unknown,
  fallback: number,
  field: string,
): number => {
  const result = numberValue(value, fallback);
  if (!Number.isInteger(result)) throw new Error(`${field} must be an integer`);
  return result;
};

const numberValue = (value: unknown, fallback: number): number => {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('expected a finite number');
  }
  return value;
};

const booleanValue = (value: unknown, fallback = false): boolean => {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new Error('expected a boolean');
  return value;
};

const stringArray = (value: unknown, name: string): string[] => {
  if (value === undefined || value === null) return [];
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== 'string')
  ) {
    throw new Error(`${name} must be an array of strings`);
  }
  return value;
};

export function parseDuration(
  value: unknown,
  field: string,
  fallback: number,
): number {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'number' && Number.isFinite(value)) return value / 1e6;
  if (typeof value !== 'string')
    throw new Error(`${field} must be a duration string`);
  const duration = value.trim();
  if (/^[+-]?0(?:\.0+)?$/.test(duration)) return 0;
  const sign = duration.startsWith('-') ? -1 : 1;
  const input = /^[+-]/.test(duration) ? duration.slice(1) : duration;
  const multipliers: Record<string, number> = {
    ns: 1e-6,
    us: 1e-3,
    µs: 1e-3,
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3_600_000,
  };
  const unitPattern = /(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|ms|s|m|h)/y;
  let position = 0;
  let total = 0;
  while (position < input.length) {
    unitPattern.lastIndex = position;
    const match = unitPattern.exec(input);
    if (!match)
      throw new Error(`${field} has invalid duration ${JSON.stringify(value)}`);
    total += Number(match[1]) * multipliers[match[2]];
    position = unitPattern.lastIndex;
  }
  if (position === 0)
    throw new Error(`${field} has invalid duration ${JSON.stringify(value)}`);
  return total * sign;
}

async function expandEnvironment(
  value: unknown,
  secretFiles = new Map<string, Promise<string>>(),
): Promise<unknown> {
  if (typeof value === 'string') {
    const pattern =
      /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;
    const matches = [...value.matchAll(pattern)];
    const replacements = await Promise.all(
      matches.map(async (match) => {
        const key = match[1] ?? match[2];
        if (key === undefined) return '';
        const configured = process.env[key];
        if (configured !== undefined) return configured;
        const secretFile = process.env[`${key}_FILE`];
        if (!secretFile) return '';
        let secret = secretFiles.get(secretFile);
        if (!secret) {
          secret = readFile(secretFile, 'utf8').then((contents) =>
            contents.replace(/(?:\r?\n)+$/, ''),
          );
          secretFiles.set(secretFile, secret);
        }
        return secret;
      }),
    );
    let replacementIndex = 0;
    return value.replace(pattern, () => replacements[replacementIndex++] ?? '');
  }
  if (Array.isArray(value)) {
    return Promise.all(
      value.map((entry) => expandEnvironment(entry, secretFiles)),
    );
  }
  if (value !== null && typeof value === 'object') {
    const entries = await Promise.all(
      Object.entries(value).map(async ([key, entry]) => [
        key,
        await expandEnvironment(entry, secretFiles),
      ]),
    );
    return Object.fromEntries(entries);
  }
  return value;
}

function validateRoute(input: unknown, index: number): RouteConfig {
  const route = record(input, `routes[${index}]`);
  const version = stringValue(route.version);
  if (!/^v[1-9]\d*$/.test(version)) {
    throw new Error(`routes[${index}].version must use the form v1, v2, ...`);
  }

  const path = stringValue(route.path);
  if (
    !path.startsWith('/') ||
    path.includes('//') ||
    /[?#]/.test(path) ||
    (path.includes('*') && !path.endsWith('/*'))
  ) {
    throw new Error(`routes[${index}].path is invalid`);
  }

  const backendsValue = route.backends;
  if (backendsValue !== undefined && !Array.isArray(backendsValue)) {
    throw new Error(`routes[${index}].backends must be an array`);
  }
  const target = stringValue(route.target);
  const backendInputs = [...((backendsValue ?? []) as unknown[])];
  if (backendInputs.length === 0 && target) backendInputs.push({ url: target });
  if (backendInputs.length === 0)
    throw new Error('route must define at least one backend');
  const backends = backendInputs.map((item, backendIndex) => {
    const backend = record(item, `routes[${index}].backends[${backendIndex}]`);
    const url = stringValue(backend.url);
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      throw new Error(
        `route backend ${JSON.stringify(url)} must be an absolute URL`,
      );
    }
    if (
      !['http:', 'https:'].includes(target.protocol) ||
      !target.host ||
      target.username ||
      target.password ||
      target.search ||
      target.hash
    ) {
      throw new Error(
        `route backend ${JSON.stringify(url)} must be an absolute http(s) URL without credentials, query, or fragment`,
      );
    }
    return { url };
  });

  const generatedName = path
    .replace(/^\//, '')
    .replace(/\/\*$/, '')
    .replace(/\/$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const id = stringValue(route.id) || `${version}-${generatedName || 'root'}`;
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new Error(
      `route ID ${JSON.stringify(id)} may contain only letters, digits, - and _`,
    );
  }

  const methods = stringArray(route.methods, `routes[${index}].methods`).map(
    (method) => method.trim().toUpperCase(),
  );
  if (methods.some((method) => !method || /\s/.test(method))) {
    throw new Error(`routes[${index}].methods contains an invalid method`);
  }
  const strategy = stringValue(route.strategy, 'round_robin')
    .trim()
    .toLowerCase();
  if (strategy !== 'round_robin' && strategy !== 'least_connections') {
    throw new Error(`routes[${index}].strategy is unsupported`);
  }
  const protocol = stringValue(route.protocol, 'http').trim().toLowerCase();
  if (protocol !== 'http' && protocol !== 'grpc') {
    throw new Error(`routes[${index}].protocol is unsupported`);
  }

  const retry = record(route.retry, `routes[${index}].retry`);
  const healthCheck = record(
    route.health_check,
    `routes[${index}].health_check`,
  );
  const circuitBreaker = record(
    route.circuit_breaker,
    `routes[${index}].circuit_breaker`,
  );
  const requestHeaders = record(
    route.request_headers,
    `routes[${index}].request_headers`,
  );
  const responseHeaders = record(
    route.response_headers,
    `routes[${index}].response_headers`,
  );
  for (const [headers, name] of [
    [requestHeaders, 'request_headers'],
    [responseHeaders, 'response_headers'],
  ] as const) {
    if (Object.values(headers).some((value) => typeof value !== 'string')) {
      throw new Error(`routes[${index}].${name} values must be strings`);
    }
  }

  const configured: RouteConfig = {
    id,
    version,
    path,
    methods,
    target: target || undefined,
    backends,
    strategy,
    protocol,
    requestHeaders: Object.fromEntries(
      Object.entries(requestHeaders).map(([key, value]) => [
        key,
        String(value),
      ]),
    ),
    responseHeaders: Object.fromEntries(
      Object.entries(responseHeaders).map(([key, value]) => [
        key,
        String(value),
      ]),
    ),
    timeout: parseDuration(route.timeout, `routes[${index}].timeout`, 30_000),
    retry: {
      maxAttempts: integerValue(
        retry.max_attempts,
        1,
        `routes[${index}].retry.max_attempts`,
      ),
      backoff: parseDuration(
        retry.backoff,
        `routes[${index}].retry.backoff`,
        0,
      ),
    },
    healthCheck: {
      path: stringValue(healthCheck.path, '/healthz'),
      interval: parseDuration(
        healthCheck.interval,
        `routes[${index}].health_check.interval`,
        0,
      ),
      timeout: parseDuration(
        healthCheck.timeout,
        `routes[${index}].health_check.timeout`,
        3000,
      ),
      unhealthyThreshold: integerValue(
        healthCheck.unhealthy_threshold,
        3,
        `routes[${index}].health_check.unhealthy_threshold`,
      ),
    },
    circuitBreaker: {
      failureThreshold: integerValue(
        circuitBreaker.failure_threshold,
        0,
        `routes[${index}].circuit_breaker.failure_threshold`,
      ),
      openDuration: parseDuration(
        circuitBreaker.open_duration,
        `routes[${index}].circuit_breaker.open_duration`,
        15_000,
      ),
    },
    cacheTtl: parseDuration(route.cache_ttl, `routes[${index}].cache_ttl`, 0),
    requireJson: booleanValue(route.require_json),
    requiredHeaders: stringArray(
      route.required_headers,
      `routes[${index}].required_headers`,
    ),
  };

  if (
    configured.timeout < 0 ||
    configured.retry.backoff < 0 ||
    configured.retry.maxAttempts < 1 ||
    configured.retry.maxAttempts > 5 ||
    configured.healthCheck.interval < 0 ||
    configured.healthCheck.timeout < 0 ||
    !configured.healthCheck.path.startsWith('/') ||
    configured.healthCheck.unhealthyThreshold < 1 ||
    configured.circuitBreaker.failureThreshold < 0 ||
    configured.circuitBreaker.openDuration < 0 ||
    configured.cacheTtl < 0
  ) {
    throw new Error(
      `routes[${index}] has invalid timeout, retry, health, breaker, or cache settings`,
    );
  }
  return configured;
}

function validateRoutes(routes: RouteConfig[]): void {
  for (let i = 0; i < routes.length; i++) {
    for (let j = 0; j < i; j++) {
      const current = routes[i];
      const previous = routes[j];
      const overlap =
        current.methods.length === 0 ||
        previous.methods.length === 0 ||
        current.methods.some((method) => previous.methods.includes(method));
      if (
        current.id === previous.id ||
        (current.version === previous.version &&
          current.path === previous.path &&
          overlap)
      ) {
        throw new Error(`duplicate route ${current.id}`);
      }
    }
  }
}

export async function loadConfig(path: string): Promise<GatewayConfig> {
  const parsed = parseYaml(await readFile(path, 'utf8'));
  const root = record(await expandEnvironment(parsed), 'configuration');
  const server = record(root.server, 'server');
  const tls = record(server.tls, 'server.tls');
  const redis = record(root.redis, 'redis');
  const postgres = record(root.postgres, 'postgres');
  const security = record(root.security, 'security');
  const rateLimit = record(root.rate_limit, 'rate_limit');
  const cache = record(root.cache, 'cache');
  const observability = record(root.observability, 'observability');
  if (root.routes !== undefined && !Array.isArray(root.routes)) {
    throw new Error('routes must be an array');
  }
  const routes = ((root.routes ?? []) as unknown[]).map(validateRoute);
  validateRoutes(routes);

  const config: GatewayConfig = {
    server: {
      listen: stringValue(server.listen, ':8080'),
      readHeaderTimeout: parseDuration(
        server.read_header_timeout,
        'server.read_header_timeout',
        5000,
      ),
      shutdownTimeout: parseDuration(
        server.shutdown_timeout,
        'server.shutdown_timeout',
        10_000,
      ),
      maxBodyBytes: integerValue(
        server.max_body_bytes,
        10 << 20,
        'server.max_body_bytes',
      ),
      tls:
        stringValue(tls.cert_file) || stringValue(tls.key_file)
          ? {
              certFile: stringValue(tls.cert_file),
              keyFile: stringValue(tls.key_file),
              hsts: booleanValue(tls.hsts, true),
            }
          : undefined,
    },
    redis: {
      address: stringValue(redis.address),
      password: stringValue(redis.password),
      db: integerValue(redis.db, 0, 'redis.db'),
    },
    postgres: { dsn: stringValue(postgres.dsn) },
    adminToken: stringValue(root.admin_token),
    security: {
      apiKeys: stringArray(security.api_keys, 'security.api_keys'),
      jwtSecret: stringValue(security.jwt_secret),
      allowedIps: stringArray(security.allowed_ips, 'security.allowed_ips'),
      adminAllowedIps: stringArray(
        security.admin_allowed_ips,
        'security.admin_allowed_ips',
      ),
      deniedIps: stringArray(security.denied_ips, 'security.denied_ips'),
      requireTlsUpstreams: booleanValue(security.require_tls_upstreams),
      requireStrongSecrets: booleanValue(security.require_strong_secrets),
      corsAllowedOrigins: stringArray(
        security.cors_allowed_origins,
        'security.cors_allowed_origins',
      ),
      requireJson: booleanValue(security.require_json),
      allowedContentTypes: stringArray(
        security.allowed_content_types,
        'security.allowed_content_types',
      ),
    },
    rateLimit: {
      enabled: booleanValue(rateLimit.enabled),
      requests: integerValue(rateLimit.requests, 0, 'rate_limit.requests'),
      window: parseDuration(rateLimit.window, 'rate_limit.window', 60_000),
    },
    cache: {
      enabled: booleanValue(cache.enabled),
      ttl: parseDuration(cache.ttl, 'cache.ttl', 30_000),
      maxBytes: integerValue(cache.max_bytes, 1 << 20, 'cache.max_bytes'),
    },
    observability: {
      metricsPath: stringValue(observability.metrics_path, '/metrics'),
      otlpEndpoint: stringValue(observability.otlp_endpoint),
      serviceName: stringValue(observability.service_name, 'nestgate'),
    },
    routes,
  };

  if (config.server.maxBodyBytes < 0)
    throw new Error('server.max_body_bytes must not be negative');
  if (
    config.rateLimit.enabled &&
    (config.rateLimit.requests < 1 || config.rateLimit.window <= 0)
  ) {
    throw new Error('enabled rate_limit requires positive requests and window');
  }
  if (config.cache.enabled && config.cache.ttl <= 0) {
    throw new Error('enabled cache requires a positive TTL');
  }
  if (
    Boolean(config.server.tls?.certFile) !== Boolean(config.server.tls?.keyFile)
  ) {
    throw new Error('server.tls requires both cert_file and key_file');
  }
  if (
    (config.rateLimit.enabled ||
      config.cache.enabled ||
      routes.some((route) => route.cacheTtl > 0)) &&
    !config.redis.address
  ) {
    throw new Error('Redis address is required for rate limiting or caching');
  }
  if (config.security.apiKeys.some((key) => !key.trim())) {
    throw new Error('API keys must not be empty');
  }
  if (
    config.security.requireStrongSecrets &&
    (Buffer.byteLength(config.adminToken) < 32 ||
      config.security.apiKeys.length === 0 ||
      config.security.apiKeys.some((key) => Buffer.byteLength(key) < 32) ||
      Buffer.byteLength(config.security.jwtSecret) < 32 ||
      config.security.adminAllowedIps.length === 0 ||
      config.security.adminAllowedIps.some((ip) =>
        ['0.0.0.0/0', '::/0'].includes(ip),
      ))
  ) {
    throw new Error(
      'production security requires 32-byte admin/API/JWT secrets and a restricted admin IP allowlist',
    );
  }
  if (
    config.security.jwtSecret &&
    Buffer.byteLength(config.security.jwtSecret) < 32
  ) {
    throw new Error('JWT secret must be at least 32 bytes');
  }
  if (
    config.security.allowedIps
      .concat(config.security.adminAllowedIps, config.security.deniedIps)
      .some((ip) => {
        const address = ip.includes('/') ? ip.slice(0, ip.indexOf('/')) : ip;
        return isIP(address) === 0;
      })
  ) {
    throw new Error(
      'allowed_ips, admin_allowed_ips, and denied_ips must contain valid IP addresses or CIDR ranges',
    );
  }
  if (
    config.security.requireTlsUpstreams &&
    routes.some((route) =>
      route.backends.some(
        (backend) => new URL(backend.url).protocol !== 'https:',
      ),
    )
  ) {
    throw new Error(
      'all upstreams must use HTTPS when require_tls_upstreams is enabled',
    );
  }
  return config;
}

export function validateRouteConfig(input: unknown): RouteConfig {
  return validateRoute(input, 0);
}

function assertKeys(
  value: UnknownRecord,
  allowed: string[],
  field: string,
): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown)
    throw new Error(
      `${field} contains unknown field ${JSON.stringify(unknown)}`,
    );
}

export function validateAdminRouteConfig(input: unknown): RouteConfig {
  const route = record(input, 'route');
  assertKeys(
    route,
    [
      'id',
      'version',
      'path',
      'methods',
      'target',
      'backends',
      'strategy',
      'protocol',
      'request_headers',
      'response_headers',
      'timeout',
      'retry',
      'health_check',
      'circuit_breaker',
      'cache_ttl',
      'require_json',
      'required_headers',
    ],
    'route',
  );
  const retry = record(route.retry, 'route.retry');
  assertKeys(retry, ['max_attempts', 'backoff'], 'route.retry');
  const healthCheck = record(route.health_check, 'route.health_check');
  assertKeys(
    healthCheck,
    ['path', 'interval', 'timeout', 'unhealthy_threshold'],
    'route.health_check',
  );
  const circuitBreaker = record(route.circuit_breaker, 'route.circuit_breaker');
  assertKeys(
    circuitBreaker,
    ['failure_threshold', 'open_duration'],
    'route.circuit_breaker',
  );
  if (Array.isArray(route.backends)) {
    for (const [index, backendValue] of route.backends.entries()) {
      const backend = record(backendValue, `route.backends[${index}]`);
      assertKeys(backend, ['url'], `route.backends[${index}]`);
    }
  }
  return validateRoute(route, 0);
}
