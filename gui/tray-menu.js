export const PROJECT_LINKS = [
  { label: 'GitHub repository', url: 'https://github.com/meelcode/tunnel-share' },
  { label: 'meelcode.com', url: 'https://meelcode.com' },
]

export function formatVersionLabel(version) {
  const value = String(version ?? '').trim()
  if (!value) return ''
  return value.startsWith('v') || value.startsWith('V') ? `v${value.slice(1)}` : `v${value}`
}

export function updateMenuItem(update = {}, { onCheckUpdate, onOpenLink } = {}) {
  const status = update?.status ?? 'idle'
  if (status === 'checking') return { label: 'Checking for updates…', enabled: false }
  if (status === 'available' && update?.updateAvailable) {
    const latest = formatVersionLabel(update.latestVersion)
    return {
      label: `Update available: ${latest} — Download`,
      click: () => onOpenLink?.(update.releaseUrl),
    }
  }
  if (status === 'error') {
    return { label: 'Update check failed — Retry', enabled: Boolean(onCheckUpdate), click: onCheckUpdate }
  }
  if (status === 'current') {
    return { label: 'Up to date — check again', enabled: Boolean(onCheckUpdate), click: onCheckUpdate }
  }
  return { label: 'Check for updates', enabled: Boolean(onCheckUpdate), click: onCheckUpdate }
}

export function trayMenuTemplate(state, {
  onShow,
  onQuit,
  onStop,
  onCopyLink,
  onOpenLink,
  onCheckUpdate,
  version,
  update,
} = {}) {
  const versionLabel = formatVersionLabel(version)
  const updateItems = versionLabel
    ? [
        { label: `Tunnel Share ${versionLabel}`, enabled: false },
        updateMenuItem(update, { onCheckUpdate, onOpenLink }),
      ]
    : []
  return [
    { label: state.status, enabled: false },
    { label: 'Show window', click: onShow },
    state.links?.length
      ? { label: 'Copy link', submenu: state.links.map(({ name, link }) => ({ label: name || link, click: () => onCopyLink(link) })) }
      : { label: 'Copy link', enabled: Boolean(state.link), click: () => onCopyLink(state.link) },
    { label: state.links?.length ? 'Stop all sharing' : 'Stop sharing', enabled: state.sharing, click: onStop },
    { type: 'separator' },
    ...updateItems,
    ...PROJECT_LINKS.map(({ label, url }) => ({ label, click: () => onOpenLink(url) })),
    { type: 'separator' },
    { label: 'Quit', click: onQuit },
  ]
}
