import { createI18nInstance } from '@bitsentry-ce/i18n'
import { useState, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { vi } from 'vitest'

function createKeyI18n(): ReturnType<typeof createI18nInstance> {
  const instance = createI18nInstance({ locale: 'en-US', detectLocale: false })
  const t = ((key: string) => key) as typeof instance.t
  vi.spyOn(instance, 't').mockImplementation(t)
  return instance
}

export function TestKeyI18nProvider({ children }: { children: ReactNode }) {
  const [instance] = useState(createKeyI18n)
  return <I18nextProvider i18n={instance}>{children}</I18nextProvider>
}
