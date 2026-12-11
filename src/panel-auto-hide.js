(function (root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  else api.installAutoHidePanels(root)
})(typeof globalThis === 'object' ? globalThis : this, function createAutoHidePanelApi() {
  'use strict'

  const PROTECTED_REVEAL = '.composer, .coding-cli-composer, .terminal-drawer, .terminal-surface, .xterm'
  const PANEL_COPY = {
    en: { left: 'Show sidebar', hideLeft: 'Hide sidebar' },
    'zh-CN': { left: '显示左侧栏', hideLeft: '收起左侧栏' },
  }

  function panelCopy(language) {
    return PANEL_COPY[String(language).toLowerCase().startsWith('zh') ? 'zh-CN' : 'en']
  }

  function shouldSuppressEdgeReveal(elements) {
    return Array.from(elements || []).some((element) =>
      element && typeof element.closest === 'function' && element.closest(PROTECTED_REVEAL))
  }

  function installAutoHidePanels(root) {
    const document = root.document
    if (!document || document.documentElement.dataset.aioAutoHidePanels === 'true') return
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', () => installAutoHidePanels(root), { once: true })
      return
    }
    document.documentElement.dataset.aioAutoHidePanels = 'true'
    let app
    let sidebar
    let inspector
    let leftVisible = document.querySelector('meta[name="aio-sidebar-visible"]')?.content !== 'false'
    let rightVisible = false
    let rightInside = false
    let pointerX = -1
    let pointerY = -1
    let rightKeyboardInside = false
    let keyboardNavigation = false
    let interactionGeneration = 0
    let pendingFocusRestore
    const wired = new WeakSet()
    const wiredToggles = new WeakSet()
    const mountRequested = new Set()

    const updateLocalizedControls = () => {
      const copy = panelCopy(document.documentElement.lang)
      leftToggle.setAttribute('aria-label', leftVisible ? copy.hideLeft : copy.left)
      leftToggle.title = leftVisible ? copy.hideLeft : copy.left
    }

    const createLeftToggle = () => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'icon-button icon-button--regular aio-panel-toggle-left'
      button.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/></svg>'
      return button
    }
    const leftToggle = createLeftToggle()
    let rightToggle
    let internalToggleClick = false
    updateLocalizedControls()
    leftToggle.addEventListener('click', () => {
      leftVisible = !leftVisible
      updateLocalizedControls()
      refresh()
      root.dispatchEvent(new root.CustomEvent('aio:sidebar-visibility', { detail: leftVisible }))
    })

    const setPanel = (panel, visible) => {
      if (!panel) return
      panel.classList.toggle('aio-panel-hidden', !visible)
      if (panel.inert !== !visible) panel.inert = !visible
      if (panel.getAttribute('aria-hidden') !== String(!visible)) panel.setAttribute('aria-hidden', String(!visible))
      const toggle = panel === sidebar ? leftToggle : panel === inspector ? rightToggle : undefined
      if (toggle) {
        toggle.setAttribute('aria-expanded', String(visible))
        toggle.classList.toggle('is-active', visible)
      }
    }

    const pointInside = (panel) => {
      if (!panel || panel.classList.contains('aio-panel-hidden')) return false
      const rect = panel.getBoundingClientRect()
      return pointerX >= rect.left && pointerX <= rect.right
        && pointerY >= rect.top && pointerY <= rect.bottom
    }

    const toolbarToggle = (side) => {
      if (!app) return
      if (side === 'left') return app.querySelector('.title-toolbar__nav button:not(.aio-panel-toggle-left)')
      const actions = app.querySelectorAll('.title-toolbar__actions button')
      return actions.length > 1 ? actions[1] : undefined
    }

    const requestPanel = (side) => {
      if ((side === 'left' ? sidebar : inspector)) return
      if (mountRequested.has(side)) return
      const toggle = toolbarToggle(side)
      if (!toggle) return
      mountRequested.add(side)
      const focused = document.activeElement
      const generation = interactionGeneration
      pendingFocusRestore = { focused, generation, expires: Date.now() + 500 }
      internalToggleClick = true
      try { toggle.click() } finally { internalToggleClick = false }
      if (document.activeElement === toggle) {
        if (focused && focused !== document.body && typeof focused.focus === 'function') focused.focus({ preventScroll: true })
        else toggle.blur()
      }
      const restoreFocus = () => {
        if (generation !== interactionGeneration) return
        if (focused && focused !== document.body && focused.isConnected && typeof focused.focus === 'function') {
          if (document.hasFocus?.() === false) return
          focused.focus({ preventScroll: true })
        } else if (document.activeElement?.closest?.('.title-toolbar, .inspector')) {
          document.activeElement.blur?.()
        }
      }
      for (const delay of [0, 50, 200]) root.setTimeout(restoreFocus, delay)
      root.setTimeout(() => {
        if (pendingFocusRestore?.generation === generation) pendingFocusRestore = undefined
      }, 500)
      root.setTimeout(() => mountRequested.delete(side), 500)
    }

    const showInspector = () => {
      if (rightVisible && inspector) return
      rightVisible = true
      if (!inspector) requestPanel('right')
      const focused = document.activeElement
      const generation = interactionGeneration
      refresh()
      if (inspector) root.setTimeout(() => {
        if (generation !== interactionGeneration || !inspector?.contains(document.activeElement)
          || document.activeElement === focused) return
        if (focused && focused !== document.body && focused.isConnected && typeof focused.focus === 'function') {
          if (document.hasFocus?.() !== false) focused.focus({ preventScroll: true })
        } else {
          document.activeElement.blur?.()
        }
      }, 0)
    }

    const hideInspector = () => {
      if (!rightVisible || rightInside || pointInside(inspector) || rightKeyboardInside) return
      rightVisible = false
      refresh()
    }

    const wireInspector = (panel) => {
      if (!panel || wired.has(panel)) return
      wired.add(panel)
      panel.addEventListener('pointerenter', () => { rightInside = true; showInspector() })
      panel.addEventListener('pointerleave', (event) => {
        if (event.relatedTarget === rightToggle) return
        rightInside = false
        root.setTimeout(hideInspector, 0)
      })
      panel.addEventListener('focusin', showInspector)
      panel.addEventListener('focusout', (event) => {
        if (panel.contains(event.relatedTarget)) return
        rightKeyboardInside = false
        root.setTimeout(hideInspector, 0)
      })
    }

    const wireInspectorToggle = (button) => {
      if (wiredToggles.has(button)) return
      wiredToggles.add(button)
      button.addEventListener('pointerenter', () => { if (button === rightToggle) showInspector() })
      button.addEventListener('focus', () => {
        if (button !== rightToggle) return
        if (keyboardNavigation) rightKeyboardInside = true
        showInspector()
      })
      button.addEventListener('click', (event) => {
        if (button !== rightToggle || internalToggleClick) return
        event.preventDefault()
        event.stopImmediatePropagation()
        showInspector()
      }, true)
      button.addEventListener('pointerleave', () => {
        const generation = interactionGeneration
        root.setTimeout(() => {
          if (button !== rightToggle || !button.isConnected || generation !== interactionGeneration
            || button.matches(':hover') || inspector?.matches(':hover')) return
          hideInspector()
        }, 320)
      })
      button.addEventListener('blur', (event) => {
        if (inspector?.contains(event.relatedTarget)) return
        rightKeyboardInside = false
        root.setTimeout(hideInspector, 0)
      })
    }

    const ensureToolbarToggles = () => {
      const nav = app?.querySelector('.title-toolbar__nav')
      if (nav && nav.firstElementChild !== leftToggle) nav.prepend(leftToggle)
      const actions = app?.querySelectorAll('.title-toolbar__actions button')
      const candidate = actions && actions.length > 1 ? actions[1] : undefined
      const inspectorIcon = candidate?.querySelector('path[d*="15 3v18"]')
      const sessionView = !app?.querySelector('.workbench-page')
      if (candidate && sessionView && inspectorIcon && !candidate.classList.contains('aio-close-subpage')) {
        if (rightToggle && rightToggle !== candidate) rightToggle.classList.remove('aio-panel-toggle-right')
        rightToggle = candidate
        rightToggle.classList.add('aio-panel-toggle-right')
        wireInspectorToggle(rightToggle)
      } else if (rightToggle) {
        rightToggle.classList.remove('aio-panel-toggle-right')
        rightToggle = undefined
      }
    }

    function refresh() {
      app = document.querySelector('.app-shell')
      if (!app) return
      app.classList.add('aio-auto-hide-panels')
      ensureToolbarToggles()
      app.classList.toggle('aio-sidebar-open', leftVisible)
      const workbench = app.querySelector(':scope > .workbench')
      if (workbench?.hasAttribute('inert')) workbench.removeAttribute('inert')
      sidebar = app.querySelector(':scope > .auto-hide-panel--sidebar, :scope > .sidebar')
      const nextInspector = app.querySelector('.auto-hide-panel--inspector, .inspector')
      if (inspector && !nextInspector) rightVisible = false
      inspector = nextInspector
      if (sidebar) mountRequested.delete('left')
      if (inspector) mountRequested.delete('right')
      if (!sidebar && leftVisible) requestPanel('left')
      leftToggle.setAttribute('aria-expanded', String(leftVisible))
      leftToggle.classList.toggle('is-active', leftVisible)
      wireInspector(inspector)
      setPanel(sidebar, leftVisible)
      setPanel(inspector, rightVisible)
    }

    root.addEventListener('pointermove', (event) => {
      pointerX = event.clientX
      pointerY = event.clientY
      rightInside = pointInside(inspector)
      const protectedTarget = event.target?.closest?.(PROTECTED_REVEAL)
        || shouldSuppressEdgeReveal(document.elementsFromPoint?.(event.clientX, event.clientY))
      if (!rightVisible) return
      if (protectedTarget && !rightInside) {
        rightVisible = false
        refresh()
        return
      }
      root.setTimeout(() => {
        rightInside = pointInside(inspector)
        if (!rightToggle?.matches(':hover')) hideInspector()
      }, 320)
    }, true)

    const leaveWorkbench = () => {
      rightInside = false
      if (!rightVisible) return
      rightVisible = false
      refresh()
    }
    root.addEventListener('blur', leaveWorkbench)
    document.addEventListener('mouseleave', leaveWorkbench)
    root.addEventListener('pointerout', (event) => {
      if (!event.relatedTarget) leaveWorkbench()
    }, true)
    root.addEventListener('pointerdown', (event) => {
      keyboardNavigation = false
      interactionGeneration++
    }, true)
    root.addEventListener('keydown', (event) => {
      keyboardNavigation = event.key === 'Tab'
      interactionGeneration++
    }, true)
    root.addEventListener('focusin', (event) => {
      const pending = pendingFocusRestore
      if (!pending || pending.generation !== interactionGeneration || pending.expires < Date.now()) return
      if (!event.target?.closest?.('.title-toolbar, .inspector')) return
      if (pending.focused && pending.focused !== document.body && pending.focused.isConnected
        && typeof pending.focused.focus === 'function') {
        pending.focused.focus({ preventScroll: true })
      } else {
        event.target.blur?.()
      }
    }, true)

    const observer = new root.MutationObserver((records) => {
      const relevant = records.some((record) => record.type === 'attributes'
        || [...record.addedNodes, ...record.removedNodes].some((node) => node.nodeType === 1
          && (node.matches?.('.app-shell, .sidebar, .inspector, .workbench, .title-toolbar')
            || node.matches?.('.workbench-page')
            || node.querySelector?.('.app-shell, .sidebar, .inspector, .workbench, .workbench-page, .title-toolbar'))))
      if (relevant) refresh()
    })
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['inert'] })
    const localeObserver = new root.MutationObserver(updateLocalizedControls)
    localeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] })
    refresh()
    return () => {
      observer.disconnect()
      localeObserver.disconnect()
      leftToggle.remove()
      rightToggle?.classList.remove('aio-panel-toggle-right')
      sidebar?.classList.remove('aio-panel-hidden')
      inspector?.classList.remove('aio-panel-hidden')
      app?.classList.remove('aio-auto-hide-panels', 'aio-sidebar-open')
      delete document.documentElement.dataset.aioAutoHidePanels
    }
  }

  return { installAutoHidePanels, panelCopy, shouldSuppressEdgeReveal }
})
