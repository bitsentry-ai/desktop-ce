import type { JsonObject } from '@bitsentry-ce/core/shared/json'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { spyOnTranslation } from './spyOnTranslation'

export function loadEnglish(namespace: string): Record<string, string> {
  return JSON.parse(readFileSync(resolve(process.cwd(), `../../packages/i18n/src/locales/en-US/${namespace}.json`), 'utf8')) as Record<string, string>
}

export function fill(text: string, options: JsonObject): string {
  return text.replace(/{{(\w+)}}/g, (_match, name: string) => String(options[name] ?? `{{${name}}}`))
}

/** Makes `useTranslation` return the real English strings of these namespaces, with plurals and interpolation. */
export function spyOnEnglishTranslation(...namespaces: string[]): void {
  const english = Object.assign({}, ...namespaces.map(loadEnglish)) as Record<string, string>
  spyOnTranslation((key, options: JsonObject = {}) => {
    const pluralForm = options.count === 1 ? 'one' : 'other'
    const plural = typeof options.count === 'number' ? english[`${key}_${pluralForm}`] : undefined
    return fill(plural ?? english[key] ?? key, options)
  })
}
