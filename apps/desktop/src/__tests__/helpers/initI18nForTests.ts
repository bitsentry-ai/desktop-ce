import { getSharedI18nInstance } from "@bitsentry-ce/i18n";

export function initI18nForTests(): void {
  getSharedI18nInstance({ locale: "en-US", detectLocale: false });
}
