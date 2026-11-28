import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from 'node:path'
import { isWithin } from './is-within'
import { metadataAlias } from './metadata-alias'

type BackupPath = {
  /** Lexically normalized absolute source location. */
  path: string
  /** Slash-separated destination root below the clone. */
  name: string
}

/** Maps the selected source to a repository-relative destination before {@link scanSource} canonicalizes its parent.
 * Relative selections retain their invocation-directory hierarchy; absolute selections beneath home retain their home hierarchy.
 * @param input - Source spelling supplied to the CLI, including an optional literal home prefix.
 * @param options - Explicit lexical bases for deterministic callers and tests.
 * @returns Absolute source location and a slash-separated destination root, without resolving symlinks.
 * @throws When input is empty, a filesystem root, metadata, drive-relative, or escapes its relative base.
 * @example resolveBackupPath('cooking/too.txt', { cwd: '/home/user', home: '/home/user' })
 */
export function resolveBackupPath(
  input: string,
  options: { cwd?: string; home?: string } = {},
): BackupPath {
  const { path, name } = mapOperand(input, options)
  return { path, name }
}

/** Shares one reading of the operand between {@link resolveBackupPath} and {@link resolveSourcePath}.
 * @param input - Source spelling supplied to the CLI.
 * @param options - Explicit lexical bases for deterministic callers and tests.
 * @returns The lexical mapping plus the absolute operand with its original dot components.
 * @example mapOperand('link/../notes', { cwd: '/work', home: '/home/user' }).operand // => '/work/link/../notes'
 */
function mapOperand(
  input: string,
  options: { cwd?: string; home?: string },
): BackupPath & { operand: string } {
  if (!input) throw new Error('The source path cannot be empty.')
  // A drive-relative Windows path depends on hidden per-drive working directories.
  if (sep === '\\' && /^[a-z]:($|[^\\/])/i.test(input))
    throw new Error(
      `Drive-relative source paths are unsupported: ${JSON.stringify(input)}`,
    )
  const homeRelative =
    input === '~' ||
    input.startsWith('~/') ||
    (sep === '\\' && input.startsWith('~\\'))
  const absolute = homeRelative || isAbsolute(input)
  // Only relative inputs and Windows drive-less rooted paths need a usable invocation directory.
  const needsWorkingDirectory =
    !absolute ||
    (sep === '\\' && !homeRelative && !/^(?:[a-z]:|[\\/]{2})/i.test(input))
  const cwdInput = needsWorkingDirectory ? (options.cwd ?? process.cwd()) : ''
  const cwd = needsWorkingDirectory ? resolve(cwdInput) : ''
  const homeInput = options.home ?? homedir()
  const home = resolve(homeInput)
  // Expand the prefix textually so redundant separators cannot replace home with a new absolute root.
  const expanded = homeRelative ? `${homeInput}${sep}${input.slice(2)}` : input
  const raw = homeRelative
    ? expanded
    : isAbsolute(input)
      ? input
      : `${cwdInput}${sep}${input}`
  // Inspect original components so normalization cannot hide a metadata traversal.
  for (const component of raw.split(sep === '\\' ? /[\\/]/ : '/')) {
    if (metadataAlias(component))
      throw new Error(`Git metadata alias in source: ${JSON.stringify(input)}`)
  }
  const path = resolve(cwd, expanded)
  if (path === parse(path).root)
    throw new Error(
      `The source cannot be a filesystem root: ${JSON.stringify(input)}`,
    )
  if (!absolute && !isWithin(cwd, path))
    throw new Error(
      `Relative source escapes the working directory: ${JSON.stringify(input)}. Use an absolute or home-relative path instead.`,
    )
  const name = absolute
    ? isWithin(home, path)
      ? relative(home, path) || basename(path)
      : basename(path)
    : relative(cwd, path) || basename(path)
  // A drive-less rooted Windows operand takes its drive from the working directory.
  const operand =
    sep === '\\' && needsWorkingDirectory && absolute
      ? parse(cwd).root.replace(/[\\/]+$/, '') + raw
      : raw
  return { path, name: name.split(sep).join('/'), operand }
}

/** Resolves a directory that {@link resolveSourcePath} is about to traverse.
 * @param path - Directory named by the operand so far.
 * @returns Its physical location.
 * @throws An ENOTDIR error when a file is used as a directory.
 * @example await sourceDirectory('/work/notes')
 */
async function sourceDirectory(path: string): Promise<string> {
  const physical = await realpath(path)
  if (!(await lstat(physical)).isDirectory())
    throw Object.assign(new Error(`Not a directory: ${JSON.stringify(path)}`), {
      code: 'ENOTDIR',
    })
  return physical
}

/** Finds the entry the operating system selects for an operand, for {@link scanSource}; the lexical path can name another directory when '..' follows a symlink.
 * @param input - Source spelling supplied to the CLI.
 * @param options - Explicit lexical bases for deterministic callers and tests.
 * @returns The physical parent joined with the leaf name, so a selected leaf symlink stays a link.
 * @throws When a component is missing, a file is used as a directory, or the operand selects a filesystem root.
 * @example await resolveSourcePath('linked-directory/../notes', { cwd: '/work' }) // => '/target-parent/notes'
 */
export async function resolveSourcePath(
  input: string,
  options: { cwd?: string; home?: string } = {},
): Promise<string> {
  const { operand } = mapOperand(input, options)
  const root = parse(operand).root
  const components = operand
    .slice(root.length)
    .split(sep === '\\' ? /[\\/]+/ : /\/+/)
    .filter(Boolean)
  const leaf = components.at(-1)
  const selectsDirectory = leaf === undefined || leaf === '.' || leaf === '..'
  let path = root
  for (const component of components) {
    // Resolve a link before climbing its parent; a lexical '..' would stay beside the link.
    if (component === '..') path = dirname(await sourceDirectory(path))
    else if (component === '.') path = await sourceDirectory(path)
    else path = join(path, component)
  }
  // A trailing separator asks for a directory, so a regular file there is an error as it is for the OS.
  // A backslash separates components only on Windows; elsewhere it can end a file name.
  if (!selectsDirectory && (sep === '\\' ? /[\\/]$/ : /\/$/).test(operand))
    await sourceDirectory(path)
  const physical = selectsDirectory
    ? path
    : join(await realpath(dirname(path)), basename(path))
  if (physical === parse(physical).root)
    throw new Error(
      `The source cannot be a filesystem root: ${JSON.stringify(input)}`,
    )
  return physical
}
