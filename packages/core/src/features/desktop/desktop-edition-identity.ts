import { z } from "zod";

export const desktopEditionSchema = z.enum([
  "ce",
  "pro",
]);
export type DesktopEdition = z.infer<typeof desktopEditionSchema>

export interface DesktopEditionIdentity {
  appDataName: string
  oauthProtocolClientId: string
  productName: string
  telemetryProduct: string
}

const DESKTOP_EDITION_IDENTITY: Record<DesktopEdition, DesktopEditionIdentity> = {
  ce: {
    appDataName: 'BitSentry Desktop',
    oauthProtocolClientId: 'bitsentry-desktop-ce',
    productName: 'BitSentry Desktop',
    telemetryProduct: 'bitsentry-desktop-ce',
  },
  pro: {
    appDataName: 'BitSentry Desktop Pro',
    oauthProtocolClientId: 'bitsentry-desktop',
    productName: 'BitSentry Desktop Pro',
    telemetryProduct: 'bitsentry-desktop-pro',
  },
}

export function getDesktopEditionIdentity(
  edition: DesktopEdition,
): DesktopEditionIdentity {
  return DESKTOP_EDITION_IDENTITY[edition]
}
