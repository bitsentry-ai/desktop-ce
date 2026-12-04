import type { JsonObject } from '@bitsentry-ce/core/shared/json'
import * as i18n from '@bitsentry-ce/i18n'
import { vi } from 'vitest'

type TranslationResult = ReturnType<typeof i18n.useTranslation>
type TestTranslate = (key: string, options?: JsonObject) => string

export function spyOnTranslation(
  translate: TestTranslate,
  module: typeof i18n = i18n,
): void {
  const t = ((key: string, options?: JsonObject) => translate(key, options)) as TranslationResult['t']
  const instance = module.getSharedI18nInstance({ locale: 'en-US', detectLocale: false })
  const response: [TranslationResult['t'], TranslationResult['i18n'], boolean] = [t, instance, true]
  vi.spyOn(module, 'useTranslation').mockReturnValue(
    Object.assign(response, { t, i18n: instance, ready: true }),
  )
}
