import { useState } from 'react';
import { ConfirmDialog } from '@renderer/components/ui/ConfirmDialog';
import { RoleBadge } from '@renderer/components/ui/RoleBadge';
import { StatusPill } from '@renderer/components/ui/StatusPill';
import { useOverlayStore } from '@renderer/stores/use-overlay-store';
import { useWorkspaceStore } from '@renderer/stores/use-workspace-store';

export function SwitchProjectModal() {
  const modal = useOverlayStore((s) => s.switchConfirmModal);
  const closeModal = useOverlayStore((s) => s.closeSwitchConfirmModal);
  const switchProject = useWorkspaceStore((s) => s.switchProject);
  const [loading, setLoading] = useState(false);

  if (!modal) return null;

  async function handleConfirmSwitch() {
    if (!modal) return;
    setLoading(true);
    try {
      await switchProject(modal.targetProjectId, true);
    } finally {
      setLoading(false);
    }
  }

  const count = modal.affectedRequirements.length;

  return (
    <ConfirmDialog
      open={Boolean(modal)}
      onOpenChange={(open) => !open && closeModal()}
      title={`切换到项目「${modal.targetProjectName}」？`}
      description="以下当前项目的活跃任务将被暂停并立即中断执行（切回时自动恢复）："
      confirmLabel={`暂停 ${count} 个任务并切换`}
      confirmVariant="warning"
      loading={loading}
      onConfirm={() => void handleConfirmSwitch()}
    >
      <div data-testid="switch-project-modal-list" className="flex flex-col gap-1.5">
        {modal.affectedRequirements.map((req) => (
          <div
            key={req.id}
            className="rounded-[0.42rem] bg-bg-inset border border-border-subtle px-2.5 py-1.5 flex items-center justify-between gap-2 text-[0.8rem]"
          >
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="mono font-bold text-brand-primary">#{req.id}</span>
              <span className="truncate font-medium">{req.title}</span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <RoleBadge roleName={req.roleName} assignee={req.assignee} />
              <StatusPill
                status={req.status}
                reviewKind={req.reviewKind}
                pendingInteractionType={req.pendingInteractionType}
              />
            </div>
          </div>
        ))}
      </div>
    </ConfirmDialog>
  );
}
