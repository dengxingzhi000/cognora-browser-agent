import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createSilentLogger } from '../src/observability/logger.js';
import {
  FileTaskRepository,
  MemoryTaskRepository,
} from '../src/persistence/file-repository.js';
import { ResilientTaskRepository } from '../src/persistence/factory.js';
import type { TaskRepository } from '../src/persistence/types.js';
import { computeTaskRequestHash } from '../src/tasks/task-idempotency.js';
import type { CreateTaskRequest, TaskRecord } from '../src/tasks/task-types.js';
import { createFakeRuntime, taskPayload, waitForTaskStatus, type FakeRuntime } from './helpers/fake-runtime.js';

const REQUEST_HASH = 'a'.repeat(64);
const OTHER_HASH = 'b'.repeat(64);
const IDEMPOTENCY_KEY = 'create-key_1.2:3';

function repoTask(taskId = `task-${randomUUID()}`): TaskRecord {
  const now = new Date().toISOString();
  return {
    taskId,
    taskType: 'actions.run',
    tenantId: 'tenant-a',
    userId: 'user-1',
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
}

function requestHash(task: TaskRecord): string {
  return computeTaskRequestHash({
    taskType: task.taskType,
    tenantId: task.tenantId,
    userId: task.userId,
    target: task.target,
    input: task.input,
    executionMode: task.executionMode,
  });
}

async function shutdown(runtime: FakeRuntime): Promise<void> {
  await runtime.app.close();
  await runtime.service.shutdown();
}

test('请求 hash 使用规范化业务字段：对象键顺序无关，租户由幂等键隔离', () => {
  const request: CreateTaskRequest = {
    taskType: 'actions.run',
    tenantId: 'tenant-a',
    userId: 'user-1',
    target: { system: 'fixture', url: 'http://127.0.0.1:4310' },
    input: { z: 1, nested: { b: 2, a: 1 }, actions: [] },
    executionMode: 'auto',
  };
  const reordered: CreateTaskRequest = {
    ...request,
    tenantId: 'tenant-b',
    target: { url: request.target.url, system: request.target.system },
    input: { actions: [], nested: { a: 1, b: 2 }, z: 1 },
  };
  assert.equal(computeTaskRequestHash(request), computeTaskRequestHash(reordered));
  assert.notEqual(
    computeTaskRequestHash(request),
    computeTaskRequestHash({ ...request, userId: 'user-2' })
  );
  assert.notEqual(
    computeTaskRequestHash(request),
    computeTaskRequestHash({ ...request, executionMode: 'require_approval' })
  );
});

test('Memory createOnce：同 key 同 hash 回放当前状态，异 hash 409，跨租户隔离', async () => {
  const repository = new MemoryTaskRepository();
  try {
    const task = repoTask();
    const options = {
      tenantId: task.tenantId,
      idempotencyKey: IDEMPOTENCY_KEY,
      requestHash: requestHash(task),
    };
    const first = await repository.createOnce(task, options);
    assert.equal(first.replayed, false);
    assert.equal(first.task.taskId, task.taskId);

    await repository.save({ ...task, status: 'COMPLETED', steps: [] });
    const replay = await repository.createOnce(repoTask(), options);
    assert.equal(replay.replayed, true);
    assert.equal(replay.task.taskId, task.taskId);
    assert.equal(replay.task.status, 'COMPLETED');

    await assert.rejects(
      repository.createOnce(repoTask(), { ...options, requestHash: OTHER_HASH }),
      (error: unknown) => {
        const appError = error as { code?: string; statusCode?: number };
        return appError.code === 'IDEMPOTENCY_KEY_REUSED' && appError.statusCode === 409;
      }
    );

    const otherTenant = await repository.createOnce(repoTask(), {
      ...options,
      tenantId: 'tenant-b',
    });
    assert.equal(otherTenant.replayed, false);
    assert.notEqual(otherTenant.task.taskId, task.taskId);
  } finally {
    await repository.close();
  }
});

test('File createOnce：单实例串行化并发预留，重启后从索引重建', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-agent-idem-'));
  const logger = createSilentLogger();
  let repository = new FileTaskRepository(root, logger);
  try {
    await repository.init();
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        repository.createOnce(repoTask(), {
          tenantId: 'tenant-a',
          idempotencyKey: IDEMPOTENCY_KEY,
          requestHash: REQUEST_HASH,
        })
      )
    );
    assert.equal(results.filter((result) => !result.replayed).length, 1);
    assert.equal(new Set(results.map((result) => result.task.taskId)).size, 1);

    const original = results[0].task;
    await repository.save({ ...original, status: 'FAILED' });
    await repository.close();
    repository = new FileTaskRepository(root, logger);
    await repository.init();

    const replay = await repository.createOnce(repoTask(), {
      tenantId: original.tenantId,
      idempotencyKey: IDEMPOTENCY_KEY,
      requestHash: REQUEST_HASH,
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.task.taskId, original.taskId);
    assert.equal(replay.task.status, 'FAILED');
  } finally {
    await repository.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ResilientTaskRepository：Postgres createOnce 运行期故障返回 503 且不写 file', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-agent-idem-fallback-'));
  const logger = createSilentLogger();
  const fallback = new FileTaskRepository(root, logger);
  await fallback.init();
  const primary = {
    driver: 'postgres',
    supportsLeases: true,
    init: async () => undefined,
    loadAll: async () => [],
    save: async () => undefined,
    close: async () => undefined,
    createOnce: async () => {
      throw new Error('connection terminated');
    },
  } as TaskRepository;
  const repository = new ResilientTaskRepository(primary, fallback, logger);
  try {
    await assert.rejects(
      repository.createOnce(repoTask(), {
        tenantId: 'tenant-a',
        idempotencyKey: IDEMPOTENCY_KEY,
        requestHash: REQUEST_HASH,
      }),
      (error: unknown) => {
        const appError = error as { code?: string; statusCode?: number };
        return appError.code === 'TASK_STORAGE_UNAVAILABLE' && appError.statusCode === 503;
      }
    );
    assert.deepEqual(await fallback.loadAll(), []);
  } finally {
    await repository.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('API 创建必须提供合法且唯一的 Idempotency-Key', async () => {
  const runtime = await createFakeRuntime();
  try {
    for (const key of [undefined, 'short', 'has space', 'x'.repeat(129), 'bad/key']) {
      const response = await runtime.app.inject({
        method: 'POST',
        url: '/api/v1/browser/tasks',
        payload: taskPayload(),
        headers: key === undefined ? {} : { 'Idempotency-Key': key },
      });
      assert.equal(response.statusCode, 400, `${String(key)}: ${response.body}`);
      assert.equal(
        (response.json() as { error: { code: string } }).error.code,
        'IDEMPOTENCY_KEY_INVALID'
      );
    }
    const duplicate = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/browser/tasks',
      payload: taskPayload(),
      headers: { 'Idempotency-Key': [IDEMPOTENCY_KEY, 'other-key'] },
    });
    assert.equal(duplicate.statusCode, 400, duplicate.body);
    assert.equal(runtime.store.size(), 0);
  } finally {
    await shutdown(runtime);
  }
});

test('API 幂等：并发同请求只建一个任务，回放返回当前状态且不重复执行', async () => {
  const runtime = await createFakeRuntime({ concurrency: 1 });
  try {
    const payload = taskPayload({ executionMode: 'require_approval' });
    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        runtime.app.inject({
          method: 'POST',
          url: '/api/v1/browser/tasks',
          payload,
          headers: { 'Idempotency-Key': IDEMPOTENCY_KEY },
        })
      )
    );
    assert.ok(responses.every((response) => response.statusCode === 201), responses.map((r) => r.body).join('\n'));
    const created = responses.map((response) => response.json() as { taskId: string; status: string });
    assert.equal(new Set(created.map((item) => item.taskId)).size, 1);
    assert.equal(responses.filter((response) => response.headers['idempotency-replayed'] === 'true').length, 7);
    assert.equal(runtime.store.size(), 1);

    const taskId = created[0].taskId;
    const waiting = await waitForTaskStatus(runtime, taskId, ['WAITING_APPROVAL']);
    const replay = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/browser/tasks',
      payload,
      headers: { 'Idempotency-Key': IDEMPOTENCY_KEY },
    });
    assert.equal(replay.statusCode, 201, replay.body);
    assert.equal(replay.headers['idempotency-replayed'], 'true');
    assert.equal((replay.json() as { status: string }).status, 'WAITING_APPROVAL');
    assert.equal((waiting.approvals as unknown[]).length, 1);

    const different = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/browser/tasks',
      payload: taskPayload({ input: { holdMs: 1 } }),
      headers: { 'Idempotency-Key': IDEMPOTENCY_KEY },
    });
    assert.equal(different.statusCode, 409, different.body);
    assert.equal(
      (different.json() as { error: { code: string } }).error.code,
      'IDEMPOTENCY_KEY_REUSED'
    );

    const otherTenant = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/browser/tasks',
      payload: taskPayload({ tenantId: 'tenant-b', executionMode: 'require_approval' }),
      headers: { 'Idempotency-Key': IDEMPOTENCY_KEY },
    });
    assert.equal(otherTenant.statusCode, 201, otherTenant.body);
    assert.notEqual((otherTenant.json() as { taskId: string }).taskId, taskId);
    assert.equal(otherTenant.headers['idempotency-replayed'], undefined);
  } finally {
    await shutdown(runtime);
  }
});

test('API 幂等 hash 忽略 input 键顺序，任务完成后回放不重跑', async () => {
  const runtime = await createFakeRuntime();
  try {
    const actions = (taskPayload().input as { actions: unknown[] }).actions;
    const firstPayload = taskPayload({ input: { holdMs: 0, actions } });
    const first = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/browser/tasks',
      payload: firstPayload,
      headers: { 'Idempotency-Key': IDEMPOTENCY_KEY },
    });
    assert.equal(first.statusCode, 201, first.body);
    const taskId = (first.json() as { taskId: string }).taskId;
    const completed = await waitForTaskStatus(runtime, taskId, ['COMPLETED']);
    const startedAt = (completed.steps as Array<{ startedAt: string }>).map((step) => step.startedAt);

    const reordered = taskPayload({ input: { actions, holdMs: 0 } });
    const replay = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/browser/tasks',
      payload: reordered,
      headers: { 'Idempotency-Key': IDEMPOTENCY_KEY },
    });
    assert.equal(replay.statusCode, 201, replay.body);
    assert.equal(replay.headers['idempotency-replayed'], 'true');
    assert.equal((replay.json() as { taskId: string; status: string }).taskId, taskId);
    assert.equal((replay.json() as { status: string }).status, 'COMPLETED');
    const current = await waitForTaskStatus(runtime, taskId, ['COMPLETED']);
    assert.deepEqual(
      (current.steps as Array<{ startedAt: string }>).map((step) => step.startedAt),
      startedAt
    );
    assert.equal(runtime.store.size(), 1);
  } finally {
    await shutdown(runtime);
  }
});
