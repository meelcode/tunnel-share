#!/usr/bin/env node

import { run } from '../src/cli/run.js'

try {
  await run(process.argv.slice(2))
} catch (error) {
  if (error.name === 'ExitPromptError') {
    process.exitCode = 130
  } else if (error.name === 'CancelledError') {
    console.error(`\n${error.message}`)
    process.exitCode = 130
  } else if (error.name === 'FileSelectionCancelledError') {
    console.error(error.message)
    process.exitCode = 0
  } else {
    console.error(`\nError: ${error.message}`)
    process.exitCode = 1
  }
}
