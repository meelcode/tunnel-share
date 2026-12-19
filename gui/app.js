import { ICONS } from './icons.js'

const api = window.tunnelShare
const $ = (selector) => document.querySelector(selector)

const RESULTS = {
  delivered: { icon: 'check', title: 'File delivered', text: 'The recipient downloaded the file. The link no longer works.' },
  interrupted: { icon: 'close', title: 'The download was interrupted', text: 'The link is used up. Create a new one to try again.' },
  expired: { title: 'Nobody opened the link in time', text: 'Create a new link to try again.' },
  stopped: { title: 'Sharing stopped', text: 'The link no longer works.' },
  cancelled: { title: 'Link creation cancelled', text: 'No link was created.' },
  tor: { icon: 'close', title: 'The Tor connection closed', text: 'Create a new link to try again.' },
  lost: { icon: 'close', title: 'The connection to Cloudflare was lost', text: 'Create a new link to try again.' },
}

let file
let sharedName
let countdown
let retry = false
let resultAction = 'send'

for (const element of document.querySelectorAll('[data-icon]')) element.innerHTML = ICONS[element.dataset.icon]

function show(name) {
  for (const screen of document.querySelectorAll('.screen')) screen.hidden = screen.dataset.screen !== name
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
    $('#file-name').textContent = file.name
    $('#file-size').textContent = file.sizeText
    $('#file-estimate').textContent = file.estimateText === 'under a minute'
      ? 'Under a minute through Tor (about 1 MB/s)'
      : `≈ ${file.estimateText} at ~1 MB/s through Tor`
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
  $('#password-fields').hidden = true
  $('#password').value = ''
  $('#confirm').value = ''
  $('#delete-original').checked = false
  resetPasswordTools()
  showError('#options-error', '')
}

function create() {
  const encrypt = $('#encrypt').checked
  const password = $('#password').value
  if (encrypt && password.length < 8) return showError('#options-error', 'Use a password of at least 8 characters.')
  if (encrypt && password !== $('#confirm').value) return showError('#options-error', 'The passwords do not match.')

  for (const step of document.querySelectorAll('[data-step]')) {
    step.className = ''
    step.querySelector('.step-icon').innerHTML = ''
    step.querySelector('.step-detail').textContent = ''
  }
  $('[data-step="encrypt"]').hidden = !encrypt
  show('working')
  api.share({
    path: file.path,
    password: encrypt ? password : undefined,
    deleteOriginal: encrypt && $('#delete-original').checked,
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
  setReceivePasswordVisibility(false)
  showError('#receive-error', '')
}

function startReceive() {
  showError('#receive-error', '')
  const url = $('#receive-url').value.trim()
  const password = $('#receive-password-fields').hidden ? '' : $('#receive-password').value
  if (!url) return showError('#receive-error', 'Paste the share link.')
  if (!$('#receive-password-fields').hidden && !password) return showError('#receive-error', 'Enter the Picocrypt password.')

  resetReceiveSteps()
  $('#receive-progress').hidden = true
  $('#receive-bar').style.width = '0'
  $('#receive-stats').textContent = 'Connecting to Tor…'
  $('#receiving-title').textContent = 'Checking the link'
  show('receiving')
  api.receive({ url, password }).catch((error) => {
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
  $('#isolation-warning').hidden = !blocked
  $('#isolation-text').textContent = blocked ? 'Sharing is unavailable on this system. Receiving still works.' : ''
  $('#system-text').textContent = blocked
    ? info.hint ?? 'Sharing needs bubblewrap and unprivileged user namespaces.'
    : 'Sharing is available.'
  $('#system-note').textContent = blocked ? 'Receiving works even when sharing is unavailable.' : ''
  const command = blocked
    ? info.command || (info.appArmorRestricted
        ? 'sudo apt install bubblewrap apparmor-profiles\nsudo install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap\nsudo apparmor_parser -Q /etc/apparmor.d/bwrap\nsudo apparmor_parser -r /etc/apparmor.d/bwrap\nsudo systemctl reload apparmor'
        : '')
    : ''
  $('#system-command').textContent = command
  $('#system-command').hidden = !command
  $('#copy-system').hidden = !command
  $('#copy-system').textContent = 'Copy command'
  return blocked
}

async function checkSystem() {
  try {
    const blocked = applyDiagnostics(await api.diagnostics())
    if (!blocked) {
      show('pick')
      return
    }
    show('system')
  } catch (error) {
    showError('#pick-error', message(error))
  }
}

function showResult({ icon, title, text }, isError = false, action = 'send', path) {
  clearInterval(countdown)
  resultAction = action
  retry = isError && (action === 'send' ? Boolean(file) : true)
  $('#again').textContent = action === 'receive'
    ? retry ? 'Try again' : 'Receive another file'
    : retry ? 'Try again' : 'Send another file'
  $('#done-icon').innerHTML = icon ? ICONS[icon] : ''
  $('#done-icon').className = `result-icon${isError || icon === 'close' ? ' error' : ''}`
  $('#done-title').textContent = title
  $('#done-text').textContent = text
  $('#done-path').textContent = path ?? ''
  $('#done-path').hidden = !path
  show('done')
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
  ready({ link, qr, expiresAt, name, encrypted }) {
    sharedName = name
    $('#link').value = link
    $('#qr').innerHTML = qr
    $('#password-note').hidden = !encrypted
    startCountdown(expiresAt)
    show('ready')
  },
  started() {
    clearInterval(countdown)
    $('#sending-name').textContent = sharedName
    $('#bar').style.width = '0'
    $('#sending-stats').textContent = 'Starting…'
    show('sending')
  },
  progress({ ratio, text }) {
    $('#bar').style.width = `${ratio * 100}%`
    $('#sending-stats').textContent = text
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
    $('#receive-stats').textContent = text
  },
  received({ path, name, sizeText, sha256, verified, encrypted }) {
    $('#receive-url').value = ''
    $('#receive-password').value = ''
    $('#receive-password-fields').hidden = true
    $('#receive-password-note').textContent = ''
    setReceivePasswordVisibility(false)
    const hash = sha256
      ? `${encrypted ? 'Encrypted file ' : ''}SHA-256 ${verified ? 'verified' : 'not verified'}`
      : 'SHA-256 not provided'
    showResult({ icon: 'check', title: 'File received', text: `${name} · ${sizeText} · ${hash}` }, false, 'receive', path)
  },
  'receive-cancelled'({ keptPath, encrypted }) {
    showResult({
      title: 'Receiving cancelled',
      text: keptPath
        ? `The download stopped, but the ${encrypted ? 'encrypted ' : ''}file was kept.`
        : 'No file was received. The link may no longer work.',
    }, false, 'receive', keptPath)
  },
  'receive-error'({ message: text, keptPath, encrypted }) {
    const kept = keptPath && !/kept/i.test(text) ? ` The ${encrypted ? 'encrypted ' : ''}file was kept.` : ''
    showResult({
      icon: 'close',
      title: keptPath
        ? encrypted ? 'The file could not be decrypted' : 'The file could not be saved'
        : 'The file could not be received',
      text: `${text}${kept}`,
    }, !keptPath, 'receive', keptPath)
  },
}

api.onEvent((event) => handlers[event.type]?.(event))

const drop = $('#drop')
document.addEventListener('dragover', (event) => {
  event.preventDefault()
  if (['pick', 'options'].includes(current())) drop.classList.add('over')
})
document.addEventListener('dragleave', (event) => {
  if (!event.relatedTarget) drop.classList.remove('over')
})
document.addEventListener('drop', (event) => {
  event.preventDefault()
  drop.classList.remove('over')
  const dropped = event.dataTransfer.files[0]
  if (!dropped || !['pick', 'options'].includes(current())) return
  let droppedPath = ''
  try {
    droppedPath = api.pathForFile(dropped)
  } catch {}
  if (!droppedPath) {
    show('pick')
    showError('#pick-error', 'Drop a file from File Explorer to send it.')
    return
  }
  select(api.inspect(droppedPath))
})

$('#choose').addEventListener('click', () => select(api.chooseFile()))
$('#change').addEventListener('click', () => show('pick'))
$('#open-receive').addEventListener('click', () => {
  showError('#pick-error', '')
  resetReceiveForm()
  show('receive')
  $('#receive-url').focus()
})
$('#open-system').addEventListener('click', checkSystem)
$('#check-system').addEventListener('click', checkSystem)
$('#copy-system').addEventListener('click', async () => {
  await api.copy($('#system-command').textContent)
  $('#copy-system').textContent = 'Copied'
})
$('#close-system').addEventListener('click', () => show('pick'))
$('#back-receive').addEventListener('click', () => show('pick'))
$('#start-receive').addEventListener('click', startReceive)
$('#show-receive-password').addEventListener('click', () => {
  setReceivePasswordVisibility($('#receive-password').type === 'password')
})
for (const input of [$('#receive-url'), $('#receive-password')]) {
  input.addEventListener('keydown', (event) => { if (event.key === 'Enter') startReceive() })
}
$('#encrypt').addEventListener('change', (event) => {
  $('#password-fields').hidden = !event.target.checked
  if (!event.target.checked) setPasswordVisibility(false)
  showError('#options-error', '')
  if (event.target.checked) $('#password').focus()
})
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
  setTimeout(() => { $('#copy').lastElementChild.textContent = 'Copy' }, 1500)
})
$('#stop').addEventListener('click', () => api.stop())
$('#cancel').addEventListener('click', () => api.stop())
$('#cancel-share').addEventListener('click', () => api.stop())
$('#cancel-receive').addEventListener('click', () => api.stop())
$('#again').addEventListener('click', () => {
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

api.config().then(applyConfig).catch(() => {})
api.diagnostics().then(applyDiagnostics).catch(() => {})
api.initialFile().then((selected) => selected && select(Promise.resolve(selected)))
api.onOpenFile?.((selected) => selected && select(Promise.resolve(selected)))
