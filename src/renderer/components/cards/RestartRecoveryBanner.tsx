import { RotateCcw } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';
import { PanelBanner } from '@renderer/components/ui/PanelBanner';

interface RestartRecoveryBannerProps {
  count: number;
  onRecoverAll: () => void;
  onDismiss: () => void;
}

/** CARD-08: Restart recovery banner shown at top of TaskPanel when interrupted tasks exist. */
export function RestartRecoveryBanner({
  count,
  onRecoverAll,
  onDismiss,
}: RestartRecoveryBannerProps) {
  if (count <= 0) return null;

  return (
    <PanelBanner
      tone="danger"
      actions={
        <>
          <Button
            size="sm"
            variant="danger"
            icon={<RotateCcw className="w-3.5 h-3.5" />}
            onClick={onRecoverAll}
          >
            全部恢复
          </Button>
          <Button size="sm" variant="ghost" onClick={onDismiss}>
            忽略
          </Button>
        </>
      }
    >
      <span data-testid="card-08-restart-banner" className="font-semibold">
        {count} 个任务因应用重启而中断
      </span>
    </PanelBanner>
  );
}
