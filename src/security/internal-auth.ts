import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';

import type { FastifyInstance, FastifyRequest } from 'fastify';

import { AppError } from '../core/errors.js';
import type { TaskRepository } from '../persistence/types.js';

const CLOCK_SKEW_MS = 300_000;
const BROWSER_PREFIX = '/api/v1/browser';
const HEADER_LIMITS = {
  'x-app-id': 128,
  'x-timestamp': 20,
  'x-nonce': 256,
  'x-signature': 64,
  'x-tenant-id': 128,
  'x-user-id': 128,
  'x-user-role': 128,
  'x-platform-token': 8192,
  'x-device-id': 256,
  'idempotency-key': 128,
} as const;

type SafetyHeader = keyof typeof HEADER_LIMITS;

export interface AuthContext {
  tenantId: string;
  userId: string;
  role: string;
  /** 仅用于本次请求验签；不得写入任务、归档或日志。 */
  platformToken?: string;
  deviceId?: string;
  idempotencyKey?: string;
}

export interface InternalAuthConfig {
  secret: string;
  required: boolean;
}

export interface SignaturePayloadFields {
  method: string;
  rawPath: string;
  rawQuery: string;
  bodyHash: string;
  timestamp: string;
  nonce: string;
  appId: string;
  tenantId: string;
  userId: string;
  role: string;
  platformTokenHash: string;
  deviceId: string;
  idempotencyKey: string;
}

type NonceRepository = Pick<TaskRepository, 'consumeNonce'>;

declare module 'fastify' {
  interface FastifyRequest {
    authContext?: AuthContext;
    /** preParsing 捕获的传输原文；不做 JSON 重序列化。 */
    rawBody?: Buffer;
  }
}

export class InternalAuthError extends AppError {
  constructor(message: string, code: string, statusCode: number) {
    super(message, code, statusCode);
  }
}

/** AGENT_INTERNAL_SIGNATURE_SECRET 优先，兼容 platform 的 API_SECRET_INTERNAL_SERVICE。 */
export function resolveInternalAuthConfig(
  env: Record<string, string | undefined> = process.env
): InternalAuthConfig {
  const required = parseRequired(env.AGENT_INTERNAL_SIGNATURE_REQUIRED);
  const secret = firstNonBlank(
    env.AGENT_INTERNAL_SIGNATURE_SECRET,
    env.API_SECRET_INTERNAL_SERVICE
  );
  if (required && !secret) {
    throw new AppError(
      'AGENT_INTERNAL_SIGNATURE_REQUIRED=true 时必须配置内网验签密钥',
      'INTERNAL_AUTH_CONFIG_INVALID',
      500
    );
  }
  return { secret: secret ?? '', required };
}

/** 不解析 / 重排参数编码，只按原始 & 分段做字典序排序。 */
export function canonicalizeRawQuery(rawQuery: string): string {
  return rawQuery.split('&').filter(Boolean).sort().join('&');
}

/** 字段顺序固定，最后一个字段后也保留一个换行。 */
export function buildSignaturePayload(fields: SignaturePayloadFields): string {
  return [
    fields.method.toUpperCase(),
    fields.rawPath,
    canonicalizeRawQuery(fields.rawQuery),
    fields.bodyHash,
    fields.timestamp,
    fields.nonce,
    fields.appId,
    fields.tenantId,
    fields.userId,
    fields.role,
    fields.platformTokenHash,
    fields.deviceId,
    fields.idempotencyKey,
  ].join('\n') + '\n';
}

export class InternalAuthVerifier {
  private readonly localNonces = new LocalNonceSet();

  constructor(
    private readonly config: InternalAuthConfig,
    private readonly repository?: NonceRepository
  ) {}

  async verify(request: FastifyRequest): Promise<AuthContext> {
    assertNoDuplicateSafetyHeaders(request);
    const appId = requiredHeader(request, 'x-app-id');
    const timestamp = requiredHeader(request, 'x-timestamp');
    const nonce = requiredHeader(request, 'x-nonce');
    const signature = requiredHeader(request, 'x-signature');
    const tenantId = requiredHeader(request, 'x-tenant-id');
    const userId = requiredHeader(request, 'x-user-id');
    const role = requiredHeader(request, 'x-user-role');
    const platformToken = optionalHeader(request, 'x-platform-token');
    const deviceId = optionalHeader(request, 'x-device-id');
    const idempotencyKey = optionalHeader(request, 'idempotency-key');

    if (!/^[0-9a-f]{64}$/.test(signature)) {
      throw new InternalAuthError('X-Signature 格式无效', 'INTERNAL_AUTH_SIGNATURE_INVALID', 401);
    }
    if (!/^\d+$/.test(timestamp)) {
      throw new InternalAuthError('X-Timestamp 必须是 epoch milliseconds', 'INTERNAL_AUTH_TIMESTAMP_INVALID', 401);
    }

    const timestampMs = Number(timestamp);
    const now = Date.now();
    if (!Number.isSafeInteger(timestampMs) || Math.abs(now - timestampMs) > CLOCK_SKEW_MS) {
      throw new InternalAuthError('X-Timestamp 超出允许时钟偏差', 'INTERNAL_AUTH_TIMESTAMP_INVALID', 401);
    }

    const { rawPath, rawQuery } = splitRequestUrl(request.url);
    const bodyHash = createHash('sha256')
      .update(request.rawBody ?? Buffer.alloc(0))
      .digest('hex');
    const payload = buildSignaturePayload({
      method: request.method,
      rawPath,
      rawQuery,
      bodyHash,
      timestamp,
      nonce,
      appId,
      tenantId,
      userId,
      role,
      platformTokenHash: platformToken
        ? createHash('sha256').update(platformToken, 'utf8').digest('hex')
        : '',
      deviceId,
      idempotencyKey,
    });
    const expected = createHmac('sha256', this.config.secret).update(payload, 'utf8').digest();
    const supplied = Buffer.from(signature, 'hex');
    if (!timingSafeEqual(expected, supplied)) {
      throw new InternalAuthError('内网请求签名不匹配', 'INTERNAL_SIGNATURE_INVALID', 403);
    }

    // 多实例时钟可能各偏 5 分钟；nonce 保留到最慢实例也无法接受该 timestamp 为止。
    const expiresAt = new Date(timestampMs + CLOCK_SKEW_MS * 2 + 1_000);
    const consumed = await this.consumeNonce(nonce, expiresAt);
    if (!consumed) {
      throw new InternalAuthError('nonce 已使用', 'INTERNAL_AUTH_NONCE_REPLAY', 409);
    }

    return {
      tenantId,
      userId,
      role,
      ...(platformToken ? { platformToken } : {}),
      ...(deviceId ? { deviceId } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    };
  }

  private async consumeNonce(nonce: string, expiresAt: Date): Promise<boolean> {
    if (!this.repository?.consumeNonce) return this.localNonces.consume(nonce, expiresAt);
    try {
      return await this.repository.consumeNonce(nonce, expiresAt);
    } catch {
      // 多实例模式不能因 DB 故障回落到进程内缓存，否则会破坏跨实例防重放。
      throw new InternalAuthError('nonce 存储暂不可用', 'INTERNAL_AUTH_NONCE_STORE_UNAVAILABLE', 503);
    }
  }
}

/** required=false 时不安装 hook，独立调用与既有测试保持原行为。 */
export function registerInternalAuth(
  app: FastifyInstance,
  config: InternalAuthConfig,
  repository?: NonceRepository,
  options: { bodyLimit?: number; rateLimitPerMinute?: number } = {}
): void {
  if (!config.required) return;
  if (!config.secret) {
    throw new AppError('内网验签密钥不能为空', 'INTERNAL_AUTH_CONFIG_INVALID', 500);
  }

  const verifier = new InternalAuthVerifier(config, repository);
  const bodyLimit = options.bodyLimit ?? 1024 * 1024;
  const rateLimitPerMinute = options.rateLimitPerMinute ?? 600;
  if (!Number.isSafeInteger(rateLimitPerMinute) || rateLimitPerMinute < 1) {
    throw new AppError('验签限流必须是正整数', 'INTERNAL_AUTH_CONFIG_INVALID', 500);
  }
  const rateLimiter = new AuthRateLimiter();
  app.addHook('preParsing', async (request, _reply, payload) => {
    if (!isBrowserPath(request.url)) return payload;
    if (!rateLimiter.consume(request.ip, rateLimitPerMinute)) {
      throw new InternalAuthError('内网验签请求过于频繁', 'INTERNAL_AUTH_RATE_LIMITED', 429);
    }

    const contentLength = Number(request.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > bodyLimit) {
      throw new AppError('请求体超过大小限制', 'PAYLOAD_TOO_LARGE', 413);
    }

    const chunks: Buffer[] = [];
    let received = 0;
    for await (const chunk of payload) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      received += buffer.length;
      if (received > bodyLimit) {
        throw new AppError('请求体超过大小限制', 'PAYLOAD_TOO_LARGE', 413);
      }
      chunks.push(buffer);
    }

    request.rawBody = Buffer.concat(chunks, received);
    request.authContext = await verifier.verify(request);

    // 解析器继续接收同一份原始字节；receivedEncodedLength 保留 Content-Length 校验。
    const verifiedBody = Readable.from([request.rawBody]) as Readable & {
      receivedEncodedLength?: number;
    };
    verifiedBody.receivedEncodedLength = received;
    return verifiedBody;
  });
}

function parseRequired(value: string | undefined): boolean {
  if (value === undefined || value.trim() === '') return false;
  switch (value.trim().toLowerCase()) {
    case 'true':
    case '1':
    case 'yes':
    case 'on':
      return true;
    case 'false':
    case '0':
    case 'no':
    case 'off':
      return false;
    default:
      throw new AppError(
        'AGENT_INTERNAL_SIGNATURE_REQUIRED 必须是 true / false',
        'INTERNAL_AUTH_CONFIG_INVALID',
        500
      );
  }
}

function firstNonBlank(...values: Array<string | undefined>): string | undefined {
  return values.find((value) => value !== undefined && value.trim() !== '')?.trim();
}

function assertNoDuplicateSafetyHeaders(request: FastifyRequest): void {
  const counts = new Map<SafetyHeader, number>();
  for (const [name, values] of Object.entries(request.raw.headersDistinct ?? {})) {
    const normalized = name.toLowerCase() as SafetyHeader;
    if (!Object.hasOwn(HEADER_LIMITS, normalized)) continue;
    const count = Array.isArray(values) ? values.length : 1;
    counts.set(normalized, count);
    if (count > 1) {
      throw new InternalAuthError(
        `${normalized} 请求头不得重复`,
        'INTERNAL_AUTH_DUPLICATE_HEADER',
        401
      );
    }
  }
}

function headerValue(request: FastifyRequest, name: SafetyHeader): string | undefined {
  const values = request.raw.headersDistinct?.[name];
  if (values && values.length > 1) {
    throw new InternalAuthError(`${name} 请求头不得重复`, 'INTERNAL_AUTH_DUPLICATE_HEADER', 401);
  }
  if (values?.[0] !== undefined) return values[0];
  const fallback = request.headers[name];
  if (typeof fallback === 'string' && fallback.includes(',')) {
    throw new InternalAuthError(`${name} 请求头不得重复`, 'INTERNAL_AUTH_DUPLICATE_HEADER', 401);
  }
  if (Array.isArray(fallback)) {
    throw new InternalAuthError(`${name} 请求头不得重复`, 'INTERNAL_AUTH_DUPLICATE_HEADER', 401);
  }
  return fallback;
}

function requiredHeader(request: FastifyRequest, name: SafetyHeader): string {
  const value = headerValue(request, name);
  if (typeof value !== 'string' || value.length === 0 || value.length > HEADER_LIMITS[name]) {
    throw new InternalAuthError(`缺少或无效的 ${name} 请求头`, 'INTERNAL_AUTH_MISSING', 401);
  }
  return value;
}

function optionalHeader(request: FastifyRequest, name: SafetyHeader): string {
  const value = headerValue(request, name) ?? '';
  if (value.length > HEADER_LIMITS[name]) {
    throw new InternalAuthError(`${name} 请求头超过长度上限`, 'INTERNAL_AUTH_MISSING', 401);
  }
  return value;
}

function splitRequestUrl(url: string): { rawPath: string; rawQuery: string } {
  const queryAt = url.indexOf('?');
  if (queryAt < 0) return { rawPath: url, rawQuery: '' };
  return { rawPath: url.slice(0, queryAt), rawQuery: url.slice(queryAt + 1) };
}

function isBrowserPath(url: string): boolean {
  const { rawPath } = splitRequestUrl(url);
  return rawPath === BROWSER_PREFIX || rawPath.startsWith(`${BROWSER_PREFIX}/`);
}

class AuthRateLimiter {
  private readonly windows = new Map<string, { startedAt: number; count: number }>();
  private lastCleanup = 0;

  consume(key: string, limit: number): boolean {
    const now = Date.now();
    if (now - this.lastCleanup >= 60_000) {
      for (const [entryKey, window] of this.windows) {
        if (now - window.startedAt >= 60_000) this.windows.delete(entryKey);
      }
      this.lastCleanup = now;
    }
    const current = this.windows.get(key);
    if (!current || now - current.startedAt >= 60_000) {
      this.windows.set(key, { startedAt: now, count: 1 });
      return true;
    }
    if (current.count >= limit) return false;
    current.count += 1;
    return true;
  }
}

class LocalNonceSet {
  private readonly expiresAt = new Map<string, number>();
  private readonly timers = new Map<string, NodeJS.Timeout>();

  consume(nonce: string, expiresAt: Date): boolean {
    const expiry = expiresAt.getTime();
    const now = Date.now();
    const existing = this.expiresAt.get(nonce);
    if (existing !== undefined) {
      if (existing > now) return false;
      this.remove(nonce);
    }

    this.expiresAt.set(nonce, expiry);
    const timer = setTimeout(() => {
      this.timers.delete(nonce);
      if ((this.expiresAt.get(nonce) ?? 0) <= Date.now()) this.expiresAt.delete(nonce);
    }, Math.max(0, expiry - now));
    timer.unref?.();
    this.timers.set(nonce, timer);
    return true;
  }

  private remove(nonce: string): void {
    const timer = this.timers.get(nonce);
    if (timer) clearTimeout(timer);
    this.timers.delete(nonce);
    this.expiresAt.delete(nonce);
  }
}
