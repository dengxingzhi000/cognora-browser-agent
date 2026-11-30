import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  ArtifactNotFoundError,
  ArtifactTooLargeError,
  InvalidArtifactIdError,
  InvalidTaskIdError,
  UnsupportedArtifactMediaTypeError,
} from '../core/errors.js';
import type { ApprovalRequest, StepResult, ValidationResult } from '../core/types.js';
import type { TaskArtifacts } from '../observability/run-records.js';
import type { TaskService } from './task-service.js';

export const TASK_ID_PATTERN = /^task-[0-9a-f-]{36}$/;
export const ARTIFACT_ID_PATTERN = /^[0-9a-f]{64}$/;
export const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;

export type TaskArtifactKind = 'screenshot' | 'download' | 'task-summary';

export interface ArtifactProjection {
  artifactId: string;
  downloadUrl: string;
}

export interface TaskArtifactMetadata extends ArtifactProjection {
  kind: TaskArtifactKind;
  fileName: string;
  sizeBytes: number;
  mediaType: string;
  modifiedAt: string;
}

export interface TaskArtifactList {
  taskId: string;
  artifacts: TaskArtifactMetadata[];
}

export interface TaskArtifactContent {
  metadata: TaskArtifactMetadata;
  body: Buffer;
}

interface ArtifactCandidate {
  taskId: string;
  relativePath: string;
  kind: TaskArtifactKind;
  fileName: string;
  filePath: string;
}

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
};

export function assertTaskId(taskId: string): void {
  if (!TASK_ID_PATTERN.test(taskId)) throw new InvalidTaskIdError();
}

export function assertArtifactId(artifactId: string): void {
  if (!ARTIFACT_ID_PATTERN.test(artifactId)) throw new InvalidArtifactIdError();
}

export function artifactIdFor(relativePath: string): string {
  return createHash('sha256').update(relativePath, 'utf8').digest('hex');
}

export function artifactDownloadUrl(taskId: string, artifactId: string): string {
  return `/api/v1/browser/tasks/${taskId}/artifacts/${artifactId}/content`;
}

export function contentDisposition(fileName: string): string {
  const safe = fileName.replace(/[\r\n"\\]/g, '_') || 'artifact';
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/[;]/g, '_');
  const encoded = encodeURIComponent(safe).replace(/'/g, '%27');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * 固定目录白名单枚举。客户端只持有相对路径的 SHA-256，永远不提供路径给服务端。
 * 当前部署依赖任务所在 PVC；非持有节点的本地文件不存在时返回空列表/404。
 */
export class TaskArtifactService {
  constructor(
    private readonly tasks: TaskService,
    private readonly artifacts: TaskArtifacts
  ) {}

  async list(taskId: string, tenantId: string): Promise<TaskArtifactList> {
    assertTaskId(taskId);
    await this.tasks.assertTenant(taskId, tenantId);
    const result: TaskArtifactMetadata[] = [];
    for (const candidate of this.enumerate(taskId)) {
      try {
        const validated = this.validate(candidate);
        result.push(this.metadata(candidate, validated.stat));
      } catch {
        // 不安全、超大或媒体类型不支持的文件不进入公开列表。
      }
    }
    result.sort((left, right) => left.artifactId.localeCompare(right.artifactId));
    return { taskId, artifacts: result };
  }

  async content(taskId: string, artifactId: string, tenantId: string): Promise<TaskArtifactContent> {
    assertTaskId(taskId);
    assertArtifactId(artifactId);
    await this.tasks.assertTenant(taskId, tenantId);
    const candidate = this.enumerate(taskId).find(
      (item) => artifactIdFor(item.relativePath) === artifactId
    );
    if (!candidate) throw new ArtifactNotFoundError(taskId);
    const validated = this.validate(candidate);
    return {
      metadata: this.metadata(candidate, validated.stat),
      body: this.readBounded(validated.realPath),
    };
  }

  private enumerate(taskId: string): ArtifactCandidate[] {
    const taskRoot = this.artifacts.taskDir(taskId);
    let rootStat: fs.Stats;
    try {
      rootStat = fs.lstatSync(taskRoot);
    } catch {
      return [];
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
    const rootReal = fs.realpathSync.native(taskRoot);
    const candidates: ArtifactCandidate[] = [];

    for (const kind of ['screenshots', 'downloads'] as const) {
      const directory = path.join(taskRoot, kind);
      let directoryStat: fs.Stats;
      try {
        directoryStat = fs.lstatSync(directory);
      } catch {
        continue;
      }
      if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) continue;
      const directoryReal = fs.realpathSync.native(directory);
      if (!isContained(rootReal, directoryReal) || !safeParents(rootReal, directoryReal)) continue;

      for (const entry of fs.readdirSync(directoryReal)) {
        const fileName = path.basename(entry);
        if (fileName !== entry) continue;
        const filePath = path.join(directoryReal, fileName);
        const relativePath = `${kind}/${fileName}`;
        if (this.safeFile(rootReal, filePath)) {
          candidates.push({
            taskId,
            relativePath,
            kind: kind === 'screenshots' ? 'screenshot' : 'download',
            fileName,
            filePath,
          });
        }
      }
    }

    const summaryPath = this.artifacts.summaryPath(taskId);
    if (this.safeFile(rootReal, summaryPath)) {
      candidates.push({
        taskId,
        relativePath: 'task-summary',
        kind: 'task-summary',
        fileName: 'task-summary.json',
        filePath: summaryPath,
      });
    }
    return candidates;
  }

  private safeFile(rootReal: string, filePath: string): boolean {
    try {
      const stat = fs.lstatSync(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) return false;
      const realPath = fs.realpathSync.native(filePath);
      return isContained(rootReal, realPath) && safeParents(rootReal, realPath);
    } catch {
      return false;
    }
  }

  private validate(candidate: ArtifactCandidate): { realPath: string; stat: fs.Stats } {
    const stat = fs.lstatSync(candidate.filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new ArtifactNotFoundError('');
    const mediaType = mediaTypeFor(candidate);
    if (!mediaType) {
      throw new UnsupportedArtifactMediaTypeError(path.extname(candidate.fileName).toLowerCase());
    }
    if (stat.size > MAX_ARTIFACT_BYTES) throw new ArtifactTooLargeError(MAX_ARTIFACT_BYTES);
    return { realPath: fs.realpathSync.native(candidate.filePath), stat };
  }

  private metadata(candidate: ArtifactCandidate, stat: fs.Stats): TaskArtifactMetadata {
    const artifactId = artifactIdFor(candidate.relativePath);
    const taskId = candidate.taskId;
    return {
      artifactId,
      kind: candidate.kind,
      fileName: candidate.fileName,
      sizeBytes: stat.size,
      mediaType: mediaTypeFor(candidate) ?? 'application/octet-stream',
      modifiedAt: stat.mtime.toISOString(),
      downloadUrl: artifactDownloadUrl(taskId, artifactId),
    };
  }

  private readBounded(realPath: string): Buffer {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(realPath, flags);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_ARTIFACT_BYTES) {
        throw new ArtifactTooLargeError(MAX_ARTIFACT_BYTES);
      }
      const buffer = Buffer.allocUnsafe(stat.size);
      let offset = 0;
      while (offset < buffer.length) {
        const read = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
        if (read === 0) break;
        offset += read;
      }
      return buffer.subarray(0, offset);
    } finally {
      fs.closeSync(fd);
    }
  }
}

function mediaTypeFor(candidate: ArtifactCandidate): string | undefined {
  if (candidate.kind === 'task-summary') return 'application/json';
  return MEDIA_TYPES[path.extname(candidate.fileName).toLowerCase()];
}

function isContained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function safeParents(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  if (relative === '') return true;
  let current = root;
  const parts = relative.split(path.sep);
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** 将内部绝对截图/下载路径投影成不透明 ID；不在固定任务目录内的路径直接丢弃。 */
export function projectArtifactPath(
  taskId: string,
  artifacts: TaskArtifacts,
  filePath: unknown,
  expected?: 'screenshot' | 'download'
): ArtifactProjection | undefined {
  if (typeof filePath !== 'string' || !filePath) return undefined;
  const root = path.resolve(artifacts.taskDir(taskId));
  const resolved = path.resolve(filePath);
  const relative = path.relative(root, resolved);
  if (!isContained(root, resolved) || relative === '') return undefined;
  const parts = relative.split(path.sep);
  if (parts.length !== 2) return undefined;
  const [directory, fileName] = parts;
  const kind = directory === 'screenshots' ? 'screenshot' : directory === 'downloads' ? 'download' : undefined;
  if (!kind || (expected && kind !== expected) || !fileName || fileName === '.' || fileName === '..') {
    return undefined;
  }
  const artifactId = artifactIdFor(`${directory}/${fileName}`);
  return { artifactId, downloadUrl: artifactDownloadUrl(taskId, artifactId) };
}

export function projectApproval(
  taskId: string,
  artifacts: TaskArtifacts,
  approval: ApprovalRequest
): Omit<ApprovalRequest, 'screenshot'> & { artifact?: ArtifactProjection } {
  const { screenshot, ...rest } = approval;
  const artifact = projectArtifactPath(taskId, artifacts, screenshot, 'screenshot');
  return { ...rest, ...(artifact ? { artifact } : {}) };
}

export function projectValidation(
  taskId: string,
  artifacts: TaskArtifacts,
  validation: ValidationResult
): Omit<ValidationResult, 'detail'> & { artifact?: ArtifactProjection } {
  const raw = validation as ValidationResult & { filePath?: unknown };
  const { detail, filePath: _filePath, ...rest } = raw;
  const artifact = projectArtifactPath(
    taskId,
    artifacts,
    raw.filePath ?? detail,
    validation.kind === 'download' ? 'download' : undefined
  );
  const safeDetail = detail && !detail.includes(artifacts.taskDir(taskId)) ? detail : undefined;
  return { ...rest, ...(safeDetail ? { detail: safeDetail } : {}), ...(artifact ? { artifact } : {}) };
}

export function projectStep(
  taskId: string,
  artifacts: TaskArtifacts,
  step: StepResult
): Omit<StepResult, 'screenshot' | 'validations' | 'approval'> & {
  artifact?: ArtifactProjection;
  validations: Array<ReturnType<typeof projectValidation>>;
  approval?: ReturnType<typeof projectApproval>;
} {
  const { screenshot, validations, approval, ...rest } = step;
  const artifact = projectArtifactPath(taskId, artifacts, screenshot, 'screenshot');
  return {
    ...rest,
    validations: validations.map((item) => projectValidation(taskId, artifacts, item)),
    ...(artifact ? { artifact } : {}),
    ...(approval ? { approval: projectApproval(taskId, artifacts, approval) } : {}),
  };
}
