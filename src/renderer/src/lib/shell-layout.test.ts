import { test } from 'vitest'
import assert from 'node:assert/strict'
import { resolveShellLayout } from './shell-layout.ts'

test('wide desktop keeps the sidebar open and docks the pane when there is room', () => {
  assert.deepEqual(resolveShellLayout({ width: 1440, userFolded: false, paneOpen: false }), {
    mobile: false,
    folded: false,
    autoFolded: false,
    paneDocked: false,
    paneOverlay: false,
  })
  const withPane = resolveShellLayout({ width: 1440, userFolded: false, paneOpen: true })
  assert.equal(withPane.folded, false)
  assert.equal(withPane.paneDocked, true)
  assert.equal(withPane.paneOverlay, false)
})

test('pane opening auto-folds the sidebar when the page would drop below 560', () => {
  const layout = resolveShellLayout({ width: 1024, userFolded: false, paneOpen: true })
  assert.equal(layout.autoFolded, true)
  assert.equal(layout.folded, true)
  assert.equal(layout.paneDocked, true)
  assert.equal(layout.paneOverlay, false)
})

test('a user-folded sidebar stays folded when the pane closes', () => {
  assert.equal(resolveShellLayout({ width: 1440, userFolded: true, paneOpen: false }).folded, true)
  assert.equal(resolveShellLayout({ width: 1440, userFolded: true, paneOpen: true }).folded, true)
})

test('narrow desktop auto-folds and widening restores the user choice', () => {
  assert.equal(resolveShellLayout({ width: 800, userFolded: false, paneOpen: false }).folded, true)
  assert.equal(resolveShellLayout({ width: 800, userFolded: false, paneOpen: false }).autoFolded, true)
  assert.equal(resolveShellLayout({ width: 815, userFolded: false, paneOpen: false }).folded, true)
  assert.equal(resolveShellLayout({ width: 816, userFolded: false, paneOpen: false }).folded, false)
  assert.equal(resolveShellLayout({ width: 1440, userFolded: false, paneOpen: false }).folded, false)
  assert.equal(resolveShellLayout({ width: 800, userFolded: true, paneOpen: false }).folded, true)
})

test('when docking would still leave the page under 560 the pane overlays instead', () => {
  const layout = resolveShellLayout({ width: 900, userFolded: false, paneOpen: true })
  assert.equal(layout.paneDocked, false)
  assert.equal(layout.paneOverlay, true)
  assert.equal(layout.folded, false)
})

test('below 768 the sidebar is replaced by the mobile menu', () => {
  const layout = resolveShellLayout({ width: 390, userFolded: false, paneOpen: false })
  assert.equal(layout.mobile, true)
  assert.equal(layout.folded, false)
  assert.equal(layout.paneDocked, false)
  assert.equal(layout.paneOverlay, false)
  assert.equal(resolveShellLayout({ width: 390, userFolded: false, paneOpen: true }).paneOverlay, true)
  assert.equal(resolveShellLayout({ width: 768, userFolded: false, paneOpen: false }).mobile, false)
})
