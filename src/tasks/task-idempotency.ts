import { createHash } from 'node:crypto';

import { IdempotencyKeyInvalidError, InvalidInputError } from '../core/errors.js';
import type { CreateTaskRequest } from './task-types.js';

export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export function validateIdempotencyKey(value: unknown): string {
  if (typeof value !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(value)) {
    throw new IdempotencyKeyInvalidError(
      'Idempotency-Key 必须是 8..128 字符，且只包含 A-Za-z0-9._:-',
      { field: 'Idempotency-Key' }
    );
  }
  return value;
}

export function validateRequestHash(value: string): string {
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new InvalidInputError('requestHash 必须是 SHA-256 小写 hex', {
      field: 'requestHash',
    });
  }
  return value;
}

/** 递归排序对象键，避免等价 input 因 JSON 键顺序不同而被判为不同请求。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

export function computeTaskRequestHash(request: CreateTaskRequest): string {
  const normalized = {
    taskType: request.taskType,
    target: {
      system: request.target.system,
      url: request.target.url,
    },
    input: request.input,
    executionMode: request.executionMode,
    userId: request.userId ?? 'default',
  };
  return createHash('sha256').update(canonicalJson(normalized), 'utf8').digest('hex');
}

export function idempotencyMapKey(tenantId: string, key: string): string {
  return JSON.stringify([tenantId, key]);
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (value === null || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, sortJsonValue(record[key])])
  );
}
