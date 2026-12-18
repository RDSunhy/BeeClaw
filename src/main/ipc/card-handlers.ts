import {
  CardResolveConfirmRequestSchema,
  CardResolveGuardrailRequestSchema,
  CardResolveMemoryRequestSchema,
  CardSubmitDecisionRequestSchema,
  IPC_CHANNELS,
} from '@shared/ipc';
import { wrapIpcHandler, type AppServices, type IpcRegistrar } from './register-all';

export function registerCardHandlers(
  registrar: IpcRegistrar,
  services: AppServices,
): void {
  registrar.handle(
    IPC_CHANNELS.CARD_RESOLVE_CONFIRM,
    wrapIpcHandler(CardResolveConfirmRequestSchema, (input) =>
      services.routerLoop.resolveConfirmCard(input),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.CARD_RESOLVE_MEMORY,
    wrapIpcHandler(CardResolveMemoryRequestSchema, (input) =>
      services.routerLoop.resolveMemoryCard(input),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.CARD_SUBMIT_DECISION,
    wrapIpcHandler(CardSubmitDecisionRequestSchema, (input) => {
      services.scheduler.submitDecisionAnswer({
        projectId: input.projectId,
        sessionId: input.sessionId,
        reqId: input.reqId,
        stageId: input.stageId,
        interactionId: input.interactionId,
        answer: input.answer,
        remember: input.remember,
      });
      return { ok: true as const };
    }),
  );

  registrar.handle(
    IPC_CHANNELS.CARD_RESOLVE_GUARDRAIL,
    wrapIpcHandler(CardResolveGuardrailRequestSchema, (input) => {
      services.scheduler.resolveGuardrailInteraction({
        projectId: input.projectId,
        sessionId: input.sessionId,
        reqId: input.reqId,
        stageId: input.stageId,
        executionId: input.executionId,
        interactionId: input.interactionId,
        decision: input.decision,
        reason: input.reason,
        grantScope: input.grantScope,
      });
      return { ok: true as const };
    }),
  );
}
