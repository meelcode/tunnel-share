import { readFileSync } from 'node:fs'
import { formatBytes } from '../lib/format-bytes.js'
import { ICONS } from '../ui/icons.js'

const SHARE_URL = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com\/share\/[a-f0-9]{64}\/?$/
const THEME = readFileSync(new URL('../ui/theme.css', import.meta.url), 'utf8')
const PAGE_CSS = `
      body { display: flex; align-items: center; justify-content: center; padding: 16px; }
      .title { font-size: clamp(24px, 7vw, 32px); }
      .note { margin-top: 20px; }
      form { margin-top: 28px; }
      #started { margin-top: 12px; }
      .label + .field { margin-top: 10px; }`

export function renderDownloadPage({ name, size, downloadPath, encrypted = false, secondsLeft = 300, nonce = '' }) {
  return renderDocument(name, `
      <p class="label">File ready</p>
      <h1 class="title">${escapeHtml(name)}</h1>
      <p class="meta"><span>${formatBytes(size)}</span><span class="dot">·</span><span>Link works once</span><span class="dot">·</span><span id="expires" data-seconds-left="${Math.max(0, Math.floor(secondsLeft))}">${formatCountdown(secondsLeft)}</span></p>
      ${encrypted ? `<p class="note">${ICONS.lock}<span>Encrypted with Picocrypt. You will need the password from the sender to open it.</span></p>` : ''}
      <form method="post" action="${escapeHtml(downloadPath)}">
        <button class="button block" id="download" type="submit">${ICONS.arrow}<span>Download</span></button>
      </form>
      <p class="meta success" id="started" hidden>Download started. Keep this page open until it finishes.</p>
      ${encrypted ? renderReceiveCommand() : ''}`, renderScript(nonce))
}

export function renderUnavailablePage() {
  return renderDocument('Link unavailable', `
      <p class="label">Link unavailable</p>
      <h1 class="title">This link has expired or was already used.</h1>
      <p class="meta">Each link works once. Ask the sender for a new one.</p>`)
}

function renderDocument(title, content, script = '') {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <title>${escapeHtml(title)}</title>
    <style>${THEME}${PAGE_CSS}</style>
  </head>
  <body>
    <main class="card">${content}
    </main>${script}
  </body>
</html>`
}

function renderReceiveCommand() {
  return `<hr class="rule">
      <p class="label">Or download and decrypt in a terminal</p>
      <div class="field">
        <code id="receive-command">tunnel-share receive '&lt;this page URL&gt;'</code>
        <button class="button quiet small" id="copy" type="button" hidden>${ICONS.copy}<span>Copy</span></button>
      </div>`
}

function renderScript(nonce) {
  return `
    <script nonce="${escapeHtml(nonce)}">
      const expires = document.querySelector('#expires')
      const download = document.querySelector('#download')
      const deadline = Date.now() + Number(expires.dataset.secondsLeft) * 1000
      const tick = () => {
        const left = Math.max(0, Math.round((deadline - Date.now()) / 1000))
        expires.textContent = left ? 'Expires in ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0') : 'Expired'
        if (!left) download.disabled = true
      }
      tick()
      const timer = setInterval(tick, 1000)
      download.form.addEventListener('submit', () => setTimeout(() => {
        clearInterval(timer)
        download.disabled = true
        expires.textContent = 'Link used'
        document.querySelector('#started').hidden = false
      }))

      const command = document.querySelector('#receive-command')
      const shareUrl = location.origin + location.pathname
      if (command && /${SHARE_URL.source}/.test(shareUrl)) {
        command.textContent = \`tunnel-share receive '\${shareUrl}'\`
        const copy = document.querySelector('#copy')
        copy.hidden = false
        copy.addEventListener('click', () => navigator.clipboard.writeText(command.textContent).then(() => {
          copy.lastElementChild.textContent = 'Copied'
        }))
      }
    </script>`
}

function formatCountdown(seconds) {
  const left = Math.max(0, Math.floor(seconds))
  return left ? `Expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : 'Expired'
}

function escapeHtml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}
