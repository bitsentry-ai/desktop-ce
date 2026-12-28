import type { JsonObject } from '@bitsentry-ce/core/shared/json'
import { fill, loadEnglish } from './spyOnEnglishTranslation'
import { spyOnTranslation } from './spyOnTranslation'

const english = loadEnglish('incidents')

export function spyOnIncidentTranslation(): void {
  spyOnTranslation((key: string, options?: JsonObject) => {
    if (options === undefined) return key
    return fill(english[key] ?? key, options)
  })
}
