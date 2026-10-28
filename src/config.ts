import type { FastifyHelmetOptions } from '@fastify/helmet';
import type { FastifyDynamicSwaggerOptions } from '@fastify/swagger';
import type { FastifySwaggerUiOptions } from '@fastify/swagger-ui';
import type { FastifyLoggerOptions } from 'fastify';
import type { PinoLoggerOptions } from 'fastify/types/logger';

import { SwaggerTag } from './common/server';
import type { Module } from './lib/module-factory';
import { env } from './lib/utils';
import FacilitatorModule from './modules/facilitator/module';
import FaucetModule from './modules/faucet/module';
import HealthModule from './modules/health/module';

// * Modules
// TODO: 모듈 추가시 ROUTERS 배열에 포함
export const MODULES: Module[] = [
  HealthModule,
  FacilitatorModule,
  FaucetModule,
] satisfies readonly Module[];

// * Logger 옵션
// https://github.com/pinojs/pino#readme
export const LOGGER: FastifyLoggerOptions & PinoLoggerOptions = {
  level: 'info',
  transport: {
    target: 'pino-pretty',
    options: {
      colorize: true,
      translateTime: 'SYS:standard',
      ignore: 'pid,hostname',
    },
  },
};

// * Helmet 옵션
// https://github.com/fastify/fastify-helmet#readme
export const HELMET: FastifyHelmetOptions = { contentSecurityPolicy: false } as const;

// * Swagger 옵션
// https://github.com/fastify/fastify-swagger#readme
export const SWAGGER: FastifyDynamicSwaggerOptions = {
  openapi: {
    openapi: '3.0.0',
    info: {
      title: 'Boutlet Facilitator',
      description: 'Boutlet Facilitator API Documentation',
      version: '0.1.0',
    },
    // TODO: 서버 URL 추가시 servers 배열에 포함
    servers: [
      {
        url: `http://localhost:${env('PORT', '3000')}`,
        description: 'Localhost server',
      },
    ],
    // TODO: 스웨거 태그 추가시 tags 배열에 포함
    tags: [
      { name: SwaggerTag.ETC, description: '기타' },
      { name: SwaggerTag.FAUCET, description: '테스트 USDC faucet' },
      { name: SwaggerTag.X402, description: 'x402 결제 facilitator' },
    ],
    components: {
      // TODO: Auth 인증 추가시 securitySchemes에 추가
      // 각 라우트 스키마에 security 속성 추가시 적용
      securitySchemes: {
        // bearerAuth: {
        //   type: 'http',
        //   scheme: 'bearer',
        // },
      },
    },
  },
};
export const SWAGGER_UI: FastifySwaggerUiOptions = {
  routePrefix: '/docs',
  uiConfig: {
    docExpansion: 'list',
    deepLinking: false,
  },
  uiHooks: {
    onRequest(_, __, next) {
      next();
    },
    preHandler(_, __, next) {
      next();
    },
  },
  staticCSP: true,
  transformStaticCSP: (header) => header,
  transformSpecification: (swaggerObject, request) => {
    const hidePrefixes = ['//', '/{*}'];
    const paths = swaggerObject.paths ?? {};
    const filteredPaths: typeof paths = {};
    for (const [routePath, spec] of Object.entries(paths)) {
      if (hidePrefixes.some((p) => routePath.startsWith(p))) continue;
      filteredPaths[routePath] = spec;
    }
    const protocol = request.protocol;
    const host =
      (request.headers['x-forwarded-host'] as string | undefined) ?? request.headers.host;
    return {
      ...swaggerObject,
      paths: filteredPaths,
      servers: host
        ? [
            {
              url: `${protocol}://${host}`,
              description: 'Current server',
            },
          ]
        : swaggerObject.servers,
    };
  },
  transformSpecificationClone: true,
} as const;
