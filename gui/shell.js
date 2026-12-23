import { ICONS } from './icons.js'
import { shortcutFor } from './shortcuts.js'

const bridge = window.tunnelShare
const $ = (selector) => document.querySelector(selector)

// What closing a tab interrupts, by the state its page reports.
const INTERRUPTS = {
  busy: { title: 'Cancel this transfer?', text: 'It is still running. Closing the tab cancels it.', action: 'Cancel and close' },
  ready: { title: 'Stop sharing?', text: 'Nobody has opened the link yet. Closing the tab turns the link off.', action: 'Stop and close' },
  sending: { title: 'Stop the download?', text: 'The recipient is downloading right now. Closing the tab breaks it off, and the link cannot be used again.', action: 'Stop and close' },
}
const STATE_LABELS = { busy: 'in progress', ready: 'link active', sending: 'sending', done: 'finished', error: 'needs attention' }
const STATE_ICONS = { done: ICONS.check, error: ICONS.close, ready: ICONS.link }

const tabs = new Map()
let active
let created = 0
let closing
let toastTimer
let diagnostics

for (const element of document.querySelectorAll('[data-icon]')) element.innerHTML = ICONS[element.dataset.icon]

function errorText(error) {
  return String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

/** The bridge as one tab sees it: every call and event belongs to that tab. */
window.connectTab = (frame) => {
  const tab = [...tabs.values()].find((candidate) => candidate.view.contentWindow === frame)
  if (!tab) throw new Error('Unknown tab.')
  tab.listeners = []
  tab.fileListeners = []
  // Key presses stay inside the focused page, so every page listens for them.
  frame.addEventListener('keydown', onShortcut)
  return {
    chooseFiles: bridge.chooseFiles,
    chooseFolder: bridge.chooseFolder,
    chooseVolume: bridge.chooseVolume,
    inspect: bridge.inspect,
    inspectVolume: bridge.inspectVolume,
    pathForFile: bridge.pathForFile,
    copy: bridge.copy,
    generatePassword: bridge.generatePassword,
    config: bridge.config,
    share: (options) => bridge.share(tab.id, options),
    receive: (options) => bridge.receive(tab.id, options),
    decrypt: (options) => bridge.decrypt(tab.id, options),
    stop: () => bridge.stop(tab.id),
    diagnostics: ({ refresh = false } = {}) => {
      // The check starts a process, so tabs share one result.
      if (refresh || !diagnostics) {
        diagnostics = bridge.diagnostics()
        diagnostics.catch(() => { diagnostics = undefined })
      }
      return diagnostics
    },
    initialFile: async () => tab.selected ?? null,
    onEvent: (callback) => tab.listeners.push(callback),
    onOpenFile: (callback) => tab.fileListeners.push(callback),
    saveDiagnostics,
    openTab: (selected) => { openTab({ selected }) },
    report: (status) => update(tab, status),
  }
}

function openTab({ selected } = {}) {
  created += 1
  const id = `tab-${created}`
  const element = document.createElement('div')
  element.className = 'tab'
  element.innerHTML = `
    <button class="tab-button" type="button" role="tab" id="${id}" aria-controls="${id}-view">
      <span class="tab-state" aria-hidden="true"></span><span class="tab-title"></span>
    </button>
    <button class="tab-close" type="button" tabindex="-1" title="Close tab (Ctrl+W)">${ICONS.close}</button>`
  const view = document.createElement('iframe')
  view.id = `${id}-view`
  view.className = 'view'
  view.setAttribute('role', 'tabpanel')
  view.setAttribute('aria-labelledby', id)
  const tab = { id, element, view, selected, listeners: [], fileListeners: [], state: 'idle', title: '' }
  tabs.set(id, tab)

  element.addEventListener('mousedown', (event) => { if (event.button === 1) event.preventDefault() })
  element.addEventListener('auxclick', (event) => { if (event.button === 1) requestClose(tab) })
  element.querySelector('.tab-button').addEventListener('click', () => activate(tab))
  element.querySelector('.tab-close').addEventListener('click', () => requestClose(tab))
  $('#tabs').append(element)
  view.src = 'tab.html'
  $('#views').append(view)
  view.addEventListener('load', () => { if (active === tab) view.contentWindow.focus() })
  update(tab, { title: 'New transfer', state: 'idle' })
  activate(tab)
  return tab
}

function update(tab, { title, state, ratio, vacant }) {
  if (vacant !== undefined) tab.vacant = vacant
  if (title !== undefined) tab.title = title
  if (state !== undefined) {
    if (state !== tab.state) tab.element.querySelector('.tab-state').innerHTML = STATE_ICONS[state] ?? ''
    tab.state = state
    tab.element.dataset.state = state
  }
  const percent = ratio === undefined ? '' : `${Math.floor(ratio * 100)}%`
  const indicator = tab.element.querySelector('.tab-state')
  indicator.style.setProperty('--ratio', ratio ?? 0)
  indicator.classList.toggle('measured', ratio !== undefined)
  tab.element.querySelector('.tab-title').textContent = tab.title
  const status = [STATE_LABELS[tab.state], percent].filter(Boolean).join(' ')
  tab.element.title = status ? `${tab.title} (${status})` : tab.title
  tab.element.querySelector('.tab-button').setAttribute('aria-label', tab.element.title)
  tab.element.querySelector('.tab-close').setAttribute('aria-label', `Close ${tab.title}`)
}

function activate(tab) {
  active = tab
  for (const other of tabs.values()) {
    const selected = other === tab
    other.view.hidden = !selected
    other.element.classList.toggle('active', selected)
    const button = other.element.querySelector('.tab-button')
    button.setAttribute('aria-selected', String(selected))
    button.tabIndex = selected ? 0 : -1
  }
  tab.element.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  if (!$('#tabs').contains(document.activeElement)) tab.view.contentWindow?.focus()
}

function requestClose(tab) {
  const warning = INTERRUPTS[tab.state]
  if (!warning) return closeTab(tab)
  activate(tab)
  closing = tab
  $('#confirm-title').textContent = warning.title
  $('#confirm-text').textContent = warning.text
  $('#confirm-close').textContent = warning.action
  if (!$('#confirm').open) $('#confirm').showModal()
  $('#confirm-keep').focus()
}

function closeTab(tab) {
  if (!tabs.has(tab.id)) return
  const order = [...tabs.values()]
  const index = order.indexOf(tab)
  tabs.delete(tab.id)
  tab.element.remove()
  tab.view.remove()
  bridge.closeTab(tab.id).catch(() => {})
  if (!tabs.size) openTab()
  else if (active === tab) activate(order[index + 1] ?? order[index - 1])
}

function step(offset) {
  const order = [...tabs.values()]
  activate(order[(order.indexOf(active) + offset + order.length) % order.length])
}

function openFile(selected) {
  if (!selected) return
  if (active?.vacant && active.fileListeners.length) {
    for (const listener of active.fileListeners) listener(selected)
  } else openTab({ selected })
}

function showToast(text, isError = false) {
  const toast = $('#toast')
  toast.textContent = text
  toast.hidden = !text
  toast.classList.toggle('error', isError)
  clearTimeout(toastTimer)
  if (text) toastTimer = setTimeout(() => { toast.hidden = true }, 12_000)
}

function setMenu(open) {
  $('#menu').hidden = !open
  $('#menu-backdrop').hidden = !open
  $('#menu-button').setAttribute('aria-expanded', String(open))
  if (open) $('#menu .menu-item:not([hidden])').focus()
}

function formatVersion(value) {
  const text = String(value ?? '').trim().replace(/^v/i, '')
  return text && `v${text}`
}

function applyUpdateStatus(info) {
  const version = info?.version ?? info?.currentVersion
  if (version) $('#app-version').textContent = `Tunnel Share ${formatVersion(version)}`
  const release = info?.update ?? info
  const available = Boolean(release?.updateAvailable && release.latestVersion)
  $('#update-link').hidden = !available
  $('#menu-button').classList.toggle('has-update', available)
  $('#menu-button').title = available ? 'Menu (update available)' : 'Menu'
  if (available) $('#update-link').textContent = `Download ${formatVersion(release.latestVersion)}`
}

bridge.onEvent((id, event) => {
  for (const listener of tabs.get(id)?.listeners ?? []) listener(event)
})
bridge.onOpenFile(openFile)
bridge.onActivateTab((id) => { if (tabs.has(id)) activate(tabs.get(id)) })
bridge.onUpdateStatus(applyUpdateStatus)
window.addEventListener('keydown', onShortcut)

function onShortcut(event) {
  const shortcut = shortcutFor(event)
  if (!shortcut) return
  event.preventDefault()
  if (event.repeat || $('#confirm').open) return
  setMenu(false)
  if (shortcut === 'new') openTab()
  else if (shortcut === 'close') requestClose(active)
  else if (shortcut === 'next') step(1)
  else if (shortcut === 'previous') step(-1)
  else {
    // As in browsers, 9 is the last tab.
    const order = [...tabs.values()]
    const tab = shortcut === 9 ? order.at(-1) : order[shortcut - 1]
    if (tab) activate(tab)
  }
}

$('#tabs').addEventListener('keydown', (event) => {
  const offset = { ArrowRight: 1, ArrowLeft: -1 }[event.key]
  if (offset) {
    event.preventDefault()
    step(offset)
    active.element.querySelector('.tab-button').focus()
  } else if (event.key === 'Delete') requestClose(active)
})
$('#tabs').addEventListener('wheel', (event) => { $('#tabs').scrollLeft += event.deltaY }, { passive: true })
$('#new-tab').addEventListener('click', () => {
  openTab()
  $('#new-tab').blur()
})
$('#menu-button').addEventListener('click', () => setMenu($('#menu').hidden))
$('#menu-backdrop').addEventListener('click', () => setMenu(false))
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || $('#menu').hidden) return
  setMenu(false)
  $('#menu-button').focus()
})
$('#update-link').addEventListener('click', () => {
  setMenu(false)
  bridge.openUpdate().catch(() => {})
})
async function saveDiagnostics() {
  setMenu(false)
  if ($('#save-diagnostics').disabled) return
  $('#save-diagnostics').disabled = true
  try {
    const saved = await bridge.saveDiagnostics()
    if (saved) showToast(`Diagnostics saved: ${saved.path}`)
  } catch (error) {
    showToast(`Could not save diagnostics: ${errorText(error)}`, true)
  } finally {
    $('#save-diagnostics').disabled = false
  }
}
$('#save-diagnostics').addEventListener('click', saveDiagnostics)
$('#confirm-keep').addEventListener('click', () => $('#confirm').close())
$('#confirm-close').addEventListener('click', () => {
  $('#confirm').close()
  closeTab(closing)
})
for (const type of ['dragover', 'drop']) document.addEventListener(type, (event) => event.preventDefault())

bridge.appInfo().then(applyUpdateStatus).catch(() => {})
bridge.initialFile().catch(() => null).then((selected) => openTab({ selected }))
