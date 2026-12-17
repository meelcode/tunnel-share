import { Menu, Tray, nativeImage, shell } from 'electron'
import { trayMenuTemplate } from './tray-menu.js'
import { trayStateForEvent } from './tray-status.js'

export function createTray({ iconPath, onShow, onQuit, onStop, onCopyLink }) {
  const tray = new Tray(nativeImage.createFromPath(iconPath))
  let state = { status: 'Ready', sharing: false, link: null }

  const render = () => {
    tray.setToolTip(`Tunnel Share — ${state.status}`)
    tray.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate(state, {
      onShow,
      onQuit,
      onStop,
      onCopyLink,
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
    destroy() {
      tray.destroy()
    },
  }
}
