import type { RouteConfig } from './types.js';

const nanoseconds = (milliseconds: number): number =>
  Math.round(milliseconds * 1e6);

export function serializeRoute(route: RouteConfig): Record<string, unknown> {
  return {
    id: route.id,
    version: route.version,
    path: route.path,
    methods: route.methods,
    ...(route.target ? { target: route.target } : {}),
    backends: route.backends,
    strategy: route.strategy,
    protocol: route.protocol,
    ...(Object.keys(route.requestHeaders).length
      ? { request_headers: route.requestHeaders }
      : {}),
    ...(Object.keys(route.responseHeaders).length
      ? { response_headers: route.responseHeaders }
      : {}),
    timeout: nanoseconds(route.timeout),
    retry: {
      max_attempts: route.retry.maxAttempts,
      backoff: nanoseconds(route.retry.backoff),
    },
    health_check: {
      path: route.healthCheck.path,
      interval: nanoseconds(route.healthCheck.interval),
      timeout: nanoseconds(route.healthCheck.timeout),
      unhealthy_threshold: route.healthCheck.unhealthyThreshold,
    },
    circuit_breaker: {
      failure_threshold: route.circuitBreaker.failureThreshold,
      open_duration: nanoseconds(route.circuitBreaker.openDuration),
    },
    cache_ttl: nanoseconds(route.cacheTtl),
    require_json: route.requireJson,
    required_headers: route.requiredHeaders,
  };
}
