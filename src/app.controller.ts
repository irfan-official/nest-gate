import { Controller, Get, Inject, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { Pool } from 'pg';
import type { RedisClientType } from 'redis';
import { POSTGRES_POOL, REDIS_CLIENT } from './tokens.js';

@Controller()
export class AppController {
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: RedisClientType | null,
    @Inject(POSTGRES_POOL) private readonly postgres: Pool | null,
  ) {}

  @Get('healthz')
  async health(@Res() response: Response): Promise<void> {
    try {
      if (this.redis) await this.redis.ping();
      if (this.postgres) await this.postgres.query('SELECT 1');
    } catch (error) {
      console.error('health check failed:', error);
      response
        .status(503)
        .json({ statusCode: 503, message: 'dependency unavailable' });
      return;
    }
    response.status(200).end();
  }
}
