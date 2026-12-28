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

function createDesktopProcedure(
  dispatcher: DesktopIpcDispatchLike,
  channel: DesktopRpcChannel,
) {
  const procedure = t.procedure.input(z.unknown());
  const dispatch = async ({ input }: { input: unknown }) =>
    dispatcher.dispatch(channel, input);
  if (isDesktopQueryChannel(channel)) return procedure.query(dispatch);
  return procedure.mutation(dispatch);
}

export function createDesktopTrpcRouter(dispatcher: DesktopIpcDispatchLike) {
  const procedures: Record<string, ReturnType<typeof createDesktopProcedure>> = {};

  for (const channel of DESKTOP_RPC_CHANNELS) {
    procedures[desktopChannelToTrpcPath(channel)] = createDesktopProcedure(dispatcher, channel);
  }

  return t.router(procedures);
}

export type DesktopTrpcRouter = ReturnType<typeof createDesktopTrpcRouter>;
