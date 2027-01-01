/**
 * Native DSH UI half of dsh-agent-runtime-dock.
 *
 * DSH 0.4 executes package client entries as classic scripts in the page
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
    let ReactDOM = null
    try { ReactDOM = require('react-dom') } catch { ReactDOM = null }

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
        const errorInfo = payload && payload.error
        const hint = errorInfo && (errorInfo.hint || (errorInfo.details && errorInfo.details.hint))
        if (typeof hint === 'string' && hint.length > 0) error.hint = hint
        if (errorInfo && errorInfo.details && typeof errorInfo.details === 'object') error.details = errorInfo.details
        throw error
      }
      return payload
    }

    const DRIVER_SWITCH_RELOAD_DELAY_MS = 250
    const REBIND_ISSUE_STORAGE_KEY = 'dsh-agent-runtime-dock:rebind-issue'

    /**
     * Projection-store preservation for our blank-session rebind (DSH 0.3/0.4 client internals; 0.4 changed removal to discardRemovedProjections — verify on a real 0.4 host).
     *
     * DSH deletes a Session's projection store in `SessionManager.handleSessionRemoved`
     * while the cached Session, ModelDirectory and other `useProjection` faces keep
     * reading the old store. Our rebind disposes and recreates the same Session, so
     * after the first switch every projection face stays stale (the model picker kept
     * showing the pre-switch model). Preserve the store only across our own rebind
     * removal: the re-created Session's baseline/frames then land in the same store
     * and all existing faces update without a page reload. Other removals are
     * unchanged. Feature-detected; if the host internals differ, the guarded reload
     * fallback below still runs.
     */
    let projectionGuardInstalled = false
    let guardedRebindSessions = null

    function markGuardedRebind(sessionId) {
      if (!projectionGuardInstalled || guardedRebindSessions === null) return
      guardedRebindSessions.add(sessionId)
      if (typeof setTimeout === 'function') {
        const timer = setTimeout(() => { try { guardedRebindSessions?.delete(sessionId) } catch { /* ignore */ } }, 15000)
        if (timer && typeof timer.unref === 'function') timer.unref()
      }
    }

    function installProjectionStoreGuard(ctx) {
      try {
        const sessions = ctx && (ctx.sessions ?? (typeof ctx.get === 'function' ? ctx.get('sessions') : undefined))
        const manager = sessions && sessions.manager
        const stores = manager && manager.projectionStores
        const original = manager && manager.handleSessionRemoved
        if (typeof original !== 'function' || !stores
          || typeof stores.get !== 'function' || typeof stores.set !== 'function' || typeof stores.has !== 'function') return false
        const existing = manager.__agentRuntimeDockProjectionGuard
        if (existing && existing.stores === stores && existing.pending instanceof Set) {
          guardedRebindSessions = existing.pending
          projectionGuardInstalled = true
          return true
        }
        const pending = new Set()
        manager.handleSessionRemoved = function handleSessionRemovedWithProjectionPreservation(sessionId) {
          const keep = pending.has(sessionId) ? stores.get(sessionId) : undefined
          try {
            return original.call(this, sessionId)
          } finally {
            if (keep !== undefined && !stores.has(sessionId)) stores.set(sessionId, keep)
            pending.delete(sessionId)
          }
        }
        manager.__agentRuntimeDockProjectionGuard = { stores, pending }
        guardedRebindSessions = pending
        projectionGuardInstalled = true
        return true
      } catch { return false }
    }

    /**
     * A failed rebind can still dispose + recreate the Session (rollback to the
     * previous driver). DSH's client then keeps a stale model projection, so we
     * reload there too; keep the failure tip across that reload.
     */
    function readRebindIssue(sessionId) {
      try {
        if (typeof sessionStorage === 'undefined') return null
        const raw = sessionStorage.getItem(REBIND_ISSUE_STORAGE_KEY)
        if (!raw) return null
        const issue = JSON.parse(raw)
        if (!issue || issue.sessionId !== sessionId || typeof issue.error !== 'string') return null
        return issue
      } catch { return null }
    }

    function writeRebindIssue(sessionId, error, hint) {
      try {
        if (typeof sessionStorage === 'undefined') return
        sessionStorage.setItem(REBIND_ISSUE_STORAGE_KEY, JSON.stringify({ sessionId, error, hint }))
      } catch { /* reload still happens without the restored tip */ }
    }

    function clearRebindIssue() {
      try {
        if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(REBIND_ISSUE_STORAGE_KEY)
      } catch { /* best effort */ }
    }

    /** Resolve the effective session driver from a UI state payload. */
    function effectiveSessionDriver(state) {
      const session = state && state.session
      if (!session || typeof session !== 'object') return ''
      const value = session.effectiveDriver || session.bindingDriver
      return typeof value === 'string' ? value : ''
    }

    /**
     * DSH keeps the old model projection face after our blank-session
     * dispose + createFromData rebind, so the model picker only refreshes
     * after a page reload. A real switch of the effective driver reloads; a
     * failed rebind that recreated the Session reloads too (and restores its
     * error tip). Same-driver no-ops, rejected non-blank switches and
     * default-driver changes must not reload.
     */
    function didSessionDriverChange(previous, next) {
      const before = effectiveSessionDriver(previous)
      const after = effectiveSessionDriver(next)
      return before.length > 0 && after.length > 0 && before !== after
    }

    /** Schedule at most one guarded reload after the switched state has painted. */
    function scheduleDriverSwitchReload() {
      if (typeof window === 'undefined' || !window.location || typeof window.location.reload !== 'function') return false
      if (typeof setTimeout !== 'function') return false
      setTimeout(() => {
        try { window.location.reload() } catch { /* reload is best effort */ }
      }, DRIVER_SWITCH_RELOAD_DELAY_MS)
      return true
    }

    function useUiState(sessionId) {
      const [state, setState] = useState(null)
      const initialIssueRef = React.useRef(undefined)
      if (initialIssueRef.current === undefined) initialIssueRef.current = readRebindIssue(sessionId)
      const initialIssue = initialIssueRef.current
      const [error, setError] = useState(initialIssue ? initialIssue.error : '')
      const [hint, setHint] = useState(initialIssue && typeof initialIssue.hint === 'string' ? initialIssue.hint : '')
      const [busy, setBusy] = useState(false)
      const errorSourceRef = React.useRef(initialIssue ? 'mutate' : '')
      const stateRef = React.useRef(null)
      const reloadPendingRef = React.useRef(false)
      const load = useCallback(async () => {
        try {
          const query = sessionId ? '?sessionId=' + encodeURIComponent(sessionId) : ''
          const next = await callApi('state' + query)
          stateRef.current = next
          setState(next)
          if (errorSourceRef.current !== 'mutate') {
            errorSourceRef.current = ''
            setError('')
            setHint('')
          }
        } catch (cause) {
          errorSourceRef.current = 'load'
          setError(String((cause && cause.message) || cause))
          setHint(typeof (cause && cause.hint) === 'string' ? cause.hint : '')
        }
      }, [sessionId])
      useEffect(() => { void load() }, [load])
      const mutate = useCallback(async (sub, body) => {
        const previous = stateRef.current
        if (sub === 'session-driver' && body && typeof body.sessionId === 'string') markGuardedRebind(body.sessionId)
        setBusy(true)
        try {
          const next = await callApi(sub, { method: 'POST', body: JSON.stringify(body) })
          stateRef.current = next
          setState(next)
          errorSourceRef.current = ''
          setError('')
          setHint('')
          clearRebindIssue()
          if (sub === 'session-driver' && !reloadPendingRef.current && !projectionGuardInstalled && didSessionDriverChange(previous, next)) {
            reloadPendingRef.current = true
            scheduleDriverSwitchReload()
          }
        } catch (cause) {
          const message = String((cause && cause.message) || cause)
          const nextHint = typeof (cause && cause.hint) === 'string' ? cause.hint : ''
          errorSourceRef.current = 'mutate'
          setError(message)
          setHint(nextHint)
          const details = cause && cause.details
          if (sub === 'session-driver' && details && details.sessionRecreated === true && !reloadPendingRef.current && !projectionGuardInstalled) {
            // The host already rolled back and recreated the Session, so the
            // client model projection is stale just like after a successful
            // switch. Reload and show the original failure after the reload.
            writeRebindIssue(sessionId, message, nextHint)
            reloadPendingRef.current = true
            scheduleDriverSwitchReload()
          }
        }
        finally { setBusy(false) }
      }, [sessionId])
      const dismissError = useCallback(() => {
        errorSourceRef.current = ''
        setError('')
        setHint('')
        clearRebindIssue()
      }, [])
      return { state, error, hint, busy, load, mutate, dismissError }
    }

    const styles = {
      page: { display: 'flex', flexDirection: 'column', gap: '12px', padding: '2px 0', fontSize: '13px' },
      h2: { margin: 0, fontSize: '16px', fontWeight: 600 },
      p: { margin: 0, opacity: 0.7, lineHeight: 1.55 },
      error: { color: '#d94848', whiteSpace: 'pre-wrap', fontSize: '12px' },
      tip: { display: 'flex', alignItems: 'flex-start', gap: '8px', padding: '7px 10px', borderRadius: '8px', border: '1px solid rgba(217,72,72,0.45)', background: 'rgba(217,72,72,0.12)', color: '#ffb4b4', fontSize: '12px', lineHeight: 1.5 },
      tipText: { flex: '1 1 auto', minWidth: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      tipDetail: { display: 'block', opacity: 0.78, fontSize: '11px', marginTop: '2px' },
      tipClose: { flex: '0 0 auto', border: 'none', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '14px', lineHeight: 1, padding: '0 2px', cursor: 'pointer' },
      chipTip: { display: 'inline-flex', alignItems: 'flex-start', gap: '4px', maxWidth: '340px', marginLeft: '4px', padding: '2px 6px', borderRadius: '5px', border: '1px solid rgba(217,72,72,0.45)', background: 'rgba(217,72,72,0.12)', color: '#ffb4b4', fontSize: '11px', lineHeight: 1.4, whiteSpace: 'normal', textAlign: 'left', verticalAlign: 'middle' },
      chipTipText: { flex: '1 1 auto', minWidth: 0, whiteSpace: 'normal', wordBreak: 'break-word' },
      chipTipClose: { flex: '0 0 auto', border: 'none', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '12px', lineHeight: 1, padding: '0', cursor: 'pointer' },
      muted: { opacity: 0.65, fontSize: '12px' },
      section: { display: 'flex', flexDirection: 'column', border: '1px solid rgba(128,128,128,0.22)', borderRadius: '10px', background: 'rgba(128,128,128,0.04)', overflow: 'hidden' },
      sectionHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', padding: '10px 14px 4px' },
      sectionTitle: { fontSize: '13px', fontWeight: 600 },
      sectionHint: { fontSize: '12px', opacity: 0.6, lineHeight: 1.5, padding: '0 14px 10px' },
      settingRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px', padding: '10px 14px' },
      settingText: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
      settingTitle: { fontSize: '13px' },
      settingHint: { fontSize: '12px', opacity: 0.6, lineHeight: 1.4 },
      labelWithIcon: { display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0 },
      pickerWrap: { position: 'relative', display: 'inline-flex', alignItems: 'center' },
      selectTrigger: { display: 'inline-flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', minWidth: '132px', height: '28px', padding: '0 8px 0 10px', borderRadius: '6px', border: '1px solid rgba(128,128,128,0.35)', background: 'rgba(128,128,128,0.10)', color: 'inherit', font: 'inherit', fontSize: '12px', lineHeight: '26px', cursor: 'pointer', outline: 'none', boxSizing: 'border-box' },
      selectTriggerDisabled: { opacity: 0.5, cursor: 'not-allowed' },
      selectValue: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      selectChevron: { opacity: 0.55, fontSize: '10px', lineHeight: 1, flexShrink: 0 },
      driverCard: { display: 'flex', flexDirection: 'column', gap: '5px', padding: '9px 14px', borderTop: '1px solid rgba(128,128,128,0.14)' },
      driverCardHead: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px' },
      installedDot: { width: '7px', height: '7px', borderRadius: '50%', display: 'inline-block', flexShrink: 0 },
      tag: { display: 'inline-flex', alignItems: 'center', padding: '1px 7px', fontSize: '11px', borderRadius: '999px', border: '1px solid rgba(128,128,128,0.28)', opacity: 0.8 },
      tagLevel: { display: 'inline-flex', padding: '1px 7px', fontSize: '11px', borderRadius: '999px', border: '1px solid rgba(127,179,255,0.45)', color: '#8cb8ff' },
      countBadge: { fontSize: '11px', opacity: 0.6, padding: '1px 7px', borderRadius: '999px', border: '1px solid rgba(128,128,128,0.28)' },
      builtinTag: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', padding: '1px 7px', fontSize: '11px', borderRadius: '999px', border: '1px solid rgba(128,128,128,0.28)', opacity: 0.75, whiteSpace: 'nowrap' },
      button: { alignSelf: 'flex-start', padding: '4px 12px', fontSize: '12px', borderRadius: '6px', cursor: 'pointer', background: 'transparent', color: 'inherit', border: '1px solid rgba(128,128,128,0.35)' },
      chip: { display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12px', whiteSpace: 'nowrap', flexShrink: 0, lineHeight: 1.2, color: 'inherit' },
      chipLabel: { opacity: 0.6, whiteSpace: 'nowrap', flexShrink: 0 },
      chipSelectWrap: { position: 'relative', display: 'inline-flex', alignItems: 'center' },
      chipSelect: { appearance: 'none', WebkitAppearance: 'none', border: 'none', outline: 'none', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '12px', lineHeight: '20px', height: '20px', padding: '0 14px 0 0', margin: 0, maxWidth: '96px', cursor: 'pointer', flexShrink: 0 },
      chipChevron: { pointerEvents: 'none', opacity: 0.55, fontSize: '10px', lineHeight: 1, marginLeft: '1px' },
      chipTrigger: { display: 'inline-flex', alignItems: 'center', gap: '4px', border: 'none', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '12px', lineHeight: '20px', height: '20px', padding: 0, margin: 0, cursor: 'pointer', whiteSpace: 'nowrap' },
      menu: { position: 'fixed', zIndex: 10000, minWidth: '128px', padding: '4px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.12)', background: 'rgba(38,38,42,0.98)', color: '#e8e8ea', boxShadow: '0 8px 24px rgba(0,0,0,0.45)', display: 'flex', flexDirection: 'column', gap: '1px', fontSize: '12px', colorScheme: 'dark', boxSizing: 'border-box' },
      menuItem: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', padding: '5px 8px', borderRadius: '5px', cursor: 'pointer', whiteSpace: 'nowrap' },
      menuItemActive: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', padding: '5px 8px', borderRadius: '5px', cursor: 'pointer', whiteSpace: 'nowrap', background: 'rgba(255,255,255,0.10)', color: '#ffffff' },
      menuItemDisabled: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', padding: '5px 8px', borderRadius: '5px', opacity: 0.45, cursor: 'not-allowed', whiteSpace: 'nowrap' },
      menuItemCurrent: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', padding: '5px 8px', borderRadius: '5px', cursor: 'default', whiteSpace: 'nowrap', background: 'rgba(255,255,255,0.07)' },
      menuItemCurrentActive: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', padding: '5px 8px', borderRadius: '5px', cursor: 'pointer', whiteSpace: 'nowrap', background: 'rgba(127,179,255,0.22)', color: '#ffffff' },
      menuEmpty: { padding: '5px 8px', opacity: 0.65, whiteSpace: 'nowrap' },
      chipLock: { display: 'inline-flex', alignItems: 'center', gap: '3px', opacity: 0.6, whiteSpace: 'nowrap' },
      chipValue: { opacity: 0.9 },
      chipIssue: { color: '#d94848', fontSize: '11px', cursor: 'help', whiteSpace: 'nowrap' },
    }

    function SettingsSection() {
      const { state, error, hint, busy, load, mutate, dismissError } = useUiState(undefined)
      // Settings is a live view: driver availability and subagent switches can
      // change without a manual refresh button.
      useEffect(() => {
        const timer = setInterval(() => { void load() }, 2000)
        return () => clearInterval(timer)
      }, [load])
      if (state === null) {
        return h('div', { style: styles.page }, (error || hint)
          ? h(ErrorTip, { error, hint, onDismiss: dismissError })
          : 'Loading Agent Runtime…')
      }
      return h('div', { style: styles.page, 'data-agent-runtime-settings': 'true' },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          h('h2', { style: styles.h2 }, 'Agent Runtime'),
          h('p', { style: styles.p }, '统一管理 DSH 会话使用的 Agent Loop 驱动。默认驱动用于新建会话；尚未开始 turn 的会话可切换，开始后自动锁定。'),
        ),
        (error || hint) ? h(ErrorTip, { error, hint, onDismiss: dismissError }) : null,
        h('section', { style: styles.section },
          h('div', { style: styles.settingRow },
            h('div', { style: styles.settingText },
              h('label', { style: styles.settingTitle, htmlFor: 'agent-runtime-dock-default-driver' }, '默认驱动'),
              h('span', { style: styles.settingHint }, '没有显式选择 driver 的新会话使用该驱动'),
            ),
            h(DefaultDriverPicker, {
              drivers: state.drivers,
              value: state.defaultDriver || '',
              busy,
              onChange: (driverId) => { void mutate('default-driver', { driverId }) },
            }),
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
                h(DriverIcon, { driverId: driver.id, size: 16 }),
                h('span', {
                  'data-driver-installed': driver.installed === true ? 'true' : 'false',
                  'aria-label': driver.installed === true ? '已安装' : '未安装',
                  title: driver.installed === true ? '已安装' : '未安装',
                  style: { ...styles.installedDot, background: driver.installed === true ? '#22c55e' : '#6b7280' },
                }),
                h('strong', { style: { fontSize: '13px' } }, driverLabel(driver.id)),
                h('span', { style: styles.tagLevel }, driver.compatLevel || 'L0'),
                h('span', { style: styles.settingHint }, driver.displayName + (driver.version ? ' · v' + driver.version : '')),
                driver.subagentSupported === true
                  ? h('label', {
                      title: '关闭后该驱动不会出现在 subagent_core 的可选 Core 中',
                      style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', opacity: busy ? 0.55 : 0.85, cursor: busy ? 'not-allowed' : 'pointer', whiteSpace: 'nowrap' },
                    },
                      h('input', {
                        type: 'checkbox',
                        checked: driver.subagentEnabled !== false,
                        disabled: busy,
                        'data-subagent-enabled': driver.id,
                        onChange: (event) => { void mutate('subagent-enabled', { driverId: driver.id, enabled: event.target.checked }) },
                      }),
                      '允许作为子代理',
                    )
                  : driver.runtimeKind === 'dsh-native'
                    ? h('span', {
                        'data-subagent-builtin': driver.id,
                        title: '官方内置子代理（spawn / fork），始终可用，不可取消',
                        style: styles.builtinTag,
                      }, '内置子代理')
                    : null,
              ),
              driver.versionSupport
                ? h('div', { style: styles.settingHint, 'data-driver-version-support': driver.id },
                  'CLI 支持范围：' + (driver.versionSupport.verified === false
                    ? (driver.versionSupport.note || '当前不支持任何版本')
                    : (driver.versionSupport.range || '未声明'))
                  + ((driver.versionSupport.testedVersions || []).length > 0
                    ? ' · 已验证：' + driver.versionSupport.testedVersions.join(', ')
                    : ''),
                )
                : null,
              (driver.features || []).length > 0
                ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '4px' } }, driver.features.map((feature) => h('span', { key: feature, style: styles.tag }, feature)))
                : null,
            )),
        ),
        h('span', { style: styles.settingHint }, '状态自动刷新；配置由 Dock 提供，切换在会话开始前生效'),
      )
    }

    function driverLabel(id) { return id === 'native' ? 'dsh' : id }
    // Brand marks from Simple Icons (CC0-1.0), inlined at development time so
    // the client never fetches icon assets or adds a dependency at runtime.
    const DEEPSEEK_ICON_PATH = 'M23.748 4.651c-.254-.124-.364.113-.512.233-.051.04-.094.09-.137.137-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.155-.708-.311-.955-.65-.172-.24-.219-.509-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.094.172.187.129.323-.082.28-.18.553-.266.833-.055.179-.137.218-.328.14a5.5 5.5 0 0 1-1.737-1.179c-.857-.828-1.631-1.743-2.597-2.46a12 12 0 0 0-.689-.47c-.985-.957.13-1.743.387-1.836.27-.098.094-.433-.778-.428-.872.003-1.67.295-2.687.685a3 3 0 0 1-.465.136 9.6 9.6 0 0 0-2.883-.101c-1.885.21-3.39 1.1-4.497 2.622C.082 8.776-.231 10.854.152 13.02c.403 2.284 1.568 4.175 3.36 5.653 1.857 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.132-.284 4.994-1.86.47.234.962.328 1.78.398.629.058 1.235-.031 1.705-.129.735-.155.684-.836.418-.961-2.155-1.004-1.682-.595-2.112-.926 1.095-1.295 2.768-3.598 3.284-6.733.05-.346.115-.834.108-1.114-.004-.171.035-.238.23-.257a4.2 4.2 0 0 0 1.545-.475c1.397-.763 1.96-2.016 2.093-3.517.02-.23-.004-.467-.247-.588M11.58 18.168c-2.088-1.642-3.101-2.183-3.52-2.16-.39.024-.32.472-.234.763.09.288.207.487.371.74.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.168-1.361-.801-2.5-1.86-3.301-3.306-.775-1.393-1.225-2.888-1.299-4.482-.02-.385.094-.522.477-.592a4.7 4.7 0 0 1 1.53-.038c2.131.311 3.946 1.264 5.467 2.774.868.86 1.525 1.887 2.202 2.89.72 1.066 1.494 2.082 2.48 2.915.348.291.626.513.892.677-.802.09-2.14.109-3.055-.615zm1.001-6.44a.306.306 0 0 1 .415-.287.3.3 0 0 1 .113.074.3.3 0 0 1 .086.214c0 .17-.136.307-.308.307a.303.303 0 0 1-.306-.307m3.11 1.596c-.2.081-.4.151-.591.16a1.25 1.25 0 0 1-.798-.254c-.274-.23-.47-.358-.551-.758a1.7 1.7 0 0 1 .015-.588c.07-.327-.007-.537-.238-.727-.188-.156-.426-.199-.689-.199a.6.6 0 0 1-.254-.078.253.253 0 0 1-.114-.358 1 1 0 0 1 .192-.21c.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.392.451.462.576.685.915.176.264.336.536.446.848.066.194-.02.353-.25.45'
    const CLAUDE_ICON_PATH = 'm4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z'
    const OPENCODE_ICON_PATH = 'M22 24H2V0h20zM17 4.8H7v14.4h10z'

    const DRIVER_ICONS = {
      dsh: { fill: '#4D6BFE', path: DEEPSEEK_ICON_PATH },
      claude: { fill: '#D97757', path: CLAUDE_ICON_PATH },
      opencode: { fill: 'currentColor', path: OPENCODE_ICON_PATH },
    }

    function driverIconKey(driverId) {
      if (driverId === 'native' || driverId === 'dsh' || driverId === 'deepseek') return 'dsh'
      if (driverId === 'claude') return 'claude'
      if (driverId === 'opencode') return 'opencode'
      return null
    }

    function DriverIcon({ driverId, size }) {
      const key = driverIconKey(driverId)
      if (key === null) return null
      const dimension = size || 14
      return h('svg', {
        width: dimension,
        height: dimension,
        viewBox: '0 0 24 24',
        fill: DRIVER_ICONS[key].fill,
        'aria-hidden': true,
        focusable: 'false',
        'data-driver-icon': key,
        style: { display: 'block', flexShrink: 0 },
      }, h('path', { d: DRIVER_ICONS[key].path }))
    }

    function ErrorTip({ error, hint, onDismiss, compact }) {
      if (!error && !hint) return null
      const mainText = hint || error || ''
      const detailText = hint && error && error !== hint ? error : ''
      return h('div', {
        role: 'alert',
        'data-agent-runtime-error-tip': 'true',
        style: compact ? styles.chipTip : styles.tip,
      },
        h('span', { style: compact ? styles.chipTipText : styles.tipText },
          h('span', null, mainText),
          detailText ? h('span', { style: styles.tipDetail }, detailText) : null,
        ),
        onDismiss ? h('button', {
          type: 'button',
          'aria-label': '关闭错误提示',
          title: '关闭',
          style: compact ? styles.chipTipClose : styles.tipClose,
          onClick: onDismiss,
        }, '×') : null,
      )
    }

    function DefaultDriverPicker({ drivers, value, busy, onChange }) {
      const [open, setOpen] = useState(false)
      const [activeIndex, setActiveIndex] = useState(-1)
      const [menuPos, setMenuPos] = useState(null)
      const triggerRef = React.useRef(null)
      const menuRef = React.useRef(null)
      const currentLabel = driverLabel(value) || '—'
      useEffect(() => {
        if (!open) return undefined
        const onDown = (event) => {
          if (menuRef.current !== null && menuRef.current.contains(event.target)) return
          if (triggerRef.current !== null && triggerRef.current.contains(event.target)) return
          setOpen(false)
        }
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          setOpen(false)
          if (triggerRef.current !== null && typeof triggerRef.current.focus === 'function') triggerRef.current.focus()
        }
        document.addEventListener('pointerdown', onDown)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('pointerdown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [open])
      useEffect(() => { if (busy) setOpen(false) }, [busy])
      const close = (refocus) => {
        setOpen(false)
        if (refocus && triggerRef.current !== null && typeof triggerRef.current.focus === 'function') triggerRef.current.focus()
      }
      const openMenu = () => {
        const rect = triggerRef.current && typeof triggerRef.current.getBoundingClientRect === 'function'
          ? triggerRef.current.getBoundingClientRect() : null
        if (rect !== null) {
          const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
          const vh = typeof window !== 'undefined' ? window.innerHeight : 768
          const menuHeight = Math.max(1, drivers.length) * 29 + 12
          const width = Math.max(rect.width, 160)
          const left = Math.max(6, Math.min(rect.left, vw - width - 6))
          const top = rect.bottom + 6 + menuHeight <= vh ? rect.bottom + 6 : Math.max(6, rect.top - menuHeight - 6)
          setMenuPos({ left, top, width })
        } else setMenuPos(null)
        const index = drivers.findIndex((driver) => driver.id === value)
        setActiveIndex(index >= 0 ? index : 0)
        setOpen(true)
      }
      const choose = (driverId) => {
        if (busy || driverId === undefined || driverId === null) return
        close(true)
        if (driverId !== value) onChange(driverId)
      }
      const onTriggerKeyDown = (event) => {
        if (busy) return
        const key = event.key
        if (!open) {
          if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Enter' || key === ' ') {
            event.preventDefault()
            openMenu()
          }
          return
        }
        if (key === 'Escape') { event.preventDefault(); close(true); return }
        if (key === 'Tab') { setOpen(false); return }
        if (key === 'ArrowDown' || key === 'ArrowUp') {
          event.preventDefault()
          if (drivers.length === 0) return
          const delta = key === 'ArrowDown' ? 1 : -1
          setActiveIndex((index) => {
            const base = index < 0 ? 0 : index
            return (base + delta + drivers.length) % drivers.length
          })
          return
        }
        if (key === 'Home' || key === 'End') {
          event.preventDefault()
          if (drivers.length > 0) setActiveIndex(key === 'Home' ? 0 : drivers.length - 1)
          return
        }
        if (key === 'Enter' || key === ' ') {
          event.preventDefault()
          const active = drivers[activeIndex] !== undefined ? drivers[activeIndex] : drivers.find((driver) => driver.id === value)
          if (active !== undefined) choose(active.id)
        }
      }
      const inlineMenu = open ? h('div', {
        ref: menuRef,
        id: 'agent-runtime-dock-default-driver-menu',
        role: 'listbox',
        'aria-label': '默认驱动',
        style: menuPos !== null
          ? { ...styles.menu, left: menuPos.left, top: menuPos.top, width: menuPos.width, minWidth: menuPos.width }
          : { ...styles.menu, left: 0, top: 0 },
      }, drivers.length === 0
        ? h('div', { style: styles.menuEmpty }, 'No driver is registered')
        : drivers.map((driver, index) => {
          const current = driver.id === value
          const active = index === activeIndex
          return h('div', {
            key: driver.id,
            id: 'agent-runtime-dock-default-driver-option-' + driver.id,
            role: 'option',
            'aria-selected': current,
            'data-active': active ? 'true' : undefined,
            onMouseEnter: () => setActiveIndex(index),
            onMouseDown: (event) => { event.preventDefault() },
            onClick: () => choose(driver.id),
            style: current
              ? (active ? styles.menuItemCurrentActive : styles.menuItemCurrent)
              : (active ? styles.menuItemActive : styles.menuItem),
          }, h('span', { style: styles.labelWithIcon },
            h(DriverIcon, { driverId: driver.id }),
            h('span', null, driverLabel(driver.id)),
          ), current ? h('span', { 'aria-hidden': true }, '✓') : null)
        })) : null
      const menu = inlineMenu === null ? null : (ReactDOM !== null && typeof ReactDOM.createPortal === 'function' && typeof document !== 'undefined'
        ? ReactDOM.createPortal(inlineMenu, document.body)
        : inlineMenu)
      return h('div', { style: styles.pickerWrap },
        h('button', {
          ref: triggerRef,
          id: 'agent-runtime-dock-default-driver',
          type: 'button',
          style: busy ? { ...styles.selectTrigger, ...styles.selectTriggerDisabled } : styles.selectTrigger,
          'aria-haspopup': 'listbox',
          'aria-expanded': open ? 'true' : 'false',
          'aria-controls': open ? 'agent-runtime-dock-default-driver-menu' : undefined,
          'aria-activedescendant': open && activeIndex >= 0 && drivers[activeIndex] !== undefined
            ? 'agent-runtime-dock-default-driver-option-' + drivers[activeIndex].id
            : undefined,
          'aria-label': '默认驱动：' + currentLabel,
          disabled: busy,
          onClick: () => { if (open) close(true); else openMenu() },
          onKeyDown: onTriggerKeyDown,
        },
          h('span', { style: styles.labelWithIcon },
            h(DriverIcon, { driverId: value }),
            h('span', { style: styles.selectValue }, currentLabel),
          ),
          h('span', { style: styles.selectChevron, 'aria-hidden': true }, '▾'),
        ),
        menu,
      )
    }

    function LockIcon() {
      return h('svg', {
        width: 11, height: 11, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2,
        'aria-hidden': true, style: { display: 'block' },
      }, h('rect', { x: 4, y: 11, width: 16, height: 10, rx: 2 }), h('path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' }))
    }

    function SessionDriverChip({ sessionId }) {
      const { state, error, hint, busy, load, mutate, dismissError } = useUiState(sessionId)
      const [open, setOpen] = useState(false)
      const [menuPos, setMenuPos] = useState(null)
      const triggerRef = React.useRef(null)
      const menuRef = React.useRef(null)
      // DSH does not notify us when a turn starts; poll lightly so the chip
      // turns into its locked state right after the first message is sent.
      useEffect(() => {
        const timer = setInterval(() => { void load() }, 2000)
        return () => clearInterval(timer)
      }, [load])
      const lockedNow = state !== null && state !== undefined && state.session !== null && state.session !== undefined && state.session.locked === true
      useEffect(() => { if (lockedNow) { setOpen(false); setMenuPos(null) } }, [lockedNow])
      useEffect(() => {
        if (!open) return undefined
        const onDown = (event) => {
          if (menuRef.current !== null && menuRef.current.contains(event.target)) return
          if (triggerRef.current !== null && triggerRef.current.contains(event.target)) return
          setOpen(false)
        }
        const onKey = (event) => { if (event.key === 'Escape') setOpen(false) }
        document.addEventListener('pointerdown', onDown)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('pointerdown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [open])
      if (state === null || state.session === null || state.session === undefined) return null
      const session = state.session
      const locked = session.locked === true
      const value = locked
        ? (session.effectiveDriver || '')
        : (session.selectedDriver || session.bindingDriver || state.defaultDriver || '')
      const label = driverLabel(value) || '—'
      const toggle = () => {
        if (open) { setOpen(false); return }
        const rect = triggerRef.current && typeof triggerRef.current.getBoundingClientRect === 'function'
          ? triggerRef.current.getBoundingClientRect() : null
        if (rect !== null) {
          const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
          const vh = typeof window !== 'undefined' ? window.innerHeight : 768
          const menuHeight = state.drivers.length * 28 + 14
          const top = rect.bottom + 6 + menuHeight <= vh ? rect.bottom + 6 : Math.max(6, rect.top - menuHeight - 6)
          setMenuPos({ left: Math.max(6, Math.min(rect.left, vw - 172)), top })
        } else setMenuPos(null)
        setOpen(true)
      }
      const choose = (driverId) => {
        if (locked) return
        setOpen(false)
        if (driverId === value) return
        void mutate('session-driver', { sessionId, driverId })
      }
      const inlineMenu = open ? h('div', {
        ref: menuRef,
        role: 'listbox',
        'aria-label': 'Agent Loop drivers',
        style: { ...styles.menu, left: menuPos ? menuPos.left : 0, top: menuPos ? menuPos.top : 0 },
      }, state.drivers.map((driver) => {
        const current = driver.id === value
        return h('div', {
          key: driver.id,
          role: 'option',
          'aria-selected': current,
          'aria-disabled': locked && !current ? 'true' : undefined,
          onClick: () => choose(driver.id),
          style: current ? styles.menuItemCurrent : (locked ? styles.menuItemDisabled : styles.menuItem),
        }, h('span', { style: styles.labelWithIcon },
          h(DriverIcon, { driverId: driver.id }),
          h('span', null, driverLabel(driver.id)),
        ), current ? h('span', { 'aria-hidden': true }, '✓') : null)
      })) : null
      const menu = inlineMenu === null ? null : (ReactDOM !== null && typeof ReactDOM.createPortal === 'function' && typeof document !== 'undefined'
        ? ReactDOM.createPortal(inlineMenu, document.body)
        : inlineMenu)
      return h('span', {
        style: styles.chip,
        'data-agent-runtime-session-driver': 'true',
        'data-locked': locked ? 'true' : undefined,
        title: error || (locked ? ('Agent Loop 已锁定：' + label) : '选择 Agent Loop 驱动'),
      },
        h('button', {
          ref: triggerRef,
          type: 'button',
          style: styles.chipTrigger,
          'aria-haspopup': 'listbox',
          'aria-expanded': open ? 'true' : 'false',
          'aria-label': locked ? ('Agent Loop 已锁定：' + label) : 'Agent Loop driver',
          disabled: busy,
          onClick: toggle,
        },
          locked ? h('span', { style: styles.chipLock, 'aria-hidden': true }, LockIcon()) : null,
          h(DriverIcon, { driverId: value }),
          h('span', { style: styles.chipValue }, label),
          h('span', { style: styles.chipChevron, 'aria-hidden': true }, '▾'),
        ),
        error ? h('span', { style: styles.chipIssue, title: error, 'aria-hidden': true }, '⚠') : null,
        (error || hint) ? h(ErrorTip, { error, hint, compact: true, onDismiss: dismissError }) : null,
        menu,
      )
    }
    return {
      inject: ['slots', 'sessions'],
      apply(ctx) {
        projectionGuardInstalled = installProjectionStoreGuard(ctx)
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
