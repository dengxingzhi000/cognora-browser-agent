import fs from 'node:fs';
import path from 'node:path';

import { IdempotencyKeyReusedError, TaskStorageUnavailableError } from '../core/errors.js';
import type { Logger } from '../observability/logger.js';
import {
  IDEMPOTENCY_TTL_MS,
  idempotencyMapKey,
  validateIdempotencyKey,
  validateRequestHash,
} from '../tasks/task-idempotency.js';
import type { TaskRecord } from '../tasks/task-types.js';
import type {
  CreateOnceOptions,
  CreateOnceResult,
  SessionStateKey,
  SessionStateRepository,
  StorageStateInput,
  TaskRepository,
} from './types.js';

interface IdempotencyEntry {
  tenantId: string;
  key: string;
  taskId: string;
  requestHash: string;
  createdAt: string;
  expiresAt: string;
}

function sanitizeSegment(value: string, fallback: string): string {
  const safe = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+$/, '_')
    .slice(0, 80);
  return safe || fallback;
}

function writeAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.tmp`;
  fs.writeFileSync(temp, content, 'utf8');
  fs.renameSync(temp, filePath);
}

/** 单实例 nonce TTL set；检查与写入同步完成，进程内不存在并发重放窗口。 */
class ProcessNonceSet {
  private readonly expiresAt = new Map<string, number>();
  private readonly timers = new Map<string, NodeJS.Timeout>();

  consume(nonce: string, expiresAt: Date): boolean {
    if (!nonce) return false;
    const expiry = expiresAt.getTime();
    if (!Number.isFinite(expiry)) throw new TypeError('nonce expiresAt 必须是合法日期');

    const now = Date.now();
    const existing = this.expiresAt.get(nonce);
    if (existing !== undefined) {
      if (existing > now) return false;
      this.clearTimer(nonce);
      this.expiresAt.delete(nonce);
    }

    this.expiresAt.set(nonce, expiry);
    const timer = setTimeout(() => {
      this.timers.delete(nonce);
      if ((this.expiresAt.get(nonce) ?? 0) <= Date.now()) {
        this.expiresAt.delete(nonce);
      }
    }, Math.max(0, expiry - now));
    timer.unref?.();
    this.timers.set(nonce, timer);
    return true;
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.expiresAt.clear();
  }

  private clearTimer(nonce: string): void {
    const timer = this.timers.get(nonce);
    if (timer) clearTimeout(timer);
    this.timers.delete(nonce);
  }
}

/** 文件持久化：无 DSN / 连不上 Postgres 时的回落实现。 */
export class FileTaskRepository implements TaskRepository {
  readonly driver = 'file' as const;
  private readonly dir: string;
  private readonly indexFile: string;
  private readonly nonces = new ProcessNonceSet();
  private readonly idempotency = new Map<string, IdempotencyEntry>();
  private idempotencyTail: Promise<void> = Promise.resolve();

  constructor(persistenceDir: string, private readonly logger: Logger) {
    this.dir = path.join(persistenceDir, 'tasks');
    this.indexFile = path.join(persistenceDir, 'tasks-idempotency.json');
  }

  async init(): Promise<void> {
    fs.mkdirSync(this.dir, { recursive: true });
    this.loadIdempotencyIndex();
  }

  private loadIdempotencyIndex(): void {
    if (!fs.existsSync(this.indexFile)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexFile, 'utf8')) as {
        entries?: IdempotencyEntry[];
      };
      const now = Date.now();
      for (const entry of parsed.entries ?? []) {
        if (!entry?.tenantId || !entry.key || !entry.taskId || !entry.requestHash) continue;
        if (new Date(entry.expiresAt).getTime() <= now) continue;
        this.idempotency.set(idempotencyMapKey(entry.tenantId, entry.key), entry);
      }
    } catch (error) {
      this.logger.warn('storage.file_idempotency_corrupt', {
        message: (error as Error).message,
      });
    }
  }

  private persistIdempotencyIndex(): void {
    writeAtomic(
      this.indexFile,
      JSON.stringify({ version: 1, entries: [...this.idempotency.values()] }, null, 2)
    );
  }

  async loadAll(): Promise<TaskRecord[]> {
    if (!fs.existsSync(this.dir)) return [];
    const tasks: TaskRecord[] = [];

    for (const file of fs.readdirSync(this.dir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, file), 'utf8')) as TaskRecord;
        if (parsed?.taskId) tasks.push(parsed);
      } catch (error) {
        this.logger.warn('storage.file_corrupt', {
          file,
          message: (error as Error).message,
        });
      }
    }

    return tasks;
  }

  async save(task: TaskRecord): Promise<void> {
    writeAtomic(
      path.join(this.dir, `${sanitizeSegment(task.taskId, 'task')}.json`),
      JSON.stringify(task, null, 2)
    );
  }

  async createOnce(task: TaskRecord, options: CreateOnceOptions): Promise<CreateOnceResult> {
    validateIdempotencyKey(options.idempotencyKey);
    validateRequestHash(options.requestHash);
    const operation = this.idempotencyTail.then(() => this.createOnceNow(task, options));
    this.idempotencyTail = operation.then(
      () => undefined,
      () => undefined
    );
    return await operation;
  }

  private async createOnceNow(
    task: TaskRecord,
    options: CreateOnceOptions
  ): Promise<CreateOnceResult> {
    const mapKey = idempotencyMapKey(options.tenantId, options.idempotencyKey);
    const existing = this.idempotency.get(mapKey);
    if (existing && new Date(existing.expiresAt).getTime() <= Date.now()) {
      this.idempotency.delete(mapKey);
      this.persistIdempotencyIndex();
    }

    const reservation = this.idempotency.get(mapKey);
    if (reservation) {
      if (reservation.requestHash !== options.requestHash) {
        throw new IdempotencyKeyReusedError(options.tenantId);
      }
      const current = await this.readTask(reservation.taskId);
      if (!current) {
        this.logger.warn('storage.file_idempotency_task_missing', {
          taskId: reservation.taskId,
        });
        throw new TaskStorageUnavailableError('file');
      }
      return { task: current, replayed: true };
    }

    await this.save(task);
    const now = new Date();
    this.idempotency.set(mapKey, {
      tenantId: options.tenantId,
      key: options.idempotencyKey,
      taskId: task.taskId,
      requestHash: options.requestHash,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS).toISOString(),
    });
    this.persistIdempotencyIndex();
    return { task, replayed: false };
  }

  private readTask(taskId: string): TaskRecord | undefined {
    const file = path.join(this.dir, `${sanitizeSegment(taskId, 'task')}.json`);
    if (!fs.existsSync(file)) return undefined;
    try {
      const task = JSON.parse(fs.readFileSync(file, 'utf8')) as TaskRecord;
      return task.taskId === taskId ? task : undefined;
    } catch {
      return undefined;
    }
  }

  async consumeNonce(nonce: string, expiresAt: Date): Promise<boolean> {
    return this.nonces.consume(nonce, expiresAt);
  }

  async close(): Promise<void> {
    await this.idempotencyTail;
    this.nonces.clear();
    /* 文件实现无连接可关 */
  }
}

export class FileSessionStateRepository implements SessionStateRepository {
  readonly driver = 'file' as const;
  private readonly dir: string;

  constructor(persistenceDir: string) {
    this.dir = path.join(persistenceDir, 'sessions');
  }

  async init(): Promise<void> {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  private filePath(key: SessionStateKey): string {
    return path.join(
      this.dir,
      sanitizeSegment(key.tenantId, 'tenant'),
      sanitizeSegment(key.userId, 'user'),
      `${sanitizeSegment(key.taskType, 'task')}.json`
    );
  }

  async load(key: SessionStateKey): Promise<StorageStateInput | undefined> {
    const file = this.filePath(key);
    if (!fs.existsSync(file)) return undefined;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as StorageStateInput;
    } catch {
      return undefined;
    }
  }

  async save(key: SessionStateKey, state: StorageStateInput): Promise<void> {
    writeAtomic(this.filePath(key), JSON.stringify(state));
  }

  ref(key: SessionStateKey): string {
    return this.filePath(key);
  }

  async close(): Promise<void> {
    /* 文件实现无连接可关 */
  }
}

/** 纯内存实现：进程重启即丢，仅用于显式配置或测试。 */
export class MemoryTaskRepository implements TaskRepository {
  readonly driver = 'memory' as const;
  private tasks: TaskRecord[] = [];
  private readonly nonces = new ProcessNonceSet();
  private readonly idempotency = new Map<string, IdempotencyEntry>();

  async init(): Promise<void> {}
  async loadAll(): Promise<TaskRecord[]> {
    return this.tasks;
  }
  async save(task: TaskRecord): Promise<void> {
    this.tasks = this.tasks.filter((item) => item.taskId !== task.taskId);
    this.tasks.push(task);
  }
  async createOnce(task: TaskRecord, options: CreateOnceOptions): Promise<CreateOnceResult> {
    validateIdempotencyKey(options.idempotencyKey);
    validateRequestHash(options.requestHash);
    const mapKey = idempotencyMapKey(options.tenantId, options.idempotencyKey);
    const existing = this.idempotency.get(mapKey);
    if (existing && new Date(existing.expiresAt).getTime() <= Date.now()) {
      this.idempotency.delete(mapKey);
    }
    const reservation = this.idempotency.get(mapKey);
    if (reservation) {
      if (reservation.requestHash !== options.requestHash) {
        throw new IdempotencyKeyReusedError(options.tenantId);
      }
      const current = this.tasks.find((item) => item.taskId === reservation.taskId);
      if (!current) throw new TaskStorageUnavailableError('memory');
      return { task: current, replayed: true };
    }

    const now = new Date();
    this.idempotency.set(mapKey, {
      tenantId: options.tenantId,
      key: options.idempotencyKey,
      taskId: task.taskId,
      requestHash: options.requestHash,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS).toISOString(),
    });
    await this.save(task);
    return { task, replayed: false };
  }
  async consumeNonce(nonce: string, expiresAt: Date): Promise<boolean> {
    return this.nonces.consume(nonce, expiresAt);
  }
  async close(): Promise<void> {
    this.nonces.clear();
    this.idempotency.clear();
  }
}

export class MemorySessionStateRepository implements SessionStateRepository {
  readonly driver = 'memory' as const;
  private readonly states = new Map<string, StorageStateInput>();

  async init(): Promise<void> {}

  private mapKey(key: SessionStateKey): string {
    return `${key.tenantId}\u0000${key.userId}\u0000${key.taskType}`;
  }

  async load(key: SessionStateKey): Promise<StorageStateInput | undefined> {
    return this.states.get(this.mapKey(key));
  }

  async save(key: SessionStateKey, state: StorageStateInput): Promise<void> {
    this.states.set(this.mapKey(key), state);
  }

  ref(key: SessionStateKey): string {
    return `memory:${key.tenantId}/${key.userId}/${key.taskType}`;
  }

  async close(): Promise<void> {}
}
