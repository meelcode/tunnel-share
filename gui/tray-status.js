const SHARE_STEPS = {
  tor: 'Connecting to Tor',
  tools: 'Getting ready',
  pack: 'Packing archive',
  encrypt: 'Encrypting',
  connect: 'Creating the link',
}

const RECEIVE_STEPS = {
  tor: 'Connecting to Tor',
  metadata: 'Checking the link',
  tools: 'Getting ready',
  download: 'Downloading',
  decrypt: 'Decrypting',
  save: 'Saving',
}

/** Folds the states of all tabs into one tray menu. */
export function combineTrayStates(states) {
  const list = [...states]
  const sharing = list.filter((state) => state.sharing)
  const latest = list.at(-1) ?? { status: 'Ready', sharing: false, link: null }
  if (sharing.length < 2) return { ...(sharing[0] ?? latest), links: [] }
  return {
    status: `${sharing.length} links active`,
    sharing: true,
    link: null,
    links: sharing.filter((state) => state.link).map(({ name, link }) => ({ name, link })),
  }
}

export function trayStateForEvent(state, event) {
  if (event.type === 'step') return { status: SHARE_STEPS[event.step] ?? 'Preparing to share', sharing: false, link: null }
  if (event.type === 'receive-step') return { status: RECEIVE_STEPS[event.step] ?? 'Receiving', sharing: false, link: null }
  if (event.type === 'receive-file') return { status: event.encrypted ? 'Downloading and decrypting' : 'Downloading', sharing: false, link: null }
  if (event.type === 'receive-password') return { status: 'Password needed', sharing: false, link: null }
  if (event.type === 'ready') return { status: 'Link ready', sharing: true, link: event.link }
  if (event.type === 'started') return { ...state, status: 'Download started', sharing: true }
  if (event.type === 'progress') return { ...state, status: `Sending ${Math.round(event.ratio * 100)}%`, sharing: true }
  if (event.type === 'error') return { status: 'Link not created', sharing: false, link: null }
  if (event.type === 'cancelled') return { status: 'Cancelled', sharing: false, link: null }
  if (event.type === 'receive-progress') return { status: `Receiving ${Math.round(event.ratio * 100)}%`, sharing: false, link: null }
  if (event.type === 'received') return { status: 'File received', sharing: false, link: null }
  if (event.type === 'receive-cancelled') return { status: 'Cancelled', sharing: false, link: null }
  if (event.type === 'receive-error') return { status: 'Receive failed', sharing: false, link: null }
  if (event.type === 'decrypted') return { status: 'File decrypted', sharing: false, link: null }
  if (event.type === 'decrypt-cancelled') return { status: 'Cancelled', sharing: false, link: null }
  if (event.type === 'decrypt-error') return { status: 'Decryption failed', sharing: false, link: null }
  if (event.type !== 'finished') return state
  if (event.outcome === 'delivered') return { status: 'Delivered', sharing: false, link: null }
  if (event.outcome === 'interrupted') return { status: 'Download interrupted', sharing: false, link: null }
  if (event.outcome === 'expired') return { status: 'Link expired', sharing: false, link: null }
  if (event.outcome === 'tor') return { status: 'Tor connection closed', sharing: false, link: null }
  if (event.outcome === 'lost') return { status: 'Connection lost', sharing: false, link: null }
  return { status: 'Stopped', sharing: false, link: null }
}
