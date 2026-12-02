# NestGate

NestGate is the NestJS/TypeScript rebuild of [GoGate](../GoGate/README.md).
GoGate remains unchanged as the migration reference. The gateway preserves its
versioned `/api/v{n}/...` routes, removes the version prefix before forwarding,
and reads the existing YAML route format.

## Run locally

Install dependencies and build:

```powershell
npm ci
npm run build
npm test
```

The sample configuration expects Redis and PostgreSQL for shared rate limiting,
caching, and route synchronization. Start the full demo stack from this
directory with Docker Compose:

```powershell
docker compose -f deployments\docker-compose.yml up --build -d
```

The Compose stack also starts two GoGate demo HTTP backends, a gRPC health
backend, Prometheus, and Jaeger. The gateway itself is NestJS.

| Service             | Address                  |
| ------------------- | ------------------------ |
| NestGate instance 1 | `http://localhost:8080`  |
| NestGate instance 2 | `http://localhost:8081`  |
| Prometheus          | `http://localhost:9090`  |
| Jaeger UI           | `http://localhost:16686` |

Try a versioned request:

```powershell
curl.exe -H "X-API-Key: local-demo-api-key" http://localhost:8080/api/v1/hello
```

`/healthz` is an unauthenticated readiness endpoint. `/metrics` exposes
Prometheus metrics. Stop the stack with:

```powershell
docker compose -f deployments\docker-compose.yml down
```

The Compose credentials are for local development only. Replace them before
exposing the gateway outside your machine.

## Configuration and route management

NestGate loads [configs/gateway.yaml](configs/gateway.yaml) or the path selected
by `NESTGATE_CONFIG`. Environment placeholders support both `${NAME}` and
`$NAME` syntax. Route configuration supports:

- API version, path, methods, and one or more HTTP or gRPC backends
- `round_robin` and `least_connections` selection
- Request timeout, bounded retries, and shared keep-alive connections
- Periodic backend health checks and circuit breaking
- Request/response header overrides, required headers, and JSON validation
- Optional Redis response caching

The admin API requires `X-Admin-Token`:

- `GET /admin/routes` lists active routes.
- `POST /admin/routes` creates or replaces a route from JSON.
- `DELETE /admin/routes/{id}` removes a route.
- `POST /admin/reload` reloads routes from the YAML file.

Route duration fields in the admin API and PostgreSQL JSON are integer
nanoseconds to remain compatible with GoGate. YAML duration fields use Go-style
values such as `250ms`, `10s`, or `1m`.

When PostgreSQL is configured, routes are stored in the shared
`gateway_routes` table and instances poll it for changes. Existing GoGate route
rows can be read by NestGate. Use the same PostgreSQL DSN to retain them during
migration.

## Security and operations

API requests accept a configured `X-API-Key` or an HS256 bearer JWT with an
expiry claim. IP allow/deny rules use the direct client address; forwarded
headers are not trusted. Redis provides a shared fixed-window rate limit and
optional GET response caching. Rate-limit Redis failures fail closed; cache
failures are logged and bypassed.

NestGate also supports CORS, a maximum request body size, required JSON/content
types, Prometheus metrics, OpenTelemetry OTLP/HTTP tracing, graceful shutdown,
and cleartext HTTP/2 gRPC proxying (h2c). HTTP/1.1 and h2c share the configured
listen port. Native h2c requests support health checks, metrics, versioned API
routes, and admin endpoints.

This is an educational starter, not a hardened production gateway. Review
secrets, TLS termination, admin API network exposure, operational limits, and
dependency updates before production use.

## Production Compose profile

The demo stack is not suitable for public production traffic. A separate
profile is provided at
[`deployments/docker-compose.production.yml`](deployments/docker-compose.production.yml)
with TLS at NestGate, HTTPS-only upstream validation, an admin IP allowlist,
strong-secret checks, Redis-backed rate limiting, no public metrics endpoint,
and non-root/read-only gateway settings. It uses local Postgres and Redis
containers with persistent volumes, so it is still a single-VM deployment
without high availability or automated backups.

The production profile deliberately cannot start with the demo defaults. Before
launching it, provide:

- A public DNS name pointed at the VM and a valid certificate/key pair in PEM
  format. The certificate should include the full chain; the private key must
  be readable by the gateway container. Never commit either file.
- `API_BACKEND_URL`, an HTTPS upstream origin.
- `ADMIN_ALLOWED_IP`, a narrow trusted IP/CIDR for the admin API.
- Secret files referenced by the Compose variables:
  `NESTGATE_API_KEY_SECRET_FILE`, `JWT_SECRET_FILE`,
  `NESTGATE_ADMIN_TOKEN_SECRET_FILE`, `DATABASE_URL_SECRET_FILE`,
  `REDIS_PASSWORD_SECRET_FILE`, `POSTGRES_PASSWORD_SECRET_FILE`,
  `TLS_CERT_FILE`, and `TLS_KEY_FILE`.

The API key, JWT secret, and admin token must each contain at least 32 bytes.
The database URL secret must match the Postgres password secret, for example:
`postgres://nestgate:<URL-encoded-password>@postgres:5432/nestgate?sslmode=disable`.
Use an `ADMIN_ALLOWED_IP` other than `0.0.0.0/0` or `::/0`. Metrics are disabled
on the public listener by default. Keep them disabled there; use a private
telemetry collector or add a separately protected metrics listener if metrics
scraping is required.

On the VM, export those variables and then run:

```sh
docker compose -f deployments/docker-compose.production.yml up --build -d
```

Open only TCP 443 at the VM firewall. The local Compose secrets implementation
mounts host files; protect those files with host permissions and backups. For
encrypted secret storage, use Docker Swarm secrets or a dedicated secret
manager. Recreate the gateway after certificate rotation. Do not treat this
single-VM profile as highly available: plan database/Redis backups, restore
tests, resource sizing, monitoring, and an incident/patch process before
handling production traffic.
