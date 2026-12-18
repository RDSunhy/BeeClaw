import { Notification } from 'electron';
import type { RequirementCardDto, RequirementStatus } from '@shared/domain';
import type { NavigateToRequirementEvent } from '@shared/ipc';
import type { IpcEventBus } from '@main/ipc/event-bus';
import type { AppLogger } from '@main/logging/app-logger';

const NOTIFIABLE_STATUSES = new Set<RequirementStatus>(['blocked', 'failed', 'decision', 'review']);

export interface NotificationCheckParams {
  prevStatus: RequirementStatus | null;
  prevInteractionId: string | null;
  nextStatus: RequirementStatus;
  nextInteractionId: string | null;
  notifyAll: boolean;
  isWindowFocused: boolean;
  isWindowVisible: boolean;
  isCurrentDrawerOpen?: boolean;
}

export function shouldNotifyRequirementTransition(params: NotificationCheckParams): boolean {
  if (!params.notifyAll) return false;
  if (!NOTIFIABLE_STATUSES.has(params.nextStatus)) return false;

  const transitioned =
    params.prevStatus !== params.nextStatus ||
    (params.nextStatus === 'decision' && params.prevInteractionId !== params.nextInteractionId);
  if (!transitioned) return false;

  // D23: Notify only when the window is hidden/minimized to tray or unfocused,
  // and avoid duplicate alerts while the window is visible with the same task drawer open.
  if (params.isWindowVisible && params.isCurrentDrawerOpen) {
    return false;
  }
  return !params.isWindowVisible || !params.isWindowFocused;
}

export function buildNotificationCopy(req: RequirementCardDto): { title: string; body: string } {
  const targetLabel = `#${req.id} ${req.title}`;
  if (req.status === 'decision') {
    if (req.pendingInteractionType === 'guardrail') {
      return {
        title: `BeeClaw 需要安全审批 (${req.roleName})`,
        body: `${targetLabel} 命中高风险操作规则，等待你放行或拒绝。`,
      };
    }
    return {
      title: `BeeClaw 需要你做决定 (${req.roleName})`,
      body: `${targetLabel} 有待定方案或澄清问题等待确认。`,
    };
  }
  if (req.status === 'review') {
    const kindLabel = req.reviewKind === 'stage' ? '阶段待验收' : '最终待验收';
    return {
      title: `BeeClaw ${kindLabel}`,
      body: `${targetLabel}（${req.roleName}）已完成当前轮工作，请验收。`,
    };
  }
  if (req.status === 'blocked') {
    return {
      title: `BeeClaw 任务受阻 (${req.roleName})`,
      body: `${targetLabel} 已受阻：${req.statusSubInfo || '请查看详情并处理'}`,
    };
  }
  return {
    title: `BeeClaw 任务失败 (${req.roleName})`,
    body: `${targetLabel} 执行失败：${req.statusSubInfo || '请查看错误详情'}`,
  };
}

export interface NotificationLike {
  on(event: 'click', listener: () => void): unknown;
  show(): void;
}

export interface NotificationServiceOptions {
  eventBus: IpcEventBus;
  logger?: AppLogger;
  onShowWindow: () => void;
  createNotification?: (opts: { title: string; body: string }) => NotificationLike | null;
}

function defaultCreateNotification(opts: { title: string; body: string }): NotificationLike | null {
  try {
    if (!Notification.isSupported()) {
      return null;
    }
    return new Notification({ title: opts.title, body: opts.body });
  } catch {
    return null;
  }
}

export class NotificationService {
  private readonly lastSeen = new Map<
    number,
    { status: RequirementStatus; interactionId: string | null }
  >();
  private readonly createNotification: (opts: {
    title: string;
    body: string;
  }) => NotificationLike | null;

  constructor(private readonly options: NotificationServiceOptions) {
    this.createNotification = options.createNotification ?? defaultCreateNotification;
  }

  handleNotificationClick(target: NavigateToRequirementEvent): void {
    this.options.onShowWindow();
    this.options.eventBus.emitNavigateToRequirement(target);
    this.options.logger?.logApp('notification.clicked', 'Navigated to requirement from notification', {
      projectId: target.projectId,
      sessionId: target.sessionId,
      requirementId: target.requirementId,
    });
  }

  notifyIfNeeded(
    req: RequirementCardDto,
    context: {
      notifyAll: boolean;
      isWindowFocused: boolean;
      isWindowVisible: boolean;
      isCurrentDrawerOpen?: boolean;
    },
  ): boolean {
    const prev = this.lastSeen.get(req.id);
    this.lastSeen.set(req.id, {
      status: req.status,
      interactionId: req.pendingInteractionId,
    });

    const shouldNotify = shouldNotifyRequirementTransition({
      prevStatus: prev?.status ?? null,
      prevInteractionId: prev?.interactionId ?? null,
      nextStatus: req.status,
      nextInteractionId: req.pendingInteractionId,
      notifyAll: context.notifyAll,
      isWindowFocused: context.isWindowFocused,
      isWindowVisible: context.isWindowVisible,
      isCurrentDrawerOpen: context.isCurrentDrawerOpen,
    });

    if (!shouldNotify) {
      return false;
    }

    const copy = buildNotificationCopy(req);
    const notif = this.createNotification(copy);
    if (!notif) {
      return false;
    }

    notif.on('click', () => {
      this.handleNotificationClick({
        projectId: req.projectId,
        sessionId: req.sessionId,
        requirementId: req.id,
      });
    });
    notif.show();
    this.options.logger?.logApp('notification.shown', copy.title, {
      requirementId: req.id,
      status: req.status,
      reviewKind: req.reviewKind,
    });
    return true;
  }
}
