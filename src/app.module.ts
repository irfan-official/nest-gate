import { Module } from '@nestjs/common';
import { Pool } from 'pg';
import { createClient, type RedisClientType } from 'redis';
import { AppController } from './app.controller.js';
import {
  AdminTokenGuard,
  ConfigController,
} from './config/config.controller.js';
import { loadConfig } from './config/config.loader.js';
import { GatewayService } from './gateway/gateway.service.js';
import { MetricsService } from './observability/metrics.service.js';
import type { GatewayConfig } from './config/types.js';
import { PostgresRouteStore } from './store/postgres-route.store.js';
import { GATEWAY_CONFIG, POSTGRES_POOL, REDIS_CLIENT } from './tokens.js';

@Module({
  controllers: [AppController, ConfigController],
  providers: [
    {
      provide: GATEWAY_CONFIG,
      useFactory: () =>
        loadConfig(process.env.NESTGATE_CONFIG ?? 'configs/gateway.yaml'),
    },
    {
      provide: REDIS_CLIENT,
      inject: [GATEWAY_CONFIG],
      useFactory: async (
        config: GatewayConfig,
      ): Promise<RedisClientType | null> => {
        if (!config.redis.address) return null;
        const url = config.redis.address.includes('://')
          ? config.redis.address
          : `redis://${config.redis.address}`;
        const client = createClient({
          url,
          password: config.redis.password || undefined,
          database: config.redis.db,
        });
        client.on('error', (error) =>
          console.error('Redis client error:', error),
        );
        await client.connect();
        await client.ping();
        return client;
      },
    },
    {
      provide: POSTGRES_POOL,
      inject: [GATEWAY_CONFIG],
      useFactory: async (config: GatewayConfig): Promise<Pool | null> => {
        if (!config.postgres.dsn) return null;
        const pool = new Pool({ connectionString: config.postgres.dsn });
        try {
          await pool.query('SELECT 1');
          await pool.query(`
            CREATE TABLE IF NOT EXISTS gateway_routes (
              id TEXT PRIMARY KEY,
              config JSONB NOT NULL,
              updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
          `);
          return pool;
        } catch (error) {
          await pool.end();
          throw new Error(
            'connect to PostgreSQL and initialize gateway_routes',
            { cause: error },
          );
        }
      },
    },
    MetricsService,
    PostgresRouteStore,
    GatewayService,
    AdminTokenGuard,
  ],
})
export class AppModule {}
