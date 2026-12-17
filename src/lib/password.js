import { randomInt } from 'node:crypto'

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const MIN_LENGTH = 8
const MAX_LENGTH = 256

export function generatePassword({ length = 24, random = randomInt } = {}) {
  if (!Number.isInteger(length) || length < MIN_LENGTH || length > MAX_LENGTH) {
    throw new Error(`Password length must be an integer from ${MIN_LENGTH} to ${MAX_LENGTH}.`)
  }

  let password = ''
  for (let index = 0; index < length; index += 1) password += ALPHABET[random(ALPHABET.length)]
  return password
}
