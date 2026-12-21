import * as RadixDialog from '@radix-ui/react-dialog';
import { useEffect, useMemo, useState } from 'react';
import { Plus, RefreshCw, UserCog, X } from 'lucide-react';
import type { DeliverableFormat, EngineType, RoleDto, RoleUpsert } from '@shared/domain';
import { Button } from '@renderer/components/ui/Button';
import { ConfirmDialog } from '@renderer/components/ui/ConfirmDialog';
import { Input, Textarea } from '@renderer/components/ui/Input';
import { RoleBadge } from '@renderer/components/ui/RoleBadge';
import { Select, Switch } from '@renderer/components/ui/Select';
import { useOverlayStore } from '@renderer/stores/use-overlay-store';
import { useSettingsStore } from '@renderer/stores/use-settings-store';
import { useWorkspaceStore } from '@renderer/stores/use-workspace-store';
import { useImeCompositionGuard } from '@renderer/utils/ime';
import {
  buildEffortSelectState,
  buildModelSelectOptions,
  findModelInCatalog,
  pickDefaultModelFromCatalog,
  resolveEffortForModel,
} from './model-options';
import { SegmentedControl } from './SettingsPrimitives';

type RoleEditorTab = 'basic' | 'engine' | 'deliverable';

function buildInitialDraft(
  role: RoleDto | null,
  defaultEngine: EngineType,
  rolesCount: number,
  modelCatalogs: ReturnType<typeof useWorkspaceStore.getState>['modelCatalogs'],
): RoleUpsert {
  if (role) {
    return {
      id: role.id,
      name: role.name,
      enabled: role.enabled,
      nicknames: [...role.nicknames],
      description: role.description,
      engine: role.engine,
      model: role.model,
      reasoningEffort: role.reasoningEffort,
      accessMode: role.accessMode,
      concurrencyLimit: role.concurrencyLimit,
      flowMode: role.flowMode,
      deliverableFormat: role.deliverableFormat ?? 'structured_markdown',
      guideMarkdown: role.guideMarkdown,
      routable: role.routable,
      scopeSummary: role.scopeSummary,
      notScopeSummary: role.notScopeSummary,
      sortOrder: role.sortOrder,
    };
  }

  const defaultCatalog = modelCatalogs[defaultEngine];
  const defaultModelInfo = pickDefaultModelFromCatalog(defaultCatalog);
  const defaultModelId =
    defaultModelInfo?.id ?? (defaultEngine === 'mock' ? 'mock-worker' : '');
  const defaultEffort = defaultModelInfo
    ? resolveEffortForModel(defaultModelInfo, defaultModelInfo.defaultReasoningEffort ?? '')
    : defaultEngine === 'mock'
      ? 'medium'
      : '';

  return {
    name: '',
    enabled: true,
    nicknames: ['小蜂'],
    description: '',
    engine: defaultEngine,
    model: defaultModelId,
    reasoningEffort: defaultEffort,
    accessMode: 'write',
    concurrencyLimit: 2,
    flowMode: 'auto',
    deliverableFormat: 'structured_markdown',
    guideMarkdown: '',
    routable: true,
    scopeSummary: '',
    notScopeSummary: '',
    sortOrder: rolesCount + 1,
  };
}

/** V12.1-03: 3-Tab paginated Role Editor modal with fixed comfortable height, tag nicknames, and dirty-close guard. */
export function RoleEditorModal() {
  const modal = useOverlayStore((s) => s.roleEditorModal);
  const closeModal = useOverlayStore((s) => s.closeRoleEditorModal);
  const pushToast = useOverlayStore((s) => s.pushToast);

  const settings = useSettingsStore((s) => s.settings);
  const roles = useSettingsStore((s) => s.roles);
  const upsertRole = useSettingsStore((s) => s.upsertRole);

  const modelCatalogs = useWorkspaceStore((s) => s.modelCatalogs);
  const loadingModelsByEngine = useWorkspaceStore((s) => s.loadingModelsByEngine);
  const loadModelCatalog = useWorkspaceStore((s) => s.loadModelCatalog);

  const [activeTab, setActiveTab] = useState<RoleEditorTab>('basic');
  const [draft, setDraft] = useState<RoleUpsert | null>(null);
  const [initialSnapshot, setInitialSnapshot] = useState<string>('');
  const [nickInput, setNickInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const nickIme = useImeCompositionGuard<HTMLInputElement>();

  useEffect(() => {
    if (!modal) {
      setDraft(null);
      setInitialSnapshot('');
      setNickInput('');
      setDiscardConfirmOpen(false);
      setActiveTab('basic');
      return;
    }
    const nextDraft = buildInitialDraft(
      modal.role,
      settings.routerEngine,
      roles.length,
      useWorkspaceStore.getState().modelCatalogs,
    );
    setDraft(nextDraft);
    setInitialSnapshot(JSON.stringify(nextDraft));
    setNickInput('');
    setDiscardConfirmOpen(false);
    setActiveTab('basic');
  }, [modal, roles.length, settings.routerEngine]);

  const isDirty = useMemo(() => {
    if (!draft) return false;
    return JSON.stringify(draft) !== initialSnapshot || nickInput.trim().length > 0;
  }, [draft, initialSnapshot, nickInput]);

  if (!modal || !draft) return null;

  const currentCatalog = modelCatalogs[draft.engine];
  const loadingModels = Boolean(loadingModelsByEngine[draft.engine]);
  const modelOptions = buildModelSelectOptions(currentCatalog, draft.model);
  const selectedModel = findModelInCatalog(currentCatalog, draft.model);
  const effortState = buildEffortSelectState(
    selectedModel,
    currentCatalog,
    draft.model,
    draft.reasoningEffort,
  );

  function attemptClose() {
    if (isDirty) {
      setDiscardConfirmOpen(true);
      return;
    }
    closeModal();
  }

  function addNicknamesFromInput() {
    if (!draft) return;
    const parts = nickInput
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    const merged = Array.from(new Set([...draft.nicknames, ...parts]));
    setDraft({ ...draft, nicknames: merged });
    setNickInput('');
  }

  function removeNickname(target: string) {
    if (!draft) return;
    setDraft({
      ...draft,
      nicknames: draft.nicknames.filter((n) => n !== target),
    });
  }

  async function handleSave() {
    if (!draft) return;
    if (!draft.name.trim()) {
      pushToast('warning', '请填写角色名称');
      setActiveTab('basic');
      return;
    }
    const extraNicks = nickInput
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const mergedNicks = Array.from(new Set([...draft.nicknames, ...extraNicks]));
    const finalNicks = mergedNicks.length > 0 ? mergedNicks : ['小蜂'];

    setSaving(true);
    try {
      const saved = await upsertRole({
        ...draft,
        name: draft.name.trim(),
        nicknames: finalNicks,
      });
      if (saved) {
        closeModal();
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <RadixDialog.Root
        open={Boolean(modal)}
        onOpenChange={(open) => {
          if (!open) attemptClose();
        }}
      >
        <RadixDialog.Portal>
          <RadixDialog.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px]" />
          <RadixDialog.Content
            data-testid="role-editor-modal"
            onEscapeKeyDown={(e) => {
              e.preventDefault();
              attemptClose();
            }}
            onInteractOutside={(e) => {
              e.preventDefault();
              attemptClose();
            }}
            className="fixed left-1/2 top-1/2 z-50 w-[44rem] max-w-[94vw] h-[36rem] max-h-[86vh] -translate-x-1/2 -translate-y-1/2 rounded-[1rem] bg-bg-canvas border border-border-strong shadow-[var(--shadow-popover)] flex flex-col overflow-hidden focus:outline-none"
          >
            {/* Sticky Header */}
            <header className="shrink-0 px-5 py-3.5 border-b border-border-subtle bg-bg-canvas flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0 flex-1">
                <UserCog className="w-4 h-4 text-brand-primary shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <RadixDialog.Title className="m-0 text-[0.98rem] font-semibold text-text-primary truncate">
                      {modal.mode === 'edit' && draft.name.trim()
                        ? `编辑角色 · ${draft.name.trim()}`
                        : '新建角色'}
                    </RadixDialog.Title>
                    {draft.name.trim() ? (
                      <RoleBadge
                        roleName={draft.name.trim()}
                        assignee={draft.nicknames[0] ?? ''}
                      />
                    ) : null}
                  </div>
                  <RadixDialog.Description className="sr-only">
                    配置角色基础花名、执行引擎权限与交付工作指引
                  </RadixDialog.Description>
                </div>
              </div>
              <button
                type="button"
                aria-label="关闭角色弹窗"
                data-testid="role-editor-close-btn"
                onClick={attemptClose}
                className="p-1.5 rounded-[0.42rem] text-text-muted hover:text-text-primary hover:bg-bg-hover cursor-pointer shrink-0 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </header>

            {/* 3-Tab Segmented Bar */}
            <div className="shrink-0 px-5 py-2.5 border-b border-border-subtle bg-bg-elevated flex items-center">
              <SegmentedControl<RoleEditorTab>
                value={activeTab}
                onValueChange={setActiveTab}
                ariaLabel="角色配置分页"
                options={[
                  {
                    value: 'basic',
                    label: '1. 基础与花名',
                    testId: 'role-editor-tab-basic',
                  },
                  {
                    value: 'engine',
                    label: '2. 引擎与权限',
                    testId: 'role-editor-tab-engine',
                  },
                  {
                    value: 'deliverable',
                    label: '3. 交付与工作指引',
                    testId: 'role-editor-tab-deliverable',
                  },
                ]}
              />
            </div>

            {/* Paginated Body */}
            <div className="flex-1 min-h-0 overflow-y-auto p-5 flex flex-col gap-4">
              {activeTab === 'basic' ? (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div className="min-w-0 flex flex-col gap-1.5">
                      <label className="text-[0.76rem] font-medium text-text-secondary">
                        角色名称
                      </label>
                      <Input
                        data-testid="role-editor-name-input"
                        value={draft.name}
                        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                        placeholder="例如：前端工程师、架构师"
                      />
                    </div>

                    <div className="min-w-0 flex flex-col gap-1.5">
                      <label className="text-[0.76rem] font-medium text-text-secondary">
                        花名池（D60，回车或逗号批量添加）
                      </label>
                      <div className="flex items-center gap-1.5">
                        <Input
                          data-testid="role-editor-nick-input"
                          value={nickInput}
                          onChange={(e) => setNickInput(e.target.value)}
                          onCompositionStart={nickIme.onCompositionStart}
                          onCompositionEnd={nickIme.onCompositionEnd}
                          onKeyDown={(e) => {
                            if (nickIme.isComposingEvent(e)) return;
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              addNicknamesFromInput();
                            }
                          }}
                          placeholder="如 阿码, 铁柱"
                          className="flex-1 min-w-0"
                        />
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={<Plus className="w-3.5 h-3.5" />}
                          onClick={addNicknamesFromInput}
                        >
                          添加
                        </Button>
                      </div>
                    </div>
                  </div>

                  <div className="rounded-[0.55rem] bg-bg-elevated border border-border-subtle px-3 py-2 flex items-center gap-1.5 flex-wrap">
                    <span className="text-[0.74rem] text-text-muted mr-1">当前花名：</span>
                    {draft.nicknames.map((nick) => (
                      <span
                        key={nick}
                        data-testid={`role-nick-tag-${nick}`}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-brand-primary-tint border border-brand-primary/30 text-[0.74rem] font-medium text-brand-primary whitespace-nowrap shrink-0"
                      >
                        <span>{nick}</span>
                        <button
                          type="button"
                          aria-label={`移除花名 ${nick}`}
                          onClick={() => removeNickname(nick)}
                          className="hover:text-status-danger cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))}
                    {draft.nicknames.length === 0 ? (
                      <span className="text-[0.74rem] text-text-muted">暂无花名标签</span>
                    ) : null}
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <label className="text-[0.76rem] font-medium text-text-secondary">
                      职责描述（给 Router 分诊与选角参考）
                    </label>
                    <Textarea
                      data-testid="role-editor-desc-input"
                      rows={3}
                      value={draft.description}
                      onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                      placeholder="简述角色职责与典型适用场景"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div className="min-w-0 flex flex-col gap-1.5">
                      <label className="text-[0.76rem] font-medium text-text-secondary">
                        职责范围摘要（选填）
                      </label>
                      <Input
                        value={draft.scopeSummary ?? ''}
                        onChange={(e) => setDraft({ ...draft, scopeSummary: e.target.value })}
                        placeholder="例如：负责前端页面与交互实现"
                      />
                    </div>
                    <div className="min-w-0 flex flex-col gap-1.5">
                      <label className="text-[0.76rem] font-medium text-text-secondary">
                        非职责边界（选填）
                      </label>
                      <Input
                        value={draft.notScopeSummary ?? ''}
                        onChange={(e) => setDraft({ ...draft, notScopeSummary: e.target.value })}
                        placeholder="例如：严禁修改任何业务源码"
                      />
                    </div>
                  </div>

                  <div className="rounded-[0.65rem] bg-bg-elevated border border-border-subtle px-3.5 py-2.5 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-[0.82rem] font-medium text-text-primary">
                        允许 Router 单点直派（`@角色`）
                      </div>
                      <div className="text-[0.73rem] text-text-muted">
                        关闭后仅允许通过流水线阶段参与协作，不在 `@` 建议列表中出现。
                      </div>
                    </div>
                    <Switch
                      checked={draft.routable ?? true}
                      ariaLabel="允许 Router 单点直派"
                      onCheckedChange={(checked) => setDraft({ ...draft, routable: checked })}
                    />
                  </div>
                </>
              ) : null}

              {activeTab === 'engine' ? (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div className="min-w-0 flex flex-col gap-1.5">
                      <label className="text-[0.76rem] font-medium text-text-secondary">
                        执行引擎
                      </label>
                      <Select
                        value={draft.engine}
                        ariaLabel="角色执行引擎"
                        testId="settings-role-engine-select"
                        onValueChange={(v) => {
                          const nextEngine = v as EngineType;
                          const nextCatalog = modelCatalogs[nextEngine];
                          void loadModelCatalog(nextEngine, nextEngine === 'codex');
                          const hasCurrent = Boolean(findModelInCatalog(nextCatalog, draft.model));
                          const fallbackModel = pickDefaultModelFromCatalog(nextCatalog);
                          const nextModelId = hasCurrent
                            ? draft.model
                            : fallbackModel?.id ?? (nextEngine === 'mock' ? 'mock-worker' : '');
                          const nextModelInfo =
                            findModelInCatalog(nextCatalog, nextModelId) ?? fallbackModel;
                          setDraft({
                            ...draft,
                            engine: nextEngine,
                            model: nextModelId,
                            reasoningEffort: resolveEffortForModel(
                              nextModelInfo,
                              draft.reasoningEffort,
                            ),
                          });
                        }}
                        options={[
                          { value: 'codex', label: 'Codex CLI' },
                          { value: 'mock', label: 'MockAdapter' },
                        ]}
                        className="w-full"
                      />
                    </div>

                    <div className="min-w-0 flex flex-col gap-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <label className="text-[0.76rem] font-medium text-text-secondary">
                          模型
                        </label>
                        <button
                          type="button"
                          data-testid="settings-role-refresh-models"
                          disabled={loadingModels}
                          onClick={() => void loadModelCatalog(draft.engine, true)}
                          className="inline-flex items-center gap-1 text-[0.72rem] text-text-muted hover:text-text-primary disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                        >
                          <RefreshCw
                            className={`w-3 h-3 ${loadingModels ? 'animate-spin' : ''}`}
                          />
                          刷新
                        </button>
                      </div>
                      <Select
                        value={draft.model}
                        ariaLabel="角色模型"
                        testId="settings-role-model-select"
                        disabled={loadingModels && modelOptions.length === 0}
                        placeholder={
                          loadingModels
                            ? '正在拉取模型...'
                            : currentCatalog && !currentCatalog.available
                              ? '模型目录不可用'
                              : '请选择模型'
                        }
                        onValueChange={(v) => {
                          const modelInfo = findModelInCatalog(currentCatalog, v);
                          setDraft({
                            ...draft,
                            model: v,
                            reasoningEffort: resolveEffortForModel(
                              modelInfo,
                              draft.reasoningEffort,
                            ),
                          });
                        }}
                        options={modelOptions}
                        className="w-full"
                      />
                    </div>

                    <div className="min-w-0 flex flex-col gap-1.5">
                      <label className="text-[0.76rem] font-medium text-text-secondary">
                        推理强度
                      </label>
                      <Select
                        value={draft.reasoningEffort}
                        ariaLabel="角色推理强度"
                        testId="settings-role-effort-select"
                        disabled={effortState.disabled}
                        placeholder={effortState.placeholder}
                        onValueChange={(v) => setDraft({ ...draft, reasoningEffort: v })}
                        options={effortState.options}
                        className="w-full"
                      />
                    </div>

                    <div className="min-w-0 flex flex-col gap-1.5">
                      <label className="text-[0.76rem] font-medium text-text-secondary">
                        单角色并发上限
                      </label>
                      <Input
                        type="number"
                        min={1}
                        max={10}
                        value={String(draft.concurrencyLimit ?? 2)}
                        onChange={(e) => {
                          const parsed = Number.parseInt(e.target.value, 10);
                          setDraft({
                            ...draft,
                            concurrencyLimit: Number.isFinite(parsed)
                              ? Math.min(10, Math.max(1, parsed))
                              : 2,
                          });
                        }}
                      />
                    </div>

                    <div className="min-w-0 flex flex-col gap-1.5">
                      <label className="text-[0.76rem] font-medium text-text-secondary">
                        读写权限
                      </label>
                      <Select
                        value={draft.accessMode}
                        ariaLabel="读写权限"
                        onValueChange={(v) =>
                          setDraft({ ...draft, accessMode: v as 'write' | 'read-only' })
                        }
                        options={[
                          { value: 'write', label: '可写（worktree / 直改）' },
                          { value: 'read-only', label: '只读（独立临时目录）' },
                        ]}
                        className="w-full"
                      />
                    </div>

                    <div className="min-w-0 flex flex-col gap-1.5">
                      <label className="text-[0.76rem] font-medium text-text-secondary">
                        完成后流转
                      </label>
                      <Select
                        value={draft.flowMode}
                        ariaLabel="完成后流转"
                        onValueChange={(v) =>
                          setDraft({ ...draft, flowMode: v as 'auto' | 'review' })
                        }
                        options={[
                          { value: 'auto', label: '自动交接下一棒' },
                          { value: 'review', label: '需要用户验收' },
                        ]}
                        className="w-full"
                      />
                    </div>
                  </div>

                  {currentCatalog && !currentCatalog.available && currentCatalog.errorMessage ? (
                    <div className="rounded-[0.5rem] bg-tint-danger border border-status-danger/35 px-3 py-2 text-[0.75rem] text-status-danger">
                      模型拉取失败：{currentCatalog.errorMessage}
                    </div>
                  ) : null}
                </>
              ) : null}

              {activeTab === 'deliverable' ? (
                <>
                  <div className="flex flex-col gap-2">
                    <label className="text-[0.76rem] font-medium text-text-secondary">
                      交付文档格式（V11-04）
                    </label>
                    <SegmentedControl<DeliverableFormat>
                      value={draft.deliverableFormat ?? 'structured_markdown'}
                      testId="role-editor-deliverable-format"
                      ariaLabel="交付物默认格式"
                      className="w-fit"
                      onValueChange={(v) => setDraft({ ...draft, deliverableFormat: v })}
                      options={[
                        {
                          value: 'structured_markdown',
                          label: '结构化 Markdown（默认）',
                          testId: 'role-editor-format-md',
                        },
                        {
                          value: 'html',
                          label: 'HTML 报告视图',
                          testId: 'role-editor-format-html',
                        },
                      ]}
                    />
                    <span className="text-[0.74rem] text-text-muted">
                      Worker 一律输出精简 Markdown 以节省 Token；选择「HTML 报告视图」时，阅读与导出自动套用带目录、代码高亮与 Mermaid 图表的精美 HTML 报告模板（历史原生 HTML 仍完整兼容）。
                    </span>
                  </div>

                  <div className="flex-1 min-h-0 flex flex-col gap-1.5">
                    <label className="text-[0.76rem] font-medium text-text-secondary">
                      详细工作指引（Markdown，注入给 Worker）
                    </label>
                    <Textarea
                      data-testid="role-editor-guide-textarea"
                      rows={10}
                      value={draft.guideMarkdown}
                      onChange={(e) => setDraft({ ...draft, guideMarkdown: e.target.value })}
                      className="mono text-[0.8rem] flex-1 min-h-[12.5rem]"
                      placeholder="## 工作职责&#10;- ..."
                    />
                  </div>
                </>
              ) : null}
            </div>

            {/* Sticky Footer */}
            <footer className="shrink-0 px-5 py-3 border-t border-border-subtle bg-bg-elevated flex items-center justify-between gap-2">
              <span className="text-[0.74rem] text-text-muted">
                {isDirty ? '有未保存的更改' : '已与已保存配置同步'}
              </span>
              <div className="flex items-center gap-2">
                <Button variant="ghost" onClick={attemptClose}>
                  取消
                </Button>
                <Button
                  variant="primary"
                  data-testid="role-editor-save-btn"
                  loading={saving}
                  disabled={!draft.name.trim() || saving}
                  onClick={() => void handleSave()}
                >
                  保存角色
                </Button>
              </div>
            </footer>
          </RadixDialog.Content>
        </RadixDialog.Portal>
      </RadixDialog.Root>

      <ConfirmDialog
        open={discardConfirmOpen}
        onOpenChange={setDiscardConfirmOpen}
        title="放弃未保存的角色修改？"
        description="当前表单中有尚未保存的编辑内容，关闭后这些修改将丢失。"
        confirmLabel="放弃并关闭"
        cancelLabel="继续编辑"
        confirmVariant="danger"
        onConfirm={() => {
          setDiscardConfirmOpen(false);
          closeModal();
        }}
      />
    </>
  );
}
