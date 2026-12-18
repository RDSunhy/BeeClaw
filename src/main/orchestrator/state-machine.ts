import { ERROR_CODES } from '@shared/constants';
import type { PendingInteractionType, RequirementStatus } from '@shared/domain';
import { BeeclawError } from '@shared/result';

export function occupiesConcurrencySlot(
  status: RequirementStatus,
  pendingInteractionType: PendingInteractionType | null,
): boolean {
  return (
    status === 'running' ||
    (status === 'decision' && pendingInteractionType === 'guardrail')
  );
}

export interface TransitionContext {
  fromInteractionType?: PendingInteractionType | null;
  toInteractionType?: PendingInteractionType | null;
}

const ALLOWED_TRANSITIONS: Record<RequirementStatus, readonly RequirementStatus[]> = {
  queued: ['running', 'paused', 'stopped'],
  running: [
    'decision',
    'review',
    'queued',
    'blocked',
    'failed',
    'interrupted',
    'paused',
    'stopped',
  ],
  decision: ['queued', 'running', 'blocked', 'paused', 'interrupted', 'stopped'],
  review: ['queued', 'completed', 'blocked', 'stopped'],
  blocked: ['queued', 'stopped'],
  failed: ['queued', 'stopped'],
  interrupted: ['queued', 'stopped'],
  paused: ['queued', 'stopped'],
  completed: [],
  stopped: [],
};

export function isTransitionAllowed(
  from: RequirementStatus,
  to: RequirementStatus,
  context: TransitionContext = {},
): boolean {
  if (!ALLOWED_TRANSITIONS[from].includes(to)) {
    return false;
  }

  if (from === 'decision') {
    const interaction = context.fromInteractionType;
    if (interaction === 'decision') {
      return to === 'queued' || to === 'stopped';
    }
    if (interaction === 'guardrail') {
      return (
        to === 'running' ||
        to === 'queued' ||
        to === 'blocked' ||
        to === 'paused' ||
        to === 'interrupted' ||
        to === 'stopped'
      );
    }
  }

  return true;
}

export function assertTransitionAllowed(
  from: RequirementStatus,
  to: RequirementStatus,
  context: TransitionContext = {},
): void {
  if (!isTransitionAllowed(from, to, context)) {
    throw new BeeclawError(
      ERROR_CODES.ERR_INVALID_STATE_TRANSITION,
      `Illegal requirement state transition: ${from} -> ${to}`,
      {
        from,
        to,
        fromInteractionType: context.fromInteractionType ?? null,
        toInteractionType: context.toInteractionType ?? null,
      },
    );
  }
}
