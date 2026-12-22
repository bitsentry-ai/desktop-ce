import { initTRPC } from "@trpc/server";
import { z } from "zod";
import {
  DESKTOP_RPC_CHANNELS,
  desktopChannelToTrpcPath,
  isDesktopQueryChannel,
  type DesktopRpcChannel,
} from "./desktop-ipc-contract";

import { DesktopIpcDispatchError, type DesktopIpcResult } from './desktop-ipc-dispatcher'

interface DesktopIpcDispatchLike {
  dispatch(channel: string, payload: unknown): Promise<DesktopIpcResult>;
}

const t = initTRPC.create({
  isServer: true,
  errorFormatter: ({ shape, error }) => ({
    ...shape,
    data: { ...shape.data, ipcCode: error.cause instanceof DesktopIpcDispatchError ? error.cause.code : undefined },
  }),
});

function createDesktopQueryProcedure(
  dispatcher: DesktopIpcDispatchLike,
  channel: DesktopRpcChannel,
) {
  return t.procedure.input(z.unknown()).query(async ({ input }) => {
    return dispatcher.dispatch(channel, input);
  });
}

function createDesktopMutationProcedure(
  dispatcher: DesktopIpcDispatchLike,
  channel: DesktopRpcChannel,
) {
  return t.procedure.input(z.unknown()).mutation(async ({ input }) => {
    return dispatcher.dispatch(channel, input);
  });
}

type DesktopProcedure =
  | ReturnType<typeof createDesktopQueryProcedure>
  | ReturnType<typeof createDesktopMutationProcedure>;

export function createDesktopTrpcRouter(dispatcher: DesktopIpcDispatchLike) {
  const procedures: Record<string, DesktopProcedure> = {};

  for (const channel of DESKTOP_RPC_CHANNELS) {
    const path = desktopChannelToTrpcPath(channel);
    if (isDesktopQueryChannel(channel)) {
      procedures[path] = createDesktopQueryProcedure(dispatcher, channel);
    } else {
      procedures[path] = createDesktopMutationProcedure(dispatcher, channel);
    }
  }

  return t.router(procedures);
}

export type DesktopTrpcRouter = ReturnType<typeof createDesktopTrpcRouter>;
