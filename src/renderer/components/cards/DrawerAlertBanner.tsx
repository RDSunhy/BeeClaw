import { AlertTriangle, FolderGit2, Zap } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';
import { PanelBanner } from '@renderer/components/ui/PanelBanner';

type DrawerAlertBannerProps =
  | {
      variant: 'diff_violation';
      count: number;
      firstTarget: string;
      onLocate: (target: string) => void;
    }
  | {
      variant: 'pending_followup';
      count: number;
      onInterruptAndDeliver: () => void;
    }
  | {
      variant: 'worktree_cleanup';
      count: number;
      onManageWorktrees: () => void;
      onDismiss: () => void;
    };

/** CARD-09: Drawer & maintenance alert banners. No inputs allowed (D61). */
export function DrawerAlertBanner(props: DrawerAlertBannerProps) {
  if (props.variant === 'diff_violation') {
    return (
      <PanelBanner
        tone="danger"
        actions={
          <Button
            size="sm"
            variant="danger"
            onClick={() => props.onLocate(props.firstTarget)}
          >
            点击定位 →
          </Button>
        }
      >
        <span className="inline-flex items-center gap-1.5 font-semibold">
          <AlertTriangle className="w-3.5 h-3.5 text-status-danger" />
          检测到 {props.count} 项可能命中「必须先问我」清单的改动
        </span>
      </PanelBanner>
    );
  }

  if (props.variant === 'pending_followup') {
    return (
      <PanelBanner
        tone="warning"
        actions={
          <Button size="sm" variant="warning" onClick={props.onInterruptAndDeliver}>
            立即打断并投递
          </Button>
        }
      >
        <span className="inline-flex items-center gap-1.5 font-semibold">
          <Zap className="w-3.5 h-3.5 text-status-warning" />
          待投递 {props.count} 条来自 Router 的追问（将在本轮结束后注入）
        </span>
      </PanelBanner>
    );
  }

  return (
    <PanelBanner
      tone="neutral"
      actions={
        <>
          <Button size="sm" variant="secondary" onClick={props.onManageWorktrees}>
            管理 worktree
          </Button>
          <Button size="sm" variant="ghost" onClick={props.onDismiss}>
            暂不提醒
          </Button>
        </>
      }
    >
      <span className="inline-flex items-center gap-1.5">
        <FolderGit2 className="w-3.5 h-3.5 text-text-secondary" />
        已有 {props.count} 个已完成任务的 worktree 未清理
      </span>
    </PanelBanner>
  );
}
