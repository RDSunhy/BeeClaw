import { useState } from 'react';
import { AlertTriangle, PauseCircle } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';
import { Dialog } from '@renderer/components/ui/Dialog';
import { useOverlayStore } from '@renderer/stores/use-overlay-store';
import { useSettingsStore } from '@renderer/stores/use-settings-store';
import { useTaskStore } from '@renderer/stores/use-task-store';
import { useWorkspaceStore } from '@renderer/stores/use-workspace-store';

/** D62: Backup import preview modal with cross-project active task gate & merge/overwrite actions. */
export function BackupPreviewModal() {
  const open = useOverlayStore((s) => s.backupPreviewModalOpen);
  const setOpen = useOverlayStore((s) => s.setBackupPreviewModalOpen);
  const backupPreview = useSettingsStore((s) => s.backupPreview);
  const applyImportBackup = useSettingsStore((s) => s.applyImportBackup);
  const previewImportBackup = useSettingsStore((s) => s.previewImportBackup);
  const pauseAllProjects = useTaskStore((s) => s.pauseAllProjects);
  const bootstrap = useWorkspaceStore((s) => s.bootstrap);

  const [busy, setBusy] = useState(false);

  if (!backupPreview) return null;

  const { summary } = backupPreview;

  async function handlePauseAllProjects() {
    setBusy(true);
    try {
      await pauseAllProjects();
      if (backupPreview) {
        await previewImportBackup(backupPreview.filePath);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleApply(mode: 'merge' | 'overwrite') {
    setBusy(true);
    try {
      const res = await applyImportBackup(mode);
      if (res) {
        await bootstrap();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      title="全局配置备份导入预览"
      description="仅影响全局设置、角色库与护栏规则，绝不删除本地项目、决策记忆、会话或历史需求。"
      maxWidthClass="max-w-[38rem]"
      footer={
        <>
          <Button variant="ghost" onClick={() => setOpen(false)}>
            取消
          </Button>
          <Button
            variant="secondary"
            data-testid="backup-apply-merge-btn"
            loading={busy}
            onClick={() => void handleApply('merge')}
          >
            合并导入（仅补新增）
          </Button>
          <Button
            variant="danger"
            data-testid="backup-apply-overwrite-btn"
            loading={busy}
            disabled={summary.activeTasksBlockingCount > 0}
            onClick={() => void handleApply('overwrite')}
          >
            覆盖恢复
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-[0.82rem]">
        <div className="rounded-[0.5rem] bg-bg-inset border border-border-subtle p-3 flex flex-col gap-1.5">
          <div className="flex justify-between">
            <span className="text-text-secondary">来源版本</span>
            <span className="mono font-semibold">
              {summary.appVersion} (schema v{summary.schemaVersion})
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-text-secondary">导出时间</span>
            <span className="mono">{summary.exportedAt}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-text-secondary">角色模板数 / 护栏规则数</span>
            <span className="font-semibold">
              {summary.rolesCount} 角色 · {summary.guardrailsCount} 护栏
            </span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-text-secondary shrink-0">SHA-256 校验</span>
            <span className="mono text-[0.72rem] text-text-muted truncate">
              {backupPreview.fileSha256}
            </span>
          </div>
        </div>

        {summary.activeTasksBlockingCount > 0 ? (
          <div
            data-testid="backup-active-gate-banner"
            className="rounded-[0.5rem] bg-tint-danger border border-status-danger p-3 flex items-center justify-between gap-2 flex-wrap"
          >
            <div className="flex items-center gap-2 text-status-danger font-semibold">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>
                全应用共有 {summary.activeTasksBlockingCount} 个活跃 / H1 挂起任务，覆盖恢复已被拦截
              </span>
            </div>
            <Button
              size="sm"
              variant="warning"
              loading={busy}
              icon={<PauseCircle className="w-3.5 h-3.5" />}
              onClick={() => void handlePauseAllProjects()}
            >
              一键暂停全部项目活跃任务
            </Button>
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
