import {
  ChatRetryRequestSchema,
  ChatSendRequestSchema,
  ChatStopRequestSchema,
  IPC_CHANNELS,
} from '@shared/ipc';
import { wrapIpcHandler, type AppServices, type IpcRegistrar } from './register-all';

export function registerChatHandlers(
  registrar: IpcRegistrar,
  services: AppServices,
): void {
  registrar.handle(
    IPC_CHANNELS.CHAT_SEND,
    wrapIpcHandler(ChatSendRequestSchema, (input) =>
      services.routerLoop.sendMessage(input),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.CHAT_STOP_ROUTER,
    wrapIpcHandler(ChatStopRequestSchema, async (input) => {
      const stopped = await services.routerLoop.stopRouter(input.projectId, input.sessionId);
      return { stopped };
    }),
  );

  registrar.handle(
    IPC_CHANNELS.CHAT_RETRY,
    wrapIpcHandler(ChatRetryRequestSchema, (input) =>
      services.routerLoop.retryChatMessage(input),
    ),
  );
}
