import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { GATEWAY_CONFIG } from '../tokens.js';
import { loadConfig, validateAdminRouteConfig } from './config.loader.js';
import { isValidAdminToken } from './admin-token.js';
import type { GatewayConfig, RouteConfig } from './types.js';
import { GatewayService } from '../gateway/gateway.service.js';
import { serializeRoute } from './route-serializer.js';

@Injectable()
export class AdminTokenGuard {
  constructor(@Inject(GATEWAY_CONFIG) private readonly config: GatewayConfig) {}

  canActivate(context: {
    switchToHttp(): {
      getRequest(): { headers: Record<string, string | string[] | undefined> };
    };
  }): boolean {
    const header = context.switchToHttp().getRequest().headers['x-admin-token'];
    const provided = Array.isArray(header) ? header[0] : header;
    if (!isValidAdminToken(provided, this.config.adminToken)) {
      throw new HttpException(
        'valid X-Admin-Token required',
        HttpStatus.UNAUTHORIZED,
      );
    }
    return true;
  }
}

@Controller('admin')
@UseGuards(AdminTokenGuard)
export class ConfigController {
  constructor(private readonly gateway: GatewayService) {}

  @Get('routes')
  routes(): Record<string, unknown>[] {
    return this.gateway.routes().map(serializeRoute);
  }

  @Post('routes')
  async putRoute(@Body() body: unknown): Promise<Record<string, unknown>> {
    let route: RouteConfig;
    try {
      route = validateAdminRouteConfig(body);
      await this.gateway.upsertRoute(route);
    } catch (error) {
      throw new HttpException(
        error instanceof Error ? error.message : 'invalid route',
        HttpStatus.BAD_REQUEST,
      );
    }
    return serializeRoute(route);
  }

  @Delete('routes/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteRoute(@Param('id') id: string): Promise<void> {
    try {
      await this.gateway.deleteRoute(id);
    } catch (error) {
      if (error instanceof Error && error.message === 'route not found') {
        throw new HttpException('Not Found', HttpStatus.NOT_FOUND);
      }
      throw new HttpException(
        error instanceof Error ? error.message : 'route update failed',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  @Post('reload')
  async reload(): Promise<{ status: string }> {
    try {
      const loaded = await loadConfig(
        process.env.NESTGATE_CONFIG ?? 'configs/gateway.yaml',
      );
      await this.gateway.replaceRoutes(loaded.routes);
      return { status: 'reloaded' };
    } catch (error) {
      throw new HttpException(
        error instanceof Error ? error.message : 'configuration reload failed',
        HttpStatus.BAD_REQUEST,
      );
    }
  }
}
