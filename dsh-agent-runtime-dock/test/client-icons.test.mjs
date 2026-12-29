import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const CLIENT_PATH = new URL('../client.js', import.meta.url)

const DRIVER_STATE = {
  drivers: [
    { id: 'native', displayName: 'dsh', features: [], installed: true },
    { id: 'claude', displayName: 'Claude Code', features: [], installed: false },
    { id: 'opencode', displayName: 'OpenCode', features: [], installed: true },
  ],
  defaultDriver: 'native',
  sessionDrivers: {},
  session: null,
}

function clone(value) { return JSON.parse(JSON.stringify(value)) }

function baseState(overrides = {}) { return { ...clone(DRIVER_STATE), ...overrides } }

function sessionState(overrides = {}) {
  return {
    id: 's-1',
    selectedDriver: 'native',
    bindingDriver: 'native',
    effectiveDriver: 'native',
    blank: true,
    locked: false,
    ...overrides,
  }
}

function jsonResponse(payload, ok = true, status = 200) {
  return { ok, status, async json() { return clone(payload) } }
}

function createMiniHookRuntime() {
  const slots = []
  let index = 0
  let pendingEffects = []
  const depsEqual = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, i) => Object.is(value, b[i]))
  const React = {
    createElement(type, props, ...children) {
      const flat = []
      const visit = (child) => {
        if (Array.isArray(child)) { for (const item of child) visit(item); return }
        if (child === null || child === undefined || child === true || child === false) return
        flat.push(child)
      }
      visit(children)
      return { type, props: props ?? {}, children: flat }
    },
    useRef(initial) {
      const i = index++
      if (!(i in slots)) slots[i] = { current: initial }
      return slots[i]
    },
    useState(initial) {
      const i = index++
      if (!(i in slots)) slots[i] = { value: typeof initial === 'function' ? initial() : initial }
      const slot = slots[i]
      return [slot.value, (next) => { slot.value = typeof next === 'function' ? next(slot.value) : next }]
    },
    useCallback(fn, deps) {
      const i = index++
      const slot = slots[i]
      if (slot && depsEqual(slot.deps, deps)) return slot.fn
      slots[i] = { fn, deps }
      return fn
    },
    useEffect(fn, deps) {
      const i = index++
      const slot = slots[i]
      if (slot && depsEqual(slot.deps, deps)) return
      slots[i] = { deps }
      pendingEffects.push({ i, fn })
    },
  }
  function render(component, props) {
    index = 0
    pendingEffects = []
    const expand = (node) => {
      if (node === null || node === undefined || typeof node !== 'object') return node
      if (Array.isArray(node)) return node.map(expand)
      if (typeof node.type === 'function') return expand(node.type(node.props ?? {}))
      return { ...node, children: (node.children ?? []).map(expand) }
    }
    const tree = expand(component(props))
    const effects = pendingEffects
    pendingEffects = []
    for (const effect of effects) {
      const slot = slots[effect.i]
      if (typeof slot.cleanup === 'function') { try { slot.cleanup() } catch { /* ignore */ } }
      const cleanup = effect.fn()
      if (typeof cleanup === 'function') slot.cleanup = cleanup
      else delete slot.cleanup
    }
    return tree
  }
  return { React, render }
}

function walkNodes(tree, predicate, found = []) {
  if (tree === null || tree === undefined || typeof tree !== 'object') return found
  if (Array.isArray(tree)) { for (const item of tree) walkNodes(item, predicate, found); return found }
  if (predicate(tree)) found.push(tree)
  for (const child of tree.children ?? []) walkNodes(child, predicate, found)
  return found
}

function textOfNode(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOfNode).join('')
  if (node && typeof node === 'object') return (node.children ?? []).map(textOfNode).join('')
  return ''
}

function driverIcons(node) {
  return walkNodes(node, (item) => item.type === 'svg' && item.props['data-driver-icon'] !== undefined)
}

function optionByText(tree, label) {
  return walkNodes(tree, (node) => node.props.role === 'option' && textOfNode(node).includes(label))[0]
}

function chipTrigger(tree) {
  return walkNodes(tree, (node) => node.type === 'button' && node.props['aria-haspopup'] === 'listbox')[0]
}

function mountClient({ React, fetchImpl, windowExtra = {}, sandboxExtra = {}, ctxExtra = {} }) {
  const registrations = []
  const window = {
    innerWidth: 1024,
    innerHeight: 768,
    __ModuleLoader__: { load(registration) { registrations.push(registration) } },
    ...windowExtra,
  }
  const document = { baseURI: 'http://localhost/', addEventListener() {}, removeEventListener() {} }
  const sandbox = { window, URL, fetch: fetchImpl, document, setInterval: () => 1, clearInterval() {}, ...sandboxExtra }
  vm.runInNewContext(fs.readFileSync(CLIENT_PATH, 'utf8'), sandbox, { filename: 'client.js' })
  assert.equal(registrations.length, 1)
  const plugin = registrations[0].factory((name) => {
    if (name === 'react') return React
    throw new Error('unexpected shared module ' + name)
  })
  const slots = { items: [], inject(_name, callback) { return callback() }, register(definition, component) { this.items.push({ definition, component }); return () => {} } }
  plugin.apply({ slots, ...ctxExtra })
  return { slots }
}

function createReloadSandbox({ withLocation = true, withSetTimeout = true } = {}) {
  const timers = []
  const state = { reloads: 0 }
  const windowExtra = withLocation ? { location: { reload() { state.reloads += 1 } } } : {}
  const sandboxExtra = withSetTimeout ? { setTimeout(fn, delay) { timers.push({ fn, delay }); return timers.length } } : {}
  return { timers, state, windowExtra, sandboxExtra }
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

test('client icons: settings driver cards, session list and default picker keep labels and render inline brand SVGs', async () => {
  const runtime = createMiniHookRuntime()
  const state = baseState({ sessionDrivers: { 'session-1': 'claude' } })
  const { slots } = mountClient({
    React: runtime.React,
    fetchImpl: async () => jsonResponse(state),
  })
  const settings = slots.items.find((item) => item.definition.name === 'settings.section').component
  runtime.render(settings, {})
  await settle()
  let tree = runtime.render(settings, {})
  const trigger = walkNodes(tree, (node) => node.type === 'button' && node.props.id === 'agent-runtime-dock-default-driver')[0]
  assert.ok(trigger, 'default driver trigger must render')
  const triggerIcon = driverIcons(trigger)[0]
  assert.ok(triggerIcon, 'default driver trigger must render a driver icon')
  assert.equal(triggerIcon.props['data-driver-icon'], 'dsh')
  assert.equal(triggerIcon.props.fill, '#4D6BFE')
  assert.equal(triggerIcon.props.viewBox, '0 0 24 24')
  assert.equal(triggerIcon.props['aria-hidden'], true)
  assert.equal(walkNodes(trigger, (node) => node.type === 'path')[0].props.d.startsWith('M23.748 4.651'), true)
  assert.ok(textOfNode(trigger).includes('dsh'), 'trigger label must remain visible')
  assert.ok(textOfNode(trigger).includes('▾'), 'trigger chevron must remain')
  const icons = driverIcons(tree)
  assert.equal(icons.length, 5, 'trigger, three driver cards and session list should show icons')
  for (const icon of icons) {
    assert.equal(icon.props['aria-hidden'], true, 'every driver icon must be decorative')
    assert.equal(icon.props.viewBox, '0 0 24 24')
  }
  const keys = icons.map((icon) => icon.props['data-driver-icon'])
  assert.equal(keys.filter((key) => key === 'dsh').length, 2, 'dsh icon appears in trigger and native card')
  assert.equal(keys.filter((key) => key === 'claude').length, 2, 'claude icon appears in card and session list')
  assert.equal(keys.filter((key) => key === 'opencode').length, 1)
  const iconFor = (key) => icons.find((icon) => icon.props['data-driver-icon'] === key)
  assert.equal(iconFor('dsh').props.fill, '#4D6BFE')
  assert.equal(iconFor('claude').props.fill, '#D97757')
  assert.equal(iconFor('opencode').props.fill, 'currentColor')
  assert.equal(walkNodes(iconFor('claude'), (node) => node.type === 'path')[0].props.d.startsWith('m4.7144 15.9555'), true)
  assert.equal(walkNodes(iconFor('opencode'), (node) => node.type === 'path')[0].props.d, 'M22 24H2V0h20zM17 4.8H7v14.4h10z')
  const smallIcons = icons.filter((icon) => icon.props.width === 12)
  assert.equal(smallIcons.length, 1, 'session driver list renders a smaller driver icon')
  assert.equal(smallIcons[0].props['data-driver-icon'], 'claude')
  assert.equal(walkNodes(tree, (node) => node.type === 'code' && textOfNode(node) === 'session-1').length, 1, 'session id must stay visible')
  const text = textOfNode(tree)
  for (const label of ['dsh', 'claude', 'opencode']) assert.ok(text.includes(label), 'missing label ' + label)
  const installedDots = walkNodes(tree, (node) => node.props && node.props['data-driver-installed'] !== undefined)
  assert.equal(installedDots.length, 3, 'each registered driver card shows an installed status dot')
  assert.deepEqual(installedDots.map((dot) => dot.props['data-driver-installed']), ['true', 'false', 'true'])
  assert.deepEqual(installedDots.map((dot) => dot.props.style.background), ['#22c55e', '#6b7280', '#22c55e'])
  assert.deepEqual(installedDots.map((dot) => dot.props.title), ['已安装', '未安装', '已安装'])

  trigger.props.onClick()
  tree = runtime.render(settings, {})
  const options = walkNodes(tree, (node) => node.props.role === 'option')
  assert.equal(options.length, 3)
  const expected = [{ id: 'dsh', fill: '#4D6BFE' }, { id: 'claude', fill: '#D97757' }, { id: 'opencode', fill: 'currentColor' }]
  for (let i = 0; i < expected.length; i += 1) {
    const option = options[i]
    const optionIcons = driverIcons(option)
    assert.equal(optionIcons.length, 1, 'each default-driver option has one icon')
    assert.equal(optionIcons[0].props['data-driver-icon'], expected[i].id)
    assert.equal(optionIcons[0].props.fill, expected[i].fill)
    assert.equal(optionIcons[0].props['aria-hidden'], true)
    assert.ok(textOfNode(option).includes(expected[i].id), 'menu option label must stay visible')
  }
})

test('client icons: SessionDriverChip trigger, menu and locked state keep lock, label, chevron and icons', async () => {
  const runtime = createMiniHookRuntime()
  const state = baseState({ session: sessionState() })
  const { slots } = mountClient({ React: runtime.React, fetchImpl: async () => jsonResponse(state) })
  const chip = slots.items.find((item) => item.definition.name === 'conversation.session.header.actions').component
  runtime.render(chip, { sessionId: 's-1' })
  await settle()
  let tree = runtime.render(chip, { sessionId: 's-1' })
  let trigger = chipTrigger(tree)
  assert.ok(trigger, 'chip trigger must render')
  let icons = driverIcons(trigger)
  assert.equal(icons.length, 1)
  assert.equal(icons[0].props['data-driver-icon'], 'dsh')
  assert.equal(icons[0].props.fill, '#4D6BFE')
  assert.equal(icons[0].props['aria-hidden'], true)
  assert.ok(textOfNode(trigger).includes('dsh'))
  assert.ok(textOfNode(trigger).includes('▾'))
  trigger.props.onClick()
  tree = runtime.render(chip, { sessionId: 's-1' })
  const options = walkNodes(tree, (node) => node.props.role === 'option')
  assert.equal(options.length, 3)
  assert.deepEqual(options.map((option) => driverIcons(option)[0].props['data-driver-icon']), ['dsh', 'claude', 'opencode'])
  assert.deepEqual(options.map((option) => driverIcons(option)[0].props.fill), ['#4D6BFE', '#D97757', 'currentColor'])
  assert.equal(options[0].props['aria-selected'], true)
  for (const option of options) assert.equal(driverIcons(option).length, 1)
  assert.ok(textOfNode(options[1]).includes('claude'))

  const lockedRuntime = createMiniHookRuntime()
  const lockedState = baseState({ session: sessionState({ selectedDriver: null, bindingDriver: 'claude', effectiveDriver: 'claude', blank: false, locked: true }) })
  const lockedMount = mountClient({ React: lockedRuntime.React, fetchImpl: async () => jsonResponse(lockedState) })
  const lockedChip = lockedMount.slots.items.find((item) => item.definition.name === 'conversation.input.left').component
  lockedRuntime.render(lockedChip, { sessionId: 's-1' })
  await settle()
  const lockedTree = lockedRuntime.render(lockedChip, { sessionId: 's-1' })
  const lockedTrigger = chipTrigger(lockedTree)
  const lockedIcons = driverIcons(lockedTrigger)
  assert.equal(lockedIcons.length, 1)
  assert.equal(lockedIcons[0].props['data-driver-icon'], 'claude')
  assert.equal(lockedIcons[0].props.fill, '#D97757')
  const lockSvgs = walkNodes(lockedTrigger, (node) => node.type === 'svg' && node.props['data-driver-icon'] === undefined)
  assert.equal(lockSvgs.length, 1, 'locked chip must keep the lock icon')
  assert.equal(walkNodes(lockSvgs[0], (node) => node.type === 'rect').length, 1)
  assert.ok(textOfNode(lockedTrigger).includes('claude'))
  assert.ok(textOfNode(lockedTrigger).includes('▾'))
  assert.equal(lockedTrigger.props['aria-label'], 'Agent Loop 已锁定：claude')
})

test('client icons: no icon CDN or runtime network fetch is referenced by the client source', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8')
  assert.equal(source.includes('cdn.jsdelivr.net'), false)
  assert.equal(source.includes('simple-icons@'), false)
  for (const token of ['#4D6BFE', '#D97757', 'currentColor', 'M23.748 4.651', 'm4.7144 15.9555', 'M22 24H2V0h20z']) assert.ok(source.includes(token), 'missing inline icon token ' + token)
  assert.equal(source.includes('aria-hidden'), true)
})

test('client reload: a changed effective driver schedules one guarded reload after a successful switch', async () => {
  const runtime = createMiniHookRuntime()
  const reloadSandbox = createReloadSandbox()
  let current = clone(baseState({ session: sessionState() }))
  const posts = []
  const fetchImpl = async (url, init) => {
    if (init && init.method === 'POST') {
      const body = JSON.parse(init.body)
      posts.push(body)
      current = clone(baseState({ session: sessionState({ selectedDriver: null, bindingDriver: body.driverId, effectiveDriver: body.driverId }) }))
      return jsonResponse(current)
    }
    return jsonResponse(current)
  }
  const { slots } = mountClient({
    React: runtime.React,
    fetchImpl,
    windowExtra: reloadSandbox.windowExtra,
    sandboxExtra: reloadSandbox.sandboxExtra,
  })
  const chip = slots.items.find((item) => item.definition.name === 'conversation.session.header.actions').component
  let tree = runtime.render(chip, { sessionId: 's-1' })
  await settle()
  tree = runtime.render(chip, { sessionId: 's-1' })
  assert.equal(reloadSandbox.timers.length, 0, 'initial load must never reload')
  assert.equal(reloadSandbox.state.reloads, 0)
  chipTrigger(tree).props.onClick()
  tree = runtime.render(chip, { sessionId: 's-1' })
  optionByText(tree, 'claude').props.onClick()
  await settle()
  tree = runtime.render(chip, { sessionId: 's-1' })
  assert.deepEqual(posts, [{ sessionId: 's-1', driverId: 'claude' }])
  assert.equal(reloadSandbox.timers.length, 1, 'changed driver must schedule exactly one reload')
  const delay = reloadSandbox.timers[0].delay
  assert.ok(delay >= 150 && delay <= 300, 'reload delay must be 150-300ms, got ' + delay)
  assert.equal(reloadSandbox.state.reloads, 0, 'reload must wait for the timer, not run synchronously')
  assert.equal(walkNodes(tree, (node) => node.props.role === 'alert').length, 0)
  assert.ok(textOfNode(chipTrigger(tree)).includes('claude'))
  chipTrigger(tree).props.onClick()
  tree = runtime.render(chip, { sessionId: 's-1' })
  optionByText(tree, 'opencode').props.onClick()
  await settle()
  assert.equal(posts.length, 2)
  assert.equal(reloadSandbox.timers.length, 1, 'a pending reload must not be scheduled twice')
  assert.equal(reloadSandbox.state.reloads, 0)
  reloadSandbox.timers[0].fn()
  assert.equal(reloadSandbox.state.reloads, 1)
})

test('client reload: a failed session-driver switch keeps the error hint visible and never reloads', async () => {
  const runtime = createMiniHookRuntime()
  const reloadSandbox = createReloadSandbox()
  const HINT = '所选驱动当前不可用，请稍后重试。'
  const state = baseState({ session: sessionState() })
  const fetchImpl = async (url, init) => {
    if (init && init.method === 'POST') {
      return { ok: false, status: 500, async json() { return { error: { code: 'DRIVER_SWITCH_FAILED', message: 'rebind failed', hint: HINT } } } }
    }
    return jsonResponse(state)
  }
  const { slots } = mountClient({
    React: runtime.React,
    fetchImpl,
    windowExtra: reloadSandbox.windowExtra,
    sandboxExtra: reloadSandbox.sandboxExtra,
  })
  const chip = slots.items.find((item) => item.definition.name === 'conversation.session.header.actions').component
  runtime.render(chip, { sessionId: 's-1' })
  await settle()
  let tree = runtime.render(chip, { sessionId: 's-1' })
  chipTrigger(tree).props.onClick()
  tree = runtime.render(chip, { sessionId: 's-1' })
  optionByText(tree, 'opencode').props.onClick()
  await settle()
  tree = runtime.render(chip, { sessionId: 's-1' })
  assert.equal(reloadSandbox.timers.length, 0, 'failed switch must not schedule a reload')
  assert.equal(reloadSandbox.state.reloads, 0)
  const alerts = walkNodes(tree, (node) => node.props.role === 'alert')
  assert.equal(alerts.length, 1)
  assert.ok(textOfNode(alerts[0]).includes(HINT), 'error hint must stay visible')
  assert.ok(textOfNode(alerts[0]).includes('rebind failed'), 'original error message must stay visible')
  assert.ok(textOfNode(chipTrigger(tree)).includes('dsh'), 'chip keeps the previous driver label')
})

test('client reload: clicking the current driver is a same-driver no-op with no request and no reload', async () => {
  const runtime = createMiniHookRuntime()
  const reloadSandbox = createReloadSandbox()
  const state = baseState({ session: sessionState({ selectedDriver: 'claude', bindingDriver: 'claude', effectiveDriver: 'claude' }) })
  const posts = []
  const fetchImpl = async (url, init) => {
    if (init && init.method === 'POST') { posts.push(JSON.parse(init.body)); return jsonResponse(state) }
    return jsonResponse(state)
  }
  const { slots } = mountClient({
    React: runtime.React,
    fetchImpl,
    windowExtra: reloadSandbox.windowExtra,
    sandboxExtra: reloadSandbox.sandboxExtra,
  })
  const chip = slots.items.find((item) => item.definition.name === 'conversation.session.header.actions').component
  let tree = runtime.render(chip, { sessionId: 's-1' })
  await settle()
  tree = runtime.render(chip, { sessionId: 's-1' })
  chipTrigger(tree).props.onClick()
  tree = runtime.render(chip, { sessionId: 's-1' })
  const current = optionByText(tree, 'claude')
  assert.equal(current.props['aria-selected'], true)
  current.props.onClick()
  await settle()
  tree = runtime.render(chip, { sessionId: 's-1' })
  assert.equal(posts.length, 0, 'selecting the current driver must not call the API')
  assert.equal(reloadSandbox.timers.length, 0, 'same-driver no-op must not reload')
  assert.equal(reloadSandbox.state.reloads, 0)
  assert.ok(textOfNode(chipTrigger(tree)).includes('claude'))
})

test('client reload: a successful default-driver change updates the picker without reloading', async () => {
  const runtime = createMiniHookRuntime()
  const reloadSandbox = createReloadSandbox()
  let current = clone(baseState())
  const posts = []
  const fetchImpl = async (url, init) => {
    if (init && init.method === 'POST') {
      const body = JSON.parse(init.body)
      posts.push(body)
      current = clone(baseState({ defaultDriver: body.driverId }))
      return jsonResponse(current)
    }
    return jsonResponse(current)
  }
  const { slots } = mountClient({
    React: runtime.React,
    fetchImpl,
    windowExtra: reloadSandbox.windowExtra,
    sandboxExtra: reloadSandbox.sandboxExtra,
  })
  const settings = slots.items.find((item) => item.definition.name === 'settings.section').component
  let tree = runtime.render(settings, {})
  await settle()
  tree = runtime.render(settings, {})
  assert.equal(reloadSandbox.timers.length, 0, 'initial settings load must not reload')
  const trigger = walkNodes(tree, (node) => node.type === 'button' && node.props.id === 'agent-runtime-dock-default-driver')[0]
  trigger.props.onClick()
  tree = runtime.render(settings, {})
  optionByText(tree, 'claude').props.onClick()
  await settle()
  tree = runtime.render(settings, {})
  assert.deepEqual(posts, [{ driverId: 'claude' }])
  assert.equal(reloadSandbox.timers.length, 0, 'default-driver change must not reload')
  assert.equal(reloadSandbox.state.reloads, 0)
  assert.equal(walkNodes(tree, (node) => node.props.role === 'alert').length, 0)
  const nextTrigger = walkNodes(tree, (node) => node.type === 'button' && node.props.id === 'agent-runtime-dock-default-driver')[0]
  assert.ok(textOfNode(nextTrigger).includes('claude'))
  assert.equal(driverIcons(nextTrigger)[0].props['data-driver-icon'], 'claude')
  assert.equal(driverIcons(nextTrigger)[0].props.fill, '#D97757')
})

test('client reload: a successful response that keeps the effective driver (selection-only change) never reloads', async () => {
  const runtime = createMiniHookRuntime()
  const reloadSandbox = createReloadSandbox()
  let current = clone(baseState({ session: sessionState({ selectedDriver: 'claude', bindingDriver: 'native', effectiveDriver: 'native' }) }))
  const posts = []
  const fetchImpl = async (url, init) => {
    if (init && init.method === 'POST') {
      posts.push(JSON.parse(init.body))
      current = clone(baseState({ session: sessionState({ selectedDriver: 'native', bindingDriver: 'native', effectiveDriver: 'native' }) }))
      return jsonResponse(current)
    }
    return jsonResponse(current)
  }
  const { slots } = mountClient({
    React: runtime.React,
    fetchImpl,
    windowExtra: reloadSandbox.windowExtra,
    sandboxExtra: reloadSandbox.sandboxExtra,
  })
  const chip = slots.items.find((item) => item.definition.name === 'conversation.session.header.actions').component
  let tree = runtime.render(chip, { sessionId: 's-1' })
  await settle()
  tree = runtime.render(chip, { sessionId: 's-1' })
  assert.ok(textOfNode(chipTrigger(tree)).includes('claude'), 'selected driver is shown before the switch')
  chipTrigger(tree).props.onClick()
  tree = runtime.render(chip, { sessionId: 's-1' })
  optionByText(tree, 'dsh').props.onClick()
  await settle()
  tree = runtime.render(chip, { sessionId: 's-1' })
  assert.deepEqual(posts, [{ sessionId: 's-1', driverId: 'native' }])
  assert.equal(reloadSandbox.timers.length, 0, 'an unchanged effective/binding driver must not reload')
  assert.equal(reloadSandbox.state.reloads, 0)
  assert.equal(walkNodes(tree, (node) => node.props.role === 'alert').length, 0)
  assert.ok(textOfNode(chipTrigger(tree)).includes('dsh'))
})

test('client reload: the reload helper is guarded when the host lacks location.reload or timers', async () => {
  const runtime = createMiniHookRuntime()
  let current = clone(baseState({ session: sessionState() }))
  const fetchImpl = async (url, init) => {
    if (init && init.method === 'POST') {
      const body = JSON.parse(init.body)
      current = clone(baseState({ session: sessionState({ selectedDriver: null, bindingDriver: body.driverId, effectiveDriver: body.driverId }) }))
      return jsonResponse(current)
    }
    return jsonResponse(current)
  }
  const { slots } = mountClient({ React: runtime.React, fetchImpl })
  const chip = slots.items.find((item) => item.definition.name === 'conversation.session.header.actions').component
  let tree = runtime.render(chip, { sessionId: 's-1' })
  await settle()
  tree = runtime.render(chip, { sessionId: 's-1' })
  chipTrigger(tree).props.onClick()
  tree = runtime.render(chip, { sessionId: 's-1' })
  assert.doesNotThrow(() => optionByText(tree, 'claude').props.onClick())
  await settle()
  tree = runtime.render(chip, { sessionId: 's-1' })
  assert.equal(walkNodes(tree, (node) => node.props.role === 'alert').length, 0)
  assert.ok(textOfNode(chipTrigger(tree)).includes('claude'), 'the switch still applies without a reload host')
})

function createMemoryStorage() {
  const map = new Map()
  return {
    getItem(key) { return map.has(key) ? map.get(key) : null },
    setItem(key, value) { map.set(key, String(value)) },
    removeItem(key) { map.delete(key) },
    dump() { return Object.fromEntries(map) },
  }
}

test('client reload: a failed rebind that recreated the Session reloads once and restores its error tip after reload', async () => {
  const storage = createMemoryStorage()
  const HINT = '凭据不可用；Session 已回滚，界面将刷新。'
  const runtime = createMiniHookRuntime()
  const reloadSandbox = createReloadSandbox()
  const state = baseState({ session: sessionState() })
  const fetchImpl = async (url, init) => {
    if (init && init.method === 'POST') {
      return {
        ok: false, status: 500,
        async json() {
          return { error: { code: 'MODEL_SECRET_UNAVAILABLE', message: 'rebind failed after rollback', hint: HINT, details: { hint: HINT, sessionRecreated: true } } }
        },
      }
    }
    return jsonResponse(state)
  }
  const { slots } = mountClient({
    React: runtime.React, fetchImpl,
    windowExtra: reloadSandbox.windowExtra,
    sandboxExtra: { ...reloadSandbox.sandboxExtra, sessionStorage: storage },
  })
  const chip = slots.items.find((item) => item.definition.name === 'conversation.session.header.actions').component
  let tree = runtime.render(chip, { sessionId: 's-1' })
  await settle()
  tree = runtime.render(chip, { sessionId: 's-1' })
  chipTrigger(tree).props.onClick()
  tree = runtime.render(chip, { sessionId: 's-1' })
  optionByText(tree, 'claude').props.onClick()
  await settle()
  tree = runtime.render(chip, { sessionId: 's-1' })
  assert.equal(reloadSandbox.timers.length, 1, 'a rollback-recreated Session must schedule exactly one reload')
  assert.ok(reloadSandbox.timers[0].delay >= 150 && reloadSandbox.timers[0].delay <= 300)
  assert.equal(reloadSandbox.state.reloads, 0, 'reload waits for the timer so the error can paint first')
  assert.equal(walkNodes(tree, (node) => node.props.role === 'alert').length, 1)
  assert.ok(textOfNode(walkNodes(tree, (node) => node.props.role === 'alert')[0]).includes(HINT))
  const stored = storage.dump()['dsh-agent-runtime-dock:rebind-issue']
  assert.ok(stored, 'error issue must be persisted across the reload')
  assert.equal(JSON.parse(stored).sessionId, 's-1')
  assert.equal(JSON.parse(stored).error, 'rebind failed after rollback')
  reloadSandbox.timers[0].fn()
  assert.equal(reloadSandbox.state.reloads, 1)

  // Simulate the post-reload mount: the load() poll must not wipe the restored tip.
  const after = createMiniHookRuntime()
  const mount = mountClient({
    React: after.React, fetchImpl,
    windowExtra: reloadSandbox.windowExtra,
    sandboxExtra: { ...reloadSandbox.sandboxExtra, sessionStorage: storage },
  })
  const reloadedChip = mount.slots.items.find((item) => item.definition.name === 'conversation.session.header.actions').component
  let restored = after.render(reloadedChip, { sessionId: 's-1' })
  await settle()
  restored = after.render(reloadedChip, { sessionId: 's-1' })
  let alerts = walkNodes(restored, (node) => node.props.role === 'alert')
  assert.equal(alerts.length, 1, 'restored error tip must survive the post-reload state poll')
  assert.ok(textOfNode(alerts[0]).includes(HINT))
  assert.ok(textOfNode(alerts[0]).includes('rebind failed after rollback'))
  assert.equal(reloadSandbox.timers.length, 1, 'restoring the tip must not trigger another reload')
  const dismiss = walkNodes(alerts[0], (node) => node.type === 'button' && node.props['aria-label'] === '关闭错误提示')[0]
  assert.ok(dismiss, 'restored tip must remain dismissible')
  dismiss.props.onClick()
  restored = after.render(reloadedChip, { sessionId: 's-1' })
  assert.equal(walkNodes(restored, (node) => node.props.role === 'alert').length, 0)
  assert.deepEqual(storage.dump(), {}, 'dismiss must clear the persisted issue')
  assert.equal(reloadSandbox.state.reloads, 1)
})

test('client reload: a rollback flag from another session does not restore its error tip', async () => {
  const storage = createMemoryStorage()
  storage.setItem('dsh-agent-runtime-dock:rebind-issue', JSON.stringify({ sessionId: 'other-session', error: 'other', hint: 'other hint' }))
  const runtime = createMiniHookRuntime()
  const state = baseState({ session: sessionState() })
  const { slots } = mountClient({
    React: runtime.React,
    fetchImpl: async () => jsonResponse(state),
    sandboxExtra: { sessionStorage: storage },
  })
  const chip = slots.items.find((item) => item.definition.name === 'conversation.session.header.actions').component
  let tree = runtime.render(chip, { sessionId: 's-1' })
  await settle()
  tree = runtime.render(chip, { sessionId: 's-1' })
  assert.equal(walkNodes(tree, (node) => node.props.role === 'alert').length, 0)
  assert.ok(storage.dump()['dsh-agent-runtime-dock:rebind-issue'], 'another session issue must not be consumed')
})

function createFakeSessions() {
  const stores = new Map()
  const manager = {
    projectionStores: stores,
    handleSessionRemoved(sessionId) {
      // Mirrors DSH rc.5: an ordinary Session removal deletes its projection store.
      stores.delete(sessionId)
      return 'removed'
    },
  }
  const sessions = {
    manager,
    handleSessionRemoved(sessionId) { return this.manager.handleSessionRemoved(sessionId) },
  }
  return { sessions, manager, stores }
}

function createFakeProjectionStore(initial) {
  const rows = new Map(Object.entries(initial ?? {}))
  return {
    rows,
    face(key) { return { getSnapshot: () => rows.get(key) } },
  }
}

test('client projection guard: our rebind removal preserves the projection store so existing faces update without reload', async () => {
  const runtime = createMiniHookRuntime()
  const reloadSandbox = createReloadSandbox()
  const fake = createFakeSessions()
  const store = createFakeProjectionStore({ modelSelection: { lastUsed: null, next: { provider: 'deepseek-official', model: 'deepseek-flash' } } })
  fake.stores.set('s-1', store)
  const oldFace = store.face('modelSelection')
  assert.equal(oldFace.getSnapshot().next.model, 'deepseek-flash')
  const NEW_MODEL = { lastUsed: null, next: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } }
  let current = clone(baseState({ session: sessionState() }))
  const fetchImpl = async (url, init) => {
    if (init && init.method === 'POST') {
      const body = JSON.parse(init.body)
      // DSH host disposes the old Agent then re-creates the same Session: the
      // client receives session removed/added and a projection frame.
      fake.sessions.handleSessionRemoved(body.sessionId)
      assert.equal(fake.stores.get(body.sessionId), store, 'store must survive our marked rebind removal')
      fake.stores.get(body.sessionId).rows.set('modelSelection', NEW_MODEL)
      current = clone(baseState({ session: sessionState({ selectedDriver: null, bindingDriver: body.driverId, effectiveDriver: body.driverId }) }))
      return jsonResponse(current)
    }
    return jsonResponse(current)
  }
  const { slots } = mountClient({
    React: runtime.React, fetchImpl,
    windowExtra: reloadSandbox.windowExtra,
    sandboxExtra: reloadSandbox.sandboxExtra,
    ctxExtra: { sessions: fake.sessions },
  })
  const chip = slots.items.find((item) => item.definition.name === 'conversation.session.header.actions').component
  let tree = runtime.render(chip, { sessionId: 's-1' })
  await settle()
  tree = runtime.render(chip, { sessionId: 's-1' })
  chipTrigger(tree).props.onClick()
  tree = runtime.render(chip, { sessionId: 's-1' })
  optionByText(tree, 'claude').props.onClick()
  await settle()
  tree = runtime.render(chip, { sessionId: 's-1' })
  assert.equal(oldFace.getSnapshot().next.model, 'deepseek-v4.1-flash', 'the existing ModelDirectory face must see the new model')
  assert.equal(fake.stores.get('s-1'), store, 'the preserved store must still be the Session projection store')
  assert.ok(textOfNode(chipTrigger(tree)).includes('claude'))
  assert.equal(reloadSandbox.timers.filter((timer) => timer.delay <= 1000).length, 0, 'no full page reload when the projection store is preserved')
  assert.equal(reloadSandbox.state.reloads, 0)

  // An unrelated Session removal is not marked by our rebind and keeps DSH's original behavior.
  const other = createFakeProjectionStore({})
  fake.stores.set('other', other)
  fake.sessions.handleSessionRemoved('other')
  assert.equal(fake.stores.has('other'), false, 'ordinary removals still delete their projection store')
})

test('client projection guard: a marked rollback-recreated Session keeps its store and error tip without reloading', async () => {
  const runtime = createMiniHookRuntime()
  const reloadSandbox = createReloadSandbox()
  const storage = createMemoryStorage()
  const fake = createFakeSessions()
  const store = createFakeProjectionStore({ modelSelection: { lastUsed: null, next: { provider: 'deepseek-official', model: 'deepseek-flash' } } })
  fake.stores.set('s-1', store)
  const HINT = '凭据不可用，Session 已回滚。'
  const state = baseState({ session: sessionState() })
  const fetchImpl = async (url, init) => {
    if (init && init.method === 'POST') {
      fake.sessions.handleSessionRemoved('s-1')
      assert.equal(fake.stores.get('s-1'), store, 'rollback rebind removal must also preserve the store')
      return {
        ok: false, status: 500,
        async json() { return { error: { code: 'MODEL_SECRET_UNAVAILABLE', message: 'rebind failed after rollback', hint: HINT, details: { hint: HINT, sessionRecreated: true } } } },
      }
    }
    return jsonResponse(state)
  }
  const { slots } = mountClient({
    React: runtime.React, fetchImpl,
    windowExtra: reloadSandbox.windowExtra,
    sandboxExtra: { ...reloadSandbox.sandboxExtra, sessionStorage: storage },
    ctxExtra: { sessions: fake.sessions },
  })
  const chip = slots.items.find((item) => item.definition.name === 'conversation.session.header.actions').component
  let tree = runtime.render(chip, { sessionId: 's-1' })
  await settle()
  tree = runtime.render(chip, { sessionId: 's-1' })
  chipTrigger(tree).props.onClick()
  tree = runtime.render(chip, { sessionId: 's-1' })
  optionByText(tree, 'claude').props.onClick()
  await settle()
  tree = runtime.render(chip, { sessionId: 's-1' })
  assert.equal(reloadSandbox.timers.filter((timer) => timer.delay <= 1000).length, 0, 'a preserved rollback must not reload the page')
  assert.equal(fake.stores.get('s-1'), store)
  const alerts = walkNodes(tree, (node) => node.props.role === 'alert')
  assert.equal(alerts.length, 1)
  assert.ok(textOfNode(alerts[0]).includes(HINT))
  assert.deepEqual(storage.dump(), {}, 'no error persistence is needed when no reload happens')
})

test('client projection guard: without the expected DSH session internals it falls back to the guarded reload', async () => {
  const runtime = createMiniHookRuntime()
  const reloadSandbox = createReloadSandbox()
  let current = clone(baseState({ session: sessionState() }))
  const fetchImpl = async (url, init) => {
    if (init && init.method === 'POST') {
      const body = JSON.parse(init.body)
      current = clone(baseState({ session: sessionState({ selectedDriver: null, bindingDriver: body.driverId, effectiveDriver: body.driverId }) }))
      return jsonResponse(current)
    }
    return jsonResponse(current)
  }
  const { slots } = mountClient({
    React: runtime.React, fetchImpl,
    windowExtra: reloadSandbox.windowExtra,
    sandboxExtra: reloadSandbox.sandboxExtra,
    ctxExtra: { sessions: { manager: { projectionStores: new Map() } } }, // no handleSessionRemoved: not patchable
  })
  const chip = slots.items.find((item) => item.definition.name === 'conversation.session.header.actions').component
  let tree = runtime.render(chip, { sessionId: 's-1' })
  await settle()
  tree = runtime.render(chip, { sessionId: 's-1' })
  chipTrigger(tree).props.onClick()
  tree = runtime.render(chip, { sessionId: 's-1' })
  optionByText(tree, 'claude').props.onClick()
  await settle()
  assert.equal(reloadSandbox.timers.length, 1, 'the fallback still reloads when the store guard is unavailable')
})
