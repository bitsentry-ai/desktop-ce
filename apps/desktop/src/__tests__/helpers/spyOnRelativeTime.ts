import * as i18n from '@bitsentry-ce/i18n'
import { vi } from 'vitest'

export function spyOnRelativeTime(module: typeof i18n = i18n): void {
  vi.spyOn(module, 'useFormatters').mockReturnValue({
    date: (value, style) => module.formatDate(value, 'en-US', style),
    time: (value, style) => module.formatTime(value, 'en-US', style),
    dateTime: (value, options) => module.formatDateTime(value, 'en-US', options),
    number: (value, options) => module.formatNumber(value, 'en-US', options),
    percent: (value, fractionDigits) => module.formatPercent(value, 'en-US', fractionDigits),
    compact: (value) => module.formatCompact(value, 'en-US'),
    relativeTime: (value) => String(value),
    locale: 'en-US',
  })
}
