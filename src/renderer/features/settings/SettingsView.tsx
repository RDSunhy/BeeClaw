import { useEffect, useRef, useState, type ComponentProps } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Download,
  FolderOpen,
  RefreshCw,
  RotateCcw,
  Upload,
} from 'lucide-react';
import type { AppSettings } from '@shared/backup';
import {
  BUILTIN_PRESET_ROLES,
  COLOR_PALETTE_META,
  DEFAULT_COLOR_PALETTE,
  DEFAULT_ROUTER_SYSTEM_PROMPT,
  FONT_SCALE_DEFAULT,
  FONT_SCALE_MAX,
  FONT_SCALE_MIN,
  FONT_SCALE_STEP,
  SANDBOX_WRITABLE_PRESETS,
  clampAndStepFontScale,
  parseFontScaleInput,
} from '@shared/constants';
import type { EngineType, MemoryType, PatternType, RoleDto, WorkspaceMode } from '@shared/domain';
import type { EffectivePathDiagnosticsDto } from '@shared/ipc';
import { ErrorBoundary } from '@renderer/components/common/ErrorBoundary';
import { Button } from '@renderer/components/ui/Button';
import { ConfirmDialog } from '@renderer/components/ui/ConfirmDialog';
import { Dialog } from '@renderer/components/ui/Dialog';
import { Input, Textarea } from '@renderer/components/ui/Input';
import { RoleBadge } from '@renderer/components/ui/RoleBadge';
import { Select, Switch } from '@renderer/components/ui/Select';
import { useOverlayStore } from '@renderer/stores/use-overlay-store';
import {
  applyThemeAndScaleToDom,
  useSettingsStore,
  type SettingsTab,
} from '@renderer/stores/use-settings-store';
import { useTaskStore } from '@renderer/stores/use-task-store';
import { useWorkspaceStore } from '@renderer/stores/use-workspace-store';
import { isWritablePresetEnabled, toggleWritablePreset } from '@renderer/utils/ux-helpers';
import {
  buildEffortSelectState,
  buildModelSelectOptions,
  findModelInCatalog,
  pickDefaultModelFromCatalog,
  resolveEffortForModel,
} from './model-options';
import { buildDuplicateRolePayload } from './roles-library-helpers';
import { RolesLibrarySection } from './RolesLibrarySection';
import {
  SegmentedControl,
  SettingGroup,
  SettingRow,
  SettingsPageHeader,
} from './SettingsPrimitives';

const GLOBAL_NAV: Array<{ id: SettingsTab; label: string }> = [
  { id: 'general', label: '常规与外观' },
  { id: 'router', label: '引擎与 Router' },
  { id: 'roles', label: '角色库' },
  { id: 'guardrails', label: '安全与运行限制' },
];

const PROJECT_NAV: Array<{ id: SettingsTab; label: string }> = [
  { id: 'project-basic', label: '项目与角色' },
  { id: 'project-assets', label: '记忆与工作区' },
];

function extractPresetHighlights(guideMarkdown: string): string[] {
  return guideMarkdown
    .split('\n')
    .filter((line) => line.startsWith('### '))
    .map((line) => line.replace(/^###\s+/, '').trim());
}

function formatWorktreeSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function DebouncedInput({
  value,
  onCommit,
  debounceMs = 400,
  onBlur,
  ...rest
}: Omit<ComponentProps<typeof Input>, 'value' | 'onChange'> & {
  value: string;
  onCommit: (nextValue: string) => void;
  debounceMs?: number;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  return (
    <Input
      {...rest}
      value={editing ?? value}
      onChange={(e) => {
        const next = e.target.value;
        setEditing(next);
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
        }
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          onCommit(next);
        }, debounceMs);
      }}
      onBlur={(e) => {
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
          timerRef.current = null;
          if (editing !== null && editing !== value) {
            onCommit(editing);
          }
        }
        setEditing(null);
        onBlur?.(e);
      }}
    />
  );
}

function DebouncedTextarea({
  value,
  onCommit,
  debounceMs = 400,
  onBlur,
  ...rest
}: Omit<ComponentProps<typeof Textarea>, 'value' | 'onChange'> & {
  value: string;
  onCommit: (nextValue: string) => void;
  debounceMs?: number;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  return (
    <Textarea
      {...rest}
      value={editing ?? value}
      onChange={(e) => {
        const next = e.target.value;
        setEditing(next);
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
        }
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          onCommit(next);
        }, debounceMs);
      }}
      onBlur={(e) => {
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
          timerRef.current = null;
          if (editing !== null && editing !== value) {
            onCommit(editing);
          }
        }
        setEditing(null);
        onBlur?.(e);
      }}
    />
  );
}

export function SettingsView() {
  const settingsTab = useSettingsStore((s) => s.settingsTab);
  const setSettingsTab = useSettingsStore((s) => s.setSettingsTab);
  const closeSettings = useSettingsStore((s) => s.closeSettings);
  const settings = useSettingsStore((s) => s.settings);
  const updateSettings = useSettingsStore((s) => s.updateSettings);
  const roles = useSettingsStore((s) => s.roles);
  const upsertRole = useSettingsStore((s) => s.upsertRole);
  const importPresetRoles = useSettingsStore((s) => s.importPresetRoles);
  const toggleRoleEnabled = useSettingsStore((s) => s.toggleRoleEnabled);
  const deleteRole = useSettingsStore((s) => s.deleteRole);
  const openRoleEditorModal = useOverlayStore((s) => s.openRoleEditorModal);
  const pushToast = useOverlayStore((s) => s.pushToast);
  const guardrails = useSettingsStore((s) => s.guardrails);
  const upsertGuardrail = useSettingsStore((s) => s.upsertGuardrail);
  const deleteGuardrail = useSettingsStore((s) => s.deleteGuardrail);
  const resetGuardrails = useSettingsStore((s) => s.resetGuardrails);
  const memories = useSettingsStore((s) => s.memories);
  const upsertMemory = useSettingsStore((s) => s.upsertMemory);
  const toggleMemory = useSettingsStore((s) => s.toggleMemory);
  const deleteMemory = useSettingsStore((s) => s.deleteMemory);
  const worktrees = useSettingsStore((s) => s.worktrees);
  const loadProjectExtras = useSettingsStore((s) => s.loadProjectExtras);
  const removeWorktree = useSettingsStore((s) => s.removeWorktree);
  const exportBackup = useSettingsStore((s) => s.exportBackup);
  const previewImportBackup = useSettingsStore((s) => s.previewImportBackup);
  const updaterState = useSettingsStore((s) => s.updaterState);
  const codexOverrideWarning = useSettingsStore((s) => s.codexOverrideWarning);
  const updaterBlockingCount = useSettingsStore((s) => s.updaterBlockingCount);
  const checkUpdates = useSettingsStore((s) => s.checkUpdates);
  const downloadUpdate = useSettingsStore((s) => s.downloadUpdate);
  const installUpdate = useSettingsStore((s) => s.installUpdate);
  const clearUpdaterBlocking = useSettingsStore((s) => s.clearUpdaterBlocking);
  const pauseAllProjects = useTaskStore((s) => s.pauseAllProjects);

  const activeProject = useWorkspaceStore((s) => s.activeProject);
  const engineHealth = useWorkspaceStore((s) => s.engineHealth);
  const modelCatalogs = useWorkspaceStore((s) => s.modelCatalogs);
  const loadingModelsByEngine = useWorkspaceStore((s) => s.loadingModelsByEngine);
  const loadModelCatalog = useWorkspaceStore((s) => s.loadModelCatalog);
  const recheckEngine = useWorkspaceStore((s) => s.recheckEngine);
  const pickProjectFolder = useWorkspaceStore((s) => s.pickProjectFolder);
  const updateProject = useWorkspaceStore((s) => s.updateProject);
  const removeProject = useWorkspaceStore((s) => s.removeProject);

  // Ensure both engine model catalogs are fetched once when Settings opens
  useEffect(() => {
    if (!modelCatalogs.codex && !loadingModelsByEngine.codex) {
      void loadModelCatalog('codex');
    }
    if (!modelCatalogs.mock && !loadingModelsByEngine.mock) {
      void loadModelCatalog('mock');
    }
  }, [
    loadModelCatalog,
    loadingModelsByEngine.codex,
    loadingModelsByEngine.mock,
    modelCatalogs.codex,
    modelCatalogs.mock,
  ]);

  useEffect(() => {
    if (settingsTab === 'project-assets' && activeProject?.id) {
      void loadProjectExtras(activeProject.id);
    }
  }, [activeProject?.id, loadProjectExtras, settingsTab]);

  // Local form states
  const [deleteRoleConfirm, setDeleteRoleConfirm] = useState<{
    roleId: string;
    affectedProjects: Array<{ id: string; name: string }>;
  } | null>(null);
  const [newRuleName, setNewRuleName] = useState('');
  const [newRuleType, setNewRuleType] = useState<PatternType>('command_regex');
  const [newRulePattern, setNewRulePattern] = useState('');
  const [newMemType, setNewMemType] = useState<MemoryType>('must_do');
  const [newMemContent, setNewMemContent] = useState('');
  const [worktreeSort, setWorktreeSort] = useState<'size' | 'recent'>('size');
  const [selectedWorktreeIds, setSelectedWorktreeIds] = useState<number[]>([]);
  const [batchRemoveConfirmOpen, setBatchRemoveConfirmOpen] = useState(false);
  const [batchRemoving, setBatchRemoving] = useState(false);
  const [presetModalOpen, setPresetModalOpen] = useState(false);
  const [selectedPresetIds, setSelectedPresetIds] = useState<string[]>([]);
  const [expandedPresetGuideId, setExpandedPresetGuideId] = useState<string | null>(null);
  const [importingPresets, setImportingPresets] = useState(false);
  const [autoSavedAt, setAutoSavedAt] = useState<number | null>(null);
  const savedBadgeTimerRef = useRef<number | null>(null);
  const fontScaleDebounceRef = useRef<number | null>(null);
  const [draftFontScale, setDraftFontScale] = useState<number>(
    () => parseFontScaleInput(settings.fontScale) ?? FONT_SCALE_DEFAULT,
  );
  const [removeProjConfirm, setRemoveProjConfirm] = useState(false);
  const [effectivePathExpanded, setEffectivePathExpanded] = useState(false);
  const [effectivePathInfo, setEffectivePathInfo] = useState<EffectivePathDiagnosticsDto | null>(null);
  const [effectivePathLoading, setEffectivePathLoading] = useState(false);

  const loadEffectivePathDiagnostics = async () => {
    setEffectivePathLoading(true);
    try {
      const res = await window.beeclaw.getEffectivePath();
      if (res.ok) {
        setEffectivePathInfo(res.data);
      }
    } finally {
      setEffectivePathLoading(false);
    }
  };

  useEffect(() => {
    if (settingsTab === 'router') {
      void loadEffectivePathDiagnostics();
    }
  }, [settingsTab, settings.extraPath]);

  useEffect(() => {
    setDraftFontScale(parseFontScaleInput(settings.fontScale) ?? FONT_SCALE_DEFAULT);
  }, [settings.fontScale]);

  useEffect(() => {
    return () => {
      if (savedBadgeTimerRef.current !== null) {
        window.clearTimeout(savedBadgeTimerRef.current);
      }
      if (fontScaleDebounceRef.current !== null) {
        window.clearTimeout(fontScaleDebounceRef.current);
      }
    };
  }, []);

  function commitFontScale(nextScale: number) {
    const normalized = clampAndStepFontScale(nextScale);
    if (fontScaleDebounceRef.current !== null) {
      window.clearTimeout(fontScaleDebounceRef.current);
      fontScaleDebounceRef.current = null;
    }
    setDraftFontScale(normalized);
    applyThemeAndScaleToDom({
      themeMode: settings.themeMode,
      colorPalette: settings.colorPalette,
      fontScale: normalized,
    });
    commitSilentSettings({ fontScale: normalized });
  }

  function handleFontScaleSlide(rawValue: number) {
    const normalized = clampAndStepFontScale(rawValue);
    setDraftFontScale(normalized);
    applyThemeAndScaleToDom({
      themeMode: settings.themeMode,
      colorPalette: settings.colorPalette,
      fontScale: normalized,
    });
    if (fontScaleDebounceRef.current !== null) {
      window.clearTimeout(fontScaleDebounceRef.current);
    }
    fontScaleDebounceRef.current = window.setTimeout(() => {
      fontScaleDebounceRef.current = null;
      commitSilentSettings({ fontScale: normalized });
    }, 180);
  }

  function commitSilentSettings(patch: Parameters<typeof updateSettings>[0]) {
    void updateSettings(patch, { silent: true }).then(() => {
      setAutoSavedAt(Date.now());
      if (savedBadgeTimerRef.current !== null) {
        window.clearTimeout(savedBadgeTimerRef.current);
      }
      savedBadgeTimerRef.current = window.setTimeout(() => {
        setAutoSavedAt(null);
      }, 2000);
    });
  }

  function commitSilentProject(patch: Parameters<typeof updateProject>[0]) {
    void updateProject(patch, { silent: true }).then((res) => {
      if (res) {
        setAutoSavedAt(Date.now());
        if (savedBadgeTimerRef.current !== null) {
          window.clearTimeout(savedBadgeTimerRef.current);
        }
        savedBadgeTimerRef.current = window.setTimeout(() => {
          setAutoSavedAt(null);
        }, 2000);
      }
    });
  }

  async function handleDuplicateRole(role: RoleDto) {
    const payload = buildDuplicateRolePayload(role, roles.length);
    const saved = await upsertRole(payload);
    if (saved) {
      pushToast('success', `已复制生成「${saved.name}」`);
    }
  }

  async function handleDeleteRole(roleId: string) {
    const res = await deleteRole(roleId, false);
    if (!res.deleted && res.affectedProjects) {
      setDeleteRoleConfirm({
        roleId,
        affectedProjects: res.affectedProjects,
      });
    }
  }

  const routerCatalog = modelCatalogs[settings.routerEngine];
  const loadingRouterModels = Boolean(loadingModelsByEngine[settings.routerEngine]);
  const routerModelOptions = buildModelSelectOptions(routerCatalog, settings.routerModel);
  const selectedRouterModel = findModelInCatalog(routerCatalog, settings.routerModel);
  const routerEffortState = buildEffortSelectState(
    selectedRouterModel,
    routerCatalog,
    settings.routerModel,
    settings.routerReasoningEffort,
  );

  return (
    <div data-testid="settings-view" className="flex-1 min-h-0 flex bg-bg-canvas">
      {/* Left Navigation Rail */}
      <aside className="w-[15.5rem] shrink-0 bg-bg-sidebar border-r border-border-subtle p-3.5 flex flex-col gap-3 overflow-y-auto">
        <div className="flex items-center justify-between gap-2">
          <Button
            size="sm"
            variant="ghost"
            data-testid="settings-back-btn"
            icon={<ArrowLeft className="w-3.5 h-3.5" />}
            onClick={closeSettings}
            className="justify-start"
          >
            返回工作区 (Esc)
          </Button>
          {autoSavedAt ? (
            <span className="text-[0.72rem] text-status-success shrink-0">已自动保存</span>
          ) : null}
        </div>

        <div className="flex flex-col gap-1">
          <div className="px-2 text-[0.7rem] font-semibold text-text-muted tracking-wide">
            全局设置
          </div>
          {GLOBAL_NAV.map((item) => (
            <button
              key={item.id}
              type="button"
              data-testid={`settings-nav-${item.id}`}
              onClick={() => setSettingsTab(item.id)}
              className={`text-left px-2.5 py-1.5 rounded-[0.5rem] text-[0.83rem] cursor-pointer transition-colors ${
                settingsTab === item.id
                  ? 'bg-bg-active text-text-primary font-semibold'
                  : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="pt-2 border-t border-border-subtle flex flex-col gap-1">
          <div className="px-2 text-[0.7rem] font-semibold text-text-muted tracking-wide truncate">
            当前项目 {activeProject ? `(${activeProject.name})` : ''}
          </div>
          {PROJECT_NAV.map((item) => (
            <button
              key={item.id}
              type="button"
              data-testid={`settings-nav-${item.id}`}
              disabled={!activeProject}
              onClick={() => setSettingsTab(item.id)}
              className={`text-left px-2.5 py-1.5 rounded-[0.5rem] text-[0.83rem] cursor-pointer disabled:opacity-40 transition-colors ${
                settingsTab === item.id
                  ? 'bg-bg-active text-text-primary font-semibold'
                  : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </aside>

      {/* Right Content Area (Unified Centered 44rem Column) */}
      <div className="flex-1 overflow-y-auto px-6 py-7 bg-bg-canvas">
        <div className="max-w-[44rem] mx-auto flex flex-col gap-6">
          <ErrorBoundary key={settingsTab} compact sectionName="设置面板">
            {/* 1. 常规与外观 */}
            {settingsTab === 'general' ? (
              <div className="flex flex-col gap-6">
                <SettingsPageHeader
                  title="常规与外观"
                  description="外观主题、6 套内置配色、字体缩放、桌面行为、配置备份与更新。"
                />

                <SettingGroup title="界面外观">
                  <SettingRow
                    title="主题外观"
                    help="支持亮色、深色与跟随操作系统自动切换。"
                    right={
                      <SegmentedControl<AppSettings['themeMode']>
                        value={settings.themeMode}
                        ariaLabel="外观主题"
                        onValueChange={(v) => void updateSettings({ themeMode: v })}
                        options={[
                          { value: 'system', label: '跟随系统' },
                          { value: 'light', label: '明亮' },
                          { value: 'dark', label: '暗黑' },
                        ]}
                      />
                    }
                  />

                  <SettingRow
                    column
                    title="配色方案（支持明暗双主题）"
                    help="点击任意色板即可全局生效并自动持久化。"
                  >
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                      {COLOR_PALETTE_META.map((palette) => {
                        const active =
                          (settings.colorPalette ?? DEFAULT_COLOR_PALETTE) === palette.id;
                        return (
                          <button
                            key={palette.id}
                            type="button"
                            data-testid={`palette-option-${palette.id}`}
                            onClick={() => void updateSettings({ colorPalette: palette.id })}
                            className={`flex items-center gap-2.5 p-2.5 rounded-[0.65rem] border text-left cursor-pointer transition-all ${
                              active
                                ? 'bg-brand-primary-tint border-brand-primary text-text-primary'
                                : 'bg-bg-surface border-border-subtle text-text-secondary hover:border-border-strong hover:text-text-primary'
                            }`}
                          >
                            <span
                              className={`w-5 h-5 rounded-full border border-border-strong shrink-0 palette-swatch-${palette.id}`}
                            />
                            <span className="min-w-0 flex-1 flex flex-col">
                              <span className="text-[0.8rem] font-semibold truncate">
                                {palette.name}
                              </span>
                              <span className="text-[0.68rem] text-text-muted truncate">
                                {palette.subtitle}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </SettingRow>

                  <SettingRow
                    column
                    testId="settings-font-scale-control"
                    title="界面字体缩放 (D49)"
                    help="拖拽滑块实时缩放（80%–150%，快捷键 ⌘+ / ⌘- / ⌘0）。"
                    right={
                      <>
                        <span
                          data-testid="settings-font-scale-value"
                          className="mono text-[0.82rem] font-semibold text-brand-primary whitespace-nowrap shrink-0 min-w-[2.8rem] text-right"
                        >
                          {Math.round(draftFontScale * 100)}%
                        </span>
                        <Button
                          size="sm"
                          variant="secondary"
                          data-testid="settings-font-scale-reset"
                          disabled={Math.round(draftFontScale * 100) === 100}
                          onClick={() => commitFontScale(FONT_SCALE_DEFAULT)}
                        >
                          重置 100%
                        </Button>
                      </>
                    }
                  >
                    <input
                      id="settings-font-scale-slider"
                      type="range"
                      aria-label="界面字体缩放"
                      data-testid="settings-font-scale-slider"
                      min={FONT_SCALE_MIN}
                      max={FONT_SCALE_MAX}
                      step={FONT_SCALE_STEP}
                      value={draftFontScale}
                      onChange={(e) => handleFontScaleSlide(Number(e.target.value))}
                      onPointerUp={(e) => commitFontScale(Number(e.currentTarget.value))}
                      onKeyUp={(e) => {
                        if (
                          !e.metaKey &&
                          !e.ctrlKey &&
                          !e.altKey &&
                          [
                            'ArrowLeft',
                            'ArrowRight',
                            'ArrowUp',
                            'ArrowDown',
                            'Home',
                            'End',
                            'PageUp',
                            'PageDown',
                          ].includes(e.key)
                        ) {
                          commitFontScale(Number(e.currentTarget.value));
                        }
                      }}
                      className="w-full h-2 rounded-full bg-bg-inset accent-[var(--brand-primary)] cursor-pointer"
                    />
                    <div className="flex items-center justify-between text-[0.72rem] text-text-muted">
                      {[
                        { scale: 0.8, pct: 80 },
                        { scale: 1.0, pct: 100 },
                        { scale: 1.25, pct: 125 },
                        { scale: 1.5, pct: 150 },
                      ].map((mark) => (
                        <button
                          key={mark.pct}
                          type="button"
                          data-testid={`settings-font-scale-mark-${mark.pct}`}
                          onClick={() => commitFontScale(mark.scale)}
                          className={`mono cursor-pointer whitespace-nowrap shrink-0 transition-colors ${
                            Math.round(draftFontScale * 100) === mark.pct
                              ? 'text-brand-primary font-semibold'
                              : 'hover:text-text-primary'
                          }`}
                        >
                          {mark.pct}%
                        </button>
                      ))}
                    </div>
                  </SettingRow>
                </SettingGroup>

                <SettingGroup title="桌面行为与外部工具">
                  <SettingRow
                    title="默认外部编辑器 (D70)"
                    help="点击「用编辑器打开」时调用的桌面应用。"
                    right={
                      <Select
                        value={settings.defaultEditor}
                        ariaLabel="默认外部编辑器"
                        onValueChange={(v) =>
                          void updateSettings({
                            defaultEditor: v as AppSettings['defaultEditor'],
                          })
                        }
                        options={[
                          { value: 'VS Code', label: 'VS Code' },
                          { value: 'Cursor', label: 'Cursor' },
                          { value: 'IntelliJ IDEA', label: 'IntelliJ IDEA' },
                          { value: 'Android Studio', label: 'Android Studio' },
                          { value: 'custom', label: '自定义命令' },
                        ]}
                        className="min-w-[10rem]"
                      />
                    }
                  />

                  {settings.defaultEditor === 'custom' ? (
                    <SettingRow
                      title="自定义编辑器命令"
                      help="支持 {dir} 目录占位符，例如 zed {dir}。"
                      right={
                        <DebouncedInput
                          value={settings.customEditorCommand}
                          onCommit={(val) => commitSilentSettings({ customEditorCommand: val })}
                          placeholder="zed {dir}"
                          className="w-[14rem]"
                        />
                      }
                    />
                  ) : null}

                  <SettingRow
                    title="关闭窗口行为 (D54)"
                    help="点击窗口关闭按钮时隐藏到系统托盘或直接退出进程。"
                    right={
                      <Select
                        value={settings.closeBehavior}
                        ariaLabel="关闭窗口行为"
                        onValueChange={(v) =>
                          void updateSettings({
                            closeBehavior: v as AppSettings['closeBehavior'],
                          })
                        }
                        options={[
                          { value: 'tray', label: '最小化到系统托盘' },
                          { value: 'quit', label: '直接退出应用' },
                        ]}
                        className="min-w-[10rem]"
                      />
                    }
                  />

                  <SettingRow
                    title="系统桌面通知 (D23)"
                    help="出现待决策、待验收或受阻异常时推送桌面通知。"
                    right={
                      <Switch
                        checked={settings.notifyAll}
                        ariaLabel="开启系统桌面通知"
                        onCheckedChange={(checked) => void updateSettings({ notifyAll: checked })}
                      />
                    }
                  />

                  <SettingRow
                    title="启动自动检查更新 (D63)"
                    help="启动时检查 GitHub Releases 新版本（仅检查，不静默重启）。"
                    right={
                      <Switch
                        checked={settings.autoCheckUpdate}
                        ariaLabel="开启启动自动检查更新"
                        onCheckedChange={(checked) =>
                          void updateSettings({ autoCheckUpdate: checked })
                        }
                      />
                    }
                  />
                </SettingGroup>

                <SettingGroup title="配置备份与更新">
                  <SettingRow
                    title="全局配置导出与导入 (D62)"
                    help="仅导出全局设置、角色与护栏，绝不含明文凭据；导入覆盖前自动落回滚快照。"
                    right={
                      <>
                        <Button
                          size="sm"
                          variant="secondary"
                          data-testid="settings-export-backup-btn"
                          icon={<Download className="w-3.5 h-3.5" />}
                          onClick={() => void exportBackup()}
                        >
                          导出配置备份
                        </Button>
                        <Button
                          size="sm"
                          variant="primary"
                          data-testid="settings-import-backup-btn"
                          icon={<Upload className="w-3.5 h-3.5" />}
                          onClick={() => void previewImportBackup()}
                        >
                          导入 / 恢复配置
                        </Button>
                      </>
                    }
                  />

                  <SettingRow
                    column={updaterBlockingCount > 0}
                    title="应用版本 · v0.1.0（GitHub Releases）"
                    help={
                      <>
                        {updaterState.message ?? '当前版本 0.1.0'}
                        {updaterState.status === 'downloading' &&
                        updaterState.percent !== undefined
                          ? ` (${updaterState.percent}%)`
                          : ''}
                      </>
                    }
                    right={
                      <div className="flex items-center gap-2 flex-wrap">
                        <Button
                          size="sm"
                          variant="secondary"
                          data-testid="updater-check-btn"
                          loading={updaterState.status === 'checking'}
                          onClick={() => void checkUpdates()}
                        >
                          检查更新
                        </Button>
                        {updaterState.status === 'available' ? (
                          <Button
                            size="sm"
                            variant="primary"
                            data-testid="updater-download-btn"
                            onClick={() => void downloadUpdate()}
                          >
                            下载更新
                          </Button>
                        ) : null}
                        {updaterState.status === 'downloaded' ? (
                          <Button
                            size="sm"
                            variant="primary"
                            data-testid="updater-install-btn"
                            onClick={() => void installUpdate()}
                          >
                            重启并安装
                          </Button>
                        ) : null}
                        {updaterState.status === 'unsupported-unsigned' &&
                        updaterState.downloadUrl ? (
                          <a
                            href={updaterState.downloadUrl}
                            target="_blank"
                            rel="noreferrer"
                            data-testid="updater-dmg-link"
                            className="text-[0.78rem] font-semibold text-brand-primary underline whitespace-nowrap"
                          >
                            前往 GitHub Releases 下载 DMG
                          </a>
                        ) : null}
                      </div>
                    }
                  >
                    {updaterBlockingCount > 0 ? (
                      <div
                        data-testid="updater-blocking-banner"
                        className="rounded-[0.55rem] bg-tint-danger border border-status-danger/40 p-2.5 flex items-center justify-between gap-2 flex-wrap text-[0.78rem]"
                      >
                        <span className="text-status-danger font-semibold">
                          全应用共有 {updaterBlockingCount} 个活跃 / H1 挂起任务，已阻止重启更新
                        </span>
                        <Button
                          size="sm"
                          variant="warning"
                          onClick={() => {
                            void pauseAllProjects().then(() => clearUpdaterBlocking());
                          }}
                        >
                          一键暂停全部项目活跃任务
                        </Button>
                      </div>
                    ) : null}
                  </SettingRow>
                </SettingGroup>
              </div>
            ) : null}

            {/* 2. 引擎与 Router */}
            {settingsTab === 'router' ? (
              <div className="flex flex-col gap-6">
                <SettingsPageHeader
                  title="引擎与 Router"
                  description="统一管理 Codex 执行引擎健康态与总控 Router 的分诊策略。"
                />

                <SettingGroup title="执行引擎">
                  <SettingRow
                    testId="settings-router-status"
                    title={
                      <span className="inline-flex items-center gap-2">
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${
                            engineHealth?.routerReady ? 'bg-status-success' : 'bg-status-warning'
                          }`}
                        />
                        <span>{engineHealth?.routerReady ? 'Router 已就绪' : 'Router 未就绪'}</span>
                        <span className="text-[0.74rem] font-normal text-text-muted">
                          · MockAdapter 可用
                        </span>
                      </span>
                    }
                    help={
                      <span>
                        {engineHealth?.routerStatusMessage ?? '正在检测 Router 状态...'}
                        {engineHealth?.codexMessage ? ` ｜ Codex：${engineHealth.codexMessage}` : ''}
                      </span>
                    }
                    right={
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<RefreshCw className="w-3.5 h-3.5" />}
                        onClick={() => void recheckEngine()}
                      >
                        重新检测
                      </Button>
                    }
                  />

                  <SettingRow
                    column
                    title="自定义 Codex 二进制路径"
                    help="可选，版本需 ≥ 0.172.0；托管 CODEX_HOME 隔离且自动剥离 API Key 环境变量。"
                  >
                    <DebouncedInput
                      value={settings.codexPathOverride}
                      onCommit={(val) => commitSilentSettings({ codexPathOverride: val })}
                      placeholder="留空则使用随包分发的 @openai/codex 原生二进制"
                    />
                    {codexOverrideWarning ? (
                      <div
                        data-testid="codex-override-warning"
                        className="rounded-[0.45rem] border border-status-danger/40 bg-tint-danger px-3 py-2 text-[0.78rem] text-status-danger"
                      >
                        {codexOverrideWarning}
                      </div>
                    ) : null}
                    <div className="rounded-[0.45rem] bg-bg-inset border border-border-subtle px-2.5 py-1.5 text-[0.73rem] text-text-muted mono">
                      安全边界由 Main 强制生成：--sandbox / --cd / --model / approval_policy=&quot;never&quot;
                    </div>
                  </SettingRow>

                  <SettingRow
                    column
                    title="附加 CLI 搜索路径（选填）"
                    help="补充未写入系统 Shell 配置的自定义工具目录（如 codegraph、adb、node 等），支持多行或当前系统路径分隔符（macOS/Linux 用 :，Windows 用 ;）。有效目录将前置合并至 PATH。"
                  >
                    <DebouncedTextarea
                      rows={2}
                      data-testid="settings-extra-path-input"
                      value={settings.extraPath}
                      onCommit={(val) => commitSilentSettings({ extraPath: val })}
                      placeholder={
                        effectivePathInfo?.platform === 'win32'
                          ? '例如：C:\\Tools\\codegraph\\bin 或多行输入多个目录'
                          : '例如：/opt/custom/bin 或 ~/.custom-tools/bin（支持多行或冒号分隔）'
                      }
                      className="mono text-[0.78rem]"
                    />
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <button
                        type="button"
                        data-testid="settings-effective-path-toggle"
                        aria-expanded={effectivePathExpanded}
                        onClick={() => {
                          const next = !effectivePathExpanded;
                          setEffectivePathExpanded(next);
                          if (next) {
                            void loadEffectivePathDiagnostics();
                          }
                        }}
                        className="inline-flex items-center gap-1 text-[0.75rem] text-text-secondary hover:text-text-primary cursor-pointer whitespace-nowrap shrink-0 transition-colors"
                      >
                        {effectivePathExpanded ? (
                          <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                        )}
                        <span>
                          查看当前生效 PATH
                          {effectivePathInfo ? `（共 ${effectivePathInfo.entries.length} 个目录）` : ''}
                        </span>
                      </button>
                      {effectivePathExpanded ? (
                        <button
                          type="button"
                          onClick={() => void loadEffectivePathDiagnostics()}
                          disabled={effectivePathLoading}
                          className="inline-flex items-center gap-1 text-[0.72rem] text-text-muted hover:text-text-primary cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
                        >
                          <RefreshCw className={`w-3 h-3 shrink-0 ${effectivePathLoading ? 'animate-spin' : ''}`} />
                          <span>刷新</span>
                        </button>
                      ) : null}
                    </div>
                    {effectivePathExpanded && effectivePathInfo ? (
                      <div
                        data-testid="settings-effective-path-panel"
                        className="rounded-[0.45rem] bg-bg-inset border border-border-subtle p-2.5 flex flex-col gap-2 text-[0.73rem]"
                      >
                        <div className="flex items-center gap-2 flex-wrap text-text-secondary">
                          <span className="font-medium text-text-primary whitespace-nowrap shrink-0">
                            {effectivePathInfo.platform === 'win32'
                              ? 'Windows'
                              : effectivePathInfo.platform === 'darwin'
                                ? 'macOS'
                                : effectivePathInfo.platform}
                          </span>
                          <span>·</span>
                          <span>
                            {effectivePathInfo.platform === 'win32'
                              ? '系统 Path + 常见工具目录兜底'
                              : effectivePathInfo.shellPathFound
                                ? `已继承 ${effectivePathInfo.shellUsed ?? '登录 Shell'} PATH`
                                : '未读取到登录 Shell PATH（已启用常见工具目录兜底）'}
                          </span>
                          {effectivePathInfo.extraEntriesApplied.length > 0 ? (
                            <>
                              <span>·</span>
                              <span className="text-status-success whitespace-nowrap shrink-0">
                                已前置 {effectivePathInfo.extraEntriesApplied.length} 个附加目录
                              </span>
                            </>
                          ) : null}
                        </div>
                        {effectivePathInfo.extraEntriesMissing.length > 0 ? (
                          <div className="rounded-[0.38rem] border border-status-warning/40 bg-tint-warning px-2 py-1 text-status-warning">
                            以下附加目录不存在，已跳过：{effectivePathInfo.extraEntriesMissing.join('，')}
                          </div>
                        ) : null}
                        <div className="max-h-[10rem] overflow-y-auto rounded-[0.38rem] bg-bg-surface border border-border-subtle p-2 mono text-[0.72rem] text-text-secondary flex flex-col gap-0.5">
                          {effectivePathInfo.entries.length > 0 ? (
                            effectivePathInfo.entries.map((entry, idx) => (
                              <div key={`${entry}-${idx}`} className="flex items-start gap-2 min-w-0">
                                <span className="text-text-muted select-none w-[1.4rem] text-right shrink-0">
                                  {idx + 1}.
                                </span>
                                <span className="break-all min-w-0">{entry}</span>
                              </div>
                            ))
                          ) : (
                            <span className="text-text-muted">当前未检测到有效 PATH 目录</span>
                          )}
                        </div>
                      </div>
                    ) : null}
                  </SettingRow>
                </SettingGroup>

                <SettingGroup title="Router 总控策略">
                  <SettingRow
                    title="派单前流程确认 (D73)"
                    help="开启「总是确认」时，主进程将拦截直接建单并弹出 CARD-02 确认卡。"
                    right={
                      <SegmentedControl<'always' | 'smart' | 'auto'>
                        value={settings.dispatchConfirmMode}
                        testId="settings-dispatch-confirm-select"
                        ariaLabel="派单前流程确认"
                        onValueChange={(val) => void updateSettings({ dispatchConfirmMode: val })}
                        options={[
                          { value: 'always', label: '总是确认' },
                          { value: 'smart', label: '智能判断' },
                          { value: 'auto', label: '直接执行' },
                        ]}
                      />
                    }
                  />

                  <SettingRow
                    title="Router 执行引擎与花名 (D72 / D60)"
                    help="选择无状态分诊入口引擎与主对话流显示花名。"
                    right={
                      <>
                        <Select
                          value={settings.routerEngine}
                          ariaLabel="Router 执行引擎"
                          testId="settings-router-engine-select"
                          onValueChange={(val) => {
                            const nextEngine = val as EngineType;
                            const nextCatalog = modelCatalogs[nextEngine];
                            void loadModelCatalog(nextEngine, nextEngine === 'codex');
                            const hasCurrentInNext = Boolean(
                              findModelInCatalog(nextCatalog, settings.routerModel),
                            );
                            const fallbackModel = pickDefaultModelFromCatalog(nextCatalog);
                            const nextModelId = hasCurrentInNext
                              ? settings.routerModel
                              : (fallbackModel?.id ?? (nextEngine === 'mock' ? 'mock-router' : ''));
                            const nextModelInfo =
                              findModelInCatalog(nextCatalog, nextModelId) ?? fallbackModel;
                            const nextEffort = resolveEffortForModel(
                              nextModelInfo,
                              settings.routerReasoningEffort,
                            );
                            void updateSettings({
                              routerEngine: nextEngine,
                              routerModel: nextModelId,
                              routerReasoningEffort: nextEffort,
                            });
                          }}
                          options={[
                            { value: 'codex', label: 'Codex CLI (个人订阅)' },
                            { value: 'mock', label: 'MockAdapter (本地联调/测试)' },
                          ]}
                          className="min-w-[11rem]"
                        />
                        <DebouncedInput
                          value={settings.routerNickname}
                          onCommit={(val) => commitSilentSettings({ routerNickname: val })}
                          placeholder="如：小蜂"
                          className="w-[7rem]"
                        />
                      </>
                    }
                  />

                  <SettingRow
                    column
                    title="Router 模型与推理强度"
                    help="负责无状态需求分诊与结构化流水线计划编排。"
                    right={
                      <button
                        type="button"
                        data-testid="settings-router-refresh-models"
                        disabled={loadingRouterModels}
                        onClick={() => void loadModelCatalog(settings.routerEngine, true)}
                        className="inline-flex items-center gap-1 text-[0.74rem] text-text-muted hover:text-text-primary disabled:opacity-50 cursor-pointer whitespace-nowrap"
                      >
                        <RefreshCw
                          className={`w-3 h-3 ${loadingRouterModels ? 'animate-spin' : ''}`}
                        />
                        {loadingRouterModels ? '拉取中' : '刷新模型'}
                      </button>
                    }
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <Select
                        value={settings.routerModel}
                        ariaLabel="Router 模型名称"
                        testId="settings-router-model-select"
                        disabled={loadingRouterModels && routerModelOptions.length === 0}
                        placeholder={
                          loadingRouterModels
                            ? '正在拉取模型列表...'
                            : routerCatalog && !routerCatalog.available
                              ? '模型目录暂不可用'
                              : '请选择模型'
                        }
                        onValueChange={(val) => {
                          const modelInfo = findModelInCatalog(routerCatalog, val);
                          const nextEffort = resolveEffortForModel(
                            modelInfo,
                            settings.routerReasoningEffort,
                          );
                          void updateSettings({
                            routerModel: val,
                            routerReasoningEffort: nextEffort,
                          });
                        }}
                        options={routerModelOptions}
                        className="w-full"
                      />
                      <Select
                        value={settings.routerReasoningEffort}
                        ariaLabel="推理强度"
                        testId="settings-router-effort-select"
                        disabled={routerEffortState.disabled}
                        placeholder={routerEffortState.placeholder}
                        onValueChange={(val) =>
                          void updateSettings({
                            routerReasoningEffort: val,
                          })
                        }
                        options={routerEffortState.options}
                        className="w-full"
                      />
                    </div>
                    {routerCatalog && !routerCatalog.available && routerCatalog.errorMessage ? (
                      <div className="text-[0.72rem] text-status-danger">
                        拉取失败：{routerCatalog.errorMessage}
                      </div>
                    ) : null}
                  </SettingRow>

                  <SettingRow
                    column
                    title="Router System Prompt (D9)"
                    help="全局分诊引导词，对全部项目生效。"
                    right={
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<RotateCcw className="w-3 h-3" />}
                        onClick={() =>
                          void updateSettings({
                            routerSystemPrompt: DEFAULT_ROUTER_SYSTEM_PROMPT,
                          })
                        }
                      >
                        恢复默认
                      </Button>
                    }
                  >
                    <DebouncedTextarea
                      rows={6}
                      value={settings.routerSystemPrompt}
                      onCommit={(val) => commitSilentSettings({ routerSystemPrompt: val })}
                    />
                  </SettingRow>
                </SettingGroup>
              </div>
            ) : null}

            {/* 3. 全局角色库（2 列 AI 团队名片卡片墙） */}
            {settingsTab === 'roles' ? (
              <RolesLibrarySection
                roles={roles}
                onOpenPresets={() => {
                  const existingIds = new Set(roles.map((r) => r.id));
                  const importable = BUILTIN_PRESET_ROLES.filter(
                    (p) => !existingIds.has(p.id),
                  ).map((p) => p.id);
                  setSelectedPresetIds(importable);
                  setExpandedPresetGuideId(null);
                  setPresetModalOpen(true);
                }}
                onCreateRole={() => openRoleEditorModal({ mode: 'create', role: null })}
                onEditRole={(role) => openRoleEditorModal({ mode: 'edit', role })}
                onDuplicateRole={handleDuplicateRole}
                onToggleRoleEnabled={toggleRoleEnabled}
                onDeleteRole={handleDeleteRole}
              />
            ) : null}

            {/* 4. 安全与运行限制 */}
            {settingsTab === 'guardrails' ? (
              <div className="flex flex-col gap-6">
                <SettingsPageHeader
                  title="安全与运行限制"
                  description="并发槽位、卡死保护、「必须先问我」硬拦截清单与诊断日志。"
                />

                <SettingGroup title="并发与防死循环">
                  <SettingRow
                    title="全局最大并行 Worker 数"
                    help="超出上限的任务将自动按优先级 FIFO 排队。"
                    right={
                      <DebouncedInput
                        type="number"
                        min={1}
                        max={10}
                        className="w-[5.5rem]"
                        value={String(settings.maxConcurrency)}
                        onCommit={(raw) =>
                          commitSilentSettings({
                            maxConcurrency: Math.max(1, Math.min(10, Number(raw) || 3)),
                          })
                        }
                      />
                    }
                  />
                  <SettingRow
                    title="无输出超时（分钟）"
                    help="Worker 连续静默超过阈值后触发超时保护。"
                    right={
                      <DebouncedInput
                        type="number"
                        min={1}
                        max={120}
                        className="w-[5.5rem]"
                        value={String(settings.stuckMinutes)}
                        onCommit={(raw) =>
                          commitSilentSettings({
                            stuckMinutes: Math.max(1, Math.min(120, Number(raw) || 10)),
                          })
                        }
                      />
                    }
                  />
                  <SettingRow
                    title="单需求最大自动接力次数 (D69)"
                    help="达上限后暂停推进并提醒人工介入，防止无限返工循环。"
                    right={
                      <DebouncedInput
                        type="number"
                        min={1}
                        max={20}
                        className="w-[5.5rem]"
                        value={String(settings.maxAutoRelayHops)}
                        onCommit={(raw) =>
                          commitSilentSettings({
                            maxAutoRelayHops: Math.max(1, Math.min(20, Number(raw) || 6)),
                          })
                        }
                      />
                    }
                  />
                </SettingGroup>

                <SettingGroup
                  title="「必须先问我」全局护栏"
                  headerRight={
                    <Button size="sm" variant="secondary" onClick={() => void resetGuardrails()}>
                      恢复默认清单
                    </Button>
                  }
                >
                  <div className="px-[1.1rem] py-[0.85rem] flex items-center gap-2 flex-wrap">
                    <Input
                      value={newRuleName}
                      onChange={(e) => setNewRuleName(e.target.value)}
                      placeholder="规则名称"
                      className="flex-1 min-w-[9rem]"
                    />
                    <Select
                      value={newRuleType}
                      onValueChange={(v) => setNewRuleType(v as PatternType)}
                      options={[
                        { value: 'command_regex', label: '命令正则' },
                        { value: 'path_glob', label: '路径 Glob' },
                        { value: 'builtin_prompt_rule', label: '提示词约束' },
                      ]}
                    />
                    <Input
                      value={newRulePattern}
                      onChange={(e) => setNewRulePattern(e.target.value)}
                      placeholder="匹配规则"
                      className="flex-1 min-w-[9rem]"
                    />
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => {
                        if (newRuleName.trim() && newRulePattern.trim()) {
                          void upsertGuardrail({
                            ruleName: newRuleName.trim(),
                            patternType: newRuleType,
                            patternValue: newRulePattern.trim(),
                          });
                          setNewRuleName('');
                          setNewRulePattern('');
                        }
                      }}
                    >
                      添加
                    </Button>
                  </div>

                  {guardrails.map((rule) => (
                    <SettingRow
                      key={rule.id}
                      title={rule.ruleName}
                      help={
                        <span className="mono break-all">
                          {rule.patternType}: {rule.patternValue}
                        </span>
                      }
                      right={
                        <>
                          <Switch
                            checked={rule.enabled}
                            onCheckedChange={(checked) =>
                              void upsertGuardrail({
                                id: rule.id,
                                ruleName: rule.ruleName,
                                patternType: rule.patternType,
                                patternValue: rule.patternValue,
                                enabled: checked,
                              })
                            }
                          />
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => void deleteGuardrail(rule.id)}
                          >
                            删除
                          </Button>
                        </>
                      }
                    />
                  ))}

                  <SettingRow
                    title="结构化诊断日志 (D71)"
                    help={`日志保留 ${settings.logRetentionDays} 天（单文件 10 MB 自动滚动切割，写入前已脱敏）。`}
                    right={
                      <>
                        <DebouncedInput
                          type="number"
                          min={1}
                          max={365}
                          aria-label="日志保留天数"
                          className="w-[4.5rem]"
                          value={String(settings.logRetentionDays)}
                          onCommit={(raw) =>
                            commitSilentSettings({
                              logRetentionDays: Math.max(1, Math.min(365, Number(raw) || 30)),
                            })
                          }
                        />
                        <Select
                          value={settings.logLevel}
                          onValueChange={(v) =>
                            void updateSettings({ logLevel: v as 'INFO' | 'DEBUG' })
                          }
                          options={[
                            { value: 'INFO', label: 'INFO' },
                            { value: 'DEBUG', label: 'DEBUG' },
                          ]}
                        />
                        <Button
                          size="sm"
                          variant="secondary"
                          data-testid="settings-open-logs-btn"
                          icon={<FolderOpen className="w-3.5 h-3.5" />}
                          onClick={() => void window.beeclaw.openLogsDir()}
                        >
                          打开日志目录
                        </Button>
                      </>
                    }
                  />
                </SettingGroup>
              </div>
            ) : null}

            {/* 5. 项目与角色 */}
            {settingsTab === 'project-basic' && activeProject ? (
              <div className="flex flex-col gap-6">
                <SettingsPageHeader
                  title={`项目与角色 · ${activeProject.name}`}
                  description="配置默认工作区模式、本项目启用的角色与给 Router 看的项目说明。"
                />

                <SettingGroup title="默认工作区与仓库">
                  <SettingRow
                    title="新需求默认工作区模式 (D76)"
                    help="单需求默认直改主工作区；多可写需求并行时将自动分流至独立 Worktree。"
                    right={
                      <SegmentedControl<WorkspaceMode>
                        value={activeProject.defaultWorkspaceMode}
                        testId="settings-project-workspace-mode-select"
                        ariaLabel="默认工作区模式"
                        onValueChange={(val) =>
                          void updateProject({
                            projectId: activeProject.id,
                            defaultWorkspaceMode: val,
                          })
                        }
                        options={[
                          { value: 'direct', label: '主工作区直改' },
                          { value: 'worktree', label: '独立 Worktree' },
                        ]}
                      />
                    }
                  />

                  <SettingRow
                    title="仓库根目录 (D64 只读)"
                    help={<span className="mono break-all">{activeProject.rootPath}</span>}
                    right={
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => void pickProjectFolder()}
                      >
                        选择其他仓库
                      </Button>
                    }
                  />

                  <SettingRow
                    title={`当前基准分支：${activeProject.baseBranch}`}
                    help={
                      activeProject.baseBranch.startsWith('detached@')
                        ? '当前处于游离 HEAD（detached HEAD），新建需求将基于该 Commit 创建分支。'
                        : '只读自动跟随 HEAD；右侧可调整 Worktree 分支命名模板。'
                    }
                    right={
                      <DebouncedInput
                        key={`branch-${activeProject.id}`}
                        aria-label="分支命名模板"
                        className="w-[12.5rem] mono"
                        value={activeProject.branchTemplate}
                        onCommit={(val) =>
                          commitSilentProject({
                            projectId: activeProject.id,
                            branchTemplate: val,
                          })
                        }
                      />
                    }
                  />

                  <SettingRow
                    title="Worktree 存储目录"
                    help="新建隔离工作区时的默认父目录路径。"
                    right={
                      <DebouncedInput
                        key={`wt-dir-${activeProject.id}`}
                        aria-label="worktree 目录"
                        className="w-[12.5rem] mono"
                        value={activeProject.worktreeDir}
                        onCommit={(val) =>
                          commitSilentProject({
                            projectId: activeProject.id,
                            worktreeDir: val,
                          })
                        }
                      />
                    }
                  />

                  <SettingRow
                    title="允许 Worker 沙箱联网"
                    help="默认开启，可自行关闭；受保护联网命令仍将弹出 CARD-06 拦截。"
                    right={
                      <Switch
                        checked={activeProject.allowWorkerNetwork}
                        onCheckedChange={(checked) =>
                          void updateProject({
                            projectId: activeProject.id,
                            allowWorkerNetwork: checked,
                          })
                        }
                      />
                    }
                  />

                  <SettingRow
                    column
                    title="Worker 允许写入的项目外目录"
                    help="每行一个路径，支持 ~ 与常用缓存/工具目录预设。"
                  >
                    <div className="rounded-[0.55rem] bg-bg-inset border border-border-subtle divide-y divide-border-subtle">
                      {SANDBOX_WRITABLE_PRESETS.map((preset) => (
                        <div
                          key={preset.id}
                          className="px-3 py-2 flex items-center justify-between gap-3"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="text-[0.79rem] font-medium text-text-primary">
                              {preset.label}
                            </div>
                            <div className="text-[0.71rem] text-text-muted">
                              {preset.description}
                            </div>
                          </div>
                          <Switch
                            checked={isWritablePresetEnabled(activeProject.writableRoots, preset)}
                            onCheckedChange={(checked) =>
                              commitSilentProject({
                                projectId: activeProject.id,
                                writableRoots: toggleWritablePreset(
                                  activeProject.writableRoots,
                                  preset.id,
                                  checked,
                                ),
                              })
                            }
                          />
                        </div>
                      ))}
                    </div>
                    <DebouncedTextarea
                      key={`writable-roots-${activeProject.id}`}
                      rows={3}
                      value={activeProject.writableRoots.join('\n')}
                      onCommit={(value) =>
                        commitSilentProject({
                          projectId: activeProject.id,
                          writableRoots: value
                            .split('\n')
                            .map((line) => line.trim())
                            .filter(Boolean),
                        })
                      }
                      placeholder="例如 /Users/you/Downloads&#10;用于读取或生成项目外的 PRD、截图与临时文件"
                    />
                  </SettingRow>

                  <SettingRow
                    title="启用项目级「必须先问我」规则覆盖"
                    help="开启后可在本项目独立调整全局护栏开关。"
                    right={
                      <Switch
                        checked={activeProject.guardrailOverride}
                        onCheckedChange={(checked) =>
                          void updateProject({
                            projectId: activeProject.id,
                            guardrailOverride: checked,
                          })
                        }
                      />
                    }
                  />

                  <SettingRow
                    title="从 BeeClaw 移除项目"
                    help="仅清理 BeeClaw 应用内记录，不会删除本地仓库代码与已有 worktree。"
                    right={
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => setRemoveProjConfirm(true)}
                      >
                        移除项目
                      </Button>
                    }
                  />
                </SettingGroup>

                <SettingGroup title="本项目启用的角色">
                  {roles.length === 0 ? (
                    <div className="p-6 text-center text-[0.82rem] text-text-muted">
                      全局角色库为空，请先前往「角色库」导入或新建角色。
                    </div>
                  ) : (
                    roles.map((role) => {
                      const checked = activeProject.enabledRoleIds.includes(role.id);
                      return (
                        <label
                          key={role.id}
                          className="px-[1.1rem] py-[0.85rem] flex flex-col gap-1.5 cursor-pointer hover:bg-bg-hover/45 transition-colors"
                        >
                          <div className="flex items-center justify-between gap-3">
                            <div className="flex items-center gap-2.5 min-w-0 flex-1">
                              <input
                                type="checkbox"
                                checked={checked}
                                className="shrink-0 cursor-pointer"
                                onChange={(e) => {
                                  const next = e.target.checked
                                    ? [...activeProject.enabledRoleIds, role.id]
                                    : activeProject.enabledRoleIds.filter((id) => id !== role.id);
                                  void updateProject({
                                    projectId: activeProject.id,
                                    enabledRoleIds: next,
                                  });
                                }}
                              />
                              <RoleBadge
                                roleName={role.name}
                                assignee={role.nicknames[0] ?? ''}
                                tone={checked ? 'primary' : 'neutral'}
                              />
                            </div>
                            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[0.35rem] bg-bg-inset text-[0.72rem] text-text-secondary whitespace-nowrap shrink-0">
                              <span>{role.engineLabel}</span>
                              <span>·</span>
                              <span>{role.accessMode === 'read-only' ? '只读' : '可写'}</span>
                              <span>·</span>
                              <span>
                                {role.deliverableFormat === 'html' ? '交付: HTML' : '交付: Markdown'}
                              </span>
                            </span>
                          </div>
                          <div className="pl-6 text-[0.78rem] text-text-secondary leading-relaxed">
                            {role.description || '（未填写职责描述）'}
                          </div>
                        </label>
                      );
                    })
                  )}
                </SettingGroup>

                <SettingGroup title="Router 项目说明 (D28)">
                  <SettingRow column>
                    <DebouncedTextarea
                      key={`router-note-${activeProject.id}`}
                      rows={4}
                      value={activeProject.routerNote}
                      onCommit={(val) =>
                        commitSilentProject({
                          projectId: activeProject.id,
                          routerNote: val,
                        })
                      }
                      placeholder="填写仓库技术栈、流转偏好或默认规则…"
                    />
                  </SettingRow>
                </SettingGroup>
              </div>
            ) : null}

            {/* 6. 记忆与工作区 */}
            {settingsTab === 'project-assets' && activeProject
              ? (() => {
                  const sortedWorktrees = [...worktrees].sort((a, b) =>
                    worktreeSort === 'size'
                      ? b.sizeBytes - a.sizeBytes || b.updatedAt.localeCompare(a.updatedAt)
                      : b.updatedAt.localeCompare(a.updatedAt) || b.sizeBytes - a.sizeBytes,
                  );
                  const deletableIds = new Set(
                    worktrees.filter((w) => w.canDelete).map((w) => w.requirementId),
                  );
                  const effectiveSelectedIds = selectedWorktreeIds.filter((id) =>
                    deletableIds.has(id),
                  );
                  const selectedWorktrees = sortedWorktrees.filter((w) =>
                    effectiveSelectedIds.includes(w.requirementId),
                  );
                  const totalBytes = worktrees.reduce((sum, w) => sum + w.sizeBytes, 0);
                  const selectedBytes = selectedWorktrees.reduce((sum, w) => sum + w.sizeBytes, 0);

                  return (
                    <div className="flex flex-col gap-6">
                      <SettingsPageHeader
                        title={`记忆与工作区 · ${activeProject.name}`}
                        description="管理项目长期决策记忆与已创建的隔离 Worktree 目录。"
                      />

                      <SettingGroup title="项目决策记忆">
                        <div className="px-[1.1rem] py-[0.85rem] flex items-center gap-2.5">
                          <Select
                            value={newMemType}
                            onValueChange={(v) => setNewMemType(v as MemoryType)}
                            className="whitespace-nowrap shrink-0 min-w-[7.5rem]"
                            options={[
                              { value: 'must_do', label: '定了的事' },
                              { value: 'must_not', label: '不做的事' },
                            ]}
                          />
                          <Input
                            value={newMemContent}
                            onChange={(e) => setNewMemContent(e.target.value)}
                            placeholder="输入项目长期约束，Router 与 Worker 均会遵守…"
                            className="flex-1 min-w-0"
                          />
                          <Button
                            size="sm"
                            variant="primary"
                            onClick={() => {
                              if (newMemContent.trim()) {
                                void upsertMemory({
                                  projectId: activeProject.id,
                                  memoryType: newMemType,
                                  content: newMemContent.trim(),
                                });
                                setNewMemContent('');
                              }
                            }}
                          >
                            添加
                          </Button>
                        </div>

                        {memories.length === 0 ? (
                          <div className="p-6 text-center text-[0.82rem] text-text-muted">
                            暂无项目长期决策记忆，可通过上方输入框添加或在主对话中使用记忆建议卡片沉淀。
                          </div>
                        ) : (
                          memories.map((mem) => (
                            <SettingRow
                              key={mem.id}
                              title={
                                <span className="flex items-center gap-2 flex-wrap">
                                  <span
                                    className={`inline-flex items-center px-1.5 py-0.5 rounded-[0.3rem] text-[0.72rem] font-semibold whitespace-nowrap shrink-0 ${
                                      mem.memoryType === 'must_do'
                                        ? 'bg-tint-success text-status-success'
                                        : 'bg-tint-danger text-status-danger'
                                    }`}
                                  >
                                    {mem.memoryType === 'must_do' ? '定了的事' : '不做的事'}
                                  </span>
                                  <span className="break-words">{mem.content}</span>
                                </span>
                              }
                              help={`来源：${mem.source}`}
                              right={
                                <>
                                  <Switch
                                    checked={mem.enabled}
                                    onCheckedChange={(checked) =>
                                      void toggleMemory(activeProject.id, mem.id, checked)
                                    }
                                  />
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => void deleteMemory(activeProject.id, mem.id)}
                                  >
                                    删除
                                  </Button>
                                </>
                              }
                            />
                          ))
                        )}
                      </SettingGroup>

                      <SettingGroup
                        title={`Worktree 隔离目录管理（共 ${worktrees.length} 个 · 累计 ${formatWorktreeSize(totalBytes)}）`}
                        headerRight={
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <SegmentedControl<'size' | 'recent'>
                              value={worktreeSort}
                              onValueChange={setWorktreeSort}
                              ariaLabel="Worktree 排序方式"
                              options={[
                                { value: 'size', label: '按占用' },
                                { value: 'recent', label: '按最近' },
                              ]}
                            />
                            {selectedWorktrees.length > 0 ? (
                              <Button
                                size="sm"
                                variant="danger"
                                data-testid="worktree-batch-remove-btn"
                                onClick={() => setBatchRemoveConfirmOpen(true)}
                              >
                                清理所选 ({selectedWorktrees.length} ·{' '}
                                {formatWorktreeSize(selectedBytes)})
                              </Button>
                            ) : null}
                          </div>
                        }
                      >
                        {sortedWorktrees.length === 0 ? (
                          <div className="p-6 text-center text-[0.82rem] text-text-muted">
                            当前项目暂无任何 worktree 记录。
                          </div>
                        ) : (
                          sortedWorktrees.map((wt) => {
                            const checked = effectiveSelectedIds.includes(wt.requirementId);
                            return (
                              <div
                                key={wt.requirementId}
                                data-testid={`worktree-row-${wt.requirementId}`}
                                className="px-[1.1rem] py-[0.9rem] flex items-center justify-between gap-4"
                              >
                                <div className="flex items-center gap-2.5 min-w-0 flex-1">
                                  <input
                                    type="checkbox"
                                    aria-label={`选择清理 #${wt.requirementId}`}
                                    disabled={!wt.canDelete}
                                    checked={checked}
                                    className="shrink-0 cursor-pointer"
                                    onChange={(e) => {
                                      if (e.target.checked) {
                                        setSelectedWorktreeIds((prev) =>
                                          prev.includes(wt.requirementId)
                                            ? prev
                                            : [...prev, wt.requirementId],
                                        );
                                      } else {
                                        setSelectedWorktreeIds((prev) =>
                                          prev.filter((id) => id !== wt.requirementId),
                                        );
                                      }
                                    }}
                                  />
                                  <div className="min-w-0 flex-1">
                                    <div className="text-[0.86rem] font-medium text-text-primary flex items-center gap-2 flex-wrap">
                                      <span>
                                        #{wt.requirementId} {wt.title} ({wt.status})
                                      </span>
                                      <span className="mono text-[0.72rem] font-normal text-text-muted whitespace-nowrap">
                                        占用 {formatWorktreeSize(wt.sizeBytes)}
                                      </span>
                                    </div>
                                    <div className="mono text-[0.75rem] text-text-muted truncate mt-0.5">
                                      {wt.branchName} · {wt.worktreePath}
                                    </div>
                                  </div>
                                </div>
                                <Button
                                  size="sm"
                                  variant="danger"
                                  data-testid={`worktree-remove-btn-${wt.requirementId}`}
                                  disabled={!wt.canDelete}
                                  onClick={() =>
                                    void removeWorktree(activeProject.id, wt.requirementId)
                                  }
                                >
                                  删除 worktree
                                </Button>
                              </div>
                            );
                          })
                        )}
                      </SettingGroup>

                      <ConfirmDialog
                        open={batchRemoveConfirmOpen}
                        onOpenChange={setBatchRemoveConfirmOpen}
                        title={`确认批量清理 ${selectedWorktrees.length} 个 worktree？`}
                        description={`预计释放 ${formatWorktreeSize(selectedBytes)}。以下目录与工作区将被逐项移除：`}
                        confirmLabel={`逐项确认删除 (${selectedWorktrees.length})`}
                        confirmVariant="danger"
                        loading={batchRemoving}
                        onConfirm={() => {
                          void (async () => {
                            setBatchRemoving(true);
                            try {
                              for (const wt of selectedWorktrees) {
                                await removeWorktree(activeProject.id, wt.requirementId);
                              }
                              setSelectedWorktreeIds([]);
                              setBatchRemoveConfirmOpen(false);
                            } finally {
                              setBatchRemoving(false);
                            }
                          })();
                        }}
                      >
                        <ul className="m-0 pl-4 text-[0.78rem] flex flex-col gap-1 max-h-[14rem] overflow-y-auto">
                          {selectedWorktrees.map((wt) => (
                            <li key={wt.requirementId} className="mono">
                              #{wt.requirementId} · {wt.branchName} ·{' '}
                              {formatWorktreeSize(wt.sizeBytes)}
                            </li>
                          ))}
                        </ul>
                      </ConfirmDialog>
                    </div>
                  );
                })()
              : null}
          </ErrorBoundary>
        </div>
      </div>

      {/* Role Delete Confirm */}
      <ConfirmDialog
        open={Boolean(deleteRoleConfirm)}
        onOpenChange={(open) => !open && setDeleteRoleConfirm(null)}
        title="确认删除角色？"
        description="以下项目当前已启用该角色，删除后将从这些项目中移除勾选："
        confirmLabel="确认删除"
        onConfirm={() => {
          if (deleteRoleConfirm) {
            void deleteRole(deleteRoleConfirm.roleId, true);
            setDeleteRoleConfirm(null);
          }
        }}
      >
        <ul className="m-0 pl-5 text-[0.82rem]">
          {deleteRoleConfirm?.affectedProjects.map((p) => (
            <li key={p.id}>{p.name}</li>
          ))}
        </ul>
      </ConfirmDialog>

      {/* Project Remove Confirm */}
      <ConfirmDialog
        open={removeProjConfirm}
        onOpenChange={setRemoveProjConfirm}
        title="从 BeeClaw 移除项目？"
        description="仅清理 BeeClaw 应用内记录，不会删除本地仓库代码与已有 worktree。"
        confirmLabel="确认移除"
        onConfirm={() => {
          if (activeProject) {
            void removeProject(activeProject.id);
            setRemoveProjConfirm(false);
          }
        }}
      />

      {/* Preset Role Picker Dialog */}
      {(() => {
        const existingRoleIds = new Set(roles.map((r) => r.id));
        const unimportedPresetIds = BUILTIN_PRESET_ROLES.filter(
          (p) => !existingRoleIds.has(p.id),
        ).map((p) => p.id);
        const validSelectedIds = selectedPresetIds.filter((id) => !existingRoleIds.has(id));

        async function handleConfirmImportPresets() {
          if (validSelectedIds.length === 0) return;
          setImportingPresets(true);
          try {
            const ok = await importPresetRoles(validSelectedIds);
            if (ok) {
              setPresetModalOpen(false);
            }
          } finally {
            setImportingPresets(false);
          }
        }

        return (
          <Dialog
            open={presetModalOpen}
            onOpenChange={setPresetModalOpen}
            title="选择要导入的内置角色"
            description="勾选需要的内置角色加入全局角色库；已存在的角色不会被覆盖，导入后仍可自由调整提示词与模型。"
            maxWidthClass="max-w-[44rem]"
            footer={
              <>
                <Button variant="ghost" onClick={() => setPresetModalOpen(false)}>
                  取消
                </Button>
                <Button
                  variant="primary"
                  data-testid="confirm-import-preset-roles-btn"
                  loading={importingPresets}
                  disabled={validSelectedIds.length === 0}
                  onClick={() => void handleConfirmImportPresets()}
                >
                  确认导入 ({validSelectedIds.length})
                </Button>
              </>
            }
          >
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2 text-[0.78rem] text-text-secondary">
                <span>
                  共 {BUILTIN_PRESET_ROLES.length} 个内置模板 · 可导入 {unimportedPresetIds.length}{' '}
                  个 · 已选 {validSelectedIds.length} 个
                </span>
                {unimportedPresetIds.length > 0 ? (
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setSelectedPresetIds(unimportedPresetIds)}
                    >
                      全选未导入
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setSelectedPresetIds([])}>
                      清空选择
                    </Button>
                  </div>
                ) : null}
              </div>

              <div className="flex flex-col gap-2.5">
                {BUILTIN_PRESET_ROLES.map((preset) => {
                  const alreadyImported = existingRoleIds.has(preset.id);
                  const checked = !alreadyImported && validSelectedIds.includes(preset.id);
                  const expanded = expandedPresetGuideId === preset.id;
                  const highlights = extractPresetHighlights(preset.guideMarkdown);

                  return (
                    <div
                      key={preset.id}
                      data-testid={`preset-role-option-${preset.id}`}
                      className={`rounded-[0.65rem] border p-3 flex flex-col gap-2 transition-colors ${
                        checked
                          ? 'bg-brand-primary-tint/50 border-brand-primary'
                          : 'bg-bg-inset border-border-subtle'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <label className="flex items-start gap-2.5 cursor-pointer flex-1 min-w-0">
                          <input
                            type="checkbox"
                            className="mt-1 shrink-0"
                            disabled={alreadyImported}
                            checked={alreadyImported ? true : checked}
                            onChange={(e) => {
                              if (alreadyImported) return;
                              if (e.target.checked) {
                                setSelectedPresetIds((prev) =>
                                  prev.includes(preset.id) ? prev : [...prev, preset.id],
                                );
                              } else {
                                setSelectedPresetIds((prev) =>
                                  prev.filter((id) => id !== preset.id),
                                );
                              }
                            }}
                          />
                          <div className="min-w-0 flex-1 flex flex-col gap-1">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="font-bold text-[0.9rem] text-text-primary">
                                {preset.name}
                              </span>
                              <span className="text-[0.7rem] px-1.5 py-0.5 rounded-[0.28rem] bg-bg-surface border border-border-subtle text-text-secondary">
                                {preset.accessMode === 'read-only' ? '只读' : '可写 worktree'}
                              </span>
                              <span className="text-[0.7rem] px-1.5 py-0.5 rounded-[0.28rem] bg-bg-surface border border-border-subtle text-text-secondary">
                                {preset.flowMode === 'review' ? '阶段验收' : '自动接力'}
                              </span>
                              <span className="text-[0.7rem] px-1.5 py-0.5 rounded-[0.28rem] bg-bg-surface border border-border-subtle text-text-muted">
                                推理: {preset.reasoningEffort}
                              </span>
                              {alreadyImported ? (
                                <span className="text-[0.7rem] px-1.5 py-0.5 rounded-[0.28rem] bg-tint-success text-status-success font-semibold">
                                  已导入
                                </span>
                              ) : null}
                            </div>

                            <div className="text-[0.74rem] text-text-muted">
                              默认花名池：{preset.nicknames.join(' / ')}
                            </div>

                            <div className="text-[0.8rem] text-text-secondary leading-relaxed">
                              {preset.description}
                            </div>

                            {highlights.length > 0 ? (
                              <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                                {highlights.map((item) => (
                                  <span
                                    key={item}
                                    className="text-[0.7rem] px-1.5 py-0.5 rounded-[0.28rem] bg-bg-surface border border-border-subtle text-text-secondary"
                                  >
                                    {item}
                                  </span>
                                ))}
                              </div>
                            ) : null}
                          </div>
                        </label>

                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            setExpandedPresetGuideId(expanded ? null : preset.id)
                          }
                        >
                          {expanded ? '收起指引' : '查看完整指引'}
                        </Button>
                      </div>

                      {expanded ? (
                        <pre className="m-0 rounded-[0.45rem] bg-bg-surface border border-border-subtle p-2.5 text-[0.74rem] text-text-secondary whitespace-pre-wrap leading-relaxed">
                          {preset.guideMarkdown}
                        </pre>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          </Dialog>
        );
      })()}
    </div>
  );
}
