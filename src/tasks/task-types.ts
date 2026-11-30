import type {
  ActionIntent,
  ApprovalRecord,
  ApprovalRequest,
  StepResult,
} from '../core/types.js';
import type {
  ArtifactProjection,
  projectApproval,
  projectStep,
} from './task-artifact-service.js';

export type TaskStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'WAITING_APPROVAL'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export const TASK_STATUSES: readonly TaskStatus[] = [
  'PENDING',
  'RUNNING',
  'WAITING_APPROVAL',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
];

export type ExecutionMode = 'auto' | 'require_approval';

export interface TaskTarget {
  system: string;
  url: string;
}

export interface CreateTaskRequest {
  taskType: string;
  tenantId: string;
  userId?: string;
  target: TaskTarget;
  input: Record<string, unknown>;
  executionMode: ExecutionMode;
}

export interface TaskSessionSummary {
  cookieNames: string[];
  /** 不含凭据的归档引用（Postgres 为 pg:tenant/user/taskType，文件为路径） */
  storageStateRef?: string;
  policyViolations: string[];
}

export interface TaskError {
  name: string;
  code?: string;
  message: string;
  stepIndex?: number;
}

export interface TaskRecord {
  taskId: string;
  taskType: string;
  tenantId: string;
  userId: string;
  target: TaskTarget;
  input: Record<string, unknown>;
  executionMode: ExecutionMode;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  steps: StepResult[];
  policyViolations: string[];
  approvals: ApprovalRecord[];
  pendingApproval?: ApprovalRequest;
  sessionSummary?: TaskSessionSummary;
  error?: TaskError;
  cancelRequested: boolean;
  /** 任务级汇总 JSON 的落盘路径（仅排查用，进程重启不会回放） */
  summaryPath?: string;
  /** 当前租约持有实例（多实例模式）；单实例驱动不设置。 */
  leaseOwner?: string;
  /** 租约到期时间；为空表示无人持有或已释放。 */
  leaseExpiresAt?: string;
  /** 单调版本号，每次认领 / 写回 +1。 */
  version?: number;
}

/** 跨实例审批请求的结果：queued 表示已写入唤醒通知，等待持有实例消费。 */
export interface ApprovalQueueResult {
  taskId: string;
  status: TaskStatus;
  approval: 'queued';
  owner?: string;
}

export interface TaskView extends Omit<TaskRecord,
  'input' | 'steps' | 'approvals' | 'pendingApproval' | 'sessionSummary' |
  'summaryPath' | 'leaseOwner' | 'leaseExpiresAt' | 'version'> {
  input: Record<string, unknown>;
  steps: Array<ReturnType<typeof projectStep>>;
  approvals: Array<Omit<ApprovalRecord, 'request'> & { request: ReturnType<typeof projectApproval> }>;
  pendingApproval?: ReturnType<typeof projectApproval>;
  sessionSummary?: Omit<TaskSessionSummary, 'storageStateRef'>;
  summaryArtifact?: ArtifactProjection;
  totals: {
    steps: number;
    succeeded: number;
    blocked: number;
    failed: number;
    validations: number;
    validationFailures: number;
  };
}

export interface TaskListOptions {
  status?: TaskStatus;
  limit?: number;
  offset?: number;
}

/** 列表投影：不返回 input、steps、审批历史等大字段。 */
export interface TaskSummary {
  taskId: string;
  taskType: string;
  status: TaskStatus;
  target: TaskTarget;
  executionMode: ExecutionMode;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  error?: TaskError;
  pendingApproval?: ReturnType<typeof projectApproval>;
  summaryArtifact?: ArtifactProjection;
}

export interface TaskListResult {
  records: TaskSummary[];
  total: number;
  limit: number;
  offset: number;
}

export function summarizeTask(task: TaskRecord): TaskSummary {
  return {
    taskId: task.taskId,
    taskType: task.taskType,
    status: task.status,
    target: { ...task.target },
    executionMode: task.executionMode,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.startedAt ? { startedAt: task.startedAt } : {}),
    ...(task.finishedAt ? { finishedAt: task.finishedAt } : {}),
    ...(task.error ? { error: task.error } : {}),
    ...(task.pendingApproval ? { pendingApproval: task.pendingApproval } : {}),
  };
}

export type ExecutionOutcome =
  | { status: 'completed'; sessionSummary?: TaskSessionSummary }
  | { status: 'failed'; error: TaskError; sessionSummary?: TaskSessionSummary }
  | { status: 'waiting_approval'; approval: ApprovalRequest; sessionSummary?: TaskSessionSummary }
  | { status: 'cancelled'; sessionSummary?: TaskSessionSummary };

export interface ExecutionHooks {
  onStep: (step: StepResult) => void;
  isCancelRequested: () => boolean;
}

export interface TaskExecution {
  run(options?: { grantedStepIndex?: number }): Promise<ExecutionOutcome>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}

export interface ExecutionFactory {
  create(task: TaskRecord, hooks: ExecutionHooks): Promise<TaskExecution>;
  shutdown?: () => Promise<void>;
}

export interface WorkflowPlan {
  description: string;
  steps: ActionIntent[];
}

export interface BrowserTaskPlan {
  task: TaskRecord;
  plan: WorkflowPlan;
}
