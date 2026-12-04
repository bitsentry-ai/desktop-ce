import type { JsonObject } from '@bitsentry-ce/core/shared/json'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { spyOnTranslation } from './spyOnTranslation'

function load(name: string): Record<string, string> {
  return JSON.parse(readFileSync(resolve(process.cwd(), `../../packages/i18n/src/locales/en-US/${name}.json`), 'utf8')) as Record<string, string>
}

const english = { ...load('common'), ...load('incidents') }

function fill(text: string, options: JsonObject): string {
  return text.replace(/{{(\w+)}}/g, (_match, name: string) => String(options[name] ?? `{{${name}}}`))
}

export function spyOnEnglishTranslation(): void {
  spyOnTranslation((key, options: JsonObject = {}) => {
    const pluralForm = options.count === 1 ? 'one' : 'other'
    const plural = typeof options.count === 'number' ? english[`${key}_${pluralForm}`] : undefined
    return fill(plural ?? english[key] ?? key, options)
  })
}
