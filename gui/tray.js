import { Menu, Tray, nativeImage, shell } from 'electron'
import { formatVersionLabel, trayMenuTemplate } from './tray-menu.js'
import { trayStateForEvent } from './tray-status.js'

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
  let state = { status: 'Ready', sharing: false, link: null }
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
      onStop,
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
    update(event) {
      const next = trayStateForEvent(state, event)
      if (next.status === state.status && next.sharing === state.sharing && next.link === state.link) return
      state = next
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
