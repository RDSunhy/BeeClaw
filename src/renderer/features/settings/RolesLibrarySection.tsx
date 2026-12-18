import { useState, type KeyboardEvent, type MouseEvent } from 'react';
import { MoreHorizontal, Plus } from 'lucide-react';
import type { RoleDto } from '@shared/domain';
import { Button } from '@renderer/components/ui/Button';
import { DropdownMenu } from '@renderer/components/ui/DropdownMenu';
import { Switch } from '@renderer/components/ui/Select';
import {
  filterRolesByTab,
  getRoleAvatarChar,
  getRoleFlowLabel,
  type RoleFilterKey,
} from './roles-library-helpers';
import { SegmentedControl, SettingsPageHeader } from './SettingsPrimitives';

interface RolesLibrarySectionProps {
  roles: RoleDto[];
  onOpenPresets: () => void;
  onCreateRole: () => void;
  onEditRole: (role: RoleDto) => void;
  onDuplicateRole: (role: RoleDto) => Promise<void>;
  onToggleRoleEnabled: (roleId: string, enabled: boolean) => Promise<void>;
  onDeleteRole: (roleId: string) => Promise<void>;
}

export function RolesLibrarySection({
  roles,
  onOpenPresets,
  onCreateRole,
  onEditRole,
  onDuplicateRole,
  onToggleRoleEnabled,
  onDeleteRole,
}: RolesLibrarySectionProps) {
  const [filter, setFilter] = useState<RoleFilterKey>('all');

  const writeCount = roles.filter((r) => r.accessMode === 'write').length;
  const readonlyCount = roles.filter((r) => r.accessMode === 'read-only').length;
  const disabledCount = roles.filter((r) => !r.enabled).length;
  const filteredRoles = filterRolesByTab(roles, filter);

  function handleCardClick(e: MouseEvent<HTMLDivElement>, role: RoleDto) {
    const interactive = (e.target as HTMLElement | null)?.closest(
      'button, input, [role="switch"], [role="menu"], [role="menuitem"]',
    );
    if (interactive) return;
    onEditRole(role);
  }

  function handleCardKeyDown(e: KeyboardEvent<HTMLDivElement>, role: RoleDto) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const interactive = (e.target as HTMLElement | null)?.closest(
      'button, input, [role="switch"], [role="menu"], [role="menuitem"]',
    );
    if (interactive) return;
    e.preventDefault();
    onEditRole(role);
  }

  return (
    <section className="flex flex-col gap-5">
      <SettingsPageHeader
        title="全局角色库"
        description="管理你的 AI 协作团队。点击任意角色名片即可在模态窗内精细配置。"
        actions={
          <>
            <Button
              size="sm"
              variant="secondary"
              data-testid="btn-import-preset-roles"
              onClick={onOpenPresets}
            >
              导入内置预设
            </Button>
            <Button
              size="sm"
              variant="primary"
              data-testid="btn-new-role"
              icon={<Plus className="w-3.5 h-3.5" />}
              onClick={onCreateRole}
            >
              新建角色
            </Button>
          </>
        }
      />

      <div className="flex items-center justify-between gap-3 flex-wrap">
        <SegmentedControl<RoleFilterKey>
          value={filter}
          onValueChange={setFilter}
          ariaLabel="筛选角色类型"
          testId="role-filter-bar"
          options={[
            { value: 'all', label: `全部 (${roles.length})`, testId: 'role-filter-all' },
            { value: 'write', label: `可写执行 (${writeCount})`, testId: 'role-filter-write' },
            {
              value: 'readonly',
              label: `只读分析 (${readonlyCount})`,
              testId: 'role-filter-readonly',
            },
            {
              value: 'disabled',
              label: `已停用 (${disabledCount})`,
              testId: 'role-filter-disabled',
            },
          ]}
        />
        <span className="text-[0.74rem] text-text-muted whitespace-nowrap">
          修改配置在下一次对话起生效
        </span>
      </div>

      {roles.length === 0 ? (
        <div className="rounded-[0.875rem] bg-bg-elevated border border-border-subtle p-7 text-center text-[0.84rem] text-text-muted">
          角色库当前为空，可点击右上角「导入内置预设」快速初始化 5 个模板。
        </div>
      ) : filteredRoles.length === 0 ? (
        <div className="rounded-[0.875rem] bg-bg-elevated border border-border-subtle p-7 text-center text-[0.84rem] text-text-muted">
          当前筛选条件下暂无角色
        </div>
      ) : (
        <div data-testid="role-card-grid" className="grid grid-cols-1 md:grid-cols-2 gap-[0.85rem]">
          {filteredRoles.map((role) => {
            const isWritable = role.accessMode === 'write';
            const avatarChar = getRoleAvatarChar(role.name);
            const nicknamesText =
              role.nicknames.length > 0 ? role.nicknames.join(' · ') : '未配置花名';
            const modelText = role.model || '默认模型';
            const modelSummary = role.reasoningEffort
              ? `${modelText} (${role.reasoningEffort})`
              : modelText;

            return (
              <div
                key={role.id}
                role="button"
                tabIndex={0}
                data-testid={`role-card-${role.id}`}
                onClick={(e) => handleCardClick(e, role)}
                onKeyDown={(e) => handleCardKeyDown(e, role)}
                className={`rounded-[0.875rem] bg-bg-elevated border border-border-subtle hover:border-border-strong hover:-translate-y-[1px] hover:shadow-artifact p-4 flex flex-col gap-3 cursor-pointer transition-all text-left focus-visible:outline-2 focus-visible:outline-brand-primary ${
                  role.enabled ? '' : 'opacity-60'
                }`}
              >
                {/* Layer 1: Avatar + Identity + Switch & More Menu */}
                <div className="flex items-start justify-between gap-2.5">
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    <span
                      className={`w-9 h-9 rounded-[0.6rem] grid place-items-center text-[0.9rem] font-bold shrink-0 ${
                        isWritable
                          ? 'bg-brand-primary-tint text-brand-primary'
                          : 'bg-bg-inset text-text-primary border border-border-subtle'
                      }`}
                    >
                      {avatarChar}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-[0.9rem] font-semibold text-text-primary truncate">
                        {role.name}
                      </div>
                      <div className="text-[0.73rem] text-text-muted truncate mt-0.5">
                        {nicknamesText}
                      </div>
                    </div>
                  </div>

                  <div
                    className="flex items-center gap-1.5 shrink-0"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <Switch
                      checked={role.enabled}
                      ariaLabel={`启用 ${role.name}`}
                      onCheckedChange={(checked) => void onToggleRoleEnabled(role.id, checked)}
                    />
                    <DropdownMenu
                      trigger={
                        <button
                          type="button"
                          aria-label={`${role.name} 更多操作`}
                          data-testid={`role-more-btn-${role.id}`}
                          className="p-1.5 rounded-[0.42rem] text-text-muted hover:text-text-primary hover:bg-bg-hover cursor-pointer shrink-0 transition-colors"
                        >
                          <MoreHorizontal className="w-4 h-4" />
                        </button>
                      }
                      items={[
                        {
                          id: 'edit',
                          label: '编辑角色',
                          onSelect: () => onEditRole(role),
                        },
                        {
                          id: 'duplicate',
                          label: '复制角色',
                          onSelect: () => void onDuplicateRole(role),
                        },
                        {
                          id: 'delete',
                          label: '删除',
                          danger: true,
                          onSelect: () => void onDeleteRole(role.id),
                        },
                      ]}
                    />
                  </div>
                </div>

                {/* Layer 2: 2-line Clamped Description */}
                <div
                  title={role.description}
                  className="text-[0.8rem] text-text-secondary leading-relaxed line-clamp-2 min-h-[2.48rem]"
                >
                  {role.description || '暂未填写职责描述'}
                </div>

                {/* Layer 3: Structured Capability Pills + Model Spec */}
                <div className="pt-2.5 border-t border-border-subtle flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                    <span className="inline-flex items-center px-1.5 py-0.5 rounded-[0.32rem] bg-bg-inset text-text-secondary text-[0.7rem] font-medium whitespace-nowrap shrink-0">
                      {isWritable ? '✎ 可写' : '👁 只读'}
                    </span>
                    <span className="inline-flex items-center px-1.5 py-0.5 rounded-[0.32rem] bg-bg-inset text-text-secondary text-[0.7rem] font-medium whitespace-nowrap shrink-0">
                      {role.deliverableFormat === 'html' ? '交付: HTML' : '交付: Markdown'}
                    </span>
                    <span className="inline-flex items-center px-1.5 py-0.5 rounded-[0.32rem] bg-bg-inset text-text-secondary text-[0.7rem] font-medium whitespace-nowrap shrink-0">
                      {getRoleFlowLabel(role)}
                    </span>
                    <span className="inline-flex items-center px-1.5 py-0.5 rounded-[0.32rem] bg-bg-inset text-text-secondary text-[0.7rem] font-medium whitespace-nowrap shrink-0">
                      并发 {role.concurrencyLimit}
                    </span>
                  </div>

                  <span className="mono text-[0.7rem] text-text-muted whitespace-nowrap shrink-0">
                    {modelSummary}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
