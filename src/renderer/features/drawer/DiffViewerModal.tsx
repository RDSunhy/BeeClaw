import * as RadixDialog from '@radix-ui/react-dialog';
import { DiffModeEnum, DiffView } from '@git-diff-view/react';
import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownUp,
  ExternalLink,
  FileCode,
  FileDiff,
  GitCommitHorizontal,
  Maximize2,
  Minimize2,
  RotateCcw,
  X,
} from 'lucide-react';
import type { DiffFileContentResponse, DiffSummaryResponse } from '@shared/domain';
import { DrawerAlertBanner } from '@renderer/components/cards/DrawerAlertBanner';
import { Button } from '@renderer/components/ui/Button';
import { SegmentedControl } from '@renderer/features/settings/SettingsPrimitives';
import { useDrawerStore } from '@renderer/stores/use-drawer-store';
import { useOverlayStore } from '@renderer/stores/use-overlay-store';
import { useSettingsStore } from '@renderer/stores/use-settings-store';
import { useTaskStore } from '@renderer/stores/use-task-store';
import {
  orderByDirection,
  readDrawerSortOrders,
  resolveEffectiveTheme,
  writeDrawerSortOrders,
  type DrawerSortOrder,
} from '@renderer/utils/ux-helpers';

function inferLang(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'ts':
    case 'tsx':
      return 'typescript';
    case 'js':
    case 'jsx':
      return 'javascript';
    case 'json':
      return 'json';
    case 'css':
      return 'css';
    case 'md':
      return 'markdown';
    case 'sql':
      return 'sql';
    case 'html':
      return 'xml';
    default:
      return 'plaintext';
  }
}

/** V12.2-02: Large centered code Diff review modal replacing inline narrow drawer diffs. */
export function DiffViewerModal() {
  const modal = useOverlayStore((s) => s.diffViewerModal);
  const closeModal = useOverlayStore((s) => s.closeDiffViewerModal);
  const openCommitModal = useOverlayStore((s) => s.openCommitModal);
  const pushToast = useOverlayStore((s) => s.pushToast);

  const themeMode = useSettingsStore((s) => s.settings.themeMode);
  const resolvedTheme = resolveEffectiveTheme(themeMode);

  const diffMode = useDrawerStore((s) => s.diffMode);
  const setDiffMode = useDrawerStore((s) => s.setDiffMode);
  const openDrawer = useDrawerStore((s) => s.openDrawer);
  const openDirectForm = useDrawerStore((s) => s.openDirectForm);

  const requirementsBySession = useTaskStore((s) => s.requirementsBySession);
  const projectRequirements = useTaskStore((s) => s.projectRequirements);
  const archiveFinal = useTaskStore((s) => s.archiveFinal);

  const [fullscreen, setFullscreen] = useState(false);
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [loadingFile, setLoadingFile] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [summary, setSummary] = useState<DiffSummaryResponse | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<DiffFileContentResponse | null>(null);
  const [sortOrder, setSortOrder] = useState<DrawerSortOrder>(() => readDrawerSortOrders().diff);
  const [busyAction, setBusyAction] = useState(false);

  const liveReq = useMemo(() => {
    if (!modal) return null;
    const sessList = requirementsBySession[modal.sessionId] ?? [];
    return (
      sessList.find((r) => r.id === modal.reqId) ??
      projectRequirements.find((r) => r.id === modal.reqId) ??
      null
    );
  }, [modal, projectRequirements, requirementsBySession]);

  useEffect(() => {
    if (!modal) {
      setSummary(null);
      setSelectedFile(null);
      setFileContent(null);
      setErrorMsg(null);
      setFullscreen(false);
      return;
    }

    let cancelled = false;
    const loadSummary = async () => {
      setLoadingSummary(true);
      setErrorMsg(null);
      setSummary(null);
      setSelectedFile(null);
      setFileContent(null);

      const res = await window.beeclaw.getRequirementDiffSummary({
        projectId: modal.projectId,
        sessionId: modal.sessionId,
        reqId: modal.reqId,
      });
      if (cancelled) return;
      if (!res.ok) {
        setErrorMsg(res.error.message);
        setLoadingSummary(false);
        return;
      }

      setSummary(res.data);
      const files = orderByDirection(res.data.files, readDrawerSortOrders().diff);
      const preferred =
        modal.initialFilePath && files.some((f) => f.filePath === modal.initialFilePath)
          ? modal.initialFilePath
          : (files[0]?.filePath ?? null);
      setSelectedFile(preferred);
      setLoadingSummary(false);
    };

    void loadSummary();
    return () => {
      cancelled = true;
    };
  }, [modal]);

  useEffect(() => {
    if (!modal || !selectedFile) {
      setFileContent(null);
      return;
    }
    let cancelled = false;
    const loadFile = async () => {
      setLoadingFile(true);
      const res = await window.beeclaw.getRequirementDiffFile({
        projectId: modal.projectId,
        sessionId: modal.sessionId,
        reqId: modal.reqId,
        filePath: selectedFile,
      });
      if (cancelled) return;
      if (!res.ok) {
        pushToast('danger', res.error.message);
        setLoadingFile(false);
        return;
      }
      setFileContent(res.data);
      setLoadingFile(false);
    };

    void loadFile();
    return () => {
      cancelled = true;
    };
  }, [modal, pushToast, selectedFile]);

  const orderedFiles = useMemo(
    () => (summary ? orderByDirection(summary.files, sortOrder) : []),
    [sortOrder, summary],
  );

  if (!modal) return null;

  const isFinalReview = liveReq?.status === 'review' && liveReq.reviewKind === 'final';
  const reqTitle = liveReq?.title ?? `需求 #${modal.reqId}`;

  function handleToggleSortOrder() {
    const next: DrawerSortOrder = sortOrder === 'asc' ? 'desc' : 'asc';
    setSortOrder(next);
    const current = readDrawerSortOrders();
    writeDrawerSortOrders({ ...current, diff: next });
  }

  function handleOpenEditor() {
    if (!modal) return;
    void window.beeclaw.openExternal({
      projectId: modal.projectId,
      reqId: modal.reqId,
      kind: 'editor',
    });
  }

  async function handleArchiveDirectOnly() {
    if (!modal) return;
    setBusyAction(true);
    try {
      await archiveFinal(modal.projectId, modal.sessionId, modal.reqId, {
        allowDirtyDirect: true,
      });
      closeModal();
    } finally {
      setBusyAction(false);
    }
  }

  function handleOpenCommit() {
    if (!modal) return;
    const title = liveReq?.title ?? `req-${modal.reqId}`;
    closeModal();
    openCommitModal({
      projectId: modal.projectId,
      sessionId: modal.sessionId,
      reqId: modal.reqId,
      defaultMessage: `feat: ${title}`,
    });
  }

  function handleRework() {
    if (!modal) return;
    const targetStageId = liveReq?.currentStageId ?? null;
    closeModal();
    void openDrawer(modal.projectId, modal.sessionId, modal.reqId, {
      initialStageId: targetStageId,
    }).then(() => {
      openDirectForm('rework');
    });
  }

  return (
    <RadixDialog.Root open={Boolean(modal)} onOpenChange={(open) => !open && closeModal()}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 z-50 bg-black/55 backdrop-blur-[2px]" />
        <RadixDialog.Content
          data-testid="diff-viewer-modal"
          onEscapeKeyDown={(e) => {
            e.preventDefault();
            closeModal();
          }}
          className={`fixed left-1/2 top-1/2 z-50 -translate-x-1/2 -translate-y-1/2 rounded-[0.875rem] bg-bg-surface border border-border-strong shadow-[var(--shadow-modal)] flex flex-col overflow-hidden focus:outline-none transition-all duration-150 ${
            fullscreen ? 'w-[96vw] max-w-none h-[94vh]' : 'w-[90vw] max-w-[1400px] h-[88vh]'
          }`}
        >
          {/* Sticky Header */}
          <header className="shrink-0 px-4 py-3 border-b border-border-subtle bg-bg-sidebar flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2.5 min-w-0 flex-1">
              <FileDiff className="w-4 h-4 text-brand-primary shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap min-w-0">
                  <RadixDialog.Title className="m-0 text-[0.96rem] font-semibold text-text-primary truncate">
                    <span className="mono font-bold">#{modal.reqId}</span> · {reqTitle}
                  </RadixDialog.Title>
                  {summary ? (
                    <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-bg-surface border border-border-subtle text-[0.72rem] text-text-secondary whitespace-nowrap shrink-0">
                      <span>基准</span>
                      <span className="mono text-text-primary">
                        {(summary.baseCommitSha ?? 'HEAD').slice(0, 7)}
                      </span>
                      <span>·</span>
                      <span>{summary.files.length} 文件</span>
                      <span className="mono text-status-success">+{summary.totalAdditions}</span>
                      <span className="mono text-status-danger">-{summary.totalDeletions}</span>
                    </span>
                  ) : null}
                </div>
                <RadixDialog.Description className="sr-only">
                  大屏代码 Diff 审阅与最终验收提交窗口
                </RadixDialog.Description>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0 flex-wrap">
              <SegmentedControl<'split' | 'unified'>
                value={diffMode}
                onValueChange={setDiffMode}
                ariaLabel="Diff 对比模式"
                options={[
                  { value: 'split', label: '双栏 Split', testId: 'diff-mode-split' },
                  { value: 'unified', label: '单栏 Unified', testId: 'diff-mode-unified' },
                ]}
              />
              <Button
                size="sm"
                variant="ghost"
                icon={<ExternalLink className="w-3.5 h-3.5" />}
                onClick={handleOpenEditor}
              >
                在编辑器打开
              </Button>
              <Button
                size="sm"
                variant="ghost"
                data-testid="diff-viewer-fullscreen-btn"
                icon={
                  fullscreen ? (
                    <Minimize2 className="w-3.5 h-3.5" />
                  ) : (
                    <Maximize2 className="w-3.5 h-3.5" />
                  )
                }
                onClick={() => setFullscreen((v) => !v)}
              >
                {fullscreen ? '退出全屏' : '全屏'}
              </Button>
              <button
                type="button"
                aria-label="关闭 Diff 审阅弹窗"
                data-testid="diff-viewer-close-btn"
                onClick={closeModal}
                className="p-1.5 rounded-[0.42rem] text-text-muted hover:text-text-primary hover:bg-bg-hover cursor-pointer transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </header>

          {/* Guardrail Diff Violation Strip */}
          {liveReq && liveReq.diffViolations.length > 0 ? (
            <div className="shrink-0 px-4 py-2 border-b border-border-subtle bg-bg-canvas">
              <DrawerAlertBanner
                variant="diff_violation"
                count={liveReq.diffViolations.length}
                firstTarget={liveReq.diffViolations[0].target}
                onLocate={(target) => {
                  const match = orderedFiles.find(
                    (f) => f.filePath === target || f.filePath.includes(target),
                  );
                  if (match) {
                    setSelectedFile(match.filePath);
                  } else {
                    setSelectedFile(target);
                  }
                }}
              />
            </div>
          ) : null}

          {/* 2-Column Main Body */}
          <div data-testid="diff-viewer-body" className="flex-1 min-h-0 flex overflow-hidden">
            {/* Left File List (16rem) */}
            <aside className="w-[16rem] shrink-0 border-r border-border-subtle bg-bg-elevated p-2.5 flex flex-col gap-2 overflow-y-auto">
              <div className="flex items-center justify-between gap-2 px-1">
                <span className="text-[0.74rem] font-semibold text-text-secondary">
                  变更文件 ({orderedFiles.length})
                </span>
                <button
                  type="button"
                  data-testid="drawer-sort-toggle-diff"
                  onClick={handleToggleSortOrder}
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[0.35rem] text-[0.7rem] border cursor-pointer whitespace-nowrap shrink-0 ${
                    sortOrder === 'desc'
                      ? 'bg-brand-primary-tint border-brand-primary/40 text-brand-primary font-semibold'
                      : 'bg-bg-surface border-border-subtle text-text-muted hover:text-text-primary'
                  }`}
                >
                  <ArrowDownUp className="w-3 h-3" />
                  <span>{sortOrder === 'desc' ? '倒序' : '正序'}</span>
                </button>
              </div>

              {loadingSummary ? (
                <div className="px-2 py-4 text-[0.78rem] text-text-muted">加载文件列表中…</div>
              ) : orderedFiles.length === 0 ? (
                <div className="px-2 py-4 text-[0.78rem] text-text-muted">暂无变更文件</div>
              ) : (
                <div className="flex flex-col gap-1">
                  {orderedFiles.map((file) => {
                    const active = file.filePath === selectedFile;
                    return (
                      <button
                        key={file.filePath}
                        type="button"
                        title={file.filePath}
                        data-testid={`diff-file-item-${file.filePath}`}
                        onClick={() => setSelectedFile(file.filePath)}
                        className={`w-full text-left px-2.5 py-2 rounded-[0.5rem] text-[0.78rem] flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                          active
                            ? 'bg-bg-active text-text-primary font-semibold'
                            : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                        }`}
                      >
                        <span className="flex items-center gap-1.5 min-w-0 flex-1">
                          {file.hasViolation ? (
                            <AlertTriangle className="w-3.5 h-3.5 text-status-danger shrink-0" />
                          ) : (
                            <FileCode className="w-3.5 h-3.5 text-text-muted shrink-0" />
                          )}
                          <span className="truncate mono">{file.filePath}</span>
                        </span>
                        <span className="mono text-[0.7rem] text-text-muted whitespace-nowrap shrink-0">
                          +{file.additions} -{file.deletions}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </aside>

            {/* Right Wide Diff Content */}
            <div className="flex-1 min-w-0 overflow-auto bg-bg-canvas p-3.5 text-[0.82rem]">
              {errorMsg ? (
                <div className="rounded-[0.65rem] bg-tint-danger border border-status-danger/35 p-4 text-[0.82rem] text-status-danger">
                  加载代码 Diff 失败：{errorMsg}
                </div>
              ) : loadingSummary ? (
                <div className="p-6 text-center text-[0.84rem] text-text-muted">
                  正在分析工作区变更…
                </div>
              ) : !summary || summary.files.length === 0 ? (
                <div className="rounded-[0.65rem] bg-bg-elevated border border-border-subtle p-6 text-center text-[0.84rem] text-text-secondary">
                  当前工作区暂无代码文件改动（纯分析或无文件变更）。
                </div>
              ) : loadingFile || !fileContent ? (
                <div className="p-6 text-center text-[0.84rem] text-text-muted">
                  正在加载文件内容…
                </div>
              ) : fileContent.truncated ? (
                <div className="rounded-[0.65rem] bg-bg-elevated border border-border-subtle p-5 flex flex-col gap-3 items-start">
                  <div className="text-status-warning font-semibold">
                    {fileContent.reason ?? '文件过大或为二进制文件，已截断展示'}
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<ExternalLink className="w-3.5 h-3.5" />}
                    onClick={handleOpenEditor}
                  >
                    在外部编辑器查看完整文件
                  </Button>
                </div>
              ) : (
                <DiffView
                  data={{
                    oldFile: {
                      fileName: fileContent.filePath,
                      fileLang: inferLang(fileContent.filePath),
                      content: fileContent.oldText,
                    },
                    newFile: {
                      fileName: fileContent.filePath,
                      fileLang: inferLang(fileContent.filePath),
                      content: fileContent.newText,
                    },
                    hunks: [fileContent.unifiedDiff],
                  }}
                  diffViewMode={diffMode === 'split' ? DiffModeEnum.Split : DiffModeEnum.Unified}
                  diffViewTheme={resolvedTheme}
                  diffViewHighlight
                />
              )}
            </div>
          </div>

          {/* Sticky Final-Review Action Footer */}
          {isFinalReview ? (
            <footer className="shrink-0 px-4 py-3 border-t border-border-subtle bg-bg-sidebar flex items-center justify-between gap-3 flex-wrap">
              <span className="text-[0.76rem] text-text-muted">
                当前处于最终代码验收阶段，审阅完成后可在此直接闭环。
              </span>
              <div className="flex items-center gap-2 flex-wrap shrink-0">
                <Button
                  size="sm"
                  variant="ghost"
                  data-testid="diff-modal-rework-btn"
                  icon={<RotateCcw className="w-3.5 h-3.5" />}
                  disabled={busyAction}
                  onClick={handleRework}
                >
                  要求返工
                </Button>
                {liveReq?.workspaceMode === 'direct' ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    data-testid="diff-modal-mark-done-direct-btn"
                    loading={busyAction}
                    disabled={busyAction}
                    onClick={() => void handleArchiveDirectOnly()}
                  >
                    仅标记完成（暂不提交）
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="primary"
                  data-testid="diff-modal-commit-btn"
                  icon={<GitCommitHorizontal className="w-3.5 h-3.5" />}
                  disabled={busyAction}
                  onClick={handleOpenCommit}
                >
                  完成并提交
                </Button>
              </div>
            </footer>
          ) : null}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
