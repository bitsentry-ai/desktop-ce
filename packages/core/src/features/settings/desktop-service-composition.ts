import type { SettingsRepositoryPort } from "./application/ports/outbound";
import { SettingsUseCasesImpl } from "./application/use-cases";

export type DesktopComposedServices<
  TExtraServices extends object = Record<never, never>,
> = {
  settingsUseCases: SettingsUseCasesImpl;
} & TExtraServices;

export function composeDesktopServices(input: {
  settingsRepository: SettingsRepositoryPort;
}): DesktopComposedServices;

export function composeDesktopServices<TExtraServices extends object>(input: {
  settingsRepository: SettingsRepositoryPort;
  extraServices: TExtraServices;
}): DesktopComposedServices<TExtraServices>;

export function composeDesktopServices<TExtraServices extends object>(input: {
  settingsRepository: SettingsRepositoryPort;
  extraServices?: TExtraServices;
}) {
  const settingsUseCases = new SettingsUseCasesImpl(input.settingsRepository);
  if (input.extraServices === undefined) {
    return { settingsUseCases };
  }

  return { settingsUseCases, ...input.extraServices };
}
