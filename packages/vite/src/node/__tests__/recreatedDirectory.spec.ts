import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, onTestFinished, test, vi } from 'vitest'
import { isWindows } from '../../shared/utils'
import { createTestServer } from './testUtils'

function setup() {
  const root = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), 'vite-recreated-'),
  )
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, 'build')
  const nested = path.join(dir, 'nested')
  const base = path.join(nested, 'base.js')
  function createTree() {
    fs.mkdirSync(nested, { recursive: true })
    fs.writeFileSync(base, 'export default 0')
  }

  // A looping handle can still deliver events. Track every native watch,
  // including short-lived replacements that open before the next assertion.
  const handles: { file: string; handle: fs.FSWatcher }[] = []
  const nativeWatch = fs.watch
  const watch = vi.spyOn(fs, 'watch').mockImplementation((...args) => {
    const handle = nativeWatch(...args)
    const file = path.resolve(args[0].toString())
    if (file === root || file.startsWith(root + path.sep)) {
      vi.spyOn(handle, 'close')
      handles.push({ file, handle })
    }
    return handle
  })
  onTestFinished(() => {
    watch.mockRestore()
    for (const { handle } of handles) vi.mocked(handle.close).mockRestore()
  })
  function nextHandle(file: string, previous?: fs.FSWatcher) {
    return vi.waitFor(
      () => {
        const handle = handles.findLast((h) => h.file === file)?.handle
        if (!handle) throw new Error(`No native watch for ${file}`)
        expect(handle).not.toBe(previous)
        expect(handle.close).not.toHaveBeenCalled()
        return handle
      },
      { timeout: 3000 },
    )
  }
  function expectAllClosed() {
    for (const { file, handle } of handles) {
      expect(handle.close, file).toHaveBeenCalledOnce()
    }
  }
  return {
    root,
    dir,
    nested,
    base,
    createTree,
    nextHandle,
    handles,
    expectAllClosed,
  }
}

async function startServer(root: string) {
  const server = await createTestServer({
    root,
    configFile: false,
    envDir: false,
    publicDir: false,
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, ws: false, watch: { usePolling: false } },
  })
  const { watcher } = server
  const events: string[][] = []
  watcher.on('all', (event, file) => events.push([event, file]))
  return { server, watcher, events }
}

test.runIf(isWindows)(
  'replaces native watches when a directory is immediately recreated (#24172)',
  async () => {
    const { root, dir, nested, createTree, nextHandle, expectAllClosed } =
      setup()
    createTree()
    const { server, watcher, events } = await startServer(root)
    let current = await nextHandle(dir)
    let child = await nextHandle(nested)
    for (let i = 0; i < 2; i++) {
      const { close } = current
      fs.rmSync(dir, { recursive: true })
      createTree()
      current = await nextHandle(dir, current)
      child = await nextHandle(nested, child)
      expect(close).toHaveBeenCalledOnce()

      const file = path.join(nested, `late-${i}.js`)
      fs.writeFileSync(file, 'export default 1')
      await vi.waitFor(() => expect(events).toContainEqual(['add', file]))
      fs.appendFileSync(file, '\n// edited')
      await vi.waitFor(() => expect(events).toContainEqual(['change', file]))
    }

    events.length = 0
    fs.rmSync(dir, { recursive: true })
    await vi.waitFor(() => expect(events).toContainEqual(['unlinkDir', dir]))
    expect(watcher.getWatched()[dir]).toBeUndefined()

    await server.close()
    const afterClose = vi.fn()
    watcher.on('all', afterClose).on('raw', afterClose)
    createTree()
    await delay(150) // includes Chokidar's delayed atomic unlinks
    expect(afterClose).not.toHaveBeenCalled()
    expect(watcher.getWatched()).toStrictEqual({})
    expectAllClosed()
  },
)

test.runIf(isWindows)('closeDuringThrottledUnlinkDir (#24172)', async () => {
  const { root, dir, nextHandle, expectAllClosed } = setup()
  fs.mkdirSync(dir)
  const { watcher } = await startServer(root)
  const parent = await nextHandle(root)
  await nextHandle(dir)
  const closed = new Promise<void>((resolve, reject) => {
    watcher.on('unlinkDir', (file) => {
      if (file === dir) watcher.close().then(resolve, reject)
    })
  })

  fs.rmSync(dir, { recursive: true })
  // Deliver both notifications in the same turn, before readdir can finish.
  parent.emit('change', 'rename', 'build')
  parent.emit('change', 'rename', 'build')
  await closed
  expect(watcher.getWatched()).toStrictEqual({})
  expectAllClosed()
})

async function setupShared(nestedFirst = false) {
  const tree = setup()
  const { root, dir, nested, base, createTree, nextHandle } = tree
  createTree()
  const first = await startServer(nestedFirst ? nested : root)
  const child = await nextHandle(nested)
  const entry = await nextHandle(base)
  const second = await startServer(nestedFirst ? root : nested)
  await vi.waitFor(() =>
    expect(second.watcher.getWatched()[nested]).toContain('base.js'),
  )
  await nextHandle(root)
  await nextHandle(dir)
  expect(await nextHandle(nested)).toBe(child)
  expect(await nextHandle(base)).toBe(entry)

  const outer = nestedFirst ? second : first
  const inner = nestedFirst ? first : second
  async function checkReplacement() {
    const newChild = await nextHandle(nested, child)
    const newEntry = await nextHandle(base, entry)
    expect(child.close).toHaveBeenCalledOnce()
    expect(entry.close).toHaveBeenCalledOnce()
    return { newChild, newEntry }
  }
  function closeOnUnlinkDir(target: string, both = false) {
    return new Promise<void>((resolve, reject) => {
      outer.watcher.on('unlinkDir', (file) => {
        if (file !== target) return
        const closing = [outer.watcher.close()]
        if (both) closing.push(inner.watcher.close())
        Promise.all(closing).then(() => resolve(), reject)
      })
    })
  }
  return { ...tree, outer, inner, checkReplacement, closeOnUnlinkDir }
}

async function checkEdits(events: string[][], late: string, base: string) {
  // Let any change notification from creation clear Chokidar's 50 ms throttle.
  await delay(60)
  events.length = 0
  fs.appendFileSync(late, '\n// edited')
  fs.appendFileSync(base, '\n// edited')
  await vi.waitFor(() => {
    expect(events).toContainEqual(['change', late])
    expect(events).toContainEqual(['change', base])
  })
}

test.runIf(isWindows)('sharedNestedWatchAfterRecreate (#24172)', async () => {
  const {
    dir,
    nested,
    base,
    createTree,
    expectAllClosed,
    outer,
    inner,
    checkReplacement,
  } = await setupShared()

  fs.rmSync(dir, { recursive: true })
  createTree()
  const { newChild, newEntry } = await checkReplacement()

  const late = path.join(nested, 'late.js')
  fs.writeFileSync(late, 'export default 1')
  await vi.waitFor(() => {
    expect(outer.events).toContainEqual(['add', late])
    expect(inner.events).toContainEqual(['add', late])
  })

  await outer.server.close()
  expect(newChild.close).not.toHaveBeenCalled()
  expect(newEntry.close).not.toHaveBeenCalled()
  await checkEdits(inner.events, late, base)
  await inner.server.close()
  expectAllClosed()
})

for (const nestedFirst of [false, true]) {
  test.runIf(isWindows)(
    `closeDuringSharedNestedRecreate (#24172, ${nestedFirst ? 'nested' : 'root'} first)`,
    async () => {
      const {
        dir,
        nested,
        base,
        createTree,
        expectAllClosed,
        outer,
        inner,
        checkReplacement,
        closeOnUnlinkDir,
      } = await setupShared(nestedFirst)
      // Exercise closing midway through recursive removal and at its end.
      const closed = closeOnUnlinkDir(nestedFirst ? dir : nested)
      fs.rmSync(dir, { recursive: true })
      createTree()
      await closed
      expect(outer.watcher.getWatched()).toStrictEqual({})
      await checkReplacement()

      const late = path.join(nested, 'late.js')
      fs.writeFileSync(late, 'export default 1')
      await vi.waitFor(() => expect(inner.events).toContainEqual(['add', late]))
      await checkEdits(inner.events, late, base)
      await inner.server.close()
      expect(inner.watcher.getWatched()).toStrictEqual({})
      expectAllClosed()
    },
  )
}

test.runIf(isWindows)(
  'does not reopen shared watches after both close (#24172)',
  async () => {
    const {
      dir,
      nested,
      createTree,
      handles,
      expectAllClosed,
      closeOnUnlinkDir,
    } = await setupShared()
    const initialCount = handles.length
    const closed = closeOnUnlinkDir(nested, true)
    fs.rmSync(dir, { recursive: true })
    createTree()
    await closed
    await delay(150)
    expect(handles).toHaveLength(initialCount)
    expectAllClosed()
  },
)

for (const earlyRead of [false, true]) {
  for (const nestedFirst of [false, true]) {
    test.runIf(isWindows)(
      `recovers a shared directory restored after its parent (${earlyRead ? 'early read' : 'missing child'}, #24172, ${nestedFirst ? 'nested' : 'root'} first)`,
      async () => {
        const {
          dir,
          nested,
          base,
          createTree,
          expectAllClosed,
          outer,
          inner,
          checkReplacement,
          closeOnUnlinkDir,
        } = await setupShared(nestedFirst)
        try {
          const closed = closeOnUnlinkDir(dir)
          if (earlyRead) {
            fs.rmSync(nested, { recursive: true })
            await vi.waitFor(() =>
              expect(outer.events).toContainEqual(['unlinkDir', nested]),
            )
          }
          fs.rmSync(dir, { recursive: true })
          fs.mkdirSync(dir)
          await closed
          await delay(250)
          createTree()
          await checkReplacement()
          const late = path.join(nested, 'late.js')
          fs.writeFileSync(late, 'export default 1')
          await vi.waitFor(() =>
            expect(inner.events).toContainEqual(['add', late]),
          )
          await checkEdits(inner.events, late, base)
        } finally {
          await outer.server.close()
          await inner.server.close()
        }
        expectAllClosed()
      },
    )
  }
}

for (const nestedFirst of [false, true]) {
  test.runIf(isWindows)(
    `retries a failed temporary watch and cancels it on close (#24172, ${nestedFirst ? 'nested' : 'root'} first)`,
    async () => {
      const {
        dir,
        createTree,
        handles,
        nextHandle,
        outer,
        inner,
        expectAllClosed,
        closeOnUnlinkDir,
      } = await setupShared(nestedFirst)
      try {
        const original = await nextHandle(dir)
        const closed = closeOnUnlinkDir(dir)
        fs.rmSync(dir, { recursive: true })
        fs.mkdirSync(dir)
        await closed
        const temporary = await nextHandle(dir, original)
        // The parent path already exists again when the old watch fails.
        temporary.emit(
          'error',
          Object.assign(new Error('gone'), { code: 'EPERM' }),
        )
        await nextHandle(dir, temporary)
        expect(temporary.close).toHaveBeenCalledOnce()
      } finally {
        await outer.server.close()
        await inner.server.close()
      }
      expectAllClosed()
      const count = handles.length
      createTree()
      await delay(150)
      expect(handles).toHaveLength(count)
    },
  )
}
