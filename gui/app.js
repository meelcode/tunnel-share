import { ICONS } from './icons.js'

const api = window.parent.connectTab(window)
const $ = (selector) => document.querySelector(selector)

const RESULTS = {
  delivered: { icon: 'check', title: 'File delivered', text: 'The recipient downloaded the file. The link no longer works.' },
  interrupted: { icon: 'close', title: 'The download was interrupted', text: 'The link is used up. Create a new one to try again.' },
  expired: { icon: 'clock', title: 'Nobody opened the link in time', text: 'Create a new link to try again.' },
  stopped: { icon: 'stop', title: 'Sharing stopped', text: 'The link no longer works.' },
  cancelled: { icon: 'cancel', title: 'Link creation cancelled', text: 'No link was created.' },
  tor: { icon: 'close', title: 'The Tor connection closed', text: 'Create a new link to try again.' },
  lost: { icon: 'close', title: 'The connection to Cloudflare was lost', text: 'Create a new link to try again.' },
}

let file
let sharedName
let countdown
let retry = false
let resultAction = 'send'
let cloudflareAvailable = true
let lastPacketUi = 0
let volume

for (const element of document.querySelectorAll('[data-icon]')) element.innerHTML = ICONS[element.dataset.icon]

const MODES = ['pick', 'receive', 'decrypt']

function show(name) {
  for (const screen of document.querySelectorAll('.screen')) screen.hidden = screen.dataset.screen !== name
  $('#modes').hidden = !MODES.includes(name)
  for (const mode of document.querySelectorAll('.mode')) {
    if (mode.dataset.mode === name) mode.setAttribute('aria-current', 'page')
    else mode.removeAttribute('aria-current')
  }
  reportTab(name)
}

/** Keeps the tab strip in step with the screen. */
function reportTab(name) {
  const status = {
    pick: { title: 'New transfer', state: 'idle' },
    system: { title: 'New transfer', state: 'idle' },
    options: { title: file?.name, state: 'idle' },
    receive: { title: 'Receive', state: 'idle' },
    decrypt: { title: volume?.name ?? 'Decrypt', state: 'idle' },
    working: { title: file?.name, state: 'busy' },
    ready: { title: sharedName, state: 'ready' },
    sending: { title: sharedName, state: 'sending', ratio: 0 },
    receiving: { title: volume?.name ?? 'Receiving', state: 'busy' },
  }[name]
  if (status) api.report({ ...status, vacant: name === 'pick' })
}

function current() {
  return document.querySelector('.screen:not([hidden])').dataset.screen
}

function message(error) {
  return String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

function showError(selector, text) {
  $(selector).textContent = text
  $(selector).hidden = !text
}

async function select(request) {
  showError('#pick-error', '')
  try {
    const selected = await request
    if (!selected) return
    file = selected
    const bundle = file.kind === 'bundle'
    $('#file-name').textContent = file.name
    $('#file-icon').innerHTML = bundle ? ICONS.folder : ICONS.file
    $('#file-size').textContent = bundle ? file.selectionText : file.sizeText
    const encrypted = !bundle && file.name.toLowerCase().endsWith('.pcv')
    $('#file-note').hidden = bundle || encrypted
    $('#file-decrypt').hidden = !encrypted
    $('#metadata-warning').textContent = file.metadataKept?.text ?? ''
    $('#metadata-warning').hidden = !file.metadataKept
    $('#file-bundle-note').hidden = !bundle
    $('#file-estimate').textContent = file.estimateText === 'under a minute'
      ? 'Under a minute through Tor'
      : `About ${file.estimateText} through Tor`
    resetOptions()
    show('options')
  } catch (error) {
    show('pick')
    showError('#pick-error', message(error))
  }
}

function setPasswordVisibility(visible) {
  for (const input of [$('#password'), $('#confirm')]) input.type = visible ? 'text' : 'password'
  $('#show-password').textContent = visible ? 'Hide' : 'Show'
  $('#show-password').setAttribute('aria-pressed', String(visible))
}

function updatePasswordTools() {
  $('#copy-password').hidden = !$('#password').value
}

function resetPasswordTools() {
  setPasswordVisibility(false)
  $('#copy-password').hidden = true
  $('#copy-password').textContent = 'Copy'
}

function updatePicocryptSummary() {
  const options = []
  if ($('#picocrypt-paranoid').checked) options.push('Paranoid mode')
  if ($('#picocrypt-reed-solomon').checked) options.push('Reed-Solomon')
  if ($('#picocrypt-deniability').checked) options.push('Deniability')
  if ($('#delete-original').checked) options.push('Delete files')
  $('#picocrypt-summary').textContent = options.length ? options.join(', ') : 'Standard encryption'
}

function syncPicocryptOptions() {
  const bundle = file?.kind === 'bundle'
  $('#password-fields').hidden = !$('#encrypt').checked
  $('#compress-row').hidden = !bundle
  $('#delete-hint').textContent = bundle
    ? 'Deletes the packed files after encrypting. Symbolic links stay.'
    : 'Deletes the original file after encrypting.'
  updatePicocryptSummary()
}

function syncTransportAvailability() {
  const cloudflare = $('[name="transport"][value="cloudflare"]')
  const tor = $('[name="transport"][value="tor"]')
  cloudflare.disabled = !cloudflareAvailable
  cloudflare.closest('label').classList.toggle('disabled', !cloudflareAvailable)
  $('#cloudflare-hint').textContent = cloudflareAvailable
    ? 'A Cloudflare link. You stay behind Tor.'
    : 'Unavailable on this computer.'
  if (!cloudflareAvailable && cloudflare.checked) tor.checked = true
}

function formatPacketSize(bytes) {
  if (!bytes) return ''
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function formatSenderPackets(packets) {
  if (!packets) return ''
  const pct = packets.total > 0 ? Math.round((packets.sent / packets.total) * 100) : 100
  return `Packets: ${packets.sent} / ${packets.total} sent (${pct}%) · ${packets.pending} pending · ${formatPacketSize(packets.packetSize)} each`
}

function formatReceiverPackets(packets) {
  if (!packets) return ''
  const pct = packets.total > 0 ? Math.round((packets.received / packets.total) * 100) : 100
  return `Packets: ${packets.received} / ${packets.total} received (${pct}%) · ${packets.pending} pending · ${packets.saved} saved`
}

function updateReceivePicocryptSummary() {
  const fix = $('#receive-picocrypt-fix').checked
  const keep = $('#receive-picocrypt-keep').checked
  $('#receive-picocrypt-summary').textContent = fix && keep
    ? 'Repair + keep corrupted'
    : fix
      ? 'Repair damaged volume'
      : keep
        ? 'Keep corrupted output'
        : 'No recovery options'
}

function setReceivePicocryptExpanded(expanded) {
  $('#receive-picocrypt-options').hidden = !expanded
  $('#toggle-receive-picocrypt').setAttribute('aria-expanded', String(expanded))
  $('#toggle-receive-picocrypt').textContent = expanded ? 'Hide recovery options' : 'Recovery options'
}

function resetReceivePicocrypt() {
  $('#receive-picocrypt-fix').checked = false
  $('#receive-picocrypt-keep').checked = false
  setReceivePicocryptExpanded(false)
  updateReceivePicocryptSummary()
}

function applyConfig(config) {
  const group = $('.segmented')
  const ttlMinutes = config?.ttlMinutes
  if (!Number.isInteger(ttlMinutes)) return
  let input = group.querySelector(`input[value="${ttlMinutes}"]`)
  if (!input) {
    const label = document.createElement('label')
    const radio = document.createElement('input')
    const text = document.createElement('span')
    radio.type = 'radio'
    radio.name = 'ttl'
    radio.value = String(ttlMinutes)
    text.textContent = `${ttlMinutes} min`
    label.append(radio, text)
    group.append(label)
    group.style.gridTemplateColumns = `repeat(${group.children.length}, 1fr)`
    input = radio
  }
  input.checked = true
}

function resetOptions() {
  $('#encrypt').checked = false
  $('#password').value = ''
  $('#confirm').value = ''
  $('#delete-original').checked = false
  $('#picocrypt-paranoid').checked = true
  $('#picocrypt-compress').checked = false
  $('#picocrypt-reed-solomon').checked = true
  $('#picocrypt-deniability').checked = false
  $('#picocrypt-options').open = false
  syncPicocryptOptions()
  $('[name="transport"][value="cloudflare"]').checked = cloudflareAvailable
  $('[name="transport"][value="tor"]').checked = !cloudflareAvailable
  syncTransportAvailability()
  resetPasswordTools()
  showError('#options-error', '')
}

function create() {
  const bundle = file?.kind === 'bundle'
  const encrypt = $('#encrypt').checked
  const password = $('#password').value
  if (encrypt && password.length < 8) return showError('#options-error', 'Use a password of at least 8 characters.')
  if (encrypt && password !== $('#confirm').value) return showError('#options-error', 'The passwords do not match.')
  const transport = $('[name="transport"]:checked')?.value ?? 'cloudflare'
  const compress = bundle && $('#picocrypt-compress').checked

  for (const step of document.querySelectorAll('[data-step]')) {
    step.className = ''
    step.querySelector('.step-icon').innerHTML = ''
    step.querySelector('.step-detail').textContent = ''
  }
  $('[data-step="pack"]').hidden = !bundle
  $('[data-step="encrypt"]').hidden = !encrypt
  $('#encrypt-step-label').textContent = bundle ? 'Encrypting the archive' : 'Encrypting the file'
  $('#working-name').textContent = file.name
  show('working')
  api.share({
    ...(bundle ? { paths: file.paths, archive: { compress } } : { path: file.path }),
    password: encrypt ? password : undefined,
    deleteOriginal: encrypt && $('#delete-original').checked,
    picocrypt: encrypt ? {
      paranoid: $('#picocrypt-paranoid').checked,
      reedSolomon: $('#picocrypt-reed-solomon').checked,
      deniability: $('#picocrypt-deniability').checked,
    } : undefined,
    transport,
    ttlMinutes: Number($('[name="ttl"]:checked').value),
  })
  $('#password').value = ''
  $('#confirm').value = ''
  resetPasswordTools()
}

function resetReceiveSteps() {
  for (const item of document.querySelectorAll('[data-receive-step]')) {
    item.className = ''
    item.hidden = false
    item.querySelector('.step-icon').innerHTML = ''
    item.querySelector('.step-detail').textContent = ''
  }
}

function setReceivePasswordVisibility(visible) {
  $('#receive-password').type = visible ? 'text' : 'password'
  $('#show-receive-password').textContent = visible ? 'Hide' : 'Show'
  $('#show-receive-password').setAttribute('aria-pressed', String(visible))
}

function resetReceiveForm() {
  $('#receive-url').value = ''
  $('#receive-password').value = ''
  $('#receive-password-fields').hidden = true
  $('#receive-password-note').textContent = ''
  $('#receive-title').textContent = 'Receive a file'
  $('#start-receive').textContent = 'Receive'
  $('#receive-packets').hidden = true
  $('#receive-packets').textContent = ''
  resetReceivePicocrypt()
  setReceivePasswordVisibility(false)
  showError('#receive-error', '')
}

function setDecryptPasswordVisibility(visible) {
  $('#decrypt-password').type = visible ? 'text' : 'password'
  $('#show-decrypt-password').textContent = visible ? 'Hide' : 'Show'
  $('#show-decrypt-password').setAttribute('aria-pressed', String(visible))
}

function setDecryptRecoveryExpanded(expanded) {
  $('#decrypt-recovery').hidden = !expanded
  $('#toggle-decrypt-recovery').setAttribute('aria-expanded', String(expanded))
  $('#toggle-decrypt-recovery').textContent = expanded ? 'Hide recovery options' : 'Recovery options'
}

function openDecrypt(selected, error = '') {
  volume = selected
  $('#decrypt-name').textContent = volume ? [volume.name, volume.sizeText].filter(Boolean).join(' · ') : 'No file chosen'
  $('#decrypt-password').value = ''
  setDecryptPasswordVisibility(false)
  showError('#decrypt-error', error)
  show('decrypt')
  $(volume ? '#decrypt-password' : '#choose-volume').focus()
}

function resetDecryptRecovery() {
  $('#decrypt-fix').checked = false
  $('#decrypt-keep').checked = false
  setDecryptRecoveryExpanded(false)
}

async function selectVolume(request) {
  try {
    const selected = await request
    if (selected) openDecrypt(selected)
  } catch (error) {
    openDecrypt(volume, message(error))
  }
}

function startDecrypt() {
  const password = $('#decrypt-password').value
  if (!volume) return showError('#decrypt-error', 'Choose an encrypted file first.')
  if (!password) return showError('#decrypt-error', 'Enter the password.')
  showError('#decrypt-error', '')
  resetReceiveSteps()
  for (const step of ['tor', 'metadata', 'download', 'save']) $(`[data-receive-step="${step}"]`).hidden = true
  $('#receive-progress').hidden = true
  $('#receive-packets').hidden = true
  $('#receive-stats').textContent = volume.name
  $('#receiving-title').textContent = 'Decrypting the file'
  show('receiving')
  api.decrypt({
    path: volume.path,
    password,
    picocrypt: { fixCorrupted: $('#decrypt-fix').checked, keepCorrupted: $('#decrypt-keep').checked },
  }).catch((error) => openDecrypt(volume, message(error)))
  $('#decrypt-password').value = ''
}

function startReceive() {
  showError('#receive-error', '')
  const url = $('#receive-url').value.trim()
  const password = $('#receive-password-fields').hidden ? '' : $('#receive-password').value
  if (!url) return showError('#receive-error', 'Paste the share link.')
  if (!$('#receive-password-fields').hidden && !password) return showError('#receive-error', 'Enter the Picocrypt password.')
  const picocrypt = $('#receive-password-fields').hidden
    ? undefined
    : {
        fixCorrupted: $('#receive-picocrypt-fix').checked,
        keepCorrupted: $('#receive-picocrypt-keep').checked,
      }

  resetReceiveSteps()
  $('#receive-progress').hidden = true
  $('#receive-bar').style.width = '0'
  $('#receive-stats').textContent = 'Connecting to Tor…'
  $('#receive-packets').hidden = true
  $('#receive-packets').textContent = ''
  lastPacketUi = 0
  $('#receiving-title').textContent = 'Checking the link'
  volume = undefined
  show('receiving')
  api.receive({ url, password, picocrypt }).catch((error) => {
    showResult({
      icon: 'close',
      title: 'The file could not be received',
      text: message(error),
    }, true, 'receive')
  })
}

function startCountdown(expiresAt) {
  const tick = () => {
    const left = Math.max(0, Math.round((expiresAt - Date.now()) / 1000))
    $('#countdown').textContent = `Expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`
  }
  tick()
  countdown = setInterval(tick, 1000)
}

function applyDiagnostics(info) {
  const blocked = !info?.sharing
  cloudflareAvailable = !blocked
  $('#isolation-warning').hidden = !blocked
  $('#isolation-text').textContent = blocked ? 'Cloudflare sharing is unavailable on this system. Tor-only sharing still works.' : ''
  $('#system-text').textContent = blocked
    ? info.hint ?? 'Cloudflare sharing needs bubblewrap and unprivileged user namespaces.'
    : 'Cloudflare sharing is available.'
  $('#system-note').textContent = blocked ? 'Receiving and Tor-only sharing work even when Cloudflare sharing is unavailable.' : ''
  const command = blocked
    ? info.command || (info.appArmorRestricted
        ? 'sudo apt install bubblewrap apparmor-profiles\nsudo install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap\nsudo apparmor_parser -Q /etc/apparmor.d/bwrap\nsudo apparmor_parser -r /etc/apparmor.d/bwrap\nsudo systemctl reload apparmor'
        : '')
    : ''
  $('#system-command').textContent = command
  $('#system-command').hidden = !command
  $('#copy-system').hidden = !command
  $('#copy-system').textContent = 'Copy command'
  syncTransportAvailability()
  return blocked
}

async function checkSystem() {
  try {
    const blocked = applyDiagnostics(await api.diagnostics({ refresh: true }))
    if (!blocked) {
      show('pick')
      return
    }
    show('system')
  } catch (error) {
    $('#system-note').textContent = `Could not check the system: ${message(error)}`
    show('system')
  }
}

function showResult({ icon, title, text }, isError = false, action = 'send', path) {
  clearInterval(countdown)
  resultAction = action
  retry = isError && (action === 'send' ? Boolean(file) : true)
  $('#again').textContent = action === 'receive'
    ? retry ? 'Try again' : 'Receive another file'
    : action === 'decrypt' ? 'Open another file' : retry ? 'Try again' : 'Send another file'
  $('#done-icon').innerHTML = ICONS[icon] ?? ICONS.close
  $('#done-icon').className = `result-icon${isError || icon === 'close' ? ' error' : ''}`
  $('#done-title').textContent = title
  $('#done-diagnostics').hidden = !isError
  $('#done-text').textContent = text
  $('#done-path').textContent = path ?? ''
  $('#done-path').hidden = !path
  show('done')
  api.report({ state: isError || icon === 'close' ? 'error' : icon === 'check' ? 'done' : 'idle' })
}

const handlers = {
  step({ step, state, ratio, detail }) {
    const item = $(`[data-step="${step}"]`)
    item.className = state === 'done' ? 'done' : 'active'
    item.querySelector('.step-icon').innerHTML = state === 'done' ? ICONS.check : ''
    item.querySelector('.step-detail').textContent = detail ?? (state === 'downloading'
      ? ratio === undefined ? 'Downloading' : `${Math.floor(ratio * 100)}%`
      : '')
  },
  ready({ link, qr, expiresAt, name, encrypted, transport, warning }) {
    sharedName = name
    $('#link').value = link
    $('#qr').innerHTML = qr
    $('#password-note').hidden = !encrypted
    $('#ready-name').textContent = name
    $('#transport-note').hidden = transport !== 'tor'
    $('#ready-warning').textContent = warning ?? ''
    $('#ready-warning').hidden = !warning
    startCountdown(expiresAt)
    show('ready')
  },
  started({ packets } = {}) {
    clearInterval(countdown)
    lastPacketUi = 0
    $('#sending-name').textContent = sharedName
    $('#bar').style.width = '0'
    $('#sending-stats').textContent = 'Starting…'
    $('#sending-packets').textContent = formatSenderPackets(packets) || 'Packets: waiting…'
    $('#sending-packets').hidden = false
    show('sending')
  },
  progress({ ratio, text }) {
    $('#bar').style.width = `${ratio * 100}%`
    api.report({ ratio })
    $('#sending-stats').textContent = text
  },
  packets(packets) {
    const final = packets.pending === 0 && packets.sent === packets.total
    const timestamp = Date.now()
    if (!final && timestamp - lastPacketUi < 120) return
    lastPacketUi = timestamp
    $('#sending-packets').textContent = formatSenderPackets(packets)
    $('#sending-packets').hidden = false
  },
  finished({ outcome }) {
    showResult(RESULTS[outcome])
  },
  cancelled() {
    showResult(RESULTS.cancelled)
  },
  error({ message: text }) {
    showResult({ icon: 'close', title: 'The link could not be created', text }, true)
  },
  'receive-password'({ name, sizeText }) {
    $('#receive-password-fields').hidden = false
    $('#receive-password-note').textContent = `This file is encrypted: ${name} · ${sizeText}`
    $('#receive-title').textContent = 'Enter the password'
    $('#start-receive').textContent = 'Unlock and receive'
    show('receive')
    $('#receive-password').focus()
  },
  'receive-file'({ name, sizeText, encrypted }) {
    if (!encrypted) {
      $('#receive-password-fields').hidden = true
      $('#receive-password').value = ''
      setReceivePasswordVisibility(false)
    }
    $('#receiving-title').textContent = encrypted ? 'Downloading and decrypting' : 'Downloading the file'
    $('[data-receive-step="decrypt"]').hidden = !encrypted
    $('#receive-stats').textContent = `${name} · ${sizeText}`
    api.report({ title: name })
  },
  'receive-step'({ step, state, detail }) {
    const item = $(`[data-receive-step="${step}"]`)
    item.className = state === 'done' ? 'done' : 'active'
    item.querySelector('.step-icon').innerHTML = state === 'done' ? ICONS.check : ''
    item.querySelector('.step-detail').textContent = detail ?? ''
  },
  'receive-progress'({ ratio, text }) {
    $('#receive-progress').hidden = false
    $('#receive-bar').style.width = `${ratio * 100}%`
    api.report({ ratio })
    $('#receive-stats').textContent = text
  },
  'receive-packets'(packets) {
    const final = packets.pending === 0 && packets.received === packets.total
    const timestamp = Date.now()
    if (!final && timestamp - lastPacketUi < 120) return
    lastPacketUi = timestamp
    $('#receive-packets').textContent = formatReceiverPackets(packets)
    $('#receive-packets').hidden = false
  },
  received({ path, name, sizeText, sha256, verified, encrypted }) {
    $('#receive-url').value = ''
    $('#receive-password').value = ''
    $('#receive-password-fields').hidden = true
    $('#receive-password-note').textContent = ''
    resetReceivePicocrypt()
    setReceivePasswordVisibility(false)
    const hash = sha256
      ? `${encrypted ? 'Encrypted file ' : ''}SHA-256 ${verified ? 'verified' : 'not verified'}`
      : 'SHA-256 not provided'
    api.report({ title: name })
    showResult({ icon: 'check', title: 'File received', text: `${name} · ${sizeText} · ${hash}` }, false, 'receive', path)
  },
  'receive-cancelled'({ keptPath, encrypted }) {
    showResult({
      icon: 'cancel',
      title: 'Receiving cancelled',
      text: keptPath
        ? `The download stopped, but the ${encrypted ? 'encrypted ' : ''}file was kept.`
        : 'No file was received. The link may no longer work.',
    }, false, 'receive', keptPath)
  },
  decrypted({ path, name, sizeText }) {
    resetDecryptRecovery()
    volume = undefined
    api.report({ title: name })
    showResult({ icon: 'check', title: 'File decrypted', text: `${name} · ${sizeText}. The encrypted copy was kept.` }, false, 'decrypt', path)
  },
  'decrypt-cancelled'() {
    openDecrypt(volume)
  },
  'decrypt-error'({ message: text }) {
    openDecrypt(volume, text)
  },
  'receive-error'({ message: text, keptPath, encrypted, phase }) {
    if (keptPath && encrypted && phase === 'decrypt') {
      // The one-time link is spent, but the file is here: ask for the password again.
      resetReceiveForm()
      $('#decrypt-fix').checked = false
      $('#decrypt-keep').checked = false
      setDecryptRecoveryExpanded(/damaged|corrupted/i.test(text))
      openDecrypt({ path: keptPath, name: keptPath.split(/[\\/]/).at(-1) }, text)
      return
    }
    const kept = keptPath && !/kept/i.test(text) ? ` The ${encrypted ? 'encrypted ' : ''}file was kept.` : ''
    const title = phase === 'save'
      ? 'The file could not be saved'
      : keptPath && encrypted
        ? 'The file could not be decrypted'
        : keptPath
          ? 'The file could not be saved'
          : 'The file could not be received'
    showResult({
      icon: 'close',
      title,
      text: `${text}${kept}`,
    }, !keptPath, 'receive', keptPath)
  },
}

api.onEvent((event) => handlers[event.type]?.(event))

const drop = $('#drop')
function droppedPaths(dataTransfer) {
  const candidates = [...Array.from(dataTransfer?.files ?? [])]
  for (const item of Array.from(dataTransfer?.items ?? [])) {
    if (item.kind === 'file') {
      const candidate = item.getAsFile()
      if (candidate) candidates.push(candidate)
    }
  }
  const paths = []
  for (const dropped of candidates) {
    try {
      const path = api.pathForFile(dropped)
      if (path && !paths.includes(path)) paths.push(path)
    } catch {}
  }
  return paths
}
document.addEventListener('dragover', (event) => {
  if (!event.dataTransfer?.types?.includes('Files')) return
  event.preventDefault()
  if (['pick', 'options'].includes(current())) drop.classList.add('over')
})
document.addEventListener('dragleave', (event) => {
  if (!event.relatedTarget) drop.classList.remove('over')
})
document.addEventListener('drop', (event) => {
  event.preventDefault()
  drop.classList.remove('over')
  if (current() === 'decrypt') {
    const [path] = droppedPaths(event.dataTransfer)
    if (path) selectVolume(api.inspectVolume(path))
    return
  }
  const paths = droppedPaths(event.dataTransfer)
  if (!['pick', 'options'].includes(current())) {
    // This tab is taken, so the files get a tab of their own.
    if (paths.length) api.inspect(paths).then(api.openTab).catch(() => {})
    return
  }
  if (!paths.length) {
    const text = 'Drop files or a folder onto the window, or use the buttons.'
    if (current() === 'pick') showError('#pick-error', text)
    else showError('#options-error', text)
    return
  }
  select(api.inspect(paths))
})

$('#choose-files').addEventListener('click', () => select(api.chooseFiles()))
$('#choose-folder').addEventListener('click', () => select(api.chooseFolder()))
$('#change').addEventListener('click', () => show('pick'))
$('#open-send').addEventListener('click', () => show('pick'))
$('#open-receive').addEventListener('click', () => {
  showError('#receive-error', '')
  show('receive')
  $('#receive-url').focus()
})
$('#open-decrypt').addEventListener('click', () => {
  openDecrypt(volume)
})
$('#decrypt-instead').addEventListener('click', () => {
  resetDecryptRecovery()
  openDecrypt({ path: file.path, name: file.name, sizeText: file.sizeText })
})
$('#choose-volume').addEventListener('click', () => selectVolume(api.chooseVolume()))
$('#start-decrypt').addEventListener('click', startDecrypt)
$('#decrypt-password').addEventListener('keydown', (event) => { if (event.key === 'Enter') startDecrypt() })
$('#show-decrypt-password').addEventListener('click', () => {
  setDecryptPasswordVisibility($('#decrypt-password').type === 'password')
})
$('#toggle-decrypt-recovery').addEventListener('click', () => {
  setDecryptRecoveryExpanded($('#decrypt-recovery').hidden)
})
$('#open-system').addEventListener('click', checkSystem)
$('#check-system').addEventListener('click', checkSystem)
$('#copy-system').addEventListener('click', async () => {
  await api.copy($('#system-command').textContent)
  $('#copy-system').textContent = 'Copied'
})
$('#close-system').addEventListener('click', () => show('pick'))
$('#start-receive').addEventListener('click', startReceive)
$('#show-receive-password').addEventListener('click', () => {
  setReceivePasswordVisibility($('#receive-password').type === 'password')
})
$('#toggle-receive-picocrypt').addEventListener('click', () => {
  setReceivePicocryptExpanded($('#receive-picocrypt-options').hidden)
})
for (const input of [$('#receive-picocrypt-fix'), $('#receive-picocrypt-keep')]) {
  input.addEventListener('change', updateReceivePicocryptSummary)
}
for (const input of [$('#receive-url'), $('#receive-password')]) {
  input.addEventListener('keydown', (event) => { if (event.key === 'Enter') startReceive() })
}
$('#encrypt').addEventListener('change', (event) => {
  if (!event.target.checked) setPasswordVisibility(false)
  showError('#options-error', '')
  syncPicocryptOptions()
  if (event.target.checked) $('#password').focus()
})
for (const input of [$('#picocrypt-paranoid'), $('#picocrypt-compress'), $('#picocrypt-reed-solomon'), $('#picocrypt-deniability'), $('#delete-original')]) {
  input.addEventListener('change', () => {
    updatePicocryptSummary()
    showError('#options-error', '')
  })
}
for (const input of document.querySelectorAll('[name="transport"]')) {
  input.addEventListener('change', () => {
    showError('#options-error', '')
  })
}
$('#create').addEventListener('click', create)
for (const input of [$('#password'), $('#confirm')]) {
  input.addEventListener('input', updatePasswordTools)
  input.addEventListener('keydown', (event) => { if (event.key === 'Enter') create() })
}
$('#generate-password').addEventListener('click', async () => {
  showError('#options-error', '')
  try {
    const password = await api.generatePassword()
    $('#password').value = password
    $('#confirm').value = password
    setPasswordVisibility(false)
    updatePasswordTools()
    $('#password').focus()
  } catch (error) {
    showError('#options-error', message(error))
  }
})
$('#show-password').addEventListener('click', () => {
  setPasswordVisibility($('#password').type === 'password')
})
$('#copy-password').addEventListener('click', async () => {
  try {
    await api.copy($('#password').value)
    $('#copy-password').textContent = 'Copied'
    setTimeout(() => { $('#copy-password').textContent = 'Copy' }, 1500)
  } catch (error) {
    showError('#options-error', message(error))
  }
})
$('#copy').addEventListener('click', async () => {
  await api.copy($('#link').value)
  $('#copy').lastElementChild.textContent = 'Copied'
  setTimeout(() => { $('#copy').lastElementChild.textContent = 'Copy link' }, 1500)
})
$('#stop').addEventListener('click', () => api.stop())
$('#cancel').addEventListener('click', () => api.stop())
$('#cancel-share').addEventListener('click', () => api.stop())
$('#cancel-receive').addEventListener('click', () => api.stop())
$('#done-diagnostics').addEventListener('click', () => api.saveDiagnostics())
$('#again').addEventListener('click', () => {
  if (resultAction === 'decrypt') return openDecrypt()
  if (resultAction === 'receive') {
    if (!retry) resetReceiveForm()
    show('receive')
    $('#receive-url').focus()
    return
  }
  if (retry) return show('options')
  file = undefined
  show('pick')
})

show('pick')
api.config().then(applyConfig).catch(() => {})
api.diagnostics().then(applyDiagnostics).catch(() => {})
api.initialFile().then((selected) => {
  if (selected && current() === 'pick') select(Promise.resolve(selected))
})
api.onOpenFile?.((selected) => {
  if (selected && ['pick', 'options'].includes(current())) select(Promise.resolve(selected))
})
