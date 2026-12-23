const MESSAGES = {
  ready: { title: 'Link ready', body: (event) => `${event.name} is ready to share.` },
  started: { title: 'Download started', body: () => 'Someone started downloading the file.' },
  delivered: { title: 'File delivered', body: () => 'The recipient downloaded the file.' },
  interrupted: { title: 'Download interrupted', body: () => 'The link is used up. Create a new one to try again.' },
  expired: { title: 'Link expired', body: () => 'Nobody opened the link in time.' },
  lost: { title: 'Connection lost', body: () => 'The connection to Cloudflare was lost.' },
  tor: { title: 'Connection lost', body: () => 'The Tor connection closed.' },
  error: { title: 'Link not created', body: (event) => event.message },
  received: { title: 'File received', body: (event) => `${event.name} was saved.` },
  decrypted: { title: 'File decrypted', body: (event) => `${event.name} was saved.` },
  'receive-error': { title: 'Receive failed', body: (event) => event.message },
}

export function notificationForEvent(event) {
  const key = event.type === 'finished' ? event.outcome : event.type
  const message = MESSAGES[key]
  if (!message) return null
  return { title: message.title, body: message.body(event) }
}
