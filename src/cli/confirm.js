export async function confirm(inputPrompt, message, { defaultYes = false } = {}) {
  const answer = await inputPrompt({
    message: `${message} ${defaultYes ? '(Y/n)' : '(N/y)'}`,
    validate: (value) => ['', 'n', 'no', 'y', 'yes'].includes(value.trim().toLowerCase())
      || 'Enter y or n.',
  })

  const value = answer.trim().toLowerCase()
  return value === '' ? defaultYes : ['y', 'yes'].includes(value)
}
