import { randomUUID } from 'crypto'
import { chmod, mkdir, open, rm, type rename } from 'fs/promises'
import path from 'path'

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export async function writePrivateJsonFile(
  filePath: string,
  data: unknown,
  renameFile: typeof rename,
): Promise<void> {
  const directory = path.dirname(filePath)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') await chmod(directory, 0o700)
  const temporaryPath = `${filePath}.tmp-${randomUUID()}`
  try {
    const file = await open(temporaryPath, 'wx', 0o600)
    try {
      await file.writeFile(JSON.stringify(data, null, 2), 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
    if (process.platform !== 'win32') await chmod(temporaryPath, 0o600)
    await renameFile(temporaryPath, filePath)
    if (process.platform !== 'win32') await syncDirectory(directory)
  } finally {
    await rm(temporaryPath, { force: true })
  }
}
