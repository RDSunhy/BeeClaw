import { useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type RefObject } from 'react';
import { ArrowUp, AtSign, FolderOpen, Plus, Settings, ShieldCheck, Square } from 'lucide-react';
import { AttachmentBar } from '@renderer/components/common/AttachmentBar';
import { Button } from '@renderer/components/ui/Button';
import { useChatStore, addPasteChipToDraft } from '@renderer/stores/use-chat-store';
import { useDrawerStore } from '@renderer/stores/use-drawer-store';
import { useOverlayStore } from '@renderer/stores/use-overlay-store';
import { useSettingsStore } from '@renderer/stores/use-settings-store';
import { useTaskStore } from '@renderer/stores/use-task-store';
import { useWorkspaceStore } from '@renderer/stores/use-workspace-store';
import { useImeCompositionGuard } from '@renderer/utils/ime';
import { validateDroppedFiles } from '@renderer/utils/ux-helpers';
import { LiveRunningDock } from './LiveRunningDock';

interface ComposerProps {
  composerInputRef: RefObject<HTMLTextAreaElement | null>;
}

const MENTION_PATTERN = /(?:^|\s)@([^\s@]*)$/;

export function Composer({ composerInputRef }: ComposerProps) {
  const activeProject = useWorkspaceStore((s) => s.activeProject);
  const engineHealth = useWorkspaceStore((s) => s.engineHealth);
  const pickProjectFolder = useWorkspaceStore((s) => s.pickProjectFolder);

  const roles = useSettingsStore((s) => s.roles);
  const settings = useSettingsStore((s) => s.settings);
  const updateSettings = useSettingsStore((s) => s.updateSettings);
  const openSettings = useSettingsStore((s) => s.openSettings);

  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const draftsBySession = useChatStore((s) => s.draftsBySession);
  const routerRespondingBySession = useChatStore((s) => s.routerRespondingBySession);
  const lastSendErrorBySession = useChatStore((s) => s.lastSendErrorBySession);
  const mentionOpen = useChatStore((s) => s.mentionOpen);
  const setMentionOpen = useChatStore((s) => s.setMentionOpen);
  const updateLocalDraft = useChatStore((s) => s.updateLocalDraft);
  const attachFiles = useChatStore((s) => s.attachFiles);
  const cacheClipboardImage = useChatStore((s) => s.cacheClipboardImage);
  const sendChat = useChatStore((s) => s.sendChat);
  const stopRouter = useChatStore((s) => s.stopRouter);
  const openDrawer = useDrawerStore((s) => s.openDrawer);
  const requirementsBySession = useTaskStore((s) => s.requirementsBySession);
  const liveActivityByReqId = useTaskStore((s) => s.liveActivityByReqId);
  const liveActivityByStageId = useTaskStore((s) => s.liveActivityByStageId);
  const pushToast = useOverlayStore((s) => s.pushToast);
  const ime = useImeCompositionGuard<HTMLTextAreaElement>();

  const [isDragging, setIsDragging] = useState(false);
  const [selectedMentionIdx, setSelectedMentionIdx] = useState(0);

  const isRouterReady = Boolean(engineHealth?.routerReady);
  const isGated = !activeProject || !isRouterReady || !activeSessionId;
  const isResponding = Boolean(
    activeSessionId && routerRespondingBySession[activeSessionId],
  );
  const lastSendError = activeSessionId ? lastSendErrorBySession[activeSessionId] : null;

  const draft = activeSessionId ? draftsBySession[activeSessionId] : undefined;
  const textContent = draft?.textContent ?? '';
  const images = draft?.images ?? [];
  const files = draft?.files ?? [];
  const pastes = draft?.pastes ?? [];

  const enabledProjectRoles = activeProject
    ? roles.filter((r) => r.enabled && activeProject.enabledRoleIds.includes(r.id))
    : [];

  const mentionMatch = MENTION_PATTERN.exec(textContent);
  const mentionQuery = mentionMatch ? mentionMatch[1].trim().toLowerCase() : '';
  const filteredMentionRoles =
    mentionQuery.length > 0
      ? enabledProjectRoles.filter((r) => r.name.toLowerCase().includes(mentionQuery))
      : enabledProjectRoles;

  function handleTextChange(val: string) {
    if (!activeProject || !activeSessionId) return;
    updateLocalDraft(activeProject.id, activeSessionId, { textContent: val });
    const match = MENTION_PATTERN.exec(val);
    const shouldOpen = Boolean(match && enabledProjectRoles.length > 0);
    setMentionOpen(shouldOpen);
    if (shouldOpen) {
      setSelectedMentionIdx(0);
    }
  }

  function insertMentionRole(roleName: string) {
    if (!activeProject || !activeSessionId) return;
    const replaced = MENTION_PATTERN.test(textContent)
      ? textContent.replace(/@([^\s@]*)$/, `@${roleName} `)
      : `${textContent}${textContent && !/\s$/.test(textContent) ? ' ' : ''}@${roleName} `;
    updateLocalDraft(activeProject.id, activeSessionId, { textContent: replaced });
    setMentionOpen(false);
    setSelectedMentionIdx(0);
    composerInputRef.current?.focus();
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (ime.isComposingEvent(e)) {
      return;
    }

    if (mentionOpen && filteredMentionRoles.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedMentionIdx((idx) => (idx + 1) % filteredMentionRoles.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedMentionIdx(
          (idx) => (idx - 1 + filteredMentionRoles.length) % filteredMentionRoles.length,
        );
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const picked =
          filteredMentionRoles[Math.min(selectedMentionIdx, filteredMentionRoles.length - 1)];
        if (picked) {
          insertMentionRole(picked.name);
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMentionOpen(false);
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!isGated && !isResponding && activeProject && activeSessionId) {
        void sendChat(activeProject.id, activeSessionId);
      }
    }
  }

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    if (!activeProject || !activeSessionId || isGated) return;
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageItem = items.find((item) => item.type.startsWith('image/'));
    const pastedText = e.clipboardData?.getData('text/plain') ?? '';

    if (imageItem) {
      const file = imageItem.getAsFile();
      if (file) {
        e.preventDefault();
        void cacheClipboardImage(activeProject.id, activeSessionId, file);
        if (pastedText) {
          const lineCount = pastedText.split('\n').length;
          if (lineCount > 10 || pastedText.length > 500) {
            addPasteChipToDraft(activeProject.id, activeSessionId, pastedText);
          } else {
            const nextText = textContent ? `${textContent}${pastedText}` : pastedText;
            updateLocalDraft(activeProject.id, activeSessionId, { textContent: nextText });
          }
        }
        return;
      }
    }

    const lineCount = pastedText.split('\n').length;
    if (pastedText && (lineCount > 10 || pastedText.length > 500)) {
      e.preventDefault();
      addPasteChipToDraft(activeProject.id, activeSessionId, pastedText);
    }
  }

  async function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setIsDragging(false);
    if (!activeProject || !activeSessionId || isGated) return;
    const droppedFiles = Array.from(e.dataTransfer?.files ?? []);
    if (droppedFiles.length === 0) return;

    const { acceptedImages, acceptedFiles, errors } = validateDroppedFiles(
      droppedFiles,
      images.length,
      files.length,
    );

    for (const errMsg of errors) {
      pushToast('warning', errMsg);
    }

    let imagesAdded = 0;
    for (const img of acceptedImages) {
      const ok = await cacheClipboardImage(activeProject.id, activeSessionId, img);
      if (ok) imagesAdded += 1;
    }

    let filesAdded = 0;
    if (acceptedFiles.length > 0) {
      const filePaths = acceptedFiles
        .map((f) => {
          const viaBridge = window.beeclaw.getPathForFile?.(f) ?? '';
          const legacyPath = (f as File & { path?: string }).path ?? '';
          return viaBridge || legacyPath;
        })
        .filter((p) => p.length > 0);

      if (filePaths.length === 0) {
        pushToast('warning', '无法读取拖入文件的本地路径，请使用左下角「附件」按钮选择');
      } else {
        const res = await attachFiles(activeProject.id, activeSessionId, filePaths);
        filesAdded += res.filesAdded;
        imagesAdded += res.imagesAdded;
      }
    }

    if (imagesAdded > 0 || filesAdded > 0) {
      const parts: string[] = [];
      if (filesAdded > 0) parts.push(`${filesAdded} 个文件`);
      if (imagesAdded > 0) parts.push(`${imagesAdded} 张图片`);
      pushToast('success', `已添加 ${parts.join('、')}`);
    }
  }

  const gateReason = !activeProject
    ? '请先选择或登记本地 Git 项目后开始对话'
    : !isRouterReady
      ? engineHealth?.routerStatusMessage || '请先配置 Router 引擎与模型后开始对话'
      : '';

  return (
    <div
      className="w-full max-w-[48rem] mx-auto px-4 pb-4 pt-1 shrink-0 relative"
      onDragOver={(e) => {
        e.preventDefault();
        if (!isGated && !isDragging) setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setIsDragging(false);
        }
      }}
      onDrop={(e) => void handleDrop(e)}
    >
      {isGated && gateReason ? (
        <div
          data-testid="composer-gate-banner"
          className="mb-2 rounded-[0.5rem] bg-tint-warning border border-status-warning px-3 py-2 flex items-center justify-between gap-2 flex-wrap text-[0.82rem] text-status-warning"
        >
          <span>{gateReason}</span>
          <div className="flex items-center gap-1.5">
            {!activeProject ? (
              <Button
                size="sm"
                variant="secondary"
                icon={<FolderOpen className="w-3.5 h-3.5" />}
                onClick={() => void pickProjectFolder()}
              >
                选择项目
              </Button>
            ) : null}
            {!isRouterReady ? (
              <Button
                size="sm"
                variant="primary"
                icon={<Settings className="w-3.5 h-3.5" />}
                onClick={() => openSettings('router')}
              >
                去配置 Router
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {mentionOpen && enabledProjectRoles.length > 0 ? (
        <div
          data-testid="mention-popover"
          className="absolute bottom-full left-6 mb-1 z-30 w-[21rem] rounded-[0.55rem] bg-bg-surface border border-border-strong p-1.5 shadow-[var(--shadow-popover)]"
        >
          <div className="px-2 py-1 text-[0.72rem] text-text-muted font-semibold flex items-center justify-between gap-2">
            <span>建议角色（Router 仍可按职责确认）</span>
            <span className="mono text-[0.68rem]">↑↓ / Enter</span>
          </div>
          {filteredMentionRoles.length === 0 ? (
            <div className="px-2.5 py-2 text-[0.78rem] text-text-muted">
              无匹配角色「@{mentionQuery}」
            </div>
          ) : (
            filteredMentionRoles.map((role, idx) => (
              <button
                key={role.id}
                type="button"
                onClick={() => insertMentionRole(role.name)}
                className={`w-full text-left px-2.5 py-1.5 rounded-[0.35rem] flex items-center justify-between gap-2 text-[0.82rem] cursor-pointer ${
                  idx === selectedMentionIdx
                    ? 'bg-tint-primary text-text-primary'
                    : 'hover:bg-bg-elevated'
                }`}
              >
                <span className="font-semibold text-brand-primary">@{role.name}</span>
                <span className="text-[0.74rem] text-text-muted truncate">
                  {role.description}
                </span>
              </button>
            ))
          )}
        </div>
      ) : null}

      <div
        className={`rounded-[1.375rem] border shadow-composer flex flex-col relative transition-colors ${
          isGated
            ? 'bg-bg-inset border-border-subtle opacity-75'
            : isDragging
              ? 'bg-brand-primary-tint/40 border-brand-primary'
              : 'bg-bg-surface border-border-strong focus-within:border-text-muted'
        }`}
      >
        {activeProject && activeSessionId ? (
          <LiveRunningDock
            requirements={requirementsBySession[activeSessionId] ?? []}
            liveActivityByReqId={liveActivityByReqId}
            liveActivityByStageId={liveActivityByStageId}
            suppressPopover={mentionOpen}
            onOpenStage={(reqId, stageId) =>
              void openDrawer(activeProject.id, activeSessionId, reqId, {
                initialStageId: stageId,
              })
            }
          />
        ) : null}

        <div className="px-3.5 pt-2.5 pb-2.5 flex flex-col gap-2">
        {isResponding ? (
          <div
            data-testid="composer-responding-hint"
            className="text-[0.74rem] text-text-secondary bg-bg-inset border border-border-subtle rounded-[0.38rem] px-2.5 py-1"
          >
            当前回合处理中，下面内容将在本回合结束后作为下一条消息发送
          </div>
        ) : null}

        {lastSendError ? (
          <div
            data-testid="composer-send-error"
            className="text-[0.74rem] text-status-danger bg-tint-danger border border-status-danger rounded-[0.38rem] px-2.5 py-1"
          >
            发送失败，草稿已保留（{lastSendError}）
          </div>
        ) : null}

        {activeProject && activeSessionId ? (
          <AttachmentBar
            images={images}
            files={files}
            pastes={pastes}
            onRemoveImage={(id) =>
              updateLocalDraft(activeProject.id, activeSessionId, {
                images: images.filter((img) => img.id !== id),
              })
            }
            onRemoveFile={(id) =>
              updateLocalDraft(activeProject.id, activeSessionId, {
                files: files.filter((f) => f.id !== id),
              })
            }
            onRemovePaste={(id) =>
              updateLocalDraft(activeProject.id, activeSessionId, {
                pastes: pastes.filter((p) => p.id !== id),
              })
            }
            onUpdatePaste={(id, nextContent) =>
              updateLocalDraft(activeProject.id, activeSessionId, {
                pastes: pastes.map((p) =>
                  p.id === id
                    ? { ...p, content: nextContent, lineCount: nextContent.split('\n').length }
                    : p,
                ),
              })
            }
          />
        ) : null}

        <textarea
          ref={composerInputRef}
          data-testid="composer-textarea"
          disabled={isGated}
          value={textContent}
          onChange={(e) => handleTextChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
          onPaste={handlePaste}
          placeholder={
            isGated
              ? '完成前置配置后即可向 Router 下发需求…'
              : isResponding
                ? 'Router 处理中，可继续编辑下一条草稿（点击停止可中止当前生成）…'
                : '描述需求（Enter 发送，Shift+Enter 换行，@ 过滤建议角色，支持拖入文件/截图）…'
          }
          className="w-full resize-none border-none outline-none bg-transparent min-h-[2.8rem] max-h-[10rem] text-[0.88rem] text-text-primary placeholder:text-text-muted leading-relaxed"
        />

        <div className="flex items-center justify-between gap-2 flex-wrap pt-0.5">
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={isGated}
              title="附加本地文件或图片"
              onClick={() => {
                if (activeProject && activeSessionId) {
                  void attachFiles(activeProject.id, activeSessionId);
                }
              }}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full text-[0.78rem] text-text-secondary hover:text-text-primary hover:bg-bg-hover whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
            >
              <Plus className="w-3.5 h-3.5 shrink-0" />
              <span>附件</span>
            </button>
            <button
              type="button"
              disabled={isGated || enabledProjectRoles.length === 0}
              onClick={() => {
                setSelectedMentionIdx(0);
                setMentionOpen(!mentionOpen);
              }}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full text-[0.78rem] text-text-secondary hover:text-text-primary hover:bg-bg-hover whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
            >
              <AtSign className="w-3.5 h-3.5 shrink-0" />
              <span>角色</span>
            </button>
            <button
              type="button"
              data-testid="composer-confirm-mode-toggle"
              title={
                settings.dispatchConfirmMode === 'always'
                  ? '当前：总是先确认（点击切换为直接执行）'
                  : settings.dispatchConfirmMode === 'auto'
                    ? '当前：直接执行（点击切换为总是先确认）'
                    : '当前：智能按需确认（点击切换为总是先确认）'
              }
              onClick={() => {
                const nextMode =
                  settings.dispatchConfirmMode === 'always' ? 'auto' : 'always';
                void updateSettings({ dispatchConfirmMode: nextMode });
              }}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[0.74rem] font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                settings.dispatchConfirmMode === 'always'
                  ? 'bg-brand-primary-tint text-brand-primary'
                  : settings.dispatchConfirmMode === 'smart'
                    ? 'bg-tint-info text-status-info'
                    : 'text-text-muted hover:text-text-primary hover:bg-bg-hover'
              }`}
            >
              <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
              <span>
                {settings.dispatchConfirmMode === 'always'
                  ? '确认流程：开'
                  : settings.dispatchConfirmMode === 'smart'
                    ? '确认流程：智能'
                    : '确认流程：关'}
              </span>
            </button>
          </div>

          {isResponding ? (
            <button
              type="button"
              data-testid="btn-stop-router"
              title="停止当前生成"
              aria-label="停止"
              onClick={() => {
                if (activeProject && activeSessionId) {
                  void stopRouter(activeProject.id, activeSessionId);
                }
              }}
              className="w-8 h-8 rounded-full bg-status-danger text-white hover:opacity-90 grid place-items-center cursor-pointer shrink-0 transition-transform active:scale-95"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
            </button>
          ) : (
            <button
              type="button"
              data-testid="btn-send-chat"
              title="发送需求 (Enter)"
              aria-label="发送"
              disabled={
                isGated ||
                (!textContent.trim() &&
                  images.length === 0 &&
                  files.length === 0 &&
                  pastes.length === 0)
              }
              onClick={() => {
                if (activeProject && activeSessionId) {
                  void sendChat(activeProject.id, activeSessionId);
                }
              }}
              className="w-8 h-8 rounded-full bg-brand-primary text-brand-primary-fg hover:bg-brand-primary-hover grid place-items-center cursor-pointer shrink-0 disabled:opacity-35 disabled:cursor-not-allowed transition-all hover:scale-[1.03]"
            >
              <ArrowUp className="w-4 h-4" />
            </button>
          )}
        </div>
        </div>
      </div>
    </div>
  );
}
