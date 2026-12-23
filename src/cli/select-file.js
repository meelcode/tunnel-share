import input from '@inquirer/input'
import select from '@inquirer/select'
import { resolveFilePath } from '../lib/file-path.js'
import { openFileDialog, openFilesDialog, openFolderDialog } from './file-dialog.js'

export async function selectFile({
  selectPrompt = select,
  inputPrompt = input,
  openDialog = openFileDialog,
  openFiles = openFilesDialog,
  openFolder = openFolderDialog,
} = {}) {
  const source = await selectPrompt({
    message: 'What would you like to send?',
    choices: [
      { name: 'Enter a file or folder path', value: 'path' },
      { name: 'Open a file in file manager', value: 'dialog' },
      { name: 'Open several files', value: 'files' },
      { name: 'Open a folder', value: 'folder' },
    ],
  })

  if (source === 'dialog') return resolveFilePath(await openDialog())
  if (source === 'files') return (await openFiles()).map((path) => resolveFilePath(path))
  if (source === 'folder') return resolveFilePath(await openFolder())

  const path = await inputPrompt({
    message: 'File or folder path:',
    validate: (value) => value.trim().length > 0 || 'Enter a file or folder path.',
  })
  return resolveFilePath(path)
}
