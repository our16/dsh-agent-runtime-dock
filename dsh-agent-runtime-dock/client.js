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
      page: { display: 'flex', flexDirection: 'column', gap: '14px', padding: '4px 0', fontSize: '13px' },
      h2: { margin: 0, fontSize: '16px', fontWeight: 600 },
      p: { margin: 0, opacity: 0.75, lineHeight: 1.5 },
      row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' },
      block: { display: 'flex', flexDirection: 'column', gap: '6px', borderTop: '1px solid rgba(128,128,128,0.25)', paddingTop: '12px' },
      subhead: { fontWeight: 600 },
      label: { fontWeight: 500 },
      muted: { opacity: 0.7 },
      error: { color: '#d94848', whiteSpace: 'pre-wrap' },
      driverRow: { display: 'flex', gap: '6px', alignItems: 'baseline' },
      button: { alignSelf: 'flex-start', padding: '4px 10px', cursor: 'pointer' },
      chip: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', whiteSpace: 'nowrap', flexShrink: 0, lineHeight: 1.2 },
      chipLabel: { opacity: 0.65, whiteSpace: 'nowrap', flexShrink: 0 },
      chipSelect: { fontSize: '12px', maxWidth: '130px', height: '22px', padding: '0 2px', borderRadius: '4px', flexShrink: 0 },
      chipError: { maxWidth: '260px', overflowWrap: 'anywhere', whiteSpace: 'normal', lineHeight: 1.3 },
    }

    function SettingsSection() {
      const { state, error, busy, load, mutate } = useUiState(undefined)
      if (state === null) {
        return h('div', { style: styles.page }, error ? h('div', { style: styles.error, role: 'alert' }, error) : 'Loading Agent Runtime…')
      }
      const sessionEntries = Object.entries(state.sessionDrivers || {})
      const ds = { ...styles }
      return h('div', { style: ds.page, 'data-agent-runtime-settings': 'true' },
        h('h2', { style: ds.h2 }, 'Agent Runtime'),
        h('p', { style: ds.p }, 'Driver selection is owned by the Dock. A session bound to a driver cannot switch; only blank sessions can choose a different driver.'),
        h('div', { style: ds.row },
          h('label', { style: ds.label, htmlFor: 'agent-runtime-dock-default-driver' }, 'Default driver'),
          h('select', {
            id: 'agent-runtime-dock-default-driver',
            value: state.defaultDriver || '',
            disabled: busy,
            onChange: (event) => { void mutate('default-driver', { driverId: event.target.value }) },
          }, state.drivers.map((driver) => h('option', { key: driver.id, value: driver.id }, driver.displayName + ' (' + driver.id + ')'))),
        ),
        error ? h('div', { style: ds.error, role: 'alert' }, error) : null,
        h('div', { style: ds.block },
          h('div', { style: ds.subhead }, 'Registered drivers'),
          state.drivers.length === 0
            ? h('div', { style: ds.muted }, 'No driver is registered')
            : state.drivers.map((driver) => h('div', { key: driver.id, style: ds.driverRow },
              h('strong', null, driver.id),
              h('span', { style: ds.muted }, ' · ' + driver.displayName + ' · compatLevel ' + (driver.compatLevel || '—')),
            )),
        ),
        h('div', { style: ds.block },
          h('div', { style: ds.subhead }, 'Session driver selections'),
          sessionEntries.length === 0
            ? h('div', { style: ds.muted }, 'No session has an explicit driver selection.')
            : sessionEntries.map(([sessionId, driverId]) => h('div', { key: sessionId, style: ds.driverRow },
              h('code', null, sessionId),
              h('span', { style: ds.muted }, ' → ' + driverId),
            )),
        ),
        h('button', { type: 'button', style: ds.button, disabled: busy, onClick: () => { void load() } }, 'Refresh'),
      )
    }

    function SessionDriverChip({ sessionId }) {
      const { state, error, busy, mutate } = useUiState(sessionId)
      if (state === null || state.session === null || state.session === undefined) return null
      const session = state.session
      if (session.locked === true) {
        return h('span', {
          style: styles.chip,
          'data-agent-runtime-session-driver': 'true',
          title: 'Agent Loop is locked: this session is bound to ' + String(session.bindingDriver),
        }, h('span', { style: styles.chipLabel }, 'Agent Loop'), h('span', null, session.effectiveDriver || '—'), h('span', { style: styles.chipLabel }, '(locked)'))
      }
      const value = session.selectedDriver || session.bindingDriver || state.defaultDriver || ''
      return h('span', {
        style: styles.chip,
        'data-agent-runtime-session-driver': 'true',
        title: error || 'Select the Agent Runtime driver for this blank session (no turn started yet)',
      },
        h('span', { style: styles.chipLabel }, 'Agent Loop'),
        h('select', {
          'aria-label': 'Agent Loop driver',
          style: styles.chipSelect,
          value,
          disabled: busy,
          onChange: (event) => { void mutate('session-driver', { sessionId, driverId: event.target.value }) },
        },
          state.drivers.map((driver) => h('option', { key: driver.id, value: driver.id }, driver.id)),
        ),
        error ? h('span', { style: styles.chipError, role: 'alert' }, error) : null,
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
