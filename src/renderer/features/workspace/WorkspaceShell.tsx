import { useEffect, useRef, useState } from 'react';
import { Dialog } from '@renderer/components/ui/Dialog';
import { Textarea } from '@renderer/components/ui/Input';
import { Button } from '@renderer/components/ui/Button';
import { ToastContainer } from '@renderer/components/ui/PanelBanner';
import { ChatPane } from '@renderer/features/chat/ChatPane';
import { CommitModal } from '@renderer/features/drawer/CommitModal';
import { DiffViewerModal } from '@renderer/features/drawer/DiffViewerModal';
import { DocumentViewerModal } from '@renderer/features/drawer/DocumentViewerModal';
import { BackupPreviewModal } from '@renderer/features/settings/BackupPreviewModal';
import { RoleEditorModal } from '@renderer/features/settings/RoleEditorModal';
import { SettingsView } from '@renderer/features/settings/SettingsView';
import { RightTaskWorkbench } from '@renderer/features/workbench/RightTaskWorkbench';
import { useChatStore } from '@renderer/stores/use-chat-store';
import { useDrawerStore } from '@renderer/stores/use-drawer-store';
import { useOverlayStore } from '@renderer/stores/use-overlay-store';
import { useSettingsStore } from '@renderer/stores/use-settings-store';
import { useTaskStore } from '@renderer/stores/use-task-store';
import { useWorkspaceStore } from '@renderer/stores/use-workspace-store';
import { SessionSidebar } from './SessionSidebar';
import { SwitchProjectModal } from './SwitchProjectModal';
import { Topbar } from './Topbar';

export function WorkspaceShell() {
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);

  const view = useSettingsStore((s) => s.view);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const closeSettings = useSettingsStore((s) => s.closeSettings);
  const stepFontScale = useSettingsStore((s) => s.stepFontScale);

  const activeProject = useWorkspaceStore((s) => s.activeProject);
  const createSession = useChatStore((s) => s.createSession);
  const taskPanelCollapsed = useTaskStore((s) => s.taskPanelCollapsed);
  const toggleTaskPanel = useTaskStore((s) => s.toggleTaskPanel);
  const setTaskPanelCollapsed = useTaskStore((s) => s.setTaskPanelCollapsed);
  const openReqId = useDrawerStore((s) => s.openReqId);
  const closeDrawer = useDrawerStore((s) => s.closeDrawer);
  const closeTopmostOnEsc = useOverlayStore((s) => s.closeTopmostOnEsc);
  const imagePreviewUrl = useOverlayStore((s) => s.imagePreviewUrl);
  const closeImagePreview = useOverlayStore((s) => s.closeImagePreview);
  const pasteEditModal = useOverlayStore((s) => s.pasteEditModal);
  const closePasteEditModal = useOverlayStore((s) => s.closePasteEditModal);

  // UI-06 global keyboard shortcuts
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      const mod = e.metaKey || e.ctrlKey;
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        if (useOverlayStore.getState().roleEditorModal) return;
        if (closeTopmostOnEsc()) return;
        if (openReqId !== null) {
          closeDrawer();
          return;
        }
        if (!taskPanelCollapsed) {
          setTaskPanelCollapsed(true);
          return;
        }
        if (view === 'settings') {
          closeSettings();
        }
        return;
      }
      if (!mod) return;

      const key = e.key.toLowerCase();
      if (key === 'n') {
        e.preventDefault();
        if (activeProject) {
          void createSession(activeProject.id);
        }
      } else if (key === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (key === 'b') {
        e.preventDefault();
        toggleTaskPanel();
      } else if (key === 'l') {
        e.preventDefault();
        composerInputRef.current?.focus();
      } else if (key === ',') {
        e.preventDefault();
        openSettings('general');
      } else if (key === '=' || key === '+') {
        e.preventDefault();
        void stepFontScale(1);
      } else if (key === '-') {
        e.preventDefault();
        void stepFontScale(-1);
      } else if (key === '0') {
        e.preventDefault();
        void stepFontScale(0);
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    activeProject,
    closeDrawer,
    closeSettings,
    closeTopmostOnEsc,
    createSession,
    openReqId,
    openSettings,
    setTaskPanelCollapsed,
    stepFontScale,
    taskPanelCollapsed,
    toggleTaskPanel,
    view,
  ]);

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-bg-canvas relative overflow-hidden">
      <div className="flex-1 min-h-0 flex relative overflow-hidden">
        {view === 'settings' ? (
          <SettingsView />
        ) : (
          <>
            <SessionSidebar searchInputRef={searchInputRef} />
            <div className="flex-1 min-w-0 flex flex-col min-h-0 overflow-hidden">
              <Topbar />
              <div className="flex-1 min-h-0 flex relative overflow-hidden">
                <ChatPane composerInputRef={composerInputRef} />
                <RightTaskWorkbench />
              </div>
            </div>
          </>
        )}
      </div>

      <SwitchProjectModal />
      <CommitModal />
      <BackupPreviewModal />

      {/* Image Preview Modal */}
      <Dialog
        open={Boolean(imagePreviewUrl)}
        onOpenChange={(open) => !open && closeImagePreview()}
        title="图片预览"
      >
        {imagePreviewUrl ? (
          <img
            src={imagePreviewUrl}
            alt="附件预览"
            className="max-w-full max-h-[60vh] mx-auto rounded-[0.45rem]"
          />
        ) : null}
      </Dialog>

      {/* Paste Chip Edit Modal */}
      <PasteEditorModal
        modal={pasteEditModal}
        onClose={closePasteEditModal}
      />

      <ToastContainer />
      <DocumentViewerModal />
      <DiffViewerModal />
      <RoleEditorModal />
    </div>
  );
}

function PasteEditorModal({
  modal,
  onClose,
}: {
  modal: { pasteId: string; content: string; onSave: (next: string) => void } | null;
  onClose: () => void;
}) {
  const [draftText, setDraftText] = useState(modal?.content ?? '');

  useEffect(() => {
    setDraftText(modal?.content ?? '');
  }, [modal]);

  if (!modal) return null;

  return (
    <Dialog
      open={Boolean(modal)}
      onOpenChange={(open) => !open && onClose()}
      title="查看 / 编辑粘贴的长文本"
      maxWidthClass="max-w-[42rem]"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              modal.onSave(draftText);
              onClose();
            }}
          >
            保存内容
          </Button>
        </>
      }
    >
      <Textarea
        rows={12}
        value={draftText}
        onChange={(e) => setDraftText(e.target.value)}
        className="mono text-[0.8rem]"
      />
    </Dialog>
  );
}
