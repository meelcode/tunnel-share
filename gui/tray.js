import { Menu, Tray, nativeImage, shell } from 'electron'
import { formatVersionLabel, trayMenuTemplate } from './tray-menu.js'
import { combineTrayStates, trayStateForEvent } from './tray-status.js'

export function createTray({
  iconPath,
  version,
  update,
  onShow,
  onQuit,
  onStop,
  onCopyLink,
  onCheckUpdate,
}) {
  const tray = new Tray(nativeImage.createFromPath(iconPath))
  const tabs = new Map()
  let state = combineTrayStates([])
  let updateInfo = {
    status: 'idle',
    currentVersion: version,
    latestVersion: null,
    updateAvailable: false,
    releaseUrl: null,
    ...update,
  }

  const render = () => {
    const base = version ? `Tunnel Share ${formatVersionLabel(version)}` : 'Tunnel Share'
    const updateLabel = updateInfo?.updateAvailable && updateInfo.latestVersion
      ? ` — update ${formatVersionLabel(updateInfo.latestVersion)} available`
      : ''
    tray.setToolTip(`${base}${updateLabel} — ${state.status}`)
    tray.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate(state, {
      version,
      update: updateInfo,
      onShow,
      onQuit,
      onStop: () => onStop([...tabs].filter(([, tab]) => tab.sharing).map(([id]) => id)),
      onCopyLink,
      onCheckUpdate,
      onOpenLink: (url) => {
        shell.openExternal(url).catch(() => {})
      },
    })))
  }

  tray.on('click', onShow)
  render()

  return {
    update(id, event) {
      const previous = tabs.get(id) ?? { status: 'Ready', sharing: false, link: null }
      const next = { ...trayStateForEvent(previous, event), name: event.type === 'ready' ? event.name : previous.name }
      if (next.status === previous.status && next.sharing === previous.sharing && next.link === previous.link) return
      // Keep the most recently changed tab last: the menu shows its status.
      tabs.delete(id)
      tabs.set(id, next)
      state = combineTrayStates(tabs.values())
      render()
    },
    remove(id) {
      if (!tabs.delete(id)) return
      state = combineTrayStates(tabs.values())
      render()
    },
    setUpdateInfo(info) {
      updateInfo = { ...updateInfo, ...info }
      render()
    },
    destroy() {
      tray.destroy()
    },
  }
}
