let sink

/** The desktop app collects technical details here for its diagnostics; the CLI does not. */
export function setTraceSink(next) {
  sink = next
}

export function trace(source, message) {
  if (!sink) return
  for (const line of String(message).split(/\r?\n/)) {
    if (line.trim()) sink(source, line.trim())
  }
}
