export const PROJECT_LINKS = [
  { label: 'GitHub repository', url: 'https://github.com/meelcode/tunnel-share' },
  { label: 'meelcode.com', url: 'https://meelcode.com' },
]

export function trayMenuTemplate(state, { onShow, onQuit, onStop, onCopyLink, onOpenLink }) {
  return [
    { label: state.status, enabled: false },
    { label: 'Show window', click: onShow },
    { label: 'Copy link', enabled: Boolean(state.link), click: () => onCopyLink(state.link) },
    { label: 'Stop sharing', enabled: state.sharing, click: onStop },
    { type: 'separator' },
    ...PROJECT_LINKS.map(({ label, url }) => ({ label, click: () => onOpenLink(url) })),
    { type: 'separator' },
    { label: 'Quit', click: onQuit },
  ]
}
