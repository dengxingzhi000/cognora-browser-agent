import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { TaskArtifacts } from '../src/observability/run-records.js';
import type { StepResult } from '../src/core/types.js';
import { createFakeRuntime, taskPayload, waitForTaskStatus, type FakeRuntime } from './helpers/fake-runtime.js';

interface ArtifactMetadata {
  artifactId: string;
  kind: 'screenshot' | 'download' | 'task-summary';
  fileName: string;
  sizeBytes: number;
  mediaType: string;
  downloadUrl: string;
}

interface PublicTask {
  taskId: string;
  status: string;
  summaryPath?: string;
  leaseOwner?: string;
  summaryArtifact?: ArtifactMetadata;
  steps: Array<{
    screenshot?: string;
    artifact?: ArtifactMetadata;
    validations: Array<{ kind: string; detail?: string; filePath?: string; artifact?: ArtifactMetadata }>;
    approval?: { screenshot?: string; artifact?: ArtifactMetadata };
  }>;
  pendingApproval?: { screenshot?: string; artifact?: ArtifactMetadata };
  sessionSummary?: { storageStateRef?: string; cookieNames: string[]; policyViolations: string[] };
}

function artifactId(relativePath: string): string {
  return createHash('sha256').update(relativePath, 'utf8').digest('hex');
}

async function createTask(
  runtime: FakeRuntime,
  overrides: Record<string, unknown> = {}
): Promise<string> {
  const response = await runtime.app.inject({
    method: 'POST',
    url: '/api/v1/browser/tasks',
    payload: taskPayload(overrides),
    headers: { 'Idempotency-Key': `artifact-${randomUUID()}` },
  });
  assert.equal(response.statusCode, 201, response.body);
  return (response.json() as { taskId: string }).taskId;
}

async function shutdown(runtime: FakeRuntime): Promise<void> {
  await runtime.app.close();
  await runtime.service.shutdown();
}

async function listArtifacts(
  runtime: FakeRuntime,
  taskId: string,
  tenantId = 'tenant-a'
): Promise<{ statusCode: number; body: string; json: () => { taskId: string; artifacts: ArtifactMetadata[] } }> {
  return runtime.app.inject({
    method: 'GET',
    url: `/api/v1/browser/tasks/${taskId}/artifacts`,
    headers: { 'X-Tenant-Id': tenantId },
  });
}

test('产物列表/content：不透明 ID、二进制、attachment、nosniff 与 private 缓存', async () => {
  const runtime = await createFakeRuntime();
  try {
    const taskId = await createTask(runtime);
    await waitForTaskStatus(runtime, taskId, ['COMPLETED']);
    const artifacts = new TaskArtifacts(runtime.artifactsDir);
    const screenshot = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const download = Buffer.from('name,value\na,1\n');
    fs.writeFileSync(path.join(artifacts.screenshotsDir(taskId), 'shot.png'), screenshot);
    fs.writeFileSync(path.join(artifacts.downloadsDir(taskId), 'report.csv'), download);
    fs.mkdirSync(path.join(artifacts.screenshotsDir(taskId), 'nested'));
    fs.writeFileSync(path.join(artifacts.screenshotsDir(taskId), 'nested', 'ignored.png'), screenshot);

    const response = await listArtifacts(runtime, taskId);
    assert.equal(response.statusCode, 200, response.body);
    const listed = response.json();
    assert.equal(listed.taskId, taskId);
    assert.deepEqual(
      new Set(listed.artifacts.map((item) => item.kind)),
      new Set(['screenshot', 'download', 'task-summary'])
    );
    assert.equal(listed.artifacts.length, 3, '目录与嵌套文件不得作为产物枚举');
    for (const item of listed.artifacts) {
      assert.match(item.artifactId, /^[0-9a-f]{64}$/);
      assert.equal(item.fileName.includes('/'), false);
      assert.equal(item.fileName.includes('\\'), false);
      assert.equal(item.downloadUrl, `/api/v1/browser/tasks/${taskId}/artifacts/${item.artifactId}/content`);
      assert.equal(JSON.stringify(item).includes(runtime.artifactsDir), false);
    }

    const screenshotMetadata = listed.artifacts.find((item) => item.kind === 'screenshot');
    assert.ok(screenshotMetadata);
    assert.equal(screenshotMetadata.artifactId, artifactId('screenshots/shot.png'));
    const content = await runtime.app.inject({
      method: 'GET',
      url: screenshotMetadata.downloadUrl,
      headers: { 'X-Tenant-Id': 'tenant-a' },
    });
    assert.equal(content.statusCode, 200, content.body);
    assert.deepEqual(content.rawPayload, screenshot);
    assert.match(String(content.headers['content-disposition']), /^attachment;/);
    assert.equal(content.headers['x-content-type-options'], 'nosniff');
    assert.match(String(content.headers['cache-control']), /private/);
    assert.equal(content.headers['content-type'], 'image/png');

    const summaryMetadata = listed.artifacts.find((item) => item.kind === 'task-summary');
    assert.ok(summaryMetadata);
    assert.equal(summaryMetadata.artifactId, artifactId('task-summary'));
    const summary = await runtime.app.inject({
      method: 'GET',
      url: summaryMetadata.downloadUrl,
      headers: { 'X-Tenant-Id': 'tenant-a' },
    });
    assert.equal(summary.statusCode, 200, summary.body);
    assert.equal(JSON.parse(summary.body).taskId, taskId);
  } finally {
    await shutdown(runtime);
  }
});

test('产物租户隔离、严格 taskId/artifactId 与未知 ID', async () => {
  const runtime = await createFakeRuntime();
  try {
    const taskId = await createTask(runtime);
    const crossTenant = await listArtifacts(runtime, taskId, 'tenant-b');
    assert.equal(crossTenant.statusCode, 403, crossTenant.body);
    assert.equal(
      (crossTenant.json() as unknown as { error: { code: string } }).error.code,
      'TENANT_ACCESS_DENIED'
    );

    for (const invalidTaskId of ['task-short', `task-${randomUUID()}extra`, 'task-../secret']) {
      const invalid = await runtime.app.inject({
        method: 'GET',
        url: `/api/v1/browser/tasks/${encodeURIComponent(invalidTaskId)}/artifacts`,
        headers: { 'X-Tenant-Id': 'tenant-a' },
      });
      assert.equal(invalid.statusCode, 400, `${invalidTaskId}: ${invalid.body}`);
    }

    for (const invalidArtifactId of ['../secret', 'a'.repeat(63), 'G'.repeat(64)]) {
      const invalid = await runtime.app.inject({
        method: 'GET',
        url: `/api/v1/browser/tasks/${taskId}/artifacts/${encodeURIComponent(invalidArtifactId)}/content`,
        headers: { 'X-Tenant-Id': 'tenant-a' },
      });
      assert.equal(invalid.statusCode, 400, `${invalidArtifactId}: ${invalid.body}`);
    }

    const unknown = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/browser/tasks/${taskId}/artifacts/${'f'.repeat(64)}/content`,
      headers: { 'X-Tenant-Id': 'tenant-a' },
    });
    assert.equal(unknown.statusCode, 404, unknown.body);
    assert.equal(
      (unknown.json() as { error: { code: string } }).error.code,
      'ARTIFACT_NOT_FOUND'
    );
  } finally {
    await shutdown(runtime);
  }
});

test('产物拒绝 symlink/junction 穿越，且不枚举目录', async (t) => {
  const runtime = await createFakeRuntime();
  try {
    const taskId = await createTask(runtime);
    const artifacts = new TaskArtifacts(runtime.artifactsDir);
    const outside = fs.mkdtempSync(path.join(runtime.artifactsDir, 'outside-'));
    const secret = path.join(outside, 'secret.png');
    fs.writeFileSync(secret, Buffer.from('secret'));
    const link = path.join(artifacts.screenshotsDir(taskId), 'linked.png');
    try {
      fs.symlinkSync(secret, link, 'file');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EACCES') throw error;
      t.skip('当前 Windows 账户无文件 symlink 权限；目录 junction 穿越仍由其他测试覆盖');
      return;
    }

    const listed = await listArtifacts(runtime, taskId);
    assert.equal(listed.statusCode, 200, listed.body);
    assert.equal(listed.json().artifacts.some((item) => item.fileName === 'linked.png'), false);
    const content = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/browser/tasks/${taskId}/artifacts/${artifactId('screenshots/linked.png')}/content`,
      headers: { 'X-Tenant-Id': 'tenant-a' },
    });
    assert.equal(content.statusCode, 404, content.body);
    assert.equal(content.body.includes('secret'), false);
  } finally {
    await shutdown(runtime);
  }
});

test('产物目录 junction 不逃逸任务根目录', async (t) => {
  const runtime = await createFakeRuntime();
  try {
    const taskId = await createTask(runtime);
    const artifacts = new TaskArtifacts(runtime.artifactsDir);
    const outside = fs.mkdtempSync(path.join(runtime.artifactsDir, 'outside-'));
    fs.writeFileSync(path.join(outside, 'secret.png'), Buffer.from('secret'));
    const screenshots = artifacts.screenshotsDir(taskId);
    fs.rmSync(screenshots, { recursive: true, force: true });
    try {
      fs.symlinkSync(outside, screenshots, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EACCES') throw error;
      t.skip('当前账户无目录 junction/symlink 权限');
      return;
    }
    const listed = await listArtifacts(runtime, taskId);
    assert.equal(listed.statusCode, 200, listed.body);
    assert.equal(listed.json().artifacts.some((item) => item.fileName === 'secret.png'), false);
    const content = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/browser/tasks/${taskId}/artifacts/${artifactId('screenshots/secret.png')}/content`,
      headers: { 'X-Tenant-Id': 'tenant-a' },
    });
    assert.equal(content.statusCode, 404, content.body);
  } finally {
    await shutdown(runtime);
  }
});

test('产物媒体类型与大小限制：列表不暴露，content 返回 415/413', async () => {
  const runtime = await createFakeRuntime();
  try {
    const taskId = await createTask(runtime);
    const artifacts = new TaskArtifacts(runtime.artifactsDir);
    fs.writeFileSync(path.join(artifacts.downloadsDir(taskId), 'unsafe.html'), '<script>alert(1)</script>');
    const large = path.join(artifacts.downloadsDir(taskId), 'large.png');
    fs.writeFileSync(large, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.truncateSync(large, 10 * 1024 * 1024 + 1);

    const listed = await listArtifacts(runtime, taskId);
    assert.equal(listed.statusCode, 200, listed.body);
    assert.equal(listed.json().artifacts.some((item) => item.fileName === 'unsafe.html'), false);
    assert.equal(listed.json().artifacts.some((item) => item.fileName === 'large.png'), false);

    for (const [file, expected] of [
      ['unsafe.html', 415],
      ['large.png', 413],
    ] as const) {
      const response = await runtime.app.inject({
        method: 'GET',
        url: `/api/v1/browser/tasks/${taskId}/artifacts/${artifactId(`downloads/${file}`)}/content`,
        headers: { 'X-Tenant-Id': 'tenant-a' },
      });
      assert.equal(response.statusCode, expected, `${file}: ${response.body}`);
    }
  } finally {
    await shutdown(runtime);
  }
});

test('公开任务/steps 投影产物且不泄露绝对路径；内部记录仍保留执行路径', async () => {
  const runtime = await createFakeRuntime();
  try {
    const taskId = await createTask(runtime, { executionMode: 'require_approval' });
    await waitForTaskStatus(runtime, taskId, ['WAITING_APPROVAL']);
    const artifacts = new TaskArtifacts(runtime.artifactsDir);
    const downloadPath = path.join(artifacts.downloadsDir(taskId), 'report.csv');
    fs.writeFileSync(downloadPath, 'a,b\n1,2\n');
    const screenshotPath = path.join(artifacts.screenshotsDir(taskId), 'step-1.png');
    fs.writeFileSync(screenshotPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const raw = await runtime.service.loadTask(taskId);
    const steps: StepResult[] = raw.steps.map((step) => ({
      ...step,
      screenshot: screenshotPath,
      validations: [
        ...step.validations,
        {
          ok: true,
          kind: 'download',
          detail: downloadPath,
          ...( { filePath: downloadPath } ),
        } as StepResult['validations'][number],
      ],
    }));
    runtime.store.update(taskId, {
      steps,
      sessionSummary: {
        cookieNames: ['fake_cookie'],
        storageStateRef: '/tmp/fake-storage-state.json',
        policyViolations: [],
      },
    });

    for (const suffix of ['', '/steps']) {
      const response = await runtime.app.inject({
        method: 'GET',
        url: `/api/v1/browser/tasks/${taskId}${suffix}`,
      });
      assert.equal(response.statusCode, 200, response.body);
      const text = response.body;
      assert.equal(text.includes(runtime.artifactsDir), false, text);
      assert.equal(text.includes('/tmp/fake-'), false, text);
      assert.equal(text.includes('summaryPath'), false, text);
      assert.equal(text.includes('storageStateRef'), false, text);
      assert.equal(text.includes('leaseOwner'), false, text);
      const body = JSON.parse(text) as PublicTask & { steps: PublicTask['steps'] };
      for (const step of body.steps) {
        assert.equal(step.screenshot, undefined);
        assert.ok(step.artifact?.artifactId);
        assert.ok(step.artifact?.downloadUrl);
        const download = step.validations.find((item) => item.kind === 'download');
        assert.ok(download?.artifact?.artifactId);
        assert.equal(download?.detail?.includes(runtime.artifactsDir) ?? false, false);
        assert.equal(download?.filePath, undefined);
        if (step.approval?.screenshot !== undefined) {
          assert.equal(step.approval.screenshot, undefined);
          assert.ok(step.approval.artifact?.artifactId);
        }
      }
    }

    const internal = await runtime.service.loadTask(taskId);
    assert.ok(internal.summaryPath?.endsWith('task.json'));
    assert.ok(internal.steps[0].screenshot?.startsWith(runtime.artifactsDir));
    assert.ok(internal.sessionSummary?.storageStateRef);
  } finally {
    await shutdown(runtime);
  }
});
