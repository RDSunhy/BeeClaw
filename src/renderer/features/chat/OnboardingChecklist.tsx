import { CheckCircle2, Circle, FolderOpen, Settings, Users, X } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';
import { useSettingsStore } from '@renderer/stores/use-settings-store';
import { useWorkspaceStore } from '@renderer/stores/use-workspace-store';

interface OnboardingChecklistProps {
  onDismiss: () => void;
}

/** Shown only when required workspace prerequisites (project / Router / roles) are incomplete. */
export function OnboardingChecklist({ onDismiss }: OnboardingChecklistProps) {
  const activeProject = useWorkspaceStore((s) => s.activeProject);
  const engineHealth = useWorkspaceStore((s) => s.engineHealth);
  const pickProjectFolder = useWorkspaceStore((s) => s.pickProjectFolder);

  const roles = useSettingsStore((s) => s.roles);
  const openSettings = useSettingsStore((s) => s.openSettings);

  const enabledProjectRoles = activeProject
    ? roles.filter((r) => r.enabled && activeProject.enabledRoleIds.includes(r.id))
    : [];

  const hasProject = Boolean(activeProject);
  const hasRouter = Boolean(engineHealth?.routerReady);
  const hasRoles = enabledProjectRoles.length > 0;

  if (hasProject && hasRouter && hasRoles) {
    return null;
  }

  return (
    <div
      data-testid="onboarding-checklist"
      className="mx-auto my-auto w-full max-w-[36rem] rounded-[0.875rem] bg-bg-elevated border border-border-subtle p-5 flex flex-col gap-3.5"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="text-[0.95rem] font-semibold text-text-primary">完成基础配置以开始使用</div>
          <div className="text-[0.78rem] text-text-muted mt-0.5">
            补齐以下环境项后即可在本地仓库启动多角色协作
          </div>
        </div>
        <button
          type="button"
          aria-label="暂时收起"
          onClick={onDismiss}
          className="p-1 rounded-[0.35rem] text-text-muted hover:text-text-primary hover:bg-bg-hover cursor-pointer shrink-0"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="flex flex-col gap-2 text-[0.82rem]">
        <div className="flex items-center justify-between gap-2 rounded-[0.55rem] bg-bg-surface border border-border-subtle px-3.5 py-2.5">
          <div className="flex items-center gap-2 min-w-0">
            {hasProject ? (
              <CheckCircle2 className="w-4 h-4 text-status-success shrink-0" />
            ) : (
              <Circle className="w-4 h-4 text-text-muted shrink-0" />
            )}
            <span className="truncate">
              {hasProject ? `已选择项目：${activeProject?.name}` : '选择本地 Git 仓库作为当前工作区'}
            </span>
          </div>
          {!hasProject ? (
            <Button
              size="sm"
              variant="secondary"
              icon={<FolderOpen className="w-3.5 h-3.5" />}
              onClick={() => void pickProjectFolder()}
            >
              选择项目
            </Button>
          ) : null}
        </div>

        <div className="flex items-center justify-between gap-2 rounded-[0.55rem] bg-bg-surface border border-border-subtle px-3.5 py-2.5">
          <div className="flex items-center gap-2 min-w-0">
            {hasRouter ? (
              <CheckCircle2 className="w-4 h-4 text-status-success shrink-0" />
            ) : (
              <Circle className="w-4 h-4 text-text-muted shrink-0" />
            )}
            <span className="truncate">
              {hasRouter ? 'Router 引擎与模型已就绪' : '配置 Codex 引擎与 Router 模型'}
            </span>
          </div>
          {!hasRouter ? (
            <Button
              size="sm"
              variant="secondary"
              icon={<Settings className="w-3.5 h-3.5" />}
              onClick={() => openSettings('router')}
            >
              前往配置
            </Button>
          ) : null}
        </div>

        <div className="flex items-center justify-between gap-2 rounded-[0.55rem] bg-bg-surface border border-border-subtle px-3.5 py-2.5">
          <div className="flex items-center gap-2 min-w-0">
            {hasRoles ? (
              <CheckCircle2 className="w-4 h-4 text-status-success shrink-0" />
            ) : (
              <Circle className="w-4 h-4 text-text-muted shrink-0" />
            )}
            <span className="truncate">
              {hasRoles
                ? `已启用 ${enabledProjectRoles.length} 个协作角色`
                : '为当前项目启用至少一个协作角色'}
            </span>
          </div>
          {!hasRoles ? (
            <Button
              size="sm"
              variant="secondary"
              icon={<Users className="w-3.5 h-3.5" />}
              onClick={() => openSettings(roles.length === 0 ? 'roles' : 'project-roles')}
            >
              启用角色
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
