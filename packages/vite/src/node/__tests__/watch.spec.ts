import { expect, test } from 'vitest'
import { convertToDevWatchOptions, createWatchPathNormalizer } from '../watch'

test('bundled dev uses nested watcher options over Chokidar polling options', () => {
  const watcher = {
    usePolling: false,
    pollInterval: 20,
    compareContentsForPolling: true,
    useDebounce: true,
    debounceDelay: 10,
    debounceTickRate: 5,
  }
  expect(
    convertToDevWatchOptions({
      usePolling: true,
      interval: 1000,
      watcher,
      include: '**/src/**',
      exclude: '**/dist/**',
    }),
  ).toStrictEqual({
    watcher,
    include: '**/src/**',
    exclude: '**/dist/**',
  })
})

test('bundled dev falls back to Chokidar polling options', () => {
  expect(
    convertToDevWatchOptions({ usePolling: true, interval: 50 }).watcher,
  ).toStrictEqual({ usePolling: true, pollInterval: 50 })
})

test('keeps Rolldown events under the logical junction root', () => {
  const normalize = createWatchPathNormalizer('C:/repo', 'P:/source')
  expect(normalize('P:/source/src/main.ts')).toBe('C:/repo/src/main.ts')
  expect(normalize('P:/source-old/main.ts')).toBe('P:/source-old/main.ts')
  expect(normalize('C:/repo/main.ts')).toBe('C:/repo/main.ts')
  expect(normalize('D:/external/index.ts')).toBe('D:/external/index.ts')
  expect(createWatchPathNormalizer('C:/repo', 'P:/')('P:/main.ts')).toBe(
    'C:/repo/main.ts',
  )
})
