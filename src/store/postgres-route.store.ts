import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import type { Pool } from 'pg';
import { POSTGRES_POOL } from '../tokens.js';
import type { RouteConfig } from '../config/types.js';
import { validateRouteConfig } from '../config/config.loader.js';
import { serializeRoute } from '../config/route-serializer.js';

@Injectable()
export class PostgresRouteStore implements OnModuleDestroy {
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool | null) {}

  async load(): Promise<RouteConfig[]> {
    if (!this.pool) return [];
    const { rows } = await this.pool.query<{ config: RouteConfig }>(
      'SELECT config FROM gateway_routes ORDER BY id',
    );
    return rows.map(({ config }) => validateRouteConfig(config));
  }

  async replace(routes: RouteConfig[]): Promise<void> {
    if (!this.pool) return;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(471298224)');
      await client.query('DELETE FROM gateway_routes');
      for (const route of routes) {
        await client.query(
          `INSERT INTO gateway_routes (id, config, updated_at)
           VALUES ($1, $2::jsonb, NOW())`,
          [route.id, JSON.stringify(serializeRoute(route))],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          'route transaction failed and rollback failed',
        );
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async ping(): Promise<void> {
    if (this.pool) await this.pool.query('SELECT 1');
  }

  async onModuleDestroy(): Promise<void> {
    if (this.pool) await this.pool.end();
  }
}
