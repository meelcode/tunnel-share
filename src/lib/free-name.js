import { constants } from 'node:fs'
import { copyFile, link, unlink } from 'node:fs/promises'
import { extname, join } from 'node:path'

const NO_LINKS = ['EPERM', 'EOPNOTSUPP', 'EXDEV', 'EACCES', 'ENOTSUP', 'EINVAL', 'ENOSYS', 'EMLINK', 'EISDIR']

/** report.pdf.pcv becomes "report (1).pdf.pcv", so it still decrypts to a PDF. */
export function numberedName(name, index) {
  if (index === 0) return name
  const volumeSuffix = name.toLowerCase().endsWith('.pcv') ? name.slice(-4) : ''
  const stem = volumeSuffix ? name.slice(0, -4) : name
  const extension = extname(stem)
  const base = extension ? stem.slice(0, -extension.length) : stem
  return `${base} (${index})${extension}${volumeSuffix}`
}

/** Gives `source` a second name without copying it where the disk allows that. */
export async function linkOrCopy(source, target) {
  try {
    await link(source, target)
  } catch (error) {
    if (!NO_LINKS.includes(error.code)) throw error
    try {
      await copyFile(source, target, constants.COPYFILE_EXCL)
    } catch (copyError) {
      if (copyError.code !== 'EEXIST') await unlink(target).catch(() => {})
      throw copyError
    }
  }
}

export async function moveWithoutReplacing(source, target) {
  await linkOrCopy(source, target)
  await unlink(source)
}

/** Moves a file into a folder; an existing file keeps its name and the new one gets a number. */
export async function moveToFreeName(source, directory, name, { move = moveWithoutReplacing } = {}) {
  for (let index = 0; index < 1_000; index += 1) {
    const target = join(directory, numberedName(name, index))
    try {
      await move(source, target)
      return target
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  throw new Error(`Could not find a free name for ${name}.`)
}
