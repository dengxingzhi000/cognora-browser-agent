import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import Fastify from 'fastify';
import { Pool } from 'pg';

import { createApiApp } from '../apps/api/server.js';
import { createSilentLogger } from '../src/observability/logger.js';
import { TaskArtifacts } from '../src/observability/run-records.js';
import { MemoryTaskRepository } from '../src/persistence/file-repository.js';
import {
  PostgresConnection,
  PostgresTaskRepository,
} from '../src/persistence/postgres-repository.js';
import {
  buildSignaturePayload,
  canonicalizeRawQuery,
  resolveInternalAuthConfig,
  registerInternalAuth,
  type AuthContext,
} from '../src/security/internal-auth.js';
import { createDefaultWorkflowRegistry } from '../src/workflows/registry.js';
import type { TaskRecord } from '../src/tasks/task-types.js';
import {
  createFakeRuntime,
  taskPayload,
  type FakeRuntime,
} from './helpers/fake-runtime.js';

const SECRET = 'browser-agent-internal-test-secret-please-change';
const TRUSTED: AuthContext & { appId: string } = {
  appId: 'platform-agent',
  tenantId: 'tenant-a',
  userId: 'trusted-user',
  role: 'ROLE_TENANT_ADMIN',
};
const OTHER_TENANT: AuthContext & { appId: string } = {
  ...TRUSTED,
  tenantId: 'tenant-b',
  userId: 'other-user',
};

interface SignedRequest {
  method: 'GET' | 'POST';
  url: string;
  payload?: unknown;
  identity?: AuthContext & { appId: string };
  nonce?: string;
  timestamp?: number;
  secret?: string;
  platformToken?: string | null;
  deviceId?: string | null;
  idempotencyKey?: string;
}

interface TaskBody {
  taskId: string;
  status: string;
  tenantId: string;
  userId: string;
  steps: unknown[];
  approvals: Array<{ decision?: { decision: string; actor?: string } }>;
  pendingApproval?: { stepIndex: number };
  error?: { code?: string };
}

interface TaskListBody {
  records: Array<Record<string, unknown>>;
  total: number;
  limit: number;
  offset: number;
}

type ApiRuntime = Pick<FakeRuntime, 'app'>;

function rawPayload(payload: unknown): string {
  if (payload === undefined) return '';
  if (typeof payload === 'string') return payload;
  return JSON.stringify(payload);
}

/** 独立实现 Java BFF 的签名算法，避免用生产函数测试自身。 */
function signatureHeaders(request: SignedRequest): Record<string, string> {
  const identity = request.identity ?? TRUSTED;
  const timestamp = request.timestamp ?? Date.now();
  const nonce = request.nonce ?? randomUUID();
  const idempotencyKey = request.idempotencyKey ?? `idem-${nonce}`;
  const platformToken = request.platformToken === undefined ? 'user-jwt' : request.platformToken;
  const deviceId = request.deviceId === undefined ? 'device-1' : request.deviceId;
  const rawBody = rawPayload(request.payload);
  const queryAt = request.url.indexOf('?');
  const rawPath = queryAt < 0 ? request.url : request.url.slice(0, queryAt);
  const rawQuery = queryAt < 0 ? '' : request.url.slice(queryAt + 1);
  const sortedQuery = rawQuery.split('&').sort().join('&');
  const bodyHash = createHash('sha256').update(rawBody, 'utf8').digest('hex');
  const payload = [
    request.method.toUpperCase(),
    rawPath,
    sortedQuery,
    bodyHash,
    String(timestamp),
    nonce,
    identity.appId,
    identity.tenantId,
    identity.userId,
    identity.role,
    platformToken === null
      ? ''
      : createHash('sha256').update(platformToken, 'utf8').digest('hex'),
    deviceId ?? '',
    idempotencyKey,
  ].join('\n') + '\n';
  const signature = createHmac('sha256', request.secret ?? SECRET)
    .update(payload, 'utf8')
    .digest('hex');

  return {
    'X-App-Id': identity.appId,
    'X-Timestamp': String(timestamp),
    'X-Nonce': nonce,
    'X-Signature': signature,
    'X-Tenant-Id': identity.tenantId,
    'X-User-Id': identity.userId,
    'X-User-Role': identity.role,
    ...(platformToken === null ? {} : { 'X-Platform-Token': platformToken }),
    ...(deviceId === null ? {} : { 'X-Device-ID': deviceId }),
    'Idempotency-Key': idempotencyKey,
  };
}

async function signedInject(runtime: ApiRuntime, request: SignedRequest) {
  const rawBody = rawPayload(request.payload);
  return runtime.app.inject({
    method: request.method,
    url: request.url,
    payload: rawBody || undefined,
    headers: {
      ...(rawBody ? { 'Content-Type': 'application/json' } : {}),
      ...signatureHeaders(request),
    },
  });
}

async function secureRuntime(): Promise<FakeRuntime> {
  return createFakeRuntime({ internalAuth: { secret: SECRET, required: true } });
}

async function shutdown(runtime: FakeRuntime): Promise<void> {
  await runtime.app.close();
  await runtime.service.shutdown();
}

async function waitForTask(
  runtime: FakeRuntime,
  taskId: string,
  statuses: string[],
  identity: AuthContext & { appId: string } = TRUSTED,
  timeoutMs = 3000
): Promise<TaskBody> {
  const deadline = Date.now() + timeoutMs;
  let last: TaskBody | undefined;
  while (Date.now() < deadline) {
    const response = await signedInject(runtime, {
      method: 'GET',
      url: `/api/v1/browser/tasks/${taskId}`,
      identity,
    });
    assert.equal(response.statusCode, 200, response.body);
    last = response.json() as TaskBody;
    if (statuses.includes(last.status)) return last;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`任务 ${taskId} 未进入 ${statuses.join('/')}，最后状态=${last?.status}`);
}

async function createAndWait(
  runtime: FakeRuntime,
  payload: Record<string, unknown>,
  status: string,
  identity: AuthContext & { appId: string } = TRUSTED
): Promise<TaskBody> {
  const response = await signedInject(runtime, {
    method: 'POST',
    url: '/api/v1/browser/tasks',
    payload,
    identity,
  });
  assert.equal(response.statusCode, 201, response.body);
  const created = response.json() as { taskId: string };
  return waitForTask(runtime, created.taskId, [status], identity);
}

test('内网验签配置、密钥别名与原始 query 排序契约', () => {
  assert.deepEqual(
    resolveInternalAuthConfig({
      AGENT_INTERNAL_SIGNATURE_SECRET: 'primary-secret',
      API_SECRET_INTERNAL_SERVICE: 'alias-secret',
      AGENT_INTERNAL_SIGNATURE_REQUIRED: 'true',
    }),
    { secret: 'primary-secret', required: true }
  );
  assert.deepEqual(
    resolveInternalAuthConfig({ API_SECRET_INTERNAL_SERVICE: 'alias-secret' }),
    { secret: 'alias-secret', required: false }
  );
  assert.throws(
    () => resolveInternalAuthConfig({ AGENT_INTERNAL_SIGNATURE_REQUIRED: 'true' }),
    (error: unknown) => (error as { code?: string }).code === 'INTERNAL_AUTH_CONFIG_INVALID'
  );
  assert.throws(
    () => resolveInternalAuthConfig({ AGENT_INTERNAL_SIGNATURE_REQUIRED: 'maybe' }),
    (error: unknown) => (error as { code?: string }).code === 'INTERNAL_AUTH_CONFIG_INVALID'
  );

  assert.equal(
    canonicalizeRawQuery('z=2&a=1&a=0&encoded=%2F&plus=a+b'),
    'a=0&a=1&encoded=%2F&plus=a+b&z=2'
  );
  const fields = {
    method: 'post',
    rawPath: '/api/v1/browser/tasks',
    rawQuery: 'b=2&a=1',
    bodyHash: 'a'.repeat(64),
    timestamp: '1700000000000',
    nonce: 'nonce-1',
    appId: 'platform-agent',
    tenantId: 'tenant-a',
    userId: 'trusted-user',
    role: 'ROLE_TENANT_ADMIN',
    platformTokenHash: createHash('sha256').update('user-jwt').digest('hex'),
    deviceId: 'device-1',
    idempotencyKey: 'idem-1',
  };
  assert.equal(
    buildSignaturePayload(fields),
    'POST\n/api/v1/browser/tasks\na=1&b=2\n' +
      `${'a'.repeat(64)}\n1700000000000\nnonce-1\nplatform-agent\n` +
      'tenant-a\ntrusted-user\nROLE_TENANT_ADMIN\n' +
      `${createHash('sha256').update('user-jwt').digest('hex')}\ndevice-1\nidem-1\n`
  );

  const javaSecret = '0123456789abcdef0123456789abcdef';
  const javaBody = '{"message":"hi"}';
  const javaPayload = buildSignaturePayload({
    method: 'POST',
    rawPath: '/chat',
    rawQuery: 'b=2&a=1',
    bodyHash: createHash('sha256').update(javaBody).digest('hex'),
    timestamp: '1700000000000',
    nonce: 'nonce-123',
    appId: 'platform-agent',
    tenantId: 'tenant-1',
    userId: 'user-1',
    role: 'admin',
    platformTokenHash: createHash('sha256').update('user-jwt').digest('hex'),
    deviceId: 'device-1',
    idempotencyKey: 'idem-1',
  });
  assert.equal(
    createHmac('sha256', javaSecret).update(javaPayload, 'utf8').digest('hex'),
    '39aabe757f716509b1406f13cf6a361825e8392e4bea0494ad26b1fe7c88d708'
  );

  const emptyBody = createHash('sha256').update('').digest('hex');
  const emptyPayload = buildSignaturePayload({
    method: 'GET',
    rawPath: '/chat',
    rawQuery: 'b=2&&a=1&',
    bodyHash: emptyBody,
    timestamp: '1700000000000',
    nonce: 'nonce-123',
    appId: 'platform-agent',
    tenantId: 'tenant-1',
    userId: 'user-1',
    role: 'admin',
    platformTokenHash: '',
    deviceId: '',
    idempotencyKey: '',
  });
  assert.equal(
    createHmac('sha256', javaSecret).update(emptyPayload, 'utf8').digest('hex'),
    'a1bc05fc3df040b1e1a864c7b4472485a9c95711a822d25689aa42a47bf13c4e'
  );
});

test('验签入口按来源限流，超限返回 429', async () => {
  const app = Fastify();
  await registerInternalAuth(app, { secret: SECRET, required: true }, undefined, {
    rateLimit: { max: 1, timeWindow: '1 minute' },
  });
  app.get('/api/v1/browser/tasks', async () => ({ ok: true }));
  try {
    const first = await signedInject({ app }, {
      method: 'GET',
      url: '/api/v1/browser/tasks',
    });
    assert.equal(first.statusCode, 200);
    const limited = await signedInject({ app }, {
      method: 'GET',
      url: '/api/v1/browser/tasks',
    });
    assert.equal(limited.statusCode, 429);
  } finally {
    await app.close();
  }
});

test('强制验签：healthz 公开，缺失/格式错误签名 401，时间戳越界 401', async () => {
  const runtime = await secureRuntime();
  try {
    const health = await runtime.app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(health.statusCode, 200);

    for (const url of [
      '/api/v1/browser/tools',
      '/api/v1/browser/workflows',
      '/api/v1/browser/capabilities',
      '/api/v1/browser/tasks',
    ]) {
      const response = await runtime.app.inject({ method: 'GET', url });
      assert.equal(response.statusCode, 401, `${url}: ${response.body}`);
      assert.equal((response.json() as { error: { code: string } }).error.code, 'INTERNAL_AUTH_MISSING');
    }
    const unsignedCreate = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/browser/tasks',
      payload: taskPayload(),
    });
    assert.equal(unsignedCreate.statusCode, 401);
    const unsignedInvalidJson = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/browser/tasks',
      payload: '{"broken":',
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(unsignedInvalidJson.statusCode, 401, unsignedInvalidJson.body);

    const malformedHeaders = signatureHeaders({
      method: 'GET',
      url: '/api/v1/browser/tools',
      nonce: 'malformed-signature',
    });
    malformedHeaders['X-Signature'] = 'not-a-signature';
    const malformed = await runtime.app.inject({
      method: 'GET',
      url: '/api/v1/browser/tools',
      headers: malformedHeaders,
    });
    assert.equal(malformed.statusCode, 401, malformed.body);
    assert.equal(
      (malformed.json() as { error: { code: string } }).error.code,
      'INTERNAL_AUTH_SIGNATURE_INVALID'
    );

    for (const timestamp of [Date.now() - 600_001, Date.now() + 600_001]) {
      const stale = await signedInject(runtime, {
        method: 'GET',
        url: '/api/v1/browser/tools',
        timestamp,
      });
      assert.equal(stale.statusCode, 401, stale.body);
      assert.equal(
        (stale.json() as { error: { code: string } }).error.code,
        'INTERNAL_AUTH_TIMESTAMP_INVALID'
      );
    }

    const capabilities = await signedInject(runtime, {
      method: 'GET',
      url: '/api/v1/browser/capabilities?z=last&a=first&m=middle',
    });
    assert.equal(capabilities.statusCode, 200, capabilities.body);
    const body = capabilities.json() as {
      tools: unknown[];
      workflows: unknown[];
      approvalRequiredForSensitiveActions: boolean;
    };
    assert.ok(body.tools.length > 0);
    assert.ok(body.workflows.length > 0);
    assert.equal(body.approvalRequiredForSensitiveActions, true);
  } finally {
    await shutdown(runtime);
  }
});

test('真实 HTTP 监听：验签后的原始 JSON 可正常创建任务', async () => {
  const runtime = await secureRuntime();
  try {
    await runtime.app.listen({ port: 0, host: '127.0.0.1' });
    const address = runtime.app.server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const rawBody = JSON.stringify(taskPayload());
    const response = await fetch(`${base}/api/v1/browser/tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...signatureHeaders({
          method: 'POST',
          url: '/api/v1/browser/tasks',
          payload: rawBody,
        }),
      },
      body: rawBody,
    });
    const responseBody = await response.text();
    assert.equal(response.status, 201, responseBody);
    const created = JSON.parse(responseBody) as { taskId: string };
    assert.ok(created.taskId);
  } finally {
    await shutdown(runtime);
  }
});

test('签名覆盖原始 body/tenant/user；篡改 403，可信身份覆盖客户端字段', async () => {
  const runtime = await secureRuntime();
  try {
    const original = taskPayload({ tenantId: 'spoofed-tenant', userId: 'spoofed-user' });
    const rawBody = JSON.stringify(original);
    const headers = signatureHeaders({
      method: 'POST',
      url: '/api/v1/browser/tasks',
      payload: rawBody,
      nonce: 'body-tamper-nonce',
    });
    const tampered = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/browser/tasks',
      payload: JSON.stringify({
        ...original,
        target: { ...(original.target as Record<string, unknown>), url: 'http://127.0.0.1:4310/tampered' },
      }),
      headers: { 'Content-Type': 'application/json', ...headers },
    });
    assert.equal(tampered.statusCode, 403, tampered.body);
    assert.equal(
      (tampered.json() as { error: { code: string } }).error.code,
      'INTERNAL_SIGNATURE_INVALID'
    );
    const tamperedInvalidJson = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/browser/tasks',
      payload: '{"broken":',
      headers: { 'Content-Type': 'application/json', ...headers },
    });
    assert.equal(tamperedInvalidJson.statusCode, 403, tamperedInvalidJson.body);

    for (const header of [
      'X-Tenant-Id',
      'X-User-Id',
      'X-User-Role',
      'X-Platform-Token',
      'X-Device-ID',
      'Idempotency-Key',
    ]) {
      const signedHeaders = signatureHeaders({
        method: 'POST',
        url: '/api/v1/browser/tasks',
        payload: rawBody,
        nonce: `${header}-tamper`,
      });
      const response = await runtime.app.inject({
        method: 'POST',
        url: '/api/v1/browser/tasks',
        payload: rawBody,
        headers: { 'Content-Type': 'application/json', ...signedHeaders, [header]: 'tampered' },
      });
      assert.equal(response.statusCode, 403, `${header}: ${response.body}`);
    }

    const duplicateHeaders = signatureHeaders({
      method: 'GET',
      url: '/api/v1/browser/tools',
    });
    const duplicate = await runtime.app.inject({
      method: 'GET',
      url: '/api/v1/browser/tools',
      headers: { ...duplicateHeaders, 'X-App-Id': ['platform-agent', 'other-app'] },
    });
    assert.equal(duplicate.statusCode, 401, duplicate.body);
    assert.equal(
      (duplicate.json() as { error: { code: string } }).error.code,
      'INTERNAL_AUTH_DUPLICATE_HEADER'
    );

    const omittedOptional = await signedInject(runtime, {
      method: 'GET',
      url: '/api/v1/browser/tools',
      platformToken: null,
      deviceId: null,
      idempotencyKey: '',
    });
    assert.equal(omittedOptional.statusCode, 200, omittedOptional.body);

    // 失败验签不能先消费 nonce；同一原文随后应成功。
    const corrected = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/browser/tasks',
      payload: rawBody,
      headers: { 'Content-Type': 'application/json', ...headers },
    });
    assert.equal(corrected.statusCode, 201, corrected.body);
    const created = corrected.json() as { taskId: string };
    const trusted = await waitForTask(runtime, created.taskId, ['COMPLETED']);
    assert.equal(trusted.tenantId, TRUSTED.tenantId);
    assert.equal(trusted.userId, TRUSTED.userId);

    const withoutIdentity = taskPayload();
    delete withoutIdentity.tenantId;
    delete withoutIdentity.userId;
    const omitted = await createAndWait(runtime, withoutIdentity, 'COMPLETED');
    assert.equal(omitted.tenantId, TRUSTED.tenantId);
    assert.equal(omitted.userId, TRUSTED.userId);
  } finally {
    await shutdown(runtime);
  }
});

test('AuthContext 携带可选安全头但任务持久化与 API 不输出 token', async () => {
  const runtime = await secureRuntime();
  let captured: AuthContext | undefined;
  runtime.app.addHook('preHandler', async (request) => {
    captured = request.authContext;
  });
  try {
    const probe = await signedInject(runtime, {
      method: 'GET',
      url: '/api/v1/browser/tools',
      platformToken: 'user-jwt',
      deviceId: 'device-1',
      idempotencyKey: 'idem-context',
    });
    assert.equal(probe.statusCode, 200, probe.body);
    assert.equal(captured?.platformToken, 'user-jwt');
    assert.equal(captured?.deviceId, 'device-1');
    assert.equal(captured?.idempotencyKey, 'idem-context');

    const created = await signedInject(runtime, {
      method: 'POST',
      url: '/api/v1/browser/tasks',
      payload: taskPayload(),
      platformToken: 'user-jwt',
    });
    assert.equal(created.statusCode, 201, created.body);
    const taskId = (created.json() as { taskId: string }).taskId;
    await waitForTask(runtime, taskId, ['COMPLETED']);
    const persisted = JSON.stringify(await runtime.repository.loadAll());
    assert.equal(persisted.includes('user-jwt'), false);
    assert.equal(persisted.includes('platformToken'), false);
    const publicBody = await signedInject(runtime, {
      method: 'GET',
      url: `/api/v1/browser/tasks/${taskId}`,
    });
    assert.equal(publicBody.body.includes('user-jwt'), false);
  } finally {
    await shutdown(runtime);
  }
});

test('nonce 重放返回 409；file/memory TTL 与无 repository 进程内防重放', async () => {
  const runtime = await secureRuntime();
  const fallbackApp = await createApiApp({
    service: runtime.service,
    workflows: createDefaultWorkflowRegistry(),
    logger: createSilentLogger(),
    artifacts: new TaskArtifacts(runtime.artifactsDir),
    internalAuth: { secret: SECRET, required: true },
  });
  try {
    const first = await signedInject(runtime, {
      method: 'GET',
      url: '/api/v1/browser/capabilities',
      nonce: 'single-use-nonce',
    });
    assert.equal(first.statusCode, 200, first.body);
    const replay = await signedInject(runtime, {
      method: 'GET',
      url: '/api/v1/browser/tools',
      nonce: 'single-use-nonce',
    });
    assert.equal(replay.statusCode, 409, replay.body);
    assert.equal(
      (replay.json() as { error: { code: string } }).error.code,
      'INTERNAL_AUTH_NONCE_REPLAY'
    );

    const shortLived = new Date(Date.now() + 20);
    assert.equal(await runtime.repository.consumeNonce?.('file-nonce', shortLived), true);
    assert.equal(await runtime.repository.consumeNonce?.('file-nonce', shortLived), false);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(await runtime.repository.consumeNonce?.('file-nonce', shortLived), true);

    const memory = new MemoryTaskRepository();
    const memoryExpiry = new Date(Date.now() + 100);
    assert.equal(await memory.consumeNonce('memory-nonce', memoryExpiry), true);
    assert.equal(await memory.consumeNonce('memory-nonce', memoryExpiry), false);
    await new Promise((resolve) => setTimeout(resolve, 130));
    assert.equal(await memory.consumeNonce('memory-nonce', memoryExpiry), true);
    await memory.close();

    const fallbackFirst = await signedInject({ app: fallbackApp }, {
      method: 'GET',
      url: '/api/v1/browser/tools',
      nonce: 'fallback-nonce',
    });
    assert.equal(fallbackFirst.statusCode, 200, fallbackFirst.body);
    const fallbackReplay = await signedInject({ app: fallbackApp }, {
      method: 'GET',
      url: '/api/v1/browser/tools',
      nonce: 'fallback-nonce',
    });
    assert.equal(fallbackReplay.statusCode, 409, fallbackReplay.body);
  } finally {
    await fallbackApp.close();
    await shutdown(runtime);
  }
});

test('跨租户读/steps/审批/取消均 403，审批 actor 使用可信 userId', async () => {
  const runtime = await secureRuntime();
  try {
    const waiting = await createAndWait(
      runtime,
      taskPayload({ executionMode: 'require_approval' }),
      'WAITING_APPROVAL'
    );

    for (const request of [
      { method: 'GET' as const, url: `/api/v1/browser/tasks/${waiting.taskId}` },
      { method: 'GET' as const, url: `/api/v1/browser/tasks/${waiting.taskId}/steps` },
      { method: 'POST' as const, url: `/api/v1/browser/tasks/${waiting.taskId}/approve`, payload: {} },
      { method: 'POST' as const, url: `/api/v1/browser/tasks/${waiting.taskId}/reject`, payload: {} },
      { method: 'POST' as const, url: `/api/v1/browser/tasks/${waiting.taskId}/cancel` },
    ]) {
      const response = await signedInject(runtime, { ...request, identity: OTHER_TENANT });
      assert.equal(response.statusCode, 403, `${request.method} ${request.url}: ${response.body}`);
      assert.equal(
        (response.json() as { error: { code: string } }).error.code,
        'TENANT_ACCESS_DENIED'
      );
    }

    await assert.rejects(
      runtime.service.assertTenant(waiting.taskId, OTHER_TENANT.tenantId),
      (error: unknown) => (error as { code?: string }).code === 'TENANT_ACCESS_DENIED'
    );
    assert.equal(
      (await runtime.service.assertTenant(waiting.taskId, TRUSTED.tenantId)).taskId,
      waiting.taskId
    );

    const approved = await signedInject(runtime, {
      method: 'POST',
      url: `/api/v1/browser/tasks/${waiting.taskId}/approve`,
      payload: { actor: 'spoofed-actor', tenantId: 'tenant-b', userId: 'spoofed-user' },
    });
    assert.equal(approved.statusCode, 200, approved.body);
    const done = await waitForTask(runtime, waiting.taskId, ['COMPLETED']);
    assert.equal(done.approvals[0].decision?.decision, 'approved');
    assert.equal(done.approvals[0].decision?.actor, TRUSTED.userId);

    const rejected = await createAndWait(
      runtime,
      taskPayload({ executionMode: 'require_approval' }),
      'WAITING_APPROVAL'
    );
    const reject = await signedInject(runtime, {
      method: 'POST',
      url: `/api/v1/browser/tasks/${rejected.taskId}/reject`,
      payload: { actor: 'spoofed-actor' },
    });
    assert.equal(reject.statusCode, 200, reject.body);
    const cancelled = await waitForTask(runtime, rejected.taskId, ['CANCELLED']);
    assert.equal(cancelled.approvals[0].decision?.decision, 'rejected');
    assert.equal(cancelled.approvals[0].decision?.actor, TRUSTED.userId);
  } finally {
    await shutdown(runtime);
  }
});

test('任务列表按租户/状态过滤、分页，并且不返回大 steps', async () => {
  const runtime = await secureRuntime();
  try {
    const waitingIds: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const task = await createAndWait(
        runtime,
        taskPayload({ executionMode: 'require_approval' }),
        'WAITING_APPROVAL'
      );
      waitingIds.push(task.taskId);
    }
    const otherIds: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const task = await createAndWait(
        runtime,
        taskPayload({ executionMode: 'require_approval' }),
        'WAITING_APPROVAL',
        OTHER_TENANT
      );
      otherIds.push(task.taskId);
    }
    const completed = await createAndWait(runtime, taskPayload(), 'COMPLETED');

    const firstPage = await signedInject(runtime, {
      method: 'GET',
      url: '/api/v1/browser/tasks?status=WAITING_APPROVAL&limit=2&offset=0',
    });
    assert.equal(firstPage.statusCode, 200, firstPage.body);
    const page1 = firstPage.json() as TaskListBody;
    assert.equal(page1.total, 3);
    assert.equal(page1.limit, 2);
    assert.equal(page1.offset, 0);
    assert.equal(page1.records.length, 2);

    const secondPage = await signedInject(runtime, {
      method: 'GET',
      url: '/api/v1/browser/tasks?status=WAITING_APPROVAL&limit=2&offset=2',
    });
    assert.equal(secondPage.statusCode, 200, secondPage.body);
    const page2 = secondPage.json() as TaskListBody;
    assert.equal(page2.total, 3);
    assert.equal(page2.records.length, 1);
    assert.equal(
      page1.records.some((record) => record.taskId === page2.records[0].taskId),
      false
    );
    assert.deepEqual(
      new Set([...page1.records, ...page2.records].map((record) => record.taskId)),
      new Set(waitingIds)
    );

    for (const record of [...page1.records, ...page2.records]) {
      assert.equal(record.status, 'WAITING_APPROVAL');
      assert.ok(record.pendingApproval);
      for (const field of ['steps', 'approvals', 'input', 'tenantId', 'userId', 'totals']) {
        assert.equal(field in record, false, `${field} 不应出现在任务摘要中`);
      }
      for (const field of [
        'taskId',
        'taskType',
        'status',
        'target',
        'executionMode',
        'createdAt',
        'updatedAt',
      ]) {
        assert.equal(field in record, true, `${field} 应出现在任务摘要中`);
      }
    }

    const completedList = await signedInject(runtime, {
      method: 'GET',
      url: '/api/v1/browser/tasks?status=COMPLETED',
    });
    assert.equal(completedList.statusCode, 200, completedList.body);
    const completedPage = completedList.json() as TaskListBody;
    assert.equal(completedPage.total, 1);
    assert.equal(completedPage.records[0].taskId, completed.taskId);
    assert.equal(completedPage.limit, 20);
    assert.equal(completedPage.offset, 0);

    const allIds = new Set<string>();
    for (const offset of [0, 2]) {
      const response = await signedInject(runtime, {
        method: 'GET',
        url: `/api/v1/browser/tasks?limit=2&offset=${offset}`,
      });
      assert.equal(response.statusCode, 200, response.body);
      const page = response.json() as TaskListBody;
      assert.equal(page.total, 4);
      for (const record of page.records) allIds.add(String(record.taskId));
    }
    assert.deepEqual(allIds, new Set([...waitingIds, completed.taskId]));
    assert.equal([...allIds].some((taskId) => otherIds.includes(taskId)), false);

    const otherList = await signedInject(runtime, {
      method: 'GET',
      url: '/api/v1/browser/tasks',
      identity: OTHER_TENANT,
    });
    assert.equal(otherList.statusCode, 200, otherList.body);
    assert.deepEqual(
      new Set((otherList.json() as TaskListBody).records.map((record) => record.taskId)),
      new Set(otherIds)
    );

    for (const query of [
      'limit=0',
      'limit=101',
      'limit=1.5',
      'offset=-1',
      'status=UNKNOWN',
    ]) {
      const invalid = await signedInject(runtime, {
        method: 'GET',
        url: `/api/v1/browser/tasks?${query}`,
      });
      assert.equal(invalid.statusCode, 400, `${query}: ${invalid.body}`);
    }
  } finally {
    await shutdown(runtime);
  }
});

test('关闭强制验签保留独立调用；列表可显式按 X-Tenant-Id 过滤', async () => {
  const runtime = await createFakeRuntime();
  try {
    const created = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/browser/tasks',
      payload: taskPayload({ tenantId: 'legacy-tenant', userId: 'legacy-user' }),
      headers: { 'Idempotency-Key': `legacy-${randomUUID()}` },
    });
    assert.equal(created.statusCode, 201, created.body);
    const taskId = (created.json() as { taskId: string }).taskId;
    const fetched = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/browser/tasks/${taskId}`,
    });
    assert.equal(fetched.statusCode, 200, fetched.body);
    assert.equal((fetched.json() as TaskBody).tenantId, 'legacy-tenant');
    assert.equal((fetched.json() as TaskBody).userId, 'legacy-user');

    await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/browser/tasks',
      payload: taskPayload({ tenantId: 'other-legacy-tenant' }),
      headers: { 'Idempotency-Key': `legacy-${randomUUID()}` },
    });
    const list = await runtime.app.inject({
      method: 'GET',
      url: '/api/v1/browser/tasks',
      headers: { 'X-Tenant-Id': 'legacy-tenant' },
    });
    assert.equal(list.statusCode, 200, list.body);
    const body = list.json() as TaskListBody;
    assert.equal(body.total, 1);
    assert.equal(body.records[0].taskId, taskId);

    const missingTenant = await runtime.app.inject({
      method: 'GET',
      url: '/api/v1/browser/tasks',
    });
    assert.equal(missingTenant.statusCode, 400, missingTenant.body);
  } finally {
    await shutdown(runtime);
  }
});

test(
  'Postgres 多实例 nonce 与幂等原子消费：并发只允许一个，过期后可重用',
  { timeout: 60_000 },
  async (t) => {
    const dsn = process.env.BROWSER_AGENT_PG_DSN;
    if (!dsn) {
      t.skip('未设置 BROWSER_AGENT_PG_DSN，跳过 Postgres nonce/幂等集成测试');
      return;
    }

    const baseUrl = new URL(dsn);
    const database = decodeURIComponent(baseUrl.pathname.replace(/^\//, ''));
    if (database !== 'db_browser_agent') {
      throw new Error(`DSN 必须指向 db_browser_agent，当前为「${database}」`);
    }

    const admin = new Pool({ connectionString: dsn, max: 1 });
    try {
      await admin.query('SELECT 1');
    } catch (error) {
      await admin.end().catch(() => undefined);
      t.skip(`Postgres 不可用：${(error as Error).message}`);
      return;
    }

    const schema = `browser_agent_nonce_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const schemaDsn = new URL(dsn);
    schemaDsn.searchParams.set('options', `-c search_path="${schema}"`);
    const logger = createSilentLogger();
    const firstConnection = new PostgresConnection(schemaDsn.toString());
    const secondConnection = new PostgresConnection(schemaDsn.toString());
    const first = new PostgresTaskRepository(firstConnection, logger);
    const second = new PostgresTaskRepository(secondConnection, logger);
    let dropped = false;

    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      await first.init();
      await second.init();

      const nonce = randomUUID();
      const expiresAt = new Date(Date.now() + 60_000);
      const results = await Promise.all([
        first.consumeNonce(nonce, expiresAt),
        second.consumeNonce(nonce, expiresAt),
      ]);
      assert.equal(results.filter(Boolean).length, 1);
      assert.equal(await first.consumeNonce(nonce, expiresAt), false);
      assert.equal(await first.consumeNonce(nonce, new Date(Date.now() - 1)), false);

      const expiredNonce = randomUUID();
      const alreadyExpired = new Date(Date.now() - 1);
      assert.equal(await first.consumeNonce(expiredNonce, alreadyExpired), true);
      assert.equal(await second.consumeNonce(expiredNonce, alreadyExpired), true);

      const idempotencyKey = `pg-idem-${randomUUID()}`;
      const requestHash = 'c'.repeat(64);
      const makeTask = (): TaskRecord => {
        const now = new Date().toISOString();
        return {
          taskId: `task-${randomUUID()}`,
          taskType: 'actions.run',
          tenantId: 'pg-idem-tenant',
          userId: 'pg-idem-user',
          target: { system: 'fixture', url: 'http://127.0.0.1:4310' },
          input: { actions: [] },
          executionMode: 'auto',
          status: 'PENDING',
          createdAt: now,
          updatedAt: now,
          steps: [],
          policyViolations: [],
          approvals: [],
          cancelRequested: false,
        };
      };
      const idemOptions = { tenantId: 'pg-idem-tenant', idempotencyKey, requestHash };
      const [createdA, createdB] = await Promise.all([
        first.createOnce(makeTask(), idemOptions),
        second.createOnce(makeTask(), idemOptions),
      ]);
      assert.equal([createdA, createdB].filter((result) => !result.replayed).length, 1);
      assert.equal(createdA.task.taskId, createdB.task.taskId);
      const original = createdA.replayed ? createdB.task : createdA.task;
      await first.save({ ...original, status: 'COMPLETED' });
      const replay = await second.createOnce(makeTask(), idemOptions);
      assert.equal(replay.replayed, true);
      assert.equal(replay.task.status, 'COMPLETED');
      await assert.rejects(
        first.createOnce(makeTask(), { ...idemOptions, requestHash: 'd'.repeat(64) }),
        (error: unknown) => (error as { code?: string }).code === 'IDEMPOTENCY_KEY_REUSED'
      );
      const otherTenant = await second.createOnce(makeTask(), {
        ...idemOptions,
        tenantId: 'pg-idem-other-tenant',
      });
      assert.equal(otherTenant.replayed, false);
    } finally {
      await first.close().catch(() => undefined);
      await second.close().catch(() => undefined);
      for (let attempt = 0; attempt < 5 && !dropped; attempt += 1) {
        try {
          await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
          dropped = true;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      await admin.end().catch(() => undefined);
      if (!dropped) throw new Error(`临时 schema ${schema} 清理失败`);
    }
  }
);
