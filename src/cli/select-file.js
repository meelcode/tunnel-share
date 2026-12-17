import input from '@inquirer/input'
import select from '@inquirer/select'
import { resolveFilePath } from '../lib/file-path.js'
import { openFileDialog } from './file-dialog.js'

export async function selectFile({
  selectPrompt = select,
  inputPrompt = input,
  openDialog = openFileDialog,
} = {}) {
  const source = await selectPrompt({
    message: 'How would you like to select a file?',
    choices: [
      { name: 'Enter a file path', value: 'path' },
      { name: 'Open in file manager', value: 'dialog' },
    ],
  })

  if (source === 'dialog') return resolveFilePath(await openDialog())

  const path = await inputPrompt({
    message: 'File path:',
    validate: (value) => value.trim().length > 0 || 'Enter a file path.',
  })
  return resolveFilePath(path)
}
