import { create } from 'zustand';
import type { RequirementCardDto, RoleDto } from '@shared/domain';

export interface ToastItem {
  id: string;
  tone: 'info' | 'success' | 'warning' | 'danger';
  message: string;
}

export interface SwitchConfirmState {
  targetProjectId: string;
  targetProjectName: string;
  affectedRequirements: RequirementCardDto[];
}

export interface CommitModalState {
  projectId: string;
  sessionId: string;
  reqId: number;
  defaultMessage: string;
  hookErrorStderr?: string;
}

export interface PasteEditModalState {
  pasteId: string;
  content: string;
  onSave: (nextContent: string) => void;
}

export interface DocumentViewerModalState {
  projectId: string;
  sessionId: string;
  reqId: number;
  stageId: string;
  source: 'deliverable' | 'handoff';
  title: string;
  format?: 'md' | 'html';
}

export interface DiffViewerModalState {
  projectId: string;
  sessionId: string;
  reqId: number;
  initialFilePath?: string | null;
}

export interface RoleEditorModalState {
  mode: 'create' | 'edit';
  role: RoleDto | null;
}

interface OverlayState {
  capsuleOpen: boolean;
  usagePopoverOpen: boolean;
  projectMenuOpen: boolean;
  switchConfirmModal: SwitchConfirmState | null;
  commitModal: CommitModalState | null;
  backupPreviewModalOpen: boolean;
  imagePreviewUrl: string | null;
  pasteEditModal: PasteEditModalState | null;
  documentViewerModal: DocumentViewerModalState | null;
  diffViewerModal: DiffViewerModalState | null;
  roleEditorModal: RoleEditorModalState | null;
  toastQueue: ToastItem[];
  setCapsuleOpen: (open: boolean) => void;
  setUsagePopoverOpen: (open: boolean) => void;
  setProjectMenuOpen: (open: boolean) => void;
  openSwitchConfirmModal: (modal: SwitchConfirmState) => void;
  closeSwitchConfirmModal: () => void;
  openCommitModal: (modal: CommitModalState) => void;
  setCommitModalError: (stderr: string) => void;
  closeCommitModal: () => void;
  setBackupPreviewModalOpen: (open: boolean) => void;
  openImagePreview: (url: string) => void;
  closeImagePreview: () => void;
  openPasteEditModal: (modal: PasteEditModalState) => void;
  closePasteEditModal: () => void;
  openDocumentViewerModal: (modal: DocumentViewerModalState) => void;
  closeDocumentViewerModal: () => void;
  openDiffViewerModal: (modal: DiffViewerModalState) => void;
  closeDiffViewerModal: () => void;
  openRoleEditorModal: (modal: RoleEditorModalState) => void;
  closeRoleEditorModal: () => void;
  pushToast: (tone: ToastItem['tone'], message: string) => void;
  dismissToast: (id: string) => void;
  closeTopmostOnEsc: () => boolean;
}

export const useOverlayStore = create<OverlayState>((set, get) => ({
  capsuleOpen: false,
  usagePopoverOpen: false,
  projectMenuOpen: false,
  switchConfirmModal: null,
  commitModal: null,
  backupPreviewModalOpen: false,
  imagePreviewUrl: null,
  pasteEditModal: null,
  documentViewerModal: null,
  diffViewerModal: null,
  roleEditorModal: null,
  toastQueue: [],

  setCapsuleOpen: (open) =>
    set({ capsuleOpen: open, usagePopoverOpen: false, projectMenuOpen: false }),
  setUsagePopoverOpen: (open) =>
    set({ usagePopoverOpen: open, capsuleOpen: false, projectMenuOpen: false }),
  setProjectMenuOpen: (open) =>
    set({ projectMenuOpen: open, capsuleOpen: false, usagePopoverOpen: false }),

  openSwitchConfirmModal: (modal) => set({ switchConfirmModal: modal }),
  closeSwitchConfirmModal: () => set({ switchConfirmModal: null }),

  openCommitModal: (modal) => set({ commitModal: modal }),
  setCommitModalError: (stderr) =>
    set((state) =>
      state.commitModal ? { commitModal: { ...state.commitModal, hookErrorStderr: stderr } } : state,
    ),
  closeCommitModal: () => set({ commitModal: null }),

  setBackupPreviewModalOpen: (open) => set({ backupPreviewModalOpen: open }),
  openImagePreview: (url) => set({ imagePreviewUrl: url }),
  closeImagePreview: () => set({ imagePreviewUrl: null }),

  openPasteEditModal: (modal) => set({ pasteEditModal: modal }),
  closePasteEditModal: () => set({ pasteEditModal: null }),

  openDocumentViewerModal: (modal) => set({ documentViewerModal: modal }),
  closeDocumentViewerModal: () => set({ documentViewerModal: null }),

  openDiffViewerModal: (modal) => set({ diffViewerModal: modal }),
  closeDiffViewerModal: () => set({ diffViewerModal: null }),

  openRoleEditorModal: (modal) => set({ roleEditorModal: modal }),
  closeRoleEditorModal: () => set({ roleEditorModal: null }),

  pushToast: (tone, message) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    set((state) => ({
      toastQueue: [...state.toastQueue.slice(-3), { id, tone, message }],
    }));
    setTimeout(() => {
      get().dismissToast(id);
    }, 3600);
  },

  dismissToast: (id) =>
    set((state) => ({
      toastQueue: state.toastQueue.filter((t) => t.id !== id),
    })),

  closeTopmostOnEsc: () => {
    const s = get();
    if (s.diffViewerModal) {
      set({ diffViewerModal: null });
      return true;
    }
    if (s.documentViewerModal) {
      set({ documentViewerModal: null });
      return true;
    }
    if (s.pasteEditModal) {
      set({ pasteEditModal: null });
      return true;
    }
    if (s.imagePreviewUrl) {
      set({ imagePreviewUrl: null });
      return true;
    }
    if (s.commitModal) {
      set({ commitModal: null });
      return true;
    }
    if (s.switchConfirmModal) {
      set({ switchConfirmModal: null });
      return true;
    }
    if (s.backupPreviewModalOpen) {
      set({ backupPreviewModalOpen: false });
      return true;
    }
    if (s.capsuleOpen || s.usagePopoverOpen || s.projectMenuOpen) {
      set({ capsuleOpen: false, usagePopoverOpen: false, projectMenuOpen: false });
      return true;
    }
    return false;
  },
}));
