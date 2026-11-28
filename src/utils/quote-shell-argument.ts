/** Quotes one argument for the recovery commands {@link backup} prints, so a pasted command names exactly the printed path.
 * @param argument - Literal argument, such as a destination path.
 * @returns
 * - Plain words: unchanged
 * - POSIX shells: single-quoted, with embedded single quotes closed and reopened
 * - Windows: double-quoted, with embedded double quotes doubled
 * @example
 * quoteShellArgument('notes') // => "notes"
 * quoteShellArgument("it's *") // => "'it'\\''s *'"
 */
export function quoteShellArgument(argument: string): string {
  if (/^[\w@%+=:,./-]+$/.test(argument)) return argument
  if (process.platform === 'win32') return `"${argument.replaceAll('"', '""')}"`
  return `'${argument.replaceAll("'", "'\\''")}'`
}
