import { create } from 'zustand';
import type {
  DeliveryLevel,
  DraftFile,
  DraftImage,
  DraftPaste,
  MessageDto,
  PipelineNodeSpec,
  PipelineTemplateId,
  SessionDraft,
  SessionDto,
  WorkspaceMode,
} from '@shared/domain';
import type { RouterStreamEvent } from '@shared/ipc';
import { MAX_DRAFT_FILES, MAX_DRAFT_IMAGES } from '@renderer/utils/ux-helpers';
import { useOverlayStore } from './use-overlay-store';
import { useTaskStore } from './use-task-store';

export interface MessagesPaginationMeta {
  hasMore: boolean;
  totalCount: number;
  loadingOlder: boolean;
}

interface ChatState {
  sessions: Array<SessionDto & { snippet?: string; matchedMessageId?: string }>;
  activeSessionId: string | null;
  messagesBySession: Record<string, MessageDto[]>;
  messagesMetaBySession: Record<string, MessagesPaginationMeta>;
  draftsBySession: Record<string, SessionDraft>;
  routerRespondingBySession: Record<string, boolean>;
  lastSendErrorBySession: Record<string, string | null>;
  highlightedMessageId: string | null;
  searchQuery: string;
  mentionOpen: boolean;
  setSessions: (sessions: SessionDto[], activeSessionId: string | null) => void;
  resetTransientState: () => void;
  selectSession: (
    projectId: string,
    sessionId: string,
    options?: { focusMessageId?: string },
  ) => Promise<void>;
  loadSessionData: (projectId: string, sessionId: string) => Promise<void>;
  loadOlderMessages: (projectId: string, sessionId: string) => Promise<void>;
  focusMessage: (projectId: string, sessionId: string, messageId: string) => Promise<void>;
  clearHighlightedMessage: () => void;
  refreshSessions: (projectId: string) => Promise<void>;
  searchSessions: (projectId: string, query: string) => Promise<void>;
  createSession: (projectId: string, title?: string) => Promise<SessionDto | null>;
  renameSession: (projectId: string, sessionId: string, title: string) => Promise<boolean>;
  deleteSession: (
    projectId: string,
    sessionId: string,
    confirmStopActive?: boolean,
  ) => Promise<{ deleted: boolean; requiresConfirm?: boolean; activeRequirements?: unknown[] }>;
  updateLocalDraft: (
    projectId: string,
    sessionId: string,
    patch: Partial<Pick<SessionDraft, 'textContent' | 'images' | 'files' | 'pastes'>>,
  ) => void;
  attachFiles: (
    projectId: string,
    sessionId: string,
    filePaths?: string[],
  ) => Promise<{ imagesAdded: number; filesAdded: number }>;
  cacheClipboardImage: (
    projectId: string,
    sessionId: string,
    file: File,
  ) => Promise<boolean>;
  sendChat: (projectId: string, sessionId: string) => Promise<void>;
  stopRouter: (projectId: string, sessionId: string) => Promise<void>;
  retryChat: (projectId: string, sessionId: string, messageId: string) => Promise<void>;
  resolveConfirmCard: (input: {
    projectId: string;
    sessionId: string;
    msgId: string;
    cardVersion: number;
    action: 'confirm' | 'revise';
    customNote?: string;
    stepToggles?: Record<string, Record<string, boolean>>;
    workspaceModes?: Record<string, WorkspaceMode>;
    deliveryLevels?: Record<string, DeliveryLevel>;
    pipelineOverrides?: Record<
      string,
      {
        templateId: PipelineTemplateId;
        steps: PipelineNodeSpec[];
      }
    >;
  }) => Promise<boolean>;
  resolveMemoryCard: (input: {
    projectId: string;
    sessionId: string;
    msgId: string;
    cardVersion: number;
    action: 'accept' | 'reject';
    editedContent?: string;
  }) => Promise<boolean>;
  handleRouterStream: (ev: RouterStreamEvent) => void;
  upsertMessage: (sessionId: string, message: MessageDto) => void;
  setMentionOpen: (open: boolean) => void;
}

const draftTimers = new Map<string, ReturnType<typeof setTimeout>>();

function emptyDraft(sessionId: string): SessionDraft {
  return {
    sessionId,
    textContent: '',
    images: [],
    files: [],
    pastes: [],
    updatedAt: new Date().toISOString(),
  };
}

export const useChatStore = create<ChatState>((set, get) => ({
  sessions: [],
  activeSessionId: null,
  messagesBySession: {},
  messagesMetaBySession: {},
  draftsBySession: {},
  routerRespondingBySession: {},
  lastSendErrorBySession: {},
  highlightedMessageId: null,
  searchQuery: '',
  mentionOpen: false,

  setSessions: (sessions, activeSessionId) =>
    set({ sessions, activeSessionId }),

  resetTransientState: () =>
    set({
      sessions: [],
      activeSessionId: null,
      messagesBySession: {},
      messagesMetaBySession: {},
      draftsBySession: {},
      routerRespondingBySession: {},
      lastSendErrorBySession: {},
      highlightedMessageId: null,
      searchQuery: '',
      mentionOpen: false,
    }),

  selectSession: async (projectId, sessionId, options) => {
    set({
      activeSessionId: sessionId,
      mentionOpen: false,
      highlightedMessageId: null,
    });
    await Promise.all([
      get().loadSessionData(projectId, sessionId),
      useTaskStore.getState().loadSessionRequirements(projectId, sessionId),
    ]);
    if (options?.focusMessageId) {
      await get().focusMessage(projectId, sessionId, options.focusMessageId);
    }
  },

  loadSessionData: async (projectId, sessionId) => {
    const [pageRes, draftRes] = await Promise.all([
      window.beeclaw.listMessagesPage
        ? window.beeclaw.listMessagesPage({ projectId, sessionId, limit: 50 })
        : window.beeclaw
            .listMessages({ projectId, sessionId })
            .then((r) =>
              r.ok
                ? {
                    ok: true as const,
                    data: {
                      messages: r.data,
                      hasMore: false,
                      totalCount: r.data.length,
                    },
                  }
                : r,
            ),
      window.beeclaw.getDraft({ projectId, sessionId }),
    ]);

    set((state) => ({
      messagesBySession: pageRes.ok
        ? { ...state.messagesBySession, [sessionId]: pageRes.data.messages }
        : state.messagesBySession,
      messagesMetaBySession: pageRes.ok
        ? {
            ...state.messagesMetaBySession,
            [sessionId]: {
              hasMore: pageRes.data.hasMore,
              totalCount: pageRes.data.totalCount,
              loadingOlder: false,
            },
          }
        : state.messagesMetaBySession,
      draftsBySession: draftRes.ok
        ? { ...state.draftsBySession, [sessionId]: draftRes.data }
        : state.draftsBySession,
    }));
  },

  loadOlderMessages: async (projectId, sessionId) => {
    if (!window.beeclaw.listMessagesPage) return;
    const current = get().messagesBySession[sessionId] ?? [];
    const meta = get().messagesMetaBySession[sessionId];
    if (!meta?.hasMore || meta.loadingOlder || current.length === 0) return;

    set((state) => ({
      messagesMetaBySession: {
        ...state.messagesMetaBySession,
        [sessionId]: { ...meta, loadingOlder: true },
      },
    }));

    const res = await window.beeclaw.listMessagesPage({
      projectId,
      sessionId,
      limit: 50,
      beforeMessageId: current[0].id,
    });
    if (!res.ok) {
      set((state) => ({
        messagesMetaBySession: {
          ...state.messagesMetaBySession,
          [sessionId]: { ...meta, loadingOlder: false },
        },
      }));
      return;
    }

    set((state) => {
      const latest = state.messagesBySession[sessionId] ?? [];
      const existingIds = new Set(latest.map((m) => m.id));
      const older = res.data.messages.filter((m) => !existingIds.has(m.id));
      return {
        messagesBySession: {
          ...state.messagesBySession,
          [sessionId]: [...older, ...latest],
        },
        messagesMetaBySession: {
          ...state.messagesMetaBySession,
          [sessionId]: {
            hasMore: res.data.hasMore,
            totalCount: res.data.totalCount,
            loadingOlder: false,
          },
        },
      };
    });
  },

  focusMessage: async (projectId, sessionId, messageId) => {
    if (get().activeSessionId !== sessionId) {
      await get().selectSession(projectId, sessionId);
    }
    let guard = 0;
    while (guard < 20) {
      const list = get().messagesBySession[sessionId] ?? [];
      if (list.some((m) => m.id === messageId)) {
        set({ highlightedMessageId: messageId });
        return;
      }
      const meta = get().messagesMetaBySession[sessionId];
      if (!meta?.hasMore) break;
      await get().loadOlderMessages(projectId, sessionId);
      guard += 1;
    }
  },

  clearHighlightedMessage: () => set({ highlightedMessageId: null }),

  refreshSessions: async (projectId) => {
    const query = get().searchQuery.trim();
    const res = query
      ? await window.beeclaw.searchSessions({ projectId, query })
      : await window.beeclaw.listSessions({ projectId });
    if (res.ok) {
      set({ sessions: res.data });
    }
  },

  searchSessions: async (projectId, query) => {
    set({ searchQuery: query });
    const res = await window.beeclaw.searchSessions({ projectId, query });
    if (res.ok) {
      set({ sessions: res.data });
    }
  },

  createSession: async (projectId, title) => {
    const res = await window.beeclaw.createSession({ projectId, title });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return null;
    }
    await get().refreshSessions(projectId);
    await get().selectSession(projectId, res.data.id);
    return res.data;
  },

  renameSession: async (projectId, sessionId, title) => {
    const res = await window.beeclaw.renameSession({ projectId, sessionId, title });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return false;
    }
    set((state) => ({
      sessions: state.sessions.map((s) => (s.id === sessionId ? { ...s, title } : s)),
    }));
    return true;
  },

  deleteSession: async (projectId, sessionId, confirmStopActive = false) => {
    const res = await window.beeclaw.deleteSession({
      projectId,
      sessionId,
      confirmStopActive,
    });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return { deleted: false };
    }
    if (res.data.deleted) {
      await get().refreshSessions(projectId);
      const remaining = get().sessions;
      const nextId = remaining[0]?.id ?? null;
      set({ activeSessionId: nextId });
      if (nextId) {
        await get().selectSession(projectId, nextId);
      }
    }
    return res.data;
  },

  updateLocalDraft: (projectId, sessionId, patch) => {
    const current = get().draftsBySession[sessionId] ?? emptyDraft(sessionId);
    const next: SessionDraft = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    set((state) => ({
      draftsBySession: { ...state.draftsBySession, [sessionId]: next },
      lastSendErrorBySession: { ...state.lastSendErrorBySession, [sessionId]: null },
    }));

    const existingTimer = draftTimers.get(sessionId);
    if (existingTimer) clearTimeout(existingTimer);
    const timer = setTimeout(() => {
      draftTimers.delete(sessionId);
      void window.beeclaw.saveDraft({
        projectId,
        sessionId,
        textContent: next.textContent,
        images: next.images,
        files: next.files,
        pastes: next.pastes,
      });
    }, 300);
    draftTimers.set(sessionId, timer);
  },

  attachFiles: async (projectId, sessionId, filePaths) => {
    const res = await window.beeclaw.attachFiles({
      projectId,
      sessionId,
      ...(filePaths ? { filePaths } : {}),
    });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return { imagesAdded: 0, filesAdded: 0 };
    }
    const current = get().draftsBySession[sessionId] ?? emptyDraft(sessionId);
    const availableImageSlots = Math.max(0, MAX_DRAFT_IMAGES - current.images.length);
    if (res.data.images.length > availableImageSlots) {
      useOverlayStore.getState().pushToast('warning', `单次最多附加 ${MAX_DRAFT_IMAGES} 张图片`);
    }
    const addedImages = res.data.images.slice(0, availableImageSlots);

    const existingPaths = new Set(current.files.map((f) => f.path));
    const uniqueFiles = res.data.files.filter((f) => !existingPaths.has(f.path));
    const availableFileSlots = Math.max(0, MAX_DRAFT_FILES - current.files.length);
    if (uniqueFiles.length > availableFileSlots) {
      useOverlayStore.getState().pushToast('warning', `单次最多附加 ${MAX_DRAFT_FILES} 个普通文件`);
    }
    const addedFiles = uniqueFiles.slice(0, availableFileSlots);

    const nextImages: DraftImage[] = [...current.images, ...addedImages];
    const nextFiles: DraftFile[] = [...current.files, ...addedFiles];
    get().updateLocalDraft(projectId, sessionId, {
      images: nextImages,
      files: nextFiles,
    });
    return { imagesAdded: addedImages.length, filesAdded: addedFiles.length };
  },

  cacheClipboardImage: async (projectId, sessionId, file) => {
    const current = get().draftsBySession[sessionId] ?? emptyDraft(sessionId);
    if (current.images.length >= MAX_DRAFT_IMAGES) {
      useOverlayStore.getState().pushToast('warning', `单次最多附加 ${MAX_DRAFT_IMAGES} 张图片`);
      return false;
    }
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    const base64Data = btoa(binary);
    const res = await window.beeclaw.cacheImage({
      projectId,
      sessionId,
      name: file.name || 'clipboard.png',
      mimeType: file.type || 'image/png',
      base64Data,
    });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return false;
    }
    const latest = get().draftsBySession[sessionId] ?? emptyDraft(sessionId);
    get().updateLocalDraft(projectId, sessionId, {
      images: [...latest.images, res.data].slice(0, MAX_DRAFT_IMAGES),
    });
    return true;
  },

  sendChat: async (projectId, sessionId) => {
    if (get().routerRespondingBySession[sessionId]) {
      return;
    }
    const draft = get().draftsBySession[sessionId] ?? emptyDraft(sessionId);
    const hasContent =
      draft.textContent.trim().length > 0 ||
      draft.images.length > 0 ||
      draft.files.length > 0 ||
      draft.pastes.length > 0;
    if (!hasContent) return;

    const existingTimer = draftTimers.get(sessionId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      draftTimers.delete(sessionId);
    }

    const requestId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    set((state) => ({
      routerRespondingBySession: { ...state.routerRespondingBySession, [sessionId]: true },
    }));

    const res = await window.beeclaw.sendChat({
      projectId,
      sessionId,
      requestId,
      text: draft.textContent,
      images: draft.images,
      files: draft.files,
      pastes: draft.pastes,
    });

    if (!res.ok) {
      set((state) => ({
        routerRespondingBySession: { ...state.routerRespondingBySession, [sessionId]: false },
        lastSendErrorBySession: {
          ...state.lastSendErrorBySession,
          [sessionId]: res.error.message,
        },
      }));
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return;
    }

    set((state) => ({
      draftsBySession: {
        ...state.draftsBySession,
        [sessionId]: emptyDraft(sessionId),
      },
      lastSendErrorBySession: {
        ...state.lastSendErrorBySession,
        [sessionId]: null,
      },
    }));
    await get().refreshSessions(projectId);
  },

  stopRouter: async (projectId, sessionId) => {
    const res = await window.beeclaw.stopRouter({ projectId, sessionId });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return;
    }
    set((state) => ({
      routerRespondingBySession: { ...state.routerRespondingBySession, [sessionId]: false },
    }));
  },

  retryChat: async (projectId, sessionId, messageId) => {
    const requestId = `retry-${Date.now()}`;
    set((state) => ({
      routerRespondingBySession: { ...state.routerRespondingBySession, [sessionId]: true },
    }));
    const res = await window.beeclaw.retryChat({
      projectId,
      sessionId,
      messageId,
      requestId,
    });
    if (!res.ok) {
      set((state) => ({
        routerRespondingBySession: { ...state.routerRespondingBySession, [sessionId]: false },
      }));
      useOverlayStore.getState().pushToast('danger', res.error.message);
    }
  },

  resolveConfirmCard: async (input) => {
    const res = await window.beeclaw.resolveConfirmCard({
      ...input,
      requestId: `cfm-${Date.now()}`,
    });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return false;
    }
    return true;
  },

  resolveMemoryCard: async (input) => {
    const res = await window.beeclaw.resolveMemoryCard({
      ...input,
      requestId: `mem-${Date.now()}`,
    });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return false;
    }
    if (res.data.memory) {
      useOverlayStore.getState().pushToast('success', '已写入项目决策记忆');
    }
    return true;
  },

  handleRouterStream: (ev) => {
    set((state) => {
      const existingList = state.messagesBySession[ev.sessionId] ?? [];
      const idx = existingList.findIndex((m) => m.id === ev.message.id);
      const nextList =
        idx >= 0
          ? existingList.map((m, i) => (i === idx ? ev.message : m))
          : [...existingList, ev.message];

      const isTerminal =
        (ev.message.kind === 'router' || ev.message.kind === 'error') &&
        (ev.phase === 'completed' || ev.phase === 'error' || ev.phase === 'aborted');

      return {
        messagesBySession: {
          ...state.messagesBySession,
          [ev.sessionId]: nextList,
        },
        routerRespondingBySession: isTerminal
          ? { ...state.routerRespondingBySession, [ev.sessionId]: false }
          : ev.phase === 'started'
            ? { ...state.routerRespondingBySession, [ev.sessionId]: true }
            : state.routerRespondingBySession,
      };
    });
  },

  upsertMessage: (sessionId, message) => {
    set((state) => {
      const existingList = state.messagesBySession[sessionId] ?? [];
      const idx = existingList.findIndex((m) => m.id === message.id);
      const nextList =
        idx >= 0
          ? existingList.map((m, i) => (i === idx ? message : m))
          : [...existingList, message];
      return {
        messagesBySession: {
          ...state.messagesBySession,
          [sessionId]: nextList,
        },
      };
    });
  },

  setMentionOpen: (open) => set({ mentionOpen: open }),
}));

export function addPasteChipToDraft(
  projectId: string,
  sessionId: string,
  content: string,
): void {
  const store = useChatStore.getState();
  const current = store.draftsBySession[sessionId] ?? emptyDraft(sessionId);
  const lineCount = content.split('\n').length;
  const paste: DraftPaste = {
    id: `paste-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    content,
    lineCount,
  };
  store.updateLocalDraft(projectId, sessionId, {
    pastes: [...current.pastes, paste],
  });
}
