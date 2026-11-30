import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';

import { AppError, InvalidInputError, IdempotencyKeyInvalidError } from '../../src/core/errors.js';
import type { Logger } from '../../src/observability/logger.js';
import type { TaskArtifacts } from '../../src/observability/run-records.js';
import type { TaskRepository } from '../../src/persistence/types.js';
import {
  registerInternalAuth,
  resolveInternalAuthConfig,
  type InternalAuthConfig,
} from '../../src/security/internal-auth.js';
import type { TaskService } from '../../src/tasks/task-service.js';
import {
  contentDisposition,
  TaskArtifactService,
} from '../../src/tasks/task-artifact-service.js';
import { validateIdempotencyKey } from '../../src/tasks/task-idempotency.js';
import { TASK_STATUSES, type TaskListOptions, type TaskStatus } from '../../src/tasks/task-types.js';
import { listTools } from '../../src/tools/registry.js';
import type { WorkflowRegistry } from '../../src/workflows/index.js';

export interface ApiDeps {
  service: TaskService;
  workflows: WorkflowRegistry;
  logger: Logger;
  artifacts: TaskArtifacts;
  repository?: Pick<TaskRepository, 'consumeNonce'>;
  /** 未显式传入时从环境变量解析；测试可注入固定配置。 */
  internalAuth?: InternalAuthConfig;
}

/**
 * HTTP 入口。使用 Fastify.inject 做集成测试（等价于 supertest 的进程内请求）。
 * 生产内网调用开启 AGENT_INTERNAL_SIGNATURE_REQUIRED；关闭时保留独立调用模式。
 */
export async function createApiApp(deps: ApiDeps): Promise<FastifyInstance> {
  const bodyLimit = 1024 * 1024;
  const app = Fastify({
    logger: false,
    bodyLimit,
  });
  const artifactService = new TaskArtifactService(deps.service, deps.artifacts);

  await registerInternalAuth(
    app,
    deps.internalAuth ?? resolveInternalAuthConfig(),
    deps.repository,
    { bodyLimit }
  );

  app.get('/healthz', async () => ({ ok: true, ownerId: deps.service.instanceId }));

  app.get('/api/v1/browser/tools', async () => ({ tools: listTools() }));

  app.get('/api/v1/browser/workflows', async () => ({ workflows: deps.workflows.list() }));

  app.get('/api/v1/browser/capabilities', async () => ({
    tools: listTools(),
    workflows: deps.workflows.list(),
    approvalRequiredForSensitiveActions: true,
  }));

  app.get('/api/v1/browser/tasks', async (request) => {
    const tenantId = listTenantId(request);
    return deps.service.list(tenantId, parseListOptions(request.query));
  });

  app.post('/api/v1/browser/tasks', async (request, reply) => {
    const idempotencyKey = requiredIdempotencyKey(request);
    const created = await deps.service.create(request.body, request.authContext, idempotencyKey);
    await deps.service.flush();
    if (created.replayed) reply.header('Idempotency-Replayed', 'true');
    return reply.status(201).send({
      taskId: created.task.taskId,
      status: created.task.status,
      taskType: created.task.taskType,
      executionMode: created.task.executionMode,
    });
  });

  app.get('/api/v1/browser/tasks/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    await deps.service.flush();
    return reply.send(await deps.service.viewAsync(id, request.authContext?.tenantId));
  });

  app.get('/api/v1/browser/tasks/:id/steps', async (request, reply) => {
    const { id } = request.params as { id: string };
    await deps.service.flush();
    return reply.send(await deps.service.stepsAsync(id, request.authContext?.tenantId));
  });

  app.get('/api/v1/browser/tasks/:id/artifacts', async (request) => {
    const { id } = request.params as { id: string };
    return artifactService.list(id, listTenantId(request));
  });

  app.get('/api/v1/browser/tasks/:id/artifacts/:artifactId/content', async (request, reply) => {
    const { id, artifactId } = request.params as { id: string; artifactId: string };
    const content = await artifactService.content(id, artifactId, listTenantId(request));
    reply.header('Content-Disposition', contentDisposition(content.metadata.fileName));
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'private, no-store');
    return reply.type(content.metadata.mediaType).send(content.body);
  });

  app.post('/api/v1/browser/tasks/:id/approve', async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = await deps.service.approve(id, request.body, request.authContext);
    await deps.service.flush();
    if ('approval' in result) return reply.status(202).send(result);
    return reply.send({ taskId: result.taskId, status: result.status });
  });

  app.post('/api/v1/browser/tasks/:id/reject', async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = await deps.service.reject(id, request.body, request.authContext);
    await deps.service.flush();
    if ('approval' in result) return reply.status(202).send(result);
    return reply.send({ taskId: result.taskId, status: result.status });
  });

  app.post('/api/v1/browser/tasks/:id/cancel', async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = await deps.service.cancel(id, request.authContext);
    await deps.service.flush();
    if ('approval' in result) return reply.status(202).send(result);
    return reply.send({ taskId: result.taskId, status: result.status });
  });

  app.setErrorHandler((rawError, request, reply) => {
    const error = rawError as Error & { statusCode?: number; stack?: string };
    if (rawError instanceof AppError) {
      deps.logger.warn('api.error', {
        code: rawError.code,
        statusCode: rawError.statusCode,
        path: request.url,
        message: rawError.message,
      });
      return reply.status(rawError.statusCode).send({
        error: {
          code: rawError.code,
          message: rawError.message,
          details: rawError.details,
        },
      });
    }

    const statusCode = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    if (statusCode < 500) {
      return reply.status(statusCode).send({
        error: {
          code: 'INVALID_INPUT',
          message: error.message,
        },
      });
    }

    deps.logger.error('api.unhandled_error', {
      path: request.url,
      message: error.message,
      stack: error.stack,
    });
    return reply.status(500).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: '服务内部错误',
      },
    });
  });

  return app;
}

function requiredIdempotencyKey(request: FastifyRequest): string {
  const values = request.raw.headersDistinct?.['idempotency-key'];
  if (values && (values.length !== 1 || typeof values[0] !== 'string')) {
    throw new IdempotencyKeyInvalidError('Idempotency-Key 请求头不得重复');
  }
  const fallback = request.headers['idempotency-key'];
  if (typeof fallback === 'string' && fallback.includes(',')) {
    throw new IdempotencyKeyInvalidError('Idempotency-Key 请求头不得重复');
  }
  return validateIdempotencyKey(values?.[0] ?? fallback);
}

function listTenantId(request: FastifyRequest): string {
  const tenantId = request.authContext?.tenantId ?? request.headers['x-tenant-id'];
  if (typeof tenantId !== 'string' || !tenantId.trim()) {
    throw new InvalidInputError('列表查询必须提供 X-Tenant-Id（独立模式）或已验签身份');
  }
  return tenantId;
}

function parseListOptions(query: unknown): TaskListOptions {
  if (!query || typeof query !== 'object' || Array.isArray(query)) {
    throw new InvalidInputError('查询参数必须是对象');
  }
  const raw = query as Record<string, unknown>;
  const status = optionalQueryString(raw.status, 'status');
  if (status !== undefined && !TASK_STATUSES.includes(status as TaskStatus)) {
    throw new InvalidInputError('status 不是合法任务状态', { status });
  }
  return {
    ...(status ? { status: status as TaskStatus } : {}),
    limit: integerQuery(raw.limit, 'limit', 20),
    offset: integerQuery(raw.offset, 'offset', 0),
  };
}

function optionalQueryString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string') {
    throw new InvalidInputError(`${field} 只能提供一次`, { field });
  }
  return value;
}

function integerQuery(value: unknown, field: string, fallback: number): number {
  const text = optionalQueryString(value, field);
  if (text === undefined) return fallback;
  if (!/^\d+$/.test(text)) {
    throw new InvalidInputError(`${field} 必须是非负整数`, { field, value: text });
  }
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed)) {
    throw new InvalidInputError(`${field} 超出安全整数范围`, { field, value: text });
  }
  return parsed;
}
