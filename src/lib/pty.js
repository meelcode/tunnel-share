import { constants, accessSync, readFileSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

/**
 * Picocrypt reads passwords only from a terminal, so the desktop app needs a
 * pseudo-terminal. `script` provides one, but some distributions (Fedora)
 * package it separately; Python's standard library is the fallback.
 */
const PYTHON_PTY = `
import os, pty, select, sys
pid, fd = pty.fork()
if pid == 0:
    try:
        os.execv(sys.argv[1], sys.argv[1:])
    except OSError as error:
        print(error)
        os._exit(127)
sources = [fd, 0]
while True:
    ready = select.select(sources, [], [])[0]
    if fd in ready:
        try:
            data = os.read(fd, 65536)
        except OSError:
            data = b''
        if not data:
            break
        os.write(1, data)
    if 0 in ready:
        data = os.read(0, 65536)
        if data:
            os.write(fd, data)
        else:
            sources.remove(0)
status = os.waitpid(pid, 0)[1]
sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status))
`

export function findOnPath(name, { envPath = process.env.PATH, access = accessSync } = {}) {
  for (const directory of [...(envPath ?? '').split(delimiter), '/usr/bin', '/bin']) {
    if (!isAbsolute(directory)) continue
    const candidate = join(directory, name)
    try {
      access(candidate, constants.X_OK)
      return candidate
    } catch {}
  }
  return null
}

/** The command that runs `command` in a pseudo-terminal, or null if there is none. */
export function ptyCommand(command, args, { find = findOnPath } = {}) {
  const script = find('script')
  if (script) return { file: script, args: ['-qec', [command, ...args].map(shellQuote).join(' '), '/dev/null'] }
  const python = find('python3')
  if (python) return { file: python, args: ['-I', '-c', PYTHON_PTY, command, ...args] }
  return null
}

/** `script -c` runs its command with $SHELL, which may not understand POSIX quoting. */
export function ptyEnv(env = process.env) {
  return { ...env, SHELL: '/bin/sh' }
}

export function missingPtyMessage({ read = () => readFileSync('/etc/os-release', 'utf8') } = {}) {
  let ids = ''
  try {
    ids = [...read().matchAll(/^ID(?:_LIKE)?=(.*)$/gm)].map((match) => match[1].replaceAll('"', '')).join(' ')
  } catch {}
  const install = /\b(fedora|rhel|centos)\b/.test(ids) ? 'sudo dnf install util-linux-script'
    : /\b(debian|ubuntu)\b/.test(ids) ? 'sudo apt install bsdutils'
      : /\balpine\b/.test(ids) ? 'sudo apk add util-linux-misc'
        : null
  return install
    ? `Password protection needs the "script" command. Install it with: ${install}`
    : 'Password protection needs the "script" command from util-linux. Install it and try again.'
}

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`
}
