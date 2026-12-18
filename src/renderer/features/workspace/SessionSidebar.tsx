import { useMemo, useState, type RefObject } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Clock,
  FolderGit2,
  Loader2,
  Moon,
  MoreHorizontal,
  Plus,
  Search,
  Settings,
  Sun,
} from 'lucide-react';
import { formatRoleWithAssignee } from '@shared/constants';
import type { RequirementCardDto, SessionDto } from '@shared/domain';
import { Button } from '@renderer/components/ui/Button';
import { ConfirmDialog } from '@renderer/components/ui/ConfirmDialog';
import { Dialog } from '@renderer/components/ui/Dialog';
import { DropdownMenu } from '@renderer/components/ui/DropdownMenu';
import { Input } from '@renderer/components/ui/Input';
import { Popover } from '@renderer/components/ui/Popover';
import { useChatStore } from '@renderer/stores/use-chat-store';
import { useOverlayStore } from '@renderer/stores/use-overlay-store';
import { useSettingsStore } from '@renderer/stores/use-settings-store';
import { useTaskStore } from '@renderer/stores/use-task-store';
import { useWorkspaceStore } from '@renderer/stores/use-workspace-store';
import { formatCompactRelativeTime, resolveEffectiveTheme } from '@renderer/utils/ux-helpers';

function HighlightedSnippet({ text, query }: { text: string; query: string }) {
  const trimmed = query.trim();
  if (!trimmed) return <>{text}</>;
  const lower = text.toLowerCase();
  const idx = lower.indexOf(trimmed.toLowerCase());
  if (idx < 0) return <>{text}</>;
  const before = text.slice(0, idx);
  const match = text.slice(idx, idx + trimmed.length);
  const after = text.slice(idx + trimmed.length);
  return (
    <>
      {before}
      <mark className="bg-tint-warning text-status-warning rounded-[0.18rem] px-0.5">
        {match}
      </mark>
      {after}
    </>
  );
}

interface SessionStatusSummary {
  runningCount: number;
  blockingCount: number;
  reviewCount: number;
  queuedCount: number;
  hasAbnormal: boolean;
  totalRequirements: number;
  completedRequirements: number;
  activeRoleLabel: string | null;
}

function deriveSessionStatus(
  session: SessionDto,
  reqs: RequirementCardDto[] | undefined,
): SessionStatusSummary {
  if (!reqs || reqs.length === 0) {
    const blockingCount = Math.max(0, session.needYouCount - session.reviewCount);
    return {
      runningCount: session.runningCount,
      blockingCount,
      reviewCount: session.reviewCount,
      queuedCount: session.queuedCount,
      hasAbnormal: session.hasAbnormal,
      totalRequirements: session.totalRequirements,
      completedRequirements: session.completedRequirements,
      activeRoleLabel: session.activeRoleLabel,
    };
  }

  let runningCount = 0;
  let blockingCount = 0;
  let reviewCount = 0;
  let queuedCount = 0;
  let hasAbnormal = false;
  let completedRequirements = 0;
  let latestRunning: RequirementCardDto | null = null;

  for (const r of reqs) {
    if (
      r.status === 'running' ||
      (r.status === 'decision' && r.pendingInteractionType === 'guardrail' && Boolean(r.activeExecutionId))
    ) {
      runningCount += 1;
      if (!latestRunning || r.updatedAt.localeCompare(latestRunning.updatedAt) > 0) {
        latestRunning = r;
      }
    }
    if (r.status === 'review') {
      reviewCount += 1;
    } else if (
      r.status === 'blocked' ||
      r.status === 'failed' ||
      r.status === 'interrupted' ||
      r.status === 'decision'
    ) {
      blockingCount += 1;
      if (r.status === 'blocked' || r.status === 'failed' || r.status === 'interrupted') {
        hasAbnormal = true;
      }
    } else if (r.status === 'queued') {
      queuedCount += 1;
    } else if (r.status === 'completed') {
      completedRequirements += 1;
    }
  }

  return {
    runningCount,
    blockingCount,
    reviewCount,
    queuedCount,
    hasAbnormal,
    totalRequirements: reqs.length,
    completedRequirements,
    activeRoleLabel: latestRunning
      ? formatRoleWithAssignee(latestRunning.roleName, latestRunning.assignee)
      : null,
  };
}

interface SessionSidebarProps {
  searchInputRef: RefObject<HTMLInputElement | null>;
}

export function SessionSidebar({ searchInputRef }: SessionSidebarProps) {
  const projects = useWorkspaceStore((s) => s.projects);
  const activeProject = useWorkspaceStore((s) => s.activeProject);
  const pickProjectFolder = useWorkspaceStore((s) => s.pickProjectFolder);
  const switchProject = useWorkspaceStore((s) => s.switchProject);

  const settings = useSettingsStore((s) => s.settings);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const updateSettings = useSettingsStore((s) => s.updateSettings);

  const projectMenuOpen = useOverlayStore((s) => s.projectMenuOpen);
  const setProjectMenuOpen = useOverlayStore((s) => s.setProjectMenuOpen);

  const sessions = useChatStore((s) => s.sessions);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const searchQuery = useChatStore((s) => s.searchQuery);
  const createSession = useChatStore((s) => s.createSession);
  const selectSession = useChatStore((s) => s.selectSession);
  const searchSessions = useChatStore((s) => s.searchSessions);
  const renameSession = useChatStore((s) => s.renameSession);
  const deleteSession = useChatStore((s) => s.deleteSession);

  const sidebarCollapsed = useTaskStore((s) => s.sidebarCollapsed);
  const projectRequirements = useTaskStore((s) => s.projectRequirements);

  const reqsBySessionId = useMemo(() => {
    const map = new Map<string, RequirementCardDto[]>();
    for (const req of projectRequirements) {
      const existing = map.get(req.sessionId);
      if (existing) {
        existing.push(req);
      } else {
        map.set(req.sessionId, [req]);
      }
    }
    return map;
  }, [projectRequirements]);

  const [renameTarget, setRenameTarget] = useState<{ id: string; title: string } | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<{
    sessionId: string;
    title: string;
    activeRequirements: RequirementCardDto[];
  } | null>(null);

  if (sidebarCollapsed) {
    return null;
  }

  const otherPausedTotal = projects
    .filter((p) => p.id !== activeProject?.id)
    .reduce((acc, p) => acc + p.pausedCount, 0);

  const effectiveTheme = resolveEffectiveTheme(settings.themeMode);
  const projectInitial = activeProject?.name?.slice(0, 1).toUpperCase() ?? 'B';

  async function handleNewSession() {
    if (!activeProject) return;
    await createSession(activeProject.id);
  }

  async function handleDelete(sessionId: string, title: string) {
    if (!activeProject) return;
    const res = await deleteSession(activeProject.id, sessionId, false);
    if (!res.deleted && res.requiresConfirm) {
      setDeleteConfirm({
        sessionId,
        title,
        activeRequirements: (res.activeRequirements ?? []) as RequirementCardDto[],
      });
    }
  }

  return (
    <aside
      data-testid="session-sidebar"
      className="w-[17rem] min-w-[16.5rem] max-w-[17.5rem] shrink-0 bg-bg-sidebar border-r border-border-subtle p-3 flex flex-col gap-2.5 overflow-hidden"
    >
      {/* Top: Project Switcher (moved from Topbar per UI-V12-01) */}
      <Popover
        open={projectMenuOpen}
        onOpenChange={setProjectMenuOpen}
        align="start"
        widthClass="w-[21rem]"
        trigger={
          <button
            type="button"
            data-testid="topbar-project-btn"
            className={`w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-[0.55rem] transition-colors cursor-pointer text-left ${
              activeProject
                ? 'hover:bg-bg-hover text-text-primary'
                : 'bg-tint-warning/70 text-status-warning'
            }`}
          >
            <div className="flex items-center gap-2.5 min-w-0 flex-1">
              <span className="w-7 h-7 rounded-[0.45rem] bg-brand-primary text-brand-primary-fg grid place-items-center text-[0.76rem] font-bold shrink-0">
                {activeProject ? projectInitial : <FolderGit2 className="w-3.5 h-3.5" />}
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-[0.84rem] font-semibold truncate">
                  {activeProject ? `项目: ${activeProject.name}` : '项目: 未选择'}
                </div>
                <div className="mono text-[0.7rem] text-text-muted truncate">
                  {activeProject ? activeProject.baseBranch : '点击登记本地 Git 仓库'}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {otherPausedTotal > 0 ? (
                <span className="px-1.5 py-0.5 rounded-[0.3rem] bg-tint-warning text-status-warning text-[0.68rem] font-semibold">
                  ⏸{otherPausedTotal}
                </span>
              ) : null}
              <ChevronDown className="w-3.5 h-3.5 text-text-muted shrink-0" />
            </div>
          </button>
        }
      >
        <div className="flex flex-col gap-2">
          <div className="text-[0.78rem] font-bold text-text-secondary">已登记项目</div>
          {projects.length === 0 ? (
            <div className="text-[0.8rem] text-text-muted py-2">尚未登记任何本地 Git 项目</div>
          ) : (
            <div className="flex flex-col gap-1 max-h-[14rem] overflow-y-auto">
              {projects.map((proj) => (
                <button
                  key={proj.id}
                  type="button"
                  data-testid={`project-menu-item-${proj.name}`}
                  onClick={() => void switchProject(proj.id, false)}
                  className={`w-full text-left px-2.5 py-1.5 rounded-[0.45rem] border text-[0.8rem] flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                    proj.id === activeProject?.id
                      ? 'bg-brand-primary-tint border-brand-primary/40 text-text-primary font-semibold'
                      : 'bg-bg-inset border-border-subtle text-text-secondary hover:text-text-primary hover:bg-bg-hover'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="truncate">{proj.name}</div>
                    <div className="mono text-[0.7rem] text-text-muted truncate">
                      {proj.rootPath}
                    </div>
                  </div>
                  {proj.pausedCount > 0 ? (
                    <span className="shrink-0 text-[0.72rem] text-status-warning font-semibold">
                      ⏸{proj.pausedCount}
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          )}
          <div className="pt-2 border-t border-border-subtle flex items-center justify-between gap-2">
            <Button
              size="sm"
              variant="primary"
              icon={<Plus className="w-3.5 h-3.5" />}
              onClick={() => {
                setProjectMenuOpen(false);
                void pickProjectFolder();
              }}
            >
              登记新项目
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setProjectMenuOpen(false);
                openSettings('project-basic');
              }}
            >
              当前项目设置…
            </Button>
          </div>
        </div>
      </Popover>

      <button
        type="button"
        data-testid="btn-new-session"
        disabled={!activeProject}
        onClick={() => void handleNewSession()}
        className="flex items-center justify-between px-3 py-2 rounded-[0.55rem] bg-bg-surface border border-border-subtle hover:bg-bg-hover hover:border-border-strong text-text-primary font-medium text-[0.83rem] cursor-pointer disabled:opacity-50 transition-colors shrink-0"
      >
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
          <Plus className="w-4 h-4 text-text-secondary" />
          新建会话
        </span>
        <span className="mono text-[0.71rem] text-text-muted whitespace-nowrap shrink-0">⌘N</span>
      </button>

      <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-[0.5rem] bg-bg-surface/80 border border-border-subtle focus-within:border-border-strong shrink-0">
        <Search className="w-3.5 h-3.5 text-text-muted shrink-0" />
        <input
          ref={searchInputRef}
          value={searchQuery}
          disabled={!activeProject}
          onChange={(e) => {
            if (activeProject) {
              void searchSessions(activeProject.id, e.target.value);
            }
          }}
          placeholder="搜索会话或消息"
          aria-label="搜索会话"
          className="w-full min-w-0 bg-transparent border-none outline-none text-[0.81rem] text-text-primary placeholder:text-text-muted"
        />
        <span className="mono text-[0.69rem] text-text-muted shrink-0">⌘K</span>
      </div>

      {/* Middle: Dual-row Live Sessions */}
      <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-1 pr-0.5">
        {sessions.map((session) => {
          const isActive = session.id === activeSessionId;
          const status = deriveSessionStatus(session, reqsBySessionId.get(session.id));
          const relativeTime = formatCompactRelativeTime(session.lastActiveAt);

          return (
            <div
              key={session.id}
              data-testid={`session-item-${session.id}`}
              className={`group flex items-start gap-1.5 px-2.5 py-2 rounded-[0.55rem] transition-colors ${
                isActive
                  ? 'bg-bg-active text-text-primary'
                  : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
              }`}
            >
              <button
                type="button"
                onClick={() => {
                  if (activeProject) {
                    void selectSession(activeProject.id, session.id, {
                      focusMessageId: session.matchedMessageId,
                    });
                  }
                }}
                className="flex-1 min-w-0 text-left cursor-pointer flex flex-col gap-1"
              >
                {/* Row 1: Title + relative time */}
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <span
                    className={`truncate text-[0.82rem] min-w-0 flex-1 ${
                      isActive ? 'font-semibold text-text-primary' : 'font-medium'
                    }`}
                  >
                    {session.title}
                  </span>
                  {relativeTime ? (
                    <span className="text-[0.68rem] text-text-muted whitespace-nowrap shrink-0">
                      {relativeTime}
                    </span>
                  ) : null}
                </div>

                {/* Row 2: Live status micro-bar or idle summary */}
                <div
                  data-testid={`session-status-${session.id}`}
                  className="flex items-center gap-1.5 min-w-0 flex-wrap"
                >
                  {session.snippet ? (
                    <span className="truncate text-[0.72rem] text-text-muted min-w-0 flex-1">
                      <HighlightedSnippet text={session.snippet} query={searchQuery} />
                    </span>
                  ) : status.runningCount > 0 ||
                    status.blockingCount > 0 ||
                    status.reviewCount > 0 ||
                    status.queuedCount > 0 ? (
                    <>
                      {status.runningCount > 0 ? (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[0.3rem] bg-brand-primary-tint text-brand-primary text-[0.68rem] font-semibold whitespace-nowrap shrink-0">
                          <span className="w-1.5 h-1.5 rounded-full bg-brand-primary animate-pulse shrink-0" />
                          <Loader2 className="w-2.5 h-2.5 animate-spin shrink-0" />
                          <span>
                            {status.runningCount === 1 && status.activeRoleLabel
                              ? status.activeRoleLabel
                              : `${status.runningCount} 运行中`}
                          </span>
                        </span>
                      ) : null}
                      {status.blockingCount > 0 ? (
                        <span
                          className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[0.3rem] text-[0.68rem] font-semibold whitespace-nowrap shrink-0 ${
                            status.hasAbnormal
                              ? 'bg-tint-danger text-status-danger'
                              : 'bg-tint-warning text-status-warning'
                          }`}
                        >
                          <AlertTriangle className="w-2.5 h-2.5 shrink-0" />
                          <span>{status.blockingCount} 待处理</span>
                        </span>
                      ) : null}
                      {status.reviewCount > 0 ? (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[0.3rem] bg-tint-success text-status-success text-[0.68rem] font-semibold whitespace-nowrap shrink-0">
                          <CheckCircle2 className="w-2.5 h-2.5 shrink-0" />
                          <span>{status.reviewCount} 待验收</span>
                        </span>
                      ) : null}
                      {status.runningCount === 0 &&
                      status.blockingCount === 0 &&
                      status.reviewCount === 0 &&
                      status.queuedCount > 0 ? (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[0.3rem] bg-bg-surface border border-border-subtle text-text-secondary text-[0.68rem] font-medium whitespace-nowrap shrink-0">
                          <Clock className="w-2.5 h-2.5 shrink-0" />
                          <span>{status.queuedCount} 排队</span>
                        </span>
                      ) : null}
                    </>
                  ) : (
                    <span className="truncate text-[0.71rem] text-text-muted min-w-0 flex-1">
                      {status.totalRequirements > 0
                        ? status.completedRequirements === status.totalRequirements
                          ? `${status.totalRequirements} 个需求 · 全部已完成`
                          : `${status.totalRequirements} 个需求 · 已完成 ${status.completedRequirements}`
                        : session.lastMessagePreview || '暂无对话'}
                    </span>
                  )}
                </div>
              </button>

              <DropdownMenu
                trigger={
                  <button
                    type="button"
                    aria-label="会话操作"
                    className="mt-0.5 p-0.5 rounded-[0.25rem] text-text-muted hover:text-text-primary opacity-60 group-hover:opacity-100 cursor-pointer shrink-0"
                  >
                    <MoreHorizontal className="w-3.5 h-3.5" />
                  </button>
                }
                items={[
                  {
                    id: 'rename',
                    label: '重命名',
                    onSelect: () => setRenameTarget({ id: session.id, title: session.title }),
                  },
                  {
                    id: 'delete',
                    label: '删除会话',
                    danger: true,
                    onSelect: () => void handleDelete(session.id, session.title),
                  },
                ]}
              />
            </div>
          );
        })}
      </div>

      {/* Bottom: Quick Theme Toggle & Settings */}
      <div className="pt-2 border-t border-border-subtle flex items-center justify-between gap-1.5 shrink-0">
        <button
          type="button"
          data-testid="sidebar-theme-toggle"
          title="切换明暗主题"
          onClick={() =>
            void updateSettings(
              { themeMode: effectiveTheme === 'dark' ? 'light' : 'dark' },
              { silent: true },
            )
          }
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[0.5rem] text-[0.78rem] text-text-secondary hover:text-text-primary hover:bg-bg-hover whitespace-nowrap shrink-0 cursor-pointer transition-colors"
        >
          {effectiveTheme === 'dark' ? (
            <Sun className="w-3.5 h-3.5 shrink-0" />
          ) : (
            <Moon className="w-3.5 h-3.5 shrink-0" />
          )}
          <span>{effectiveTheme === 'dark' ? '浅色' : '深色'}</span>
        </button>

        <button
          type="button"
          data-testid="topbar-settings-btn"
          onClick={() => openSettings('general')}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[0.5rem] text-[0.78rem] font-medium text-text-secondary hover:text-text-primary hover:bg-bg-hover whitespace-nowrap shrink-0 cursor-pointer transition-colors"
        >
          <Settings className="w-3.5 h-3.5 shrink-0" />
          <span>设置</span>
          <span className="mono text-[0.68rem] text-text-muted">⌘,</span>
        </button>
      </div>

      {/* Rename Session Dialog */}
      <Dialog
        open={Boolean(renameTarget)}
        onOpenChange={(open) => !open && setRenameTarget(null)}
        title="重命名会话"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRenameTarget(null)}>
              取消
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                if (activeProject && renameTarget && renameTarget.title.trim()) {
                  void renameSession(
                    activeProject.id,
                    renameTarget.id,
                    renameTarget.title.trim(),
                  );
                  setRenameTarget(null);
                }
              }}
            >
              保存
            </Button>
          </>
        }
      >
        <Input
          value={renameTarget?.title ?? ''}
          onChange={(e) =>
            setRenameTarget((prev) => (prev ? { ...prev, title: e.target.value } : null))
          }
          placeholder="输入新会话标题"
        />
      </Dialog>

      {/* Delete Session with Active Requirements Confirm */}
      <ConfirmDialog
        open={Boolean(deleteConfirm)}
        onOpenChange={(open) => !open && setDeleteConfirm(null)}
        title={`删除会话「${deleteConfirm?.title ?? ''}」？`}
        description="以下未结束需求将被立即停止（worktree 与分支保留）："
        confirmLabel={`停止 ${deleteConfirm?.activeRequirements.length ?? 0} 个任务并删除`}
        onConfirm={() => {
          if (activeProject && deleteConfirm) {
            void deleteSession(activeProject.id, deleteConfirm.sessionId, true);
            setDeleteConfirm(null);
          }
        }}
      >
        <div className="flex flex-col gap-1.5 text-[0.8rem]">
          {deleteConfirm?.activeRequirements.map((req) => (
            <div
              key={req.id}
              className="rounded-[0.45rem] bg-bg-inset border border-border-subtle px-2.5 py-1.5 flex items-center justify-between gap-2"
            >
              <span className="truncate">
                <span className="mono font-bold">#{req.id}</span> {req.title}
              </span>
              <span className="text-text-muted">{req.status}</span>
            </div>
          ))}
        </div>
      </ConfirmDialog>
    </aside>
  );
}
