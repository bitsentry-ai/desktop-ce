import path from 'node:path'

export function getEnvValue(
  env: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && value !== undefined && value !== '') {
      return value
    }
  }

  return undefined
}

export function isWindowsCmdShim(command: string): boolean {
  const extension = path.win32.extname(command).toLowerCase()
  return extension === '.cmd' || extension === '.bat'
}

export function getWindowsCmdExecutable(env: NodeJS.ProcessEnv = process.env): string {
  return getEnvValue(env, 'ComSpec') ?? 'cmd.exe'
}

function quoteWindowsCmdToken(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

export function buildWindowsCmdCommandLine(command: string, args: string[]): string {
  const commandLine = [command, ...args].map(quoteWindowsCmdToken).join(' ')
  return `"${commandLine}"`
}
