export interface GatewayConfig {
  server: {
    listen: string;
    readHeaderTimeout: number;
    shutdownTimeout: number;
    maxBodyBytes: number;
    tls?: {
      certFile: string;
      keyFile: string;
      hsts: boolean;
    };
  };
  redis: {
    address: string;
    password: string;
    db: number;
  };
  postgres: {
    dsn: string;
  };
  adminToken: string;
  security: {
    apiKeys: string[];
    jwtSecret: string;
    allowedIps: string[];
    adminAllowedIps: string[];
    deniedIps: string[];
    requireTlsUpstreams: boolean;
    requireStrongSecrets: boolean;
    corsAllowedOrigins: string[];
    requireJson: boolean;
    allowedContentTypes: string[];
  };
  rateLimit: {
    enabled: boolean;
    requests: number;
    window: number;
  };
  cache: {
    enabled: boolean;
    ttl: number;
    maxBytes: number;
  };
  observability: {
    metricsPath: string;
    otlpEndpoint: string;
    serviceName: string;
  };
  routes: RouteConfig[];
}

export interface RouteConfig {
  id: string;
  version: string;
  path: string;
  methods: string[];
  target?: string;
  backends: Array<{ url: string }>;
  strategy: 'round_robin' | 'least_connections';
  protocol: 'http' | 'grpc';
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  timeout: number;
  retry: {
    maxAttempts: number;
    backoff: number;
  };
  healthCheck: {
    path: string;
    interval: number;
    timeout: number;
    unhealthyThreshold: number;
  };
  circuitBreaker: {
    failureThreshold: number;
    openDuration: number;
  };
  cacheTtl: number;
  requireJson: boolean;
  requiredHeaders: string[];
}
