import { SANDBOX_WRITABLE_PRESETS } from '@shared/constants';
import {
  ConfirmCardPayloadSchema,
  type ConfirmCardPayload,
  type PendingInteractionType,
  type RequirementCardDto,
  type RequirementChip,
  type RequirementDetailDto,
  type RequirementStatus,
  type ReviewKind,
  type RoleDto,
  type UsageSummaryDto,
} from '@shared/domain';

export const MAX_DRAFT_IMAGES = 4;
export const MAX_DRAFT_FILES = 10;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

export function resolveEffectiveTheme(
  themeMode: 'system' | 'dark' | 'light',
  prefersDark?: boolean,
): 'dark' | 'light' {
  if (themeMode === 'dark' || themeMode === 'light') {
    return themeMode;
  }
  if (typeof prefersDark === 'boolean') {
    return prefersDark ? 'dark' : 'light';
  }
  const maybeWindow = (
    globalThis as {
      matchMedia?: (query: string) => { matches: boolean };
    }
  ).matchMedia;
  if (typeof maybeWindow === 'function') {
    return maybeWindow('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'dark';
}

/**
 * Dynamically picks a writable & enabled role for commit auto-fix or rework.
 * Priority: current stage role (if writable+enabled) -> latest writable stage -> first enabled writable role.
 */
export function findWritableRoleForRequirement(
  detail: RequirementDetailDto | null,
  roles: RoleDto[],
  enabledRoleIds: string[],
): string | null {
  const enabledSet = new Set(enabledRoleIds);
  const writableEnabled = roles.filter(
    (r) => r.enabled && enabledSet.has(r.id) && r.accessMode === 'write',
  );
  if (writableEnabled.length === 0) {
    return null;
  }
  const writableById = new Map(writableEnabled.map((r) => [r.id, r]));

  if (detail) {
    if (writableById.has(detail.requirement.currentRoleId)) {
      return detail.requirement.currentRoleId;
    }
    for (let i = detail.stages.length - 1; i >= 0; i -= 1) {
      const roleId = detail.stages[i].roleId;
      if (writableById.has(roleId)) {
        return roleId;
      }
    }
  }
  return writableEnabled[0].id;
}

/**
 * Risk ordering for "需要你" group:
 * 0 = H1 guardrail, 1 = failed/blocked/interrupted, 2 = decision, 3 = stage review, 4 = final review.
 */
export function getNeedYouPriority(req: RequirementCardDto): number {
  if (req.status === 'decision' && req.pendingInteractionType === 'guardrail') {
    return 0;
  }
  if (req.status === 'failed' || req.status === 'blocked' || req.status === 'interrupted') {
    return 1;
  }
  if (req.status === 'decision') {
    return 2;
  }
  if (req.status === 'review' && req.reviewKind === 'stage') {
    return 3;
  }
  if (req.status === 'review') {
    return 4;
  }
  return 5;
}

export interface DroppedFilesValidationResult {
  acceptedImages: File[];
  acceptedFiles: File[];
  errors: string[];
}

export function validateDroppedFiles(
  dropped: File[],
  currentImageCount: number,
  currentFileCount: number,
): DroppedFilesValidationResult {
  const acceptedImages: File[] = [];
  const acceptedFiles: File[] = [];
  const errors: string[] = [];

  let imgSlots = Math.max(0, MAX_DRAFT_IMAGES - currentImageCount);
  let fileSlots = Math.max(0, MAX_DRAFT_FILES - currentFileCount);

  for (const file of dropped) {
    const isImage = file.type.startsWith('image/');
    if (isImage) {
      if (file.size > MAX_IMAGE_BYTES) {
        errors.push(`图片「${file.name || '未命名'}」超过 20MB 限制`);
        continue;
      }
      if (imgSlots <= 0) {
        errors.push(`最多只能附加 ${MAX_DRAFT_IMAGES} 张图片，已跳过「${file.name}」`);
        continue;
      }
      acceptedImages.push(file);
      imgSlots -= 1;
    } else {
      if (file.size > MAX_FILE_BYTES) {
        errors.push(`文件「${file.name || '未命名'}」超过 50MB 限制`);
        continue;
      }
      if (fileSlots <= 0) {
        errors.push(`单次最多附加 ${MAX_DRAFT_FILES} 个普通文件，已跳过「${file.name}」`);
        continue;
      }
      acceptedFiles.push(file);
      fileSlots -= 1;
    }
  }

  return { acceptedImages, acceptedFiles, errors };
}

export function formatRelativeDuration(
  isoStart: string | null | undefined,
  nowMs = Date.now(),
): string | null {
  if (!isoStart) return null;
  const startMs = Date.parse(isoStart);
  if (!Number.isFinite(startMs)) return null;
  const diffSec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m${diffSec % 60 > 0 ? ` ${diffSec % 60}s` : ''}`;
  const hours = Math.floor(mins / 60);
  return `${hours}h ${mins % 60}m`;
}

export function formatRelativeAgo(
  isoAt: string | null | undefined,
  nowMs = Date.now(),
): string | null {
  if (!isoAt) return null;
  const atMs = Date.parse(isoAt);
  if (!Number.isFinite(atMs)) return null;
  const diffSec = Math.max(0, Math.floor((nowMs - atMs) / 1000));
  if (diffSec < 15) return '刚刚活动';
  if (diffSec < 60) return `${diffSec}秒前活动`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}分钟前活动`;
  const hours = Math.floor(mins / 60);
  return `${hours}小时前活动`;
}

/** Formats compact relative time for session sidebar items (e.g. 刚刚 / 5m / 2h / 昨天 / MM/DD). */
export function formatCompactRelativeTime(
  isoAt: string | null | undefined,
  nowMs = Date.now(),
): string {
  if (!isoAt) return '';
  const atMs = Date.parse(isoAt);
  if (!Number.isFinite(atMs)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - atMs) / 1000));
  if (diffSec < 60) return '刚刚';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days === 1) return '昨天';
  if (days < 7) return `${days}天前`;
  const d = new Date(atMs);
  return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
}

export function buildRequirementDiagnosticSummary(params: {
  req: RequirementCardDto;
  projectName: string;
  logsDir: string;
  latestError?: string | null;
}): string {
  const { req, projectName, logsDir, latestError } = params;
  const workerLogPath = logsDir
    ? `${logsDir}/workers/req-${req.id}-${req.currentRoleId}.log`
    : `workers/req-${req.id}-${req.currentRoleId}.log`;

  return [
    `# BeeClaw 需求诊断摘要`,
    `- 需求: #${req.id} ${req.title}`,
    `- 项目: ${projectName} (projectId=${req.projectId}, sessionId=${req.sessionId})`,
    `- 状态: ${req.status}${req.reviewKind ? ` (${req.reviewKind})` : ''}${req.pendingInteractionType ? ` (${req.pendingInteractionType})` : ''}`,
    `- 角色: ${req.roleName}${req.assignee ? ` · ${req.assignee}` : ''} (${req.currentRoleId})`,
    `- 引擎/模型: ${req.engineLabel}${req.model ? ` / ${req.model}` : ''}`,
    `- 分支: ${req.branchName ?? '未创建'} (base=${req.baseBranch ?? '-'})`,
    `- Worktree: ${req.worktreePath ?? '未创建'}`,
    `- 状态说明: ${req.statusSubInfo || req.lastReportSummary || '无'}`,
    ...(latestError ? [`- 最近错误: ${latestError}`] : []),
    `- 日志目录: ${logsDir || '（默认平台日志目录）'}`,
    `- Worker 日志: ${workerLogPath}`,
  ].join('\n');
}

export interface ResolvedRequirementChipDisplay {
  requirementId: number;
  title: string;
  roleName: string;
  assignee: string;
  status: RequirementStatus;
  reviewKind: ReviewKind | null;
  pendingInteractionType: PendingInteractionType | null;
  labelOverride?: string;
}

const TRANSIENT_CHIP_STATUSES = new Set<RequirementStatus>([
  'queued',
  'running',
  'decision',
  'review',
  'paused',
]);

/** Merge persisted chip snapshot with live stage-scoped RequirementCardDto state for accurate timeline CARD-01 display. */
export function resolveRequirementChipDisplay(
  chip: RequirementChip,
  liveReq?: RequirementCardDto | null,
): ResolvedRequirementChipDisplay {
  if (!liveReq) {
    return {
      requirementId: chip.requirementId,
      title: chip.title,
      roleName: chip.roleName,
      assignee: chip.assignee,
      status: chip.status,
      reviewKind: null,
      pendingInteractionType: null,
    };
  }

  if (chip.stageId) {
    if (liveReq.currentStageId === chip.stageId) {
      return {
        requirementId: chip.requirementId,
        title: liveReq.title,
        roleName: liveReq.roleName,
        assignee: liveReq.assignee,
        status: liveReq.status,
        reviewKind: liveReq.reviewKind ?? null,
        pendingInteractionType: liveReq.pendingInteractionType ?? null,
      };
    }

    const stageBrief = liveReq.stageSummaries?.find((s) => s.id === chip.stageId);
    const roleName = stageBrief?.roleName || chip.roleName;
    const assignee = stageBrief ? stageBrief.assignee : chip.assignee;

    if (stageBrief?.status === 'failed') {
      return {
        requirementId: chip.requirementId,
        title: liveReq.title,
        roleName,
        assignee,
        status: 'failed',
        reviewKind: null,
        pendingInteractionType: null,
      };
    }
    if (stageBrief?.status === 'stopped') {
      return {
        requirementId: chip.requirementId,
        title: liveReq.title,
        roleName,
        assignee,
        status: 'stopped',
        reviewKind: null,
        pendingInteractionType: null,
      };
    }
    if (stageBrief?.status === 'returned') {
      return {
        requirementId: chip.requirementId,
        title: liveReq.title,
        roleName,
        assignee,
        status: 'paused',
        reviewKind: null,
        pendingInteractionType: null,
        labelOverride: '已退回返工',
      };
    }

    return {
      requirementId: chip.requirementId,
      title: liveReq.title,
      roleName,
      assignee,
      status: 'completed',
      reviewKind: null,
      pendingInteractionType: null,
    };
  }

  // Legacy chips created without stageId: sync live state only when still on the same role+assignee
  if (liveReq.roleName === chip.roleName && liveReq.assignee === chip.assignee) {
    return {
      requirementId: chip.requirementId,
      title: liveReq.title,
      roleName: liveReq.roleName,
      assignee: liveReq.assignee,
      status: liveReq.status,
      reviewKind: liveReq.reviewKind ?? null,
      pendingInteractionType: liveReq.pendingInteractionType ?? null,
    };
  }

  return {
    requirementId: chip.requirementId,
    title: liveReq.title,
    roleName: chip.roleName,
    assignee: chip.assignee,
    status: TRANSIENT_CHIP_STATUSES.has(chip.status) ? 'completed' : chip.status,
    reviewKind: null,
    pendingInteractionType: null,
  };
}

export type DrawerTabKey = 'process' | 'diff' | 'brief';
export type DrawerSortOrder = 'asc' | 'desc';
export type DrawerSortOrders = Record<DrawerTabKey, DrawerSortOrder>;

export const DRAWER_SORT_ORDERS_STORAGE_KEY = 'beeclaw.drawer.sortOrders';
export const DEFAULT_DRAWER_SORT_ORDERS: DrawerSortOrders = {
  process: 'asc',
  diff: 'asc',
  brief: 'asc',
};

export interface StorageReader {
  getItem: (key: string) => string | null;
}

export interface StorageWriter {
  setItem: (key: string, value: string) => void;
}

function getBrowserLocalStorage(): (StorageReader & StorageWriter) | null {
  try {
    return (
      (globalThis as { localStorage?: StorageReader & StorageWriter }).localStorage ?? null
    );
  } catch {
    return null;
  }
}

function isDrawerSortOrder(value: unknown): value is DrawerSortOrder {
  return value === 'asc' || value === 'desc';
}

/** Reads persisted per-tab sort orders for RequirementDrawer, falling back to ascending order. */
export function readDrawerSortOrders(storage?: StorageReader | null): DrawerSortOrders {
  const target = storage !== undefined ? storage : getBrowserLocalStorage();
  if (!target) {
    return { ...DEFAULT_DRAWER_SORT_ORDERS };
  }
  try {
    const raw = target.getItem(DRAWER_SORT_ORDERS_STORAGE_KEY);
    if (!raw) {
      return { ...DEFAULT_DRAWER_SORT_ORDERS };
    }
    const parsed = JSON.parse(raw) as Partial<Record<DrawerTabKey, unknown>> | null;
    if (!parsed || typeof parsed !== 'object') {
      return { ...DEFAULT_DRAWER_SORT_ORDERS };
    }
    return {
      process: isDrawerSortOrder(parsed.process)
        ? parsed.process
        : DEFAULT_DRAWER_SORT_ORDERS.process,
      diff: isDrawerSortOrder(parsed.diff) ? parsed.diff : DEFAULT_DRAWER_SORT_ORDERS.diff,
      brief: isDrawerSortOrder(parsed.brief) ? parsed.brief : DEFAULT_DRAWER_SORT_ORDERS.brief,
    };
  } catch {
    return { ...DEFAULT_DRAWER_SORT_ORDERS };
  }
}

/** Persists per-tab sort orders for RequirementDrawer without throwing in restricted storage contexts. */
export function writeDrawerSortOrders(
  orders: DrawerSortOrders,
  storage?: StorageWriter | null,
): void {
  const target = storage !== undefined ? storage : getBrowserLocalStorage();
  if (!target) {
    return;
  }
  try {
    target.setItem(DRAWER_SORT_ORDERS_STORAGE_KEY, JSON.stringify(orders));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

/** Returns a shallow copy ordered ascending (original order) or descending (reversed). */
export function orderByDirection<T>(items: readonly T[], order: DrawerSortOrder): T[] {
  return order === 'desc' ? [...items].reverse() : [...items];
}

export interface WritablePresetDescriptor {
  id: string;
  relativePaths: readonly string[];
}

/**
 * Checks whether a writable-root preset is active in `project.writableRoots`.
 * Matches either the canonical preset ID (`preset:xxx`) or all of its expanded relative paths.
 */
export function isWritablePresetEnabled(
  roots: readonly string[],
  preset: WritablePresetDescriptor,
): boolean {
  if (roots.includes(preset.id)) {
    return true;
  }
  return preset.relativePaths.every((relativePath) => {
    const normalizedRel = relativePath.replaceAll('\\', '/');
    return roots.some((root) => root.replaceAll('\\', '/').endsWith(`/${normalizedRel}`));
  });
}

/**
 * Toggles a writable-root preset on/off cleanly, deduplicating both the canonical preset ID
 * and any previously expanded relative path entries.
 */
export function toggleWritablePreset(
  roots: readonly string[],
  presetId: string,
  enabled: boolean,
): string[] {
  const preset = SANDBOX_WRITABLE_PRESETS.find((item) => item.id === presetId);
  if (!preset) return [...roots];
  const normalizedRelativePaths = preset.relativePaths.map((item) => item.replaceAll('\\', '/'));
  const retained = roots.filter((root) => {
    if (root === preset.id) {
      return false;
    }
    const normalizedRoot = root.replaceAll('\\', '/');
    return !normalizedRelativePaths.some((relativePath) =>
      normalizedRoot.endsWith(`/${relativePath}`),
    );
  });
  return enabled ? [...retained, preset.id] : retained;
}

/**
 * Safely validates and normalizes a persisted CARD-02 ConfirmCardPayload.
 * Returns null when the payload is malformed or incompatible so the UI can render a safe fallback.
 */
export function normalizeConfirmCardPayload(raw: unknown): ConfirmCardPayload | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const parsed = ConfirmCardPayloadSchema.safeParse(raw);
  if (parsed.success) {
    return parsed.data;
  }
  return null;
}

/**
 * Formats a raw token count into a compact human-friendly string (`0`, `k`, `M`, `B`).
 */
export function formatCompactTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) {
    return '0';
  }
  const n = Math.round(tokens);
  if (n < 1_000) {
    return String(n);
  }
  if (n < 99_950) {
    return `${(n / 1_000).toFixed(1)}k`;
  }
  if (n < 999_500) {
    return `${Math.round(n / 1_000)}k`;
  }
  if (n < 9_995_000) {
    return `${(n / 1_000_000).toFixed(2)}M`;
  }
  if (n < 99_950_000) {
    return `${(n / 1_000_000).toFixed(1)}M`;
  }
  if (n < 999_500_000) {
    return `${Math.round(n / 1_000_000)}M`;
  }
  const billions = n / 1_000_000_000;
  return billions < 99.95 ? `${billions.toFixed(1)}B` : `${Math.round(billions)}B`;
}

/**
 * Formats the topbar token/quota capsule without exposing confusing "降级" wording.
 * When window quota is readable: `12.2k` + `· 72%` / `1.25M` + `· 72%`.
 * Otherwise: `12.2k tok` / `1.25M tok`.
 */
export function formatTopbarUsageLabel(
  usage: Pick<UsageSummaryDto, 'sessionTotalTokens' | 'quotaReadable' | 'quotaPercent'>,
): { primary: string; secondary: string | null } {
  const compactTokens = formatCompactTokenCount(usage.sessionTotalTokens);
  if (usage.quotaReadable && usage.quotaPercent !== null) {
    return {
      primary: compactTokens,
      secondary: `· ${usage.quotaPercent}%`,
    };
  }
  return {
    primary: `${compactTokens} tok`,
    secondary: null,
  };
}
