import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'

import { createDesktopNodeConnectorRuntimeService } from '@bitsentry-ce/core/features/connectors/node'
import { afterEach, describe, expect, it } from 'vitest'

describe('desktop connector installation boundaries', () => {
  const tempRoots: string[] = []
  const originalResourcesPath = (process as NodeJS.Process & { resourcesPath?: string })
    .resourcesPath

  afterEach(async () => {
    if (originalResourcesPath === undefined) {
      Reflect.deleteProperty(process, 'resourcesPath')
    } else {
      Object.defineProperty(process, 'resourcesPath', {
        configurable: true,
        value: originalResourcesPath,
      })
    }

    await Promise.all(
      tempRoots.map((tempRoot) => rm(tempRoot, { recursive: true, force: true })),
    )
    tempRoots.length = 0
  })

  it('does not load connectors from Electron resources by default', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-connector-resources-'))
    tempRoots.push(tempRoot)

    const resourcesPath = path.join(tempRoot, 'resources')
    const connectorRoot = path.join(resourcesPath, 'connectors', 'bundled-code-connector')
    await mkdir(connectorRoot, { recursive: true })
    await writeFile(
      path.join(connectorRoot, 'connector.js'),
      `
exports.connector = {
  id: 'bundled-code-connector',
  name: 'Bundled Code Connector',
  version: '1.0.0',
  description: 'This should not load from Electron resources in v1.',
  auth: { fields: [] },
  actions: [],
}
`,
    )

    Object.defineProperty(process, 'resourcesPath', {
      configurable: true,
      value: resourcesPath,
    })

    const runtime = createDesktopNodeConnectorRuntimeService()
    expect(runtime.getConnector('bundled-code-connector')).toBeNull()
  })

  it('rejects artifact connector ids that escape the install root', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-connector-install-'))
    tempRoots.push(tempRoot)
    const installRoot = path.join(tempRoot, 'connectors')
    await mkdir(installRoot, { recursive: true })

    const runtime = createDesktopNodeConnectorRuntimeService([installRoot])
    const artifact = Buffer.from(`
exports.connector = {
  id: '../outside',
  name: 'Escaping Code Connector',
  version: '1.0.0',
  description: 'This must not install outside the connector root.',
  auth: { fields: [] },
  actions: [],
}
`)

    await expect(
      runtime.installFromArtifact({
        artifactBase64: artifact.toString('base64'),
        installRoot,
      }),
    ).rejects.toThrow('Invalid connector id')
  })
})
