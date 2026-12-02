import { Test, type TestingModule } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';

describe('NestGate HTTP endpoints', () => {
  let app: INestApplication;
  let configDirectory: string;

  beforeAll(async () => {
    configDirectory = await mkdtemp(join(tmpdir(), 'nestgate-e2e-'));
    const configPath = join(configDirectory, 'gateway.yaml');
    await writeFile(
      configPath,
      `observability:
  metrics_path: "/metrics"
admin_token: "unit-admin-token"
`,
    );
    vi.stubEnv('NESTGATE_CONFIG', configPath);
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    vi.unstubAllEnvs();
    await rm(configDirectory, { recursive: true, force: true });
  });

  it('exposes an unauthenticated readiness endpoint', async () => {
    await request(app.getHttpServer()).get('/healthz').expect(200);
  });

  it('protects the route admin API with its configured token', async () => {
    await request(app.getHttpServer()).get('/admin/routes').expect(401);
    const response = await request(app.getHttpServer())
      .get('/admin/routes')
      .set('X-Admin-Token', 'unit-admin-token')
      .expect(200);
    expect(response.body).toEqual([]);
  });
});
