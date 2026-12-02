import { getSharedI18nInstance } from "@bitsentry-ce/i18n";

let initialized = false;

export function initI18nForTests(): void {
  if (initialized) return;
  initialized = true;
  getSharedI18nInstance({ locale: "en-US", detectLocale: false });
}
