/**
 * Native DSH UI half of dsh-agent-runtime-dock.
 *
 * DSH 0.3 executes package client entries as classic scripts in the page
 * realm; the module must register through window.__ModuleLoader__.load with
 * an id equal to the package name. This file must contain no top-level ESM
 * import/export statements.
 *
 * Registers:
 *   - settings.section "Agent Runtime" (default driver, driver list, session selections)
 *   - conversation.session.header.actions + conversation.input.left (session driver chip)
 * All data comes from the same-origin host route /agent-runtime-dock/api/*.
 */
window.__ModuleLoader__.load({
  id: 'dsh-agent-runtime-dock',
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useState } = React
    const h = React.createElement

    function apiUrl(sub) {
      return new URL('agent-runtime-dock/api/' + sub, document.baseURI).toString()
    }

    async function callApi(sub, init) {
      const url = apiUrl(sub)
      const res = await fetch(url, {
        ...(init || {}),
        headers: { 'content-type': 'application/json', ...((init && init.headers) || {}) },
      })
      let payload
      try { payload = await res.json() } catch { payload = undefined }
      if (!res.ok) {
        const error = new Error((payload && payload.error && payload.error.message) || ('HTTP ' + res.status))
        error.code = payload && payload.error && payload.error.code
        throw error
      }
      return payload
    }

    function useUiState(sessionId) {
      const [state, setState] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const load = useCallback(async () => {
        try {
          const query = sessionId ? '?sessionId=' + encodeURIComponent(sessionId) : ''
          const next = await callApi('state' + query)
          setState(next)
          setError('')
        } catch (cause) { setError(String((cause && cause.message) || cause)) }
      }, [sessionId])
      useEffect(() => { void load() }, [load])
      const mutate = useCallback(async (sub, body) => {
        setBusy(true)
        try {
          const next = await callApi(sub, { method: 'POST', body: JSON.stringify(body) })
          setState(next)
          setError('')
        } catch (cause) { setError(String((cause && cause.message) || cause)) }
        finally { setBusy(false) }
      }, [])
      return { state, error, busy, load, mutate }
    }

    const styles = {
      page: { display: 'flex', flexDirection: 'column', gap: '12px', padding: '2px 0', fontSize: '13px' },
      h2: { margin: 0, fontSize: '16px', fontWeight: 600 },
      p: { margin: 0, opacity: 0.7, lineHeight: 1.55 },
      error: { color: '#d94848', whiteSpace: 'pre-wrap', fontSize: '12px' },
      muted: { opacity: 0.65, fontSize: '12px' },
      section: { display: 'flex', flexDirection: 'column', border: '1px solid rgba(128,128,128,0.22)', borderRadius: '10px', background: 'rgba(128,128,128,0.04)', overflow: 'hidden' },
      sectionHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', padding: '10px 14px 4px' },
      sectionTitle: { fontSize: '13px', fontWeight: 600 },
      sectionHint: { fontSize: '12px', opacity: 0.6, lineHeight: 1.5, padding: '0 14px 10px' },
      settingRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px', padding: '10px 14px' },
      settingText: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
      settingTitle: { fontSize: '13px' },
      settingHint: { fontSize: '12px', opacity: 0.6, lineHeight: 1.4 },
      select: { fontSize: '12px', height: '26px', minWidth: '110px', padding: '0 6px', borderRadius: '6px', background: 'transparent', color: 'inherit' },
      driverCard: { display: 'flex', flexDirection: 'column', gap: '5px', padding: '9px 14px', borderTop: '1px solid rgba(128,128,128,0.14)' },
      driverCardHead: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px' },
      tag: { display: 'inline-flex', alignItems: 'center', padding: '1px 7px', fontSize: '11px', borderRadius: '999px', border: '1px solid rgba(128,128,128,0.28)', opacity: 0.8 },
      tagLevel: { display: 'inline-flex', padding: '1px 7px', fontSize: '11px', borderRadius: '999px', border: '1px solid rgba(127,179,255,0.45)', color: '#8cb8ff' },
      countBadge: { fontSize: '11px', opacity: 0.6, padding: '1px 7px', borderRadius: '999px', border: '1px solid rgba(128,128,128,0.28)' },
      button: { alignSelf: 'flex-start', padding: '4px 12px', fontSize: '12px', borderRadius: '6px', cursor: 'pointer', background: 'transparent', color: 'inherit', border: '1px solid rgba(128,128,128,0.35)' },
      chip: { display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12px', whiteSpace: 'nowrap', flexShrink: 0, lineHeight: 1.2, color: 'inherit' },
      chipLabel: { opacity: 0.6, whiteSpace: 'nowrap', flexShrink: 0 },
      chipSelectWrap: { position: 'relative', display: 'inline-flex', alignItems: 'center' },
      chipSelect: { appearance: 'none', WebkitAppearance: 'none', border: 'none', outline: 'none', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '12px', lineHeight: '20px', height: '20px', padding: '0 14px 0 0', margin: 0, maxWidth: '96px', cursor: 'pointer', flexShrink: 0 },
      chipChevron: { position: 'absolute', right: '2px', top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none', opacity: 0.55, fontSize: '10px', lineHeight: 1 },
      chipLock: { display: 'inline-flex', alignItems: 'center', gap: '3px', opacity: 0.6, whiteSpace: 'nowrap' },
      chipValue: { opacity: 0.9 },
      chipIssue: { color: '#d94848', fontSize: '11px', cursor: 'help', whiteSpace: 'nowrap' },
    }

    function SettingsSection() {
      const { state, error, busy, load, mutate } = useUiState(undefined)
      if (state === null) {
        return h('div', { style: styles.page }, error ? h('div', { style: styles.error, role: 'alert' }, error) : 'Loading Agent Runtime…')
      }
      const sessionEntries = Object.entries(state.sessionDrivers || {})
      return h('div', { style: styles.page, 'data-agent-runtime-settings': 'true' },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          h('h2', { style: styles.h2 }, 'Agent Runtime'),
          h('p', { style: styles.p }, '统一管理 DSH 会话使用的 Agent Loop 驱动。默认驱动用于新建会话；尚未开始 turn 的会话可切换，开始后自动锁定。'),
        ),
        error ? h('div', { style: styles.error, role: 'alert' }, error) : null,
        h('section', { style: styles.section },
          h('div', { style: styles.settingRow },
            h('div', { style: styles.settingText },
              h('label', { style: styles.settingTitle, htmlFor: 'agent-runtime-dock-default-driver' }, '默认驱动'),
              h('span', { style: styles.settingHint }, '没有显式选择 driver 的新会话使用该驱动'),
            ),
            h('select', {
              id: 'agent-runtime-dock-default-driver',
              style: styles.select,
              value: state.defaultDriver || '',
              disabled: busy,
              onChange: (event) => { void mutate('default-driver', { driverId: event.target.value }) },
            }, state.drivers.map((driver) => h('option', { key: driver.id, value: driver.id }, driverLabel(driver.id)))),
          ),
        ),
        h('section', { style: styles.section },
          h('div', { style: styles.sectionHeader },
            h('span', { style: styles.sectionTitle }, '已注册驱动'),
            h('span', { style: styles.countBadge }, state.drivers.length + ' 个'),
          ),
          state.drivers.length === 0
            ? h('div', { style: styles.sectionHint }, 'No driver is registered')
            : state.drivers.map((driver) => h('div', { key: driver.id, style: styles.driverCard },
              h('div', { style: styles.driverCardHead },
                h('strong', { style: { fontSize: '13px' } }, driverLabel(driver.id)),
                h('span', { style: styles.tagLevel }, driver.compatLevel || 'L0'),
                h('span', { style: styles.settingHint }, driver.displayName + (driver.version ? ' · v' + driver.version : '')),
              ),
              (driver.features || []).length > 0
                ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '4px' } }, driver.features.map((feature) => h('span', { key: feature, style: styles.tag }, feature)))
                : null,
            )),
        ),
        h('section', { style: styles.section },
          h('div', { style: styles.sectionHeader },
            h('span', { style: styles.sectionTitle }, '会话驱动选择'),
            h('span', { style: styles.countBadge }, sessionEntries.length + ' 个'),
          ),
          sessionEntries.length === 0
            ? h('div', { style: styles.sectionHint }, '当前没有未绑定会话的显式 driver 选择。')
            : sessionEntries.map(([sessionId, driverId]) => h('div', { key: sessionId, style: styles.driverCard },
              h('div', { style: styles.driverCardHead },
                h('code', { style: { fontSize: '11px', opacity: 0.8 } }, sessionId),
                h('span', { style: styles.settingHint }, '→ ' + driverLabel(driverId)),
              ),
            )),
        ),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('button', { type: 'button', style: styles.button, disabled: busy, onClick: () => { void load() } }, '刷新'),
          h('span', { style: styles.settingHint }, '配置由 Dock 提供；切换在会话开始前生效'),
        ),
      )
    }

    function driverLabel(id) { return id === 'native' ? 'dsh' : id }

    function LockIcon() {
      return h('svg', {
        width: 11, height: 11, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2,
        'aria-hidden': true, style: { display: 'block' },
      }, h('rect', { x: 4, y: 11, width: 16, height: 10, rx: 2 }), h('path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' }))
    }

    function SessionDriverChip({ sessionId }) {
      const { state, error, busy, load, mutate } = useUiState(sessionId)
      // DSH does not notify us when a turn starts; poll lightly so the chip
      // turns into its locked marker right after the first message is sent.
      useEffect(() => {
        const timer = setInterval(() => { void load() }, 2000)
        return () => clearInterval(timer)
      }, [load])
      if (state === null || state.session === null || state.session === undefined) return null
      const session = state.session
      const locked = session.locked === true
      const value = locked
        ? (session.effectiveDriver || '')
        : (session.selectedDriver || session.bindingDriver || state.defaultDriver || '')
      const label = driverLabel(value) || '—'
      // One compact dropdown for both states (same footprint as the DSH
      // permission control). Locked disables it and adds a lock glyph.
      return h('span', {
        style: styles.chip,
        'data-agent-runtime-session-driver': 'true',
        'data-locked': locked ? 'true' : undefined,
        title: error || (locked ? ('Agent Loop 已锁定：' + label) : '选择 Agent Loop 驱动'),
      },
        locked ? h('span', { style: styles.chipLock, 'aria-label': '已锁定' }, LockIcon()) : null,
        h('span', { style: styles.chipSelectWrap },
          h('select', {
            'aria-label': locked ? ('Agent Loop 已锁定：' + label) : 'Agent Loop driver',
            style: locked ? { ...styles.chipSelect, cursor: 'default', opacity: 0.8 } : styles.chipSelect,
            value,
            disabled: locked || busy,
            onChange: (event) => { void mutate('session-driver', { sessionId, driverId: event.target.value }) },
          },
            state.drivers.map((driver) => h('option', { key: driver.id, value: driver.id }, driverLabel(driver.id))),
          ),
          h('span', { style: styles.chipChevron, 'aria-hidden': true }, '▾'),
        ),
        error ? h('span', { style: styles.chipIssue, role: 'alert', title: error, 'aria-label': '切换失败' }, '⚠') : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'agent-runtime-dock',
          order: 200,
          label: () => 'Agent Runtime',
        }, SettingsSection))
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'agent-runtime-dock',
          order: 40,
        }, SessionDriverChip))
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'agent-runtime-dock',
          order: 40,
        }, SessionDriverChip))
      },
    }
  },
})
