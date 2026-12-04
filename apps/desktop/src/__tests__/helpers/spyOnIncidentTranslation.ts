import type { JsonObject } from '@bitsentry-ce/core/shared/json'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { spyOnTranslation } from './spyOnTranslation'

const english = JSON.parse(readFileSync(resolve(process.cwd(), '../../packages/i18n/src/locales/en-US/incidents.json'), 'utf8')) as Record<string, string>

function fill(text: string, options: JsonObject): string {
  return text.replace(/{{(\w+)}}/g, (_match, name: string) => String(options[name] ?? `{{${name}}}`))
}

export function spyOnIncidentTranslation(): void {
  spyOnTranslation((key: string, options?: JsonObject) => {
    if (options === undefined) return key
    return fill(english[key] ?? key, options)
  })
}
