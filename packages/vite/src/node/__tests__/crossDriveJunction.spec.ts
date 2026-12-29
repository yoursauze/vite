import path from 'node:path'
import { expect, test, vi } from 'vitest'
import { isWindows } from '../../shared/utils'
import { createTestServer } from './testUtils'

test.runIf(isWindows)(
  'serves /@fs/ assets on the resolved drive of a junction',
  async () => {
    const root = path.join(
      import.meta.dirname,
      'fixtures',
      'public-dir-write-false',
    )
    // A junction can put the resolved root on a different drive from cwd.
    // Simulate the launch drive so this also runs on single-drive Windows CI.
    using _ = vi
      .spyOn(process, 'cwd')
      .mockReturnValue(/^X:/i.test(root) ? 'Y:\\' : 'X:\\')

    const server = await createTestServer({
      root,
      configFile: false,
      appType: 'custom',
      publicDir: false,
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true },
      server: {
        host: '127.0.0.1',
        port: 0,
        watch: null,
        ws: false,
        fs: { strict: true, allow: [root], deny: ['**/index.html'] },
      },
    })
    await server.listen()
    const baseUrl = server.resolvedUrls!.local[0]
    const get = (url: string) => fetch(new URL(url, baseUrl))
    const fsRoot = `/@fs/${server.config.root}`
    const asset = '/public/favicon.svg'
    const direct = await get(asset)
    const raw = await get(`${fsRoot}${asset}?v=1`)
    expect(direct.status).toBe(200)
    expect(raw.status).toBe(200)
    const expected = await direct.text()
    expect(await raw.text()).toBe(expected)
    // A drive can have different casing in cwd, imports and resolved URLs.
    const lowerDrive = fsRoot.replace(/[A-Z]:/i, (drive) => drive.toLowerCase())
    const repeated = await get(`${lowerDrive}${asset}?v=2`)
    expect(repeated.status).toBe(200)
    expect(await repeated.text()).toBe(expected)
    expect((await get(`${fsRoot}/index.html`)).status).toBe(403)
    const outside = await get(`${fsRoot}/../cjs-ssr-dep/package.json`)
    expect(outside.status).toBe(403)
  },
)
