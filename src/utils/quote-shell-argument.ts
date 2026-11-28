/** Quotes one argument for the recovery commands {@link backup} prints, so a pasted command names exactly the printed path.
 * @param argument - Literal argument, such as a destination path.
 * @returns
 * - Plain words: unchanged
 * - POSIX shells: single-quoted, with embedded single quotes closed and reopened
 * - Windows: single-quoted for PowerShell, with embedded single quotes doubled; cmd.exe has no literal quoting
 * @example
 * quoteShellArgument('notes') // => "notes"
 * quoteShellArgument("it's *") // => "'it'\\''s *'"
 */
export function quoteShellArgument(argument: string): string {
  if (process.platform === 'win32')
    return /^[\w@+=:,.\\/-]+$/.test(argument)
      ? argument
      : `'${argument.replaceAll("'", "''")}'`
  if (/^[\w@%+=:,./-]+$/.test(argument)) return argument
  return `'${argument.replaceAll("'", "'\\''")}'`
}
