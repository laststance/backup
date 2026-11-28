import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  appendFile,
  chmod,
  copyFile,
  cp,
  link,
  lstat,
  lutimes,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rmdir,
  symlink,
  unlink,
} from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { BigIntStats } from 'node:fs'
import type { Repository } from './git'
import { git } from './git'
import {
  EXECUTABLE_MODE_MASK,
  OWNER_READ_MODE_MASK,
  MAX_FILE_SIZE_BYTES,
  NANOSECONDS_PER_MILLISECOND,
} from './constants'
import { readManifest, settledBlobs } from './manifest'
import type { KnownBlob } from './manifest'
import { isWithin } from './utils/is-within'
import { maybeLstat } from './utils/maybe-lstat'
import { readNulRecords } from './utils/read-nul-records'
import { metadataAlias } from './utils/metadata-alias'
import { parseStageRecord } from './utils/parse-stage-record'
import type { StageRecord } from './utils/parse-stage-record'
import {
  resolveBackupPath,
  resolveSourcePath,
} from './utils/resolve-backup-path'

export type Entry = {
  kind: 'directory' | 'file' | 'symlink'
  mode: string
  oid: string
  signature: string
  /** Latest of mtime and ctime; decides whether equal metadata may later stand in for rereading the bytes. */
  changedAtNs: bigint
}
export type Source = {
  /** Source location with a canonical parent, retaining a selected leaf symlink. */
  path: string
  /** Preserved repository-relative destination root, shared by all manifest keys. */
  name: string
  entries: Map<string, Entry>
  /** Wall-clock start of the scan, the reference point for {@link settledBlobs}. */
  scannedAtNs: bigint
}

const planned: unique symbol = Symbol('Plan')

/** What removing one destination entry of the wrong type deletes; every file in it is tracked, so Git can restore it. */
export type Replacement = {
  /** Tracked files and symlinks to unlink. */
  readonly files: readonly string[]
  /** Directories to remove once empty, parents before children. */
  readonly directories: readonly string[]
}

/** The checked destinations of one run, which only {@link validateDestination} can create and {@link copySources} and {@link stageSource} apply. */
export type Plan = {
  readonly sources: readonly Source[]
  /** Index spellings of tracked blobs and symlinks under a directory selection that the scan no longer contains. Deleted after the copy. */
  readonly removals: ReadonlySet<string>
  /** Destination entries whose type differs from the source, keyed by path. Deleted before the copy. */
  readonly replacements: ReadonlyMap<string, Replacement>
  /** Index spellings at or below a replaced entry. They leave the index without a filesystem lookup, because their parent may now be a link. */
  readonly replacedIndexPaths: ReadonlySet<string>
  readonly [planned]: true
}

/** Ignored paths under the selection before {@link copySources} wrote anything, read by {@link stageSource}. */
const ignoredBeforeCopy = new WeakMap<Plan, Set<string>>()

function withinDestinationRoot(source: Source, path: string): boolean {
  return path === source.name || path.startsWith(`${source.name}/`)
}

function isScanExcluded(component: string): boolean {
  return component === '.git'
}

/** Captures metadata for {@link scanSource} to detect replacement or writes while bytes are read.
 * @param stats - Non-following, nanosecond-resolution entry metadata.
 * @returns A stable identity/change marker for this scan.
 * @example signature(await lstat(path, { bigint: true }))
 */
function signature(stats: BigIntStats): string {
  return [
    stats.dev,
    stats.ino,
    stats.size,
    stats.mode,
    stats.mtimeNs,
    stats.ctimeNs,
  ].join(':')
}

/** Hashes raw entries for {@link scanSource} and {@link copySource}, independently of Git filters.
 * @param path - Regular file or symlink, never a followed link.
 * @param stats - Entry metadata observed before reading.
 * @param repository - Supplies Git's object hash algorithm.
 * @param signal - CLI cancellation signal.
 * @param knownBlob - Settled ID from {@link readManifest} or the pre-copy scan; trusted only for an identical signature.
 * @returns The exact Git blob ID and entry mode expected in the index.
 * @example await readEntry(path, stats, repository, signal, knownBlobs.get('notes/a.md'))
 */
async function readEntry(
  path: string,
  stats: BigIntStats,
  repository: Repository,
  signal: AbortSignal,
  knownBlob?: KnownBlob,
): Promise<Entry> {
  signal.throwIfAborted()
  const marker = signature(stats)
  const changedAtNs =
    stats.mtimeNs > stats.ctimeNs ? stats.mtimeNs : stats.ctimeNs
  if (stats.isDirectory())
    return {
      kind: 'directory',
      mode: '040000',
      oid: '',
      signature: marker,
      changedAtNs,
    }
  if (!stats.isFile() && !stats.isSymbolicLink())
    throw new Error(`Unsupported filesystem entry: ${JSON.stringify(path)}`)
  if (stats.size > MAX_FILE_SIZE_BYTES)
    throw new Error(`File exceeds 100 MiB: ${JSON.stringify(path)}`)
  const kind: Entry['kind'] = stats.isSymbolicLink() ? 'symlink' : 'file'
  const mode =
    kind === 'symlink'
      ? '120000'
      : Number(stats.mode) & EXECUTABLE_MODE_MASK
        ? '100755'
        : '100644'
  // Settled entries with identical inode, size, mode, mtime, and ctime reuse the recorded ID without rereading.
  if (knownBlob?.signature === marker)
    return { kind, mode, oid: knownBlob.oid, signature: marker, changedAtNs }
  const hash = createHash(repository.objectFormat)
  if (kind === 'symlink') {
    const target = await readlink(path, { encoding: 'buffer' })
    // Reject undecodable link text instead of silently changing its bytes during copy.
    const targetText = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(target)
    // Git for Windows stores native link separators as '/', then restores native separators on checkout.
    const gitTarget =
      process.platform === 'win32'
        ? Buffer.from(targetText.replaceAll('\\', '/'))
        : target
    hash.update(`blob ${gitTarget.length}\0`).update(gitTarget)
  } else {
    hash.update(`blob ${stats.size}\0`)
    for await (const chunk of createReadStream(path, { signal }))
      hash.update(chunk)
  }
  if (signature(await lstat(path, { bigint: true })) !== marker)
    throw new Error(`Source changed while being read: ${JSON.stringify(path)}`)
  return { kind, mode, oid: hash.digest('hex'), signature: marker, changedAtNs }
}

/** Builds the complete source manifest before {@link backup} writes anything, excluding exact .git components.
 * Entries whose metadata matches the persisted manifest from {@link readManifest} reuse its blob IDs instead of rereading bytes.
 * @param input - One source file, directory, or symlink.
 * @param repository - Destination root and protected metadata directories.
 * @param signal - CLI cancellation signal.
 * @param destinationName - Pre-approved destination root that bypasses {@link resolveBackupPath}; callers pass it to pin the mapping.
 * @returns Canonical source parent, mapped destination root, and byte/type manifest.
 * @example await scanSource("./notes", repository, signal)
 */
export async function scanSource(
  input: string,
  repository: Repository,
  signal: AbortSignal,
  destinationName?: string,
): Promise<Source> {
  // A pre-approved mapping keeps its location as given; canonical parent aliases are not fresh CLI input.
  const mapping =
    destinationName === undefined
      ? resolveBackupPath(input)
      : { path: input, name: destinationName }
  const resolved = mapping.path
  const name = mapping.name
  // A pre-approved mapping is kept as given, while still rejecting invalid internal keys.
  if (
    name
      .split('/')
      .some(
        (part) => !part || part === '.' || part === '..' || metadataAlias(part),
      )
  )
    throw new Error(`Invalid destination path: ${JSON.stringify(name)}`)
  // The OS reaches a fresh operand component by component; '..' after a link leaves the written location.
  const path =
    destinationName === undefined
      ? await resolveSourcePath(input)
      : join(await realpath(dirname(resolved)), basename(resolved))
  if (destinationName === undefined) {
    const written = await realpath(dirname(resolved))
      .then((parent) => join(parent, basename(resolved)))
      .catch(() => undefined)
    // Compared by identity: a case-insensitive volume returns the stored spelling, which may differ from the written one.
    const [writtenStats, reachedStats] = await Promise.all([
      written === undefined ? undefined : maybeLstat(written),
      maybeLstat(path),
    ])
    // The destination is named from the path as written, so content from elsewhere would replace an unrelated backup.
    if (
      reachedStats &&
      (writtenStats?.ino !== reachedStats.ino ||
        writtenStats.dev !== reachedStats.dev)
    )
      throw new Error(
        `The source ${JSON.stringify(input)} reaches ${JSON.stringify(path)} through a symlink, which is not the path as written. Pass that location directly.`,
      )
  }
  // A case-insensitive volume reaches a directory under another spelling of its leaf; compare the stored spelling.
  const stored = (await maybeLstat(path))?.isDirectory()
    ? await realpath(path)
    : path
  if (
    isWithin(repository.directory, stored) ||
    isWithin(stored, repository.directory) ||
    [repository.gitDirectory, repository.commonDirectory].some(
      (metadata) => isWithin(metadata, stored) || isWithin(stored, metadata),
    )
  ) {
    throw new Error(
      'Source and destination/metadata directories must not overlap.',
    )
  }
  const scannedAtNs = BigInt(Date.now()) * NANOSECONDS_PER_MILLISECOND
  const knownBlobs = await readManifest(repository, path, name)
  const entries = await walkSource(path, name, repository, signal, knownBlobs)
  return { path, name, entries, scannedAtNs }
}

/** Walks one source tree for {@link scanSource} and the {@link copySource} stability rescan, excluding exact .git components.
 * @param path - Canonical source location.
 * @param name - Repository-relative destination root used as the key prefix.
 * @param repository - Supplies Git's object hash algorithm.
 * @param signal - CLI cancellation signal.
 * @param knownBlobs - Settled IDs reused for entries whose signature is unchanged; others are reread.
 * @returns Every entry keyed by destination path, parents before their children.
 * @example await walkSource('/home/me/notes', 'notes', repository, signal, new Map()) // => Map { 'notes' => {...}, 'notes/a.md' => {...} }
 */
async function walkSource(
  path: string,
  name: string,
  repository: Repository,
  signal: AbortSignal,
  knownBlobs: ReadonlyMap<string, KnownBlob>,
): Promise<Map<string, Entry>> {
  const entries = new Map<string, Entry>()
  const visit = async (
    absolutePath: string,
    relativePath: string,
  ): Promise<void> => {
    signal.throwIfAborted()
    const stats = await lstat(absolutePath, { bigint: true })
    entries.set(
      relativePath,
      await readEntry(
        absolutePath,
        stats,
        repository,
        signal,
        knownBlobs.get(relativePath),
      ),
    )
    if (!stats.isDirectory()) return
    // Plain buffer names: each child is lstat-ed by visit, and Bun's buffer Dirents carry no name.
    for (const childBytes of await readdir(absolutePath, {
      encoding: 'buffer',
    })) {
      const childName = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      }).decode(childBytes)
      // Ordinary .git is excluded; aliases reject the entire operation before any copy.
      if (isScanExcluded(childName)) continue
      if (metadataAlias(childName))
        throw new Error(
          `Git metadata alias in source: ${JSON.stringify(childName)}`,
        )
      await visit(join(absolutePath, childName), `${relativePath}/${childName}`)
    }
  }
  await visit(path, name)
  return entries
}

/** Lists the ordered parents needed by {@link validateDestination} and {@link copySource} without selecting siblings.
 * @param path - Slash-separated destination key.
 * @returns Ancestors from the clone root toward the selected entry.
 * @example destinationAncestors('cooking/recipes/a.txt') // => ['cooking', 'cooking/recipes']
 */
function destinationAncestors(path: string): string[] {
  const components = path.split('/')
  return components
    .slice(0, -1)
    .map((_, index) => components.slice(0, index + 1).join('/'))
}

/** Checks an existing directory without following a link for destination preflight and copy-time parent rechecks.
 * @param path - Repository-relative directory key.
 * @param repository - Destination root and protected metadata locations.
 * @returns Whether the directory already exists.
 * @throws When the directory aliases metadata, escapes the clone, or is a file or symlink.
 * @example await checkDestinationDirectory('cooking', repository)
 */
async function checkDestinationDirectory(
  path: string,
  repository: Repository,
): Promise<boolean> {
  const destination = join(repository.directory, ...path.split('/'))
  const stats = await maybeLstat(destination)
  if (!stats) return false
  // lstat rejects links even when they point back into the clone.
  if (!stats.isDirectory())
    throw new Error(
      `Destination entry type conflicts or parent changed: ${JSON.stringify(path)}`,
    )
  const canonical = await realpath(destination)
  if (
    !isWithin(repository.directory, canonical) ||
    [repository.gitDirectory, repository.commonDirectory].some((metadata) =>
      isWithin(metadata, canonical),
    )
  )
    throw new Error(
      `Destination aliases protected metadata or escapes the repository: ${JSON.stringify(path)}`,
    )
  return true
}

/** Rejects operands that would write or delete the same destination, before {@link validateDestination} plans anything.
 * @param sources - Every scanned operand of this run.
 * @param canonicalKey - Name folding of the clone volume.
 * @throws When two operands select one source, or one destination equals or contains another.
 * @example assertDisjointSources([cooking, recipesInsideCooking], (path) => path) // throws
 */
function assertDisjointSources(
  sources: readonly Source[],
  canonicalKey: (path: string) => string,
): void {
  // Volumes can store composed and decomposed names as one entry even when they keep ASCII case apart.
  const foldings = [canonicalKey, (path: string) => path.normalize('NFC')]
  for (const [index, first] of sources.entries())
    for (const second of sources.slice(index + 1)) {
      for (const fold of foldings) {
        const [firstName, secondName] = [fold(first.name), fold(second.name)]
        if (
          firstName === secondName ||
          firstName.startsWith(`${secondName}/`) ||
          secondName.startsWith(`${firstName}/`)
        )
          throw new Error(
            `Operands overlap in the backup: ${JSON.stringify(first.name)} and ${JSON.stringify(second.name)}. Pass the containing path once. No files were copied.`,
          )
      }
      const [firstRoot, secondRoot] = [first, second].map((source) =>
        source.entries.get(source.name),
      )
      // A directory has one name, so equal device and inode mean one directory under two spellings.
      const isSameDirectory =
        firstRoot?.kind === 'directory' &&
        secondRoot?.kind === 'directory' &&
        firstRoot.signature.split(':', 2).join(':') ===
          secondRoot.signature.split(':', 2).join(':')
      if (first.path === second.path || isSameDirectory)
        throw new Error(
          `Two operands select the same source: ${JSON.stringify(first.path)}. Pass it once. No files were copied.`,
        )
    }
}

/** Words the stop for {@link validateDestination} when a type replacement would delete something Git cannot restore.
 * @param path - Destination entry the source replaces with another type.
 * @param untracked - First entry there that Git does not track.
 * @returns The error text.
 * @example untrackedReplacementMessage('notes', 'notes/cache.tmp')
 */
function untrackedReplacementMessage(path: string, untracked: string): string {
  return `Cannot replace ${JSON.stringify(path)} with the source's entry of another type: Git does not track ${JSON.stringify(untracked)}, so it could not be restored. Move it out of the clone and retry. No files were copied.`
}

/** Lists what removing a destination directory deletes, for {@link validateDestination}, and refuses anything Git could not restore.
 * @param path - Repository-relative directory the source replaces with a file or symlink.
 * @param repository - Destination clone.
 * @param isTracked - Whether Git tracks a repository-relative path.
 * @param canonicalKey - Name folding of the clone volume.
 * @param signal - CLI cancellation signal.
 * @returns Tracked files and symlinks to unlink, and directories to remove, parents before children.
 * @throws When the directory holds an untracked entry or crosses onto another filesystem.
 * @example await listReplacedDirectory('notes', repository, (path) => tracked.has(path), signal)
 */
async function listReplacedDirectory(
  path: string,
  repository: Repository,
  isTracked: (path: string) => boolean,
  canonicalKey: (path: string) => string,
  signal: AbortSignal,
): Promise<Replacement> {
  const files: string[] = []
  const directories: string[] = []
  // The parent's device: a filesystem mounted on the directory itself would otherwise match its own children.
  const device = (
    await lstat(dirname(join(repository.directory, ...path.split('/'))), {
      bigint: true,
    })
  ).dev
  if (
    (
      await lstat(join(repository.directory, ...path.split('/')), {
        bigint: true,
      })
    ).dev !== device
  )
    throw new Error(untrackedReplacementMessage(path, path))
  const seenKeys = new Set<string>()
  const visit = async (directory: string): Promise<void> => {
    signal.throwIfAborted()
    directories.push(directory)
    const absoluteDirectory = join(
      repository.directory,
      ...directory.split('/'),
    )
    for (const childBytes of await readdir(absoluteDirectory, {
      encoding: 'buffer',
    })) {
      const child = `${directory}/${new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(childBytes)}`
      const stats = await lstat(
        join(repository.directory, ...child.split('/')),
        { bigint: true },
      )
      // A mounted filesystem holds content that no commit of this clone contains.
      if (stats.dev !== device)
        throw new Error(untrackedReplacementMessage(path, child))
      if (stats.isDirectory()) {
        await visit(child)
        continue
      }
      // Ignored files, nested repositories and bare repositories all appear as untracked entries.
      // Two entries with one folded name cannot both be the tracked path.
      if (!isTracked(child) || seenKeys.has(canonicalKey(child)))
        throw new Error(untrackedReplacementMessage(path, child))
      seenKeys.add(canonicalKey(child))
      files.push(child)
    }
  }
  await visit(path)
  return { files, directories }
}

/** Validates every operand's destination after fetch and before {@link copySources}, so a conflict stops the run with the clone unchanged.
 * A destination entry whose type differs from the source is planned for replacement; a directory selection also collects the tracked paths below it that the scan no longer contains.
 * @param sources - Complete source manifests of all operands.
 * @param repository - Locked destination working tree.
 * @param signal - CLI cancellation signal.
 * @returns The {@link Plan} for {@link copySources} and {@link stageSource}, once all selected paths, their parents, every removal and every replacement are safe.
 * @throws On overlapping operands, a parent that is not a directory, a submodule, an unmerged or hidden path, or a replacement that would delete untracked content.
 * @example const plan = await validateDestination([source], repository, signal)
 */
export async function validateDestination(
  sources: readonly Source[],
  repository: Repository,
  signal: AbortSignal,
): Promise<Plan> {
  const upperMetadata = await maybeLstat(join(repository.directory, '.GIT'))
  const lowerMetadata = await lstat(join(repository.directory, '.git'), {
    bigint: true,
  })
  const caseInsensitive =
    upperMetadata?.ino === lowerMetadata.ino &&
    upperMetadata?.dev === lowerMetadata.dev
  const canonicalKey = (path: string) =>
    caseInsensitive ? path.normalize('NFC').toLowerCase() : path
  assertDisjointSources(sources, canonicalKey)
  const selected = new Map<string, string>()
  const required = new Map<
    string,
    { path: string; kind: Entry['kind']; isSelected: boolean }
  >()
  // Worktree entries whose type differs from the source, keyed by destination path; nothing below one is inspected.
  const replacedKinds = new Map<string, 'directory' | 'entry'>()
  for (const source of sources) {
    const paths = [
      ...destinationAncestors(source.name).map(
        (path) => [path, { kind: 'directory' as const }] as const,
      ),
      ...source.entries,
    ]
    for (const [path, entry] of paths) {
      signal.throwIfAborted()
      const key = canonicalKey(path)
      const collision = required.get(key)
      if (collision && collision.path !== path)
        throw new Error(
          `Source paths collide on this filesystem: ${JSON.stringify(collision.path)}, ${JSON.stringify(path)}`,
        )
      const isSelected = source.entries.has(path)
      required.set(key, { path, kind: entry.kind, isSelected })
      if (isSelected) selected.set(key, path)
      // The copy recreates everything below a replaced entry, so there is nothing to compare there.
      if (
        replacedKinds.size &&
        destinationAncestors(path).some((ancestor) =>
          replacedKinds.has(ancestor),
        )
      )
        continue
      // Parent directories are checked before descendants, so lstat never traverses an unchecked ancestor.
      if (!isSelected) {
        await checkDestinationDirectory(path, repository)
        continue
      }
      const destination = join(repository.directory, ...path.split('/'))
      const stats = await maybeLstat(destination)
      if (!stats) continue
      const existingKind = stats.isDirectory()
        ? 'directory'
        : stats.isSymbolicLink()
          ? 'symlink'
          : stats.isFile()
            ? 'file'
            : undefined
      if (!existingKind)
        throw new Error(
          `Unsupported destination entry: ${JSON.stringify(path)}. No files were copied.`,
        )
      // The source alone decides the type; the existing entry is replaced without being followed.
      if (existingKind !== entry.kind) {
        replacedKinds.set(
          path,
          existingKind === 'directory' ? 'directory' : 'entry',
        )
        continue
      }
      if (entry.kind === 'directory') {
        await checkDestinationDirectory(path, repository)
        continue
      }
      // Selected leaf symlinks remain valid; copying preserves the link itself.
      if (entry.kind === 'file') {
        const canonical = await realpath(destination)
        if (
          !isWithin(repository.directory, canonical) ||
          [repository.gitDirectory, repository.commonDirectory].some(
            (metadata) => isWithin(metadata, canonical),
          )
        )
          throw new Error(
            `Destination aliases protected metadata or escapes the repository: ${JSON.stringify(path)}`,
          )
      }
    }
  }
  const directoryRoots = sources
    .filter((source) => source.entries.get(source.name)?.kind === 'directory')
    .map((source) => source.name)
  const removals = new Set<string>()
  const replacedIndexPaths = new Set<string>()
  const trackedReplacedKeys = new Set<string>()
  await git(repository.directory, ['ls-files', '--stage', '-z'], signal, {
    consume: async (output) => {
      for await (const record of readNulRecords(output)) {
        const { mode, stage, path } = parseStageRecord(record)
        let isReplaced = false
        // Every tracked prefix participates, including parents of unrelated tracked siblings.
        for (const prefix of [...destinationAncestors(path), path]) {
          const target = required.get(canonicalKey(prefix))
          if (!target) continue
          if (target.path !== prefix)
            throw new Error(
              `Tracked path collision or submodule: ${JSON.stringify(path)}`,
            )
          if (prefix !== path && target.kind === 'directory') continue
          // A submodule holds a repository this clone's commits cannot restore. An unselected parent must stay a directory.
          if (mode === '160000' || !target.isSelected)
            throw new Error(
              `Tracked path collision or submodule: ${JSON.stringify(path)}`,
            )
          // With core.symlinks=false Git checks a tracked link out as a plain file, and the checkout cannot hold the source's link.
          if (
            prefix === path &&
            target.kind === 'symlink' &&
            mode === '120000' &&
            replacedKinds.get(path) === 'entry'
          )
            throw new Error(
              `Destination entry type conflicts: ${JSON.stringify(path)} is a tracked symlink that this clone checks out as a file (core.symlinks=false). No files were copied.`,
            )
          // A tracked file or symlink at the source's own path is rewritten in place by the copy.
          if (prefix === path && target.kind !== 'directory') {
            trackedReplacedKeys.add(canonicalKey(path))
            continue
          }
          // The tracked path is, or lies below, an entry the source replaces with another type.
          isReplaced = true
          break
        }
        if (isReplaced) {
          if (stage !== '0')
            throw new Error(
              `Tracked path has an unresolved merge conflict: ${JSON.stringify(path)}. Resolve it and retry.`,
            )
          replacedIndexPaths.add(path)
          trackedReplacedKeys.add(canonicalKey(path))
          continue
        }
        if (
          !directoryRoots.some(
            (root) => path === root || path.startsWith(`${root}/`),
          ) ||
          selected.has(canonicalKey(path)) ||
          path.split('/').some(isScanExcluded)
        )
          continue
        if (mode === '160000')
          throw new Error(
            `Tracked path collision or submodule: ${JSON.stringify(path)}`,
          )
        if (stage !== '0')
          throw new Error(
            `Tracked path has an unresolved merge conflict: ${JSON.stringify(path)}. Resolve it and retry.`,
          )
        removals.add(path)
      }
    },
  })
  await git(repository.directory, ['ls-files', '-v', '-z'], signal, {
    consume: async (output) => {
      for await (const record of readNulRecords(output)) {
        const path = record.slice(2)
        // git rm discards a hidden assume-unchanged edit that assertClean cannot see.
        if (
          (selected.has(canonicalKey(path)) ||
            removals.has(path) ||
            replacedIndexPaths.has(path)) &&
          (record[0] === 'S' || record[0] !== record[0]?.toUpperCase())
        )
          throw new Error(
            `Path to back up or delete has skip-worktree or assume-unchanged set: ${JSON.stringify(path)}. Clear the flag and retry.`,
          )
      }
    },
  })
  const replacements = new Map<string, Replacement>()
  for (const [path, kind] of replacedKinds) {
    signal.throwIfAborted()
    replacements.set(
      path,
      kind === 'directory'
        ? await listReplacedDirectory(
            path,
            repository,
            (candidate) => trackedReplacedKeys.has(canonicalKey(candidate)),
            canonicalKey,
            signal,
          )
        : { files: [path], directories: [] },
    )
    if (kind === 'entry' && !trackedReplacedKeys.has(canonicalKey(path)))
      throw new Error(untrackedReplacementMessage(path, path))
  }
  return {
    sources,
    removals,
    replacements,
    replacedIndexPaths,
    [planned]: true,
  }
}

/** Creates and rechecks each destination parent for {@link copySource} without traversing symlinks.
 * @param path - Selected repository-relative destination key.
 * @param repository - Preflighted destination clone.
 * @param signal - CLI cancellation signal.
 * @example await prepareDestinationParents('cooking/recipes/a.txt', repository, signal)
 */
async function prepareDestinationParents(
  path: string,
  repository: Repository,
  signal: AbortSignal,
): Promise<void> {
  for (const ancestor of destinationAncestors(path)) {
    signal.throwIfAborted()
    if (await checkDestinationDirectory(ancestor, repository)) continue
    // Create one component at a time; recursive mkdir could follow a substituted link.
    try {
      await mkdir(join(repository.directory, ...ancestor.split('/')))
    } catch (error) {
      if (!(
        error instanceof Error &&
        'code' in error &&
        error.code === 'EEXIST'
      ))
        throw error
    }
    await checkDestinationDirectory(ancestor, repository)
  }
}

/** Rejects a clone root replaced after preflight, before {@link copySource} reads its index or writes beneath it.
 * @param path - Selected destination key named in the error.
 * @param repository - Clone whose canonical root was resolved at startup.
 * @returns Resolves only while the root path still resolves to itself.
 * @throws When the root became a symlink or now resolves elsewhere.
 * @example await assertCloneRoot('cooking/too.txt', repository)
 */
async function assertCloneRoot(
  path: string,
  repository: Repository,
): Promise<void> {
  if ((await realpath(repository.directory)) !== repository.directory)
    throw new Error(
      `Destination parent changed or escaped the repository: ${JSON.stringify(path)}`,
    )
}

/** Reads the index entries under the selected roots so {@link copySource} and {@link stageSource} leave already-backed-up files untouched.
 * @param sources - Manifests whose destination roots limit the listing.
 * @param repository - Clean, locked destination clone.
 * @param signal - CLI cancellation signal.
 * @returns Unconflicted (stage 0) index records of selected paths, keyed by path.
 * @example (await readIndexedBlobs([source], repository, signal)).get('notes/a.md') // => { mode: '100644', oid: '...', stage: '0', path: 'notes/a.md' }
 */
async function readIndexedBlobs(
  sources: readonly Source[],
  repository: Repository,
  signal: AbortSignal,
): Promise<Map<string, StageRecord>> {
  const indexedBlobs = new Map<string, StageRecord>()
  await git(
    repository.directory,
    ['ls-files', '--stage', '-z', '--', ...sources.map(({ name }) => name)],
    signal,
    {
      consume: async (output) => {
        for await (const record of readNulRecords(output)) {
          const indexed = parseStageRecord(record)
          if (
            indexed.stage === '0' &&
            sources.some((source) => source.entries.has(indexed.path))
          )
            indexedBlobs.set(indexed.path, indexed)
        }
      },
    },
  )
  return indexedBlobs
}

/** Merge-copies preflighted entries for {@link backup} and proves both source stability and copied bytes.
 * Files and symlinks already staged with the same blob ID and mode are skipped; {@link stageSource} still verifies them.
 * @param source - Manifest checked before the first write.
 * @param repository - Clean, locked repository with validated destination paths.
 * @param signal - CLI cancellation signal.
 * @returns Resolves after the source and copied payload still match the original manifest.
 * @example await copySource(source, repository, signal)
 */
export async function copySource(
  source: Source,
  repository: Repository,
  signal: AbortSignal,
): Promise<void> {
  // Read the index only from the validated clone, never from a directory substituted at its path.
  await assertCloneRoot(source.name, repository)
  const indexedBlobs = await readIndexedBlobs([source], repository, signal)
  let ignoresFileMode: boolean | undefined
  for (const [path, entry] of source.entries) {
    signal.throwIfAborted()
    // Manifest destinations are not source paths: only the suffix below the selected root belongs to the origin.
    if (!withinDestinationRoot(source, path))
      throw new Error(
        `Source manifest entry is outside its destination root: ${JSON.stringify(path)}`,
      )
    const indexed = indexedBlobs.get(path)
    // The clean worktree already holds these exact bytes; skipping writes nothing through a possibly swapped parent.
    if (indexed?.oid === entry.oid && indexed.mode === entry.mode) continue
    // With core.fileMode=false Git keeps the recorded mode, so a differing executable bit never needs a rewrite.
    if (
      indexed?.oid === entry.oid &&
      entry.kind === 'file' &&
      (indexed.mode === '100644' || indexed.mode === '100755')
    ) {
      ignoresFileMode ??=
        (
          await git(
            repository.directory,
            ['config', '--bool', '--default', 'true', 'core.fileMode'],
            signal,
          )
        ).stdout.trim() === 'false'
      if (ignoresFileMode) continue
    }
    const suffix =
      path === source.name ? '' : path.slice(source.name.length + 1)
    const origin = suffix
      ? join(source.path, ...suffix.split('/'))
      : source.path
    const destination = join(repository.directory, ...path.split('/'))
    // Validate the clone root before creating missing parents, including when the root itself was replaced.
    await assertCloneRoot(path, repository)
    await prepareDestinationParents(path, repository, signal)
    // Root-level selections have no relative ancestors, so always recheck their canonical parent too.
    const parent = await realpath(dirname(destination))
    if (
      !isWithin(repository.directory, parent) ||
      [repository.gitDirectory, repository.commonDirectory].some((metadata) =>
        isWithin(metadata, parent),
      )
    ) {
      throw new Error(
        `Destination parent changed or escaped the repository: ${JSON.stringify(path)}`,
      )
    }
    const existing = await maybeLstat(destination)
    if (
      existing &&
      (entry.kind === 'directory'
        ? !existing.isDirectory()
        : entry.kind === 'symlink'
          ? !existing.isSymbolicLink()
          : !existing.isFile())
    )
      throw new Error(
        `Destination entry type changed before copying: ${JSON.stringify(path)}`,
      )
    if (entry.kind === 'directory') {
      if (!existing) await mkdir(destination)
      await checkDestinationDirectory(path, repository)
    } else {
      // Remove an existing link first: fs.cp otherwise stats dangling link targets on repeated copies.
      if (entry.kind === 'symlink' && existing) await unlink(destination)
      // fs.cp unlinks replaced files, preserving external hardlinks; verbatim links retain their target text.
      await cp(origin, destination, {
        dereference: false,
        verbatimSymlinks: true,
        force: true,
      })
      // Git for Windows matches index stat at second granularity, so a same-second rewrite with the same size and creation time looks unchanged and `git add` keeps the stale blob.
      const bumped = new Date(Date.now() + 2_000)
      // lutimes: a source that became a link after the scan must not have its target's times changed.
      await lutimes(destination, bumped, bumped)
      if (entry.kind === 'file' && process.platform !== 'win32') {
        const written = await lstat(destination)
        // A source readable only through its group or other bits is copied without owner read, and the clone's owner could not verify it.
        if (written.isFile() && !(written.mode & OWNER_READ_MODE_MASK))
          await chmod(
            destination,
            (written.mode & 0o7777) | OWNER_READ_MODE_MASK,
          )
      }
      const copied = await readEntry(
        destination,
        await lstat(destination, { bigint: true }),
        repository,
        signal,
      )
      if (
        copied.oid !== entry.oid ||
        copied.kind !== entry.kind ||
        copied.mode !== entry.mode
      )
        throw new Error(`Copied content changed: ${JSON.stringify(path)}`)
    }
  }
  // Settled entries with unchanged metadata keep their scanned IDs; recently changed ones are reread.
  const after = await walkSource(
    source.path,
    source.name,
    repository,
    signal,
    settledBlobs(source),
  )
  if (after.size !== source.entries.size)
    throw new Error(
      'Source entries changed during copying. Nothing was pushed.',
    )
  for (const [path, before] of source.entries) {
    const current = after.get(path)
    if (
      !current ||
      current.signature !== before.signature ||
      current.oid !== before.oid ||
      current.kind !== before.kind
    )
      throw new Error(
        `Source changed during copying: ${JSON.stringify(path)}. Nothing was pushed.`,
      )
  }
}

/** Deletes the entries a {@link Plan} replaces with another type, then copies every operand, for {@link backup}.
 * Runs only after all preflight checks passed, so the first deletion is never followed by a preflight stop.
 * @param plan - Checked destinations from {@link validateDestination}.
 * @param repository - Clean, locked repository.
 * @param signal - CLI cancellation signal.
 * @returns Resolves once every source is copied and still matches its manifest.
 * @throws When a replaced entry changed after preflight, or any {@link copySource} check fails.
 * @example await copySources(plan, repository, signal)
 */
export async function copySources(
  plan: Plan,
  repository: Repository,
  signal: AbortSignal,
): Promise<void> {
  const changed = (path: string) =>
    new Error(
      `Destination entry changed before it could be replaced: ${JSON.stringify(path)}`,
    )
  let touchesIgnoreFile = plan.removals.size + plan.replacedIndexPaths.size > 0
  for (const source of plan.sources) {
    if (touchesIgnoreFile) break
    for (const path of source.entries.keys())
      if (path === '.gitignore' || path.endsWith('/.gitignore')) {
        touchesIgnoreFile = true
        break
      }
  }
  // Replacing or rewriting an ignore file makes Git report the files it hid as untracked, so list them first.
  if (touchesIgnoreFile) {
    const ignored = new Set<string>()
    for (const path of await pathsWithStatus(repository, signal, 'ignored'))
      if (plan.sources.some((source) => withinDestinationRoot(source, path)))
        ignored.add(path)
    ignoredBeforeCopy.set(plan, ignored)
  }
  for (const [path, replacement] of plan.replacements) {
    signal.throwIfAborted()
    await assertCloneRoot(path, repository)
    for (const ancestor of destinationAncestors(path))
      if (!(await checkDestinationDirectory(ancestor, repository)))
        throw changed(path)
    // lstat never follows a link, so a directory swapped for a link stops the removal.
    for (const directory of replacement.directories)
      if (
        !(
          await maybeLstat(join(repository.directory, ...directory.split('/')))
        )?.isDirectory()
      )
        throw changed(directory)
    for (const file of replacement.files) {
      signal.throwIfAborted()
      const absoluteFile = join(repository.directory, ...file.split('/'))
      // A parent swapped for a link since the check above would redirect the unlink.
      if ((await realpath(dirname(absoluteFile))) !== dirname(absoluteFile))
        throw changed(file)
      const stats = await maybeLstat(absoluteFile)
      if (!stats || stats.isDirectory()) throw changed(file)
      await unlink(absoluteFile)
    }
    // rmdir refuses a directory that gained an untracked entry after preflight.
    for (const directory of replacement.directories.toReversed()) {
      signal.throwIfAborted()
      await rmdir(join(repository.directory, ...directory.split('/')))
    }
  }
  for (const source of plan.sources)
    await copySource(source, repository, signal)
}

/** Tells one directory entry reached under two spellings from two hard links to one file, for {@link classifyRemovals}.
 * @param first - Absolute path of one name.
 * @param second - Absolute path of the other name, with the same inode.
 * @returns True when both names sit in one directory that lists that inode once.
 * @example await isSameDirectoryEntry('/vault/notes/café.md', '/vault/notes/cafe\u0301.md') // => true on APFS
 */
async function isSameDirectoryEntry(
  first: string,
  second: string,
): Promise<boolean> {
  const [firstParent, secondParent, target] = await Promise.all([
    maybeLstat(dirname(first)),
    maybeLstat(dirname(second)),
    maybeLstat(first),
  ])
  if (
    !firstParent ||
    !secondParent ||
    !target ||
    firstParent.dev !== secondParent.dev ||
    firstParent.ino !== secondParent.ino
  )
    return false
  let names = 0
  for (const name of await readdir(dirname(first))) {
    const entry = await maybeLstat(join(dirname(first), name))
    if (entry && entry.dev === target.dev && entry.ino === target.ino) names++
  }
  return names === 1
}

/**
 * Volumes such as APFS store one entry for some distinct Unicode names. Deleting the old name would delete the file {@link copySource} just wrote under the source name.
 */
async function classifyRemovals(
  sources: readonly Source[],
  repository: Repository,
  removals: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<{ unlink: string[]; indexOnly: string[]; keptPaths: string[] }> {
  const absolute = (path: string) =>
    join(repository.directory, ...path.split('/'))
  const keptInodes = new Map<string, string[]>()
  for (const source of sources)
    for (const [path, entry] of source.entries) {
      if (entry.kind === 'directory') continue
      signal.throwIfAborted()
      const stats = await maybeLstat(
        join(repository.directory, ...path.split('/')),
      )
      if (!stats) continue
      const inode = `${stats.dev}:${stats.ino}`
      keptInodes.set(inode, [...(keptInodes.get(inode) ?? []), path])
    }
  const unlink: string[] = []
  const indexOnly: string[] = []
  const keptPaths = new Set<string>()
  const unlinkedInodes = new Map<string, string>()
  for (const path of removals) {
    signal.throwIfAborted()
    const stats = await maybeLstat(
      join(repository.directory, ...path.split('/')),
    )
    if (!stats) {
      unlink.push(path)
      continue
    }
    const inode = `${stats.dev}:${stats.ino}`
    // One inode is either one entry under two spellings or two hard links; only a hard link is deleted by name.
    let kept: string | undefined
    for (const candidate of keptInodes.get(inode) ?? [])
      if (await isSameDirectoryEntry(absolute(path), absolute(candidate))) {
        kept = candidate
        break
      }
    const unlinked = unlinkedInodes.get(inode)
    if (
      kept !== undefined ||
      (unlinked !== undefined &&
        (await isSameDirectoryEntry(absolute(path), absolute(unlinked))))
    ) {
      indexOnly.push(path)
      if (kept !== undefined) keptPaths.add(kept)
      continue
    }
    unlink.push(path)
    if (unlinked === undefined) unlinkedInodes.set(inode, path)
  }
  return { unlink, indexOnly, keptPaths: [...keptPaths] }
}

/**
 * The volume keeps the first spelling it stored for a directory entry, and `git status` stays dirty if the index spelling and the directory entry disagree.
 */
async function renameDirectoryEntryToSource(
  repository: Repository,
  kept: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  const destination = join(repository.directory, ...kept.split('/'))
  const stats = await maybeLstat(destination)
  if (!stats) return
  const parent = dirname(destination)
  let catalog: string | undefined
  for (const name of await readdir(parent)) {
    const entry = await maybeLstat(join(parent, name))
    if (entry && entry.dev === stats.dev && entry.ino === stats.ino) {
      catalog = name
      break
    }
  }
  if (!catalog || catalog === basename(destination)) return
  const from = join(parent, catalog)
  const temporary = join(
    parent,
    `.backup-name-${randomBytes(8).toString('hex')}`,
  )
  if (stats.isSymbolicLink()) {
    await symlink(await readlink(from), temporary)
  } else {
    try {
      // Some filesystems reject a hard link.
      await link(from, temporary)
    } catch {
      await copyFile(from, temporary)
    }
  }
  try {
    await unlink(from)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
  try {
    await rename(temporary, destination)
  } catch (error) {
    await rename(temporary, from).catch(() => undefined)
    throw error
  }
}

async function pathsWithStatus(
  repository: Repository,
  signal: AbortSignal,
  kind: 'ignored' | 'untracked',
): Promise<Set<string>> {
  const marker = kind === 'ignored' ? '!!' : '??'
  const paths = new Set<string>()
  await git(
    repository.directory,
    [
      'status',
      ...(kind === 'ignored' ? ['--ignored'] : []),
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
    ],
    signal,
    {
      consume: async (output) => {
        for await (const record of readNulRecords(output)) {
          if (!record.startsWith(`${marker} `)) continue
          paths.add(record.slice(3))
        }
      },
    },
  )
  return paths
}

async function appendRevealedIgnoresToExclude(
  repository: Repository,
  sources: readonly Source[],
  ignoredBeforeRemoval: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<void> {
  if (!ignoredBeforeRemoval.size) return
  const untracked = await pathsWithStatus(repository, signal, 'untracked')
  const revealed = [...ignoredBeforeRemoval]
    .filter(
      (path) =>
        untracked.has(path) &&
        sources.some(
          (source) =>
            !source.entries.has(path) && withinDestinationRoot(source, path),
        ),
    )
    .sort()
  if (!revealed.length) return
  const patterns: string[] = []
  for (const path of revealed) {
    if (path.includes('\n') || path.includes('\0'))
      throw new Error(
        `Could not keep ignored ${JSON.stringify(path)} on disk after its ignore rule left the source. Nothing was pushed.`,
      )
    let escaped = ''
    for (const character of path)
      escaped += ' \\*?[]'.includes(character) ? `\\${character}` : character
    patterns.push(`/${escaped}`)
  }
  // Git reads info/exclude from the common directory, which differs from the Git directory in a linked worktree.
  const excludePath = join(repository.commonDirectory, 'info', 'exclude')
  await mkdir(dirname(excludePath), { recursive: true })
  let existing = ''
  try {
    existing = await readFile(excludePath, 'utf8')
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error
  }
  const present = new Set(existing.split('\n'))
  const additions = patterns.filter((pattern) => !present.has(pattern))
  if (!additions.length) return
  const prefix = existing.length === 0 || existing.endsWith('\n') ? '' : '\n'
  await appendFile(excludePath, `${prefix}${additions.join('\n')}\n`)
}

/** Deletes a {@link Plan}'s removals, drops the index records of replaced entries, streams exact selected paths of every operand into Git, and checks staged blob IDs/types for {@link backup} before commit.
 * Paths already staged with the expected blob ID and mode are not re-added, but every selected path is still verified.
 * @param plan - Original source byte/type manifests and the tracked paths they no longer contain, from {@link validateDestination}.
 * @param repository - Destination working tree after copying.
 * @param signal - CLI cancellation signal.
 * @returns Whether selected content or deletions differ from HEAD.
 * @throws When a removal survives in the clone or index, or Git stages any other path.
 * @example await stageSource(plan, repository, signal)
 */
export async function stageSource(
  plan: Plan,
  repository: Repository,
  signal: AbortSignal,
): Promise<boolean> {
  const { sources, removals, replacedIndexPaths } = plan
  const withinSelection = (path: string) =>
    sources.some((source) => withinDestinationRoot(source, path))
  const recorded = ignoredBeforeCopy.get(plan)
  const ignoredBeforeRemoval = recorded ?? new Set<string>()
  if (removals.size || replacedIndexPaths.size) {
    const checked = new Set<string>()
    for (const path of removals)
      for (const ancestor of destinationAncestors(path)) {
        if (checked.has(ancestor)) continue
        signal.throwIfAborted()
        await checkDestinationDirectory(ancestor, repository)
        checked.add(ancestor)
      }
    // Only a caller that staged without {@link copySources} reaches this later, less complete listing.
    if (!recorded)
      for (const path of await pathsWithStatus(repository, signal, 'ignored'))
        if (withinSelection(path)) ignoredBeforeRemoval.add(path)
    const { unlink, indexOnly, keptPaths } = await classifyRemovals(
      sources,
      repository,
      removals,
      signal,
    )
    for (const kept of keptPaths)
      await renameDirectoryEntryToSource(repository, kept, signal)
    const removePaths = async (paths: string[], cached: boolean) => {
      if (!paths.length) return
      const args = [
        'rm',
        '--quiet',
        '--pathspec-from-file=-',
        '--pathspec-file-nul',
      ]
      if (cached) args.splice(1, 0, '--cached')
      await git(repository.directory, args, signal, {
        input: (function* () {
          for (const path of paths) yield `${path}\0`
        })(),
      })
    }
    await removePaths(unlink, false)
    // Replaced entries are already gone from disk; only their index records remain.
    await removePaths([...indexOnly, ...replacedIndexPaths], true)
    // git rm exits 0 after a failed unlink once an earlier path was removed.
    for (const path of unlink)
      if (await maybeLstat(join(repository.directory, ...path.split('/'))))
        throw new Error(
          `Could not delete ${JSON.stringify(path)} from the clone. Nothing was pushed.`,
        )
    for (const kept of keptPaths)
      if (!(await maybeLstat(join(repository.directory, ...kept.split('/')))))
        throw new Error(
          `Could not keep ${JSON.stringify(kept)} while removing its other tracked name. Nothing was pushed.`,
        )
  }
  const files = new Map(
    sources
      .flatMap((source) => [...source.entries])
      .filter(([, entry]) => entry.kind !== 'directory'),
  )
  if (files.size) {
    const indexedBlobs = await readIndexedBlobs(sources, repository, signal)
    const fileMode = await git(
      repository.directory,
      ['config', '--bool', '--default', 'true', 'core.fileMode'],
      signal,
    )
    // Git retains tracked modes and gives new files 100644 when filesystem executable bits are ignored.
    if (fileMode.stdout.trim() === 'false') {
      for (const [path, entry] of files) {
        if (entry.kind !== 'file') continue
        const indexedMode = indexedBlobs.get(path)?.mode
        files.set(path, {
          ...entry,
          mode:
            indexedMode === '100644' || indexedMode === '100755'
              ? indexedMode
              : '100644',
        })
      }
    }
    // Add only paths whose staged blob or mode differs: Git's pathspec matching grows with the path count.
    const unstagedPaths = [...files]
      .filter(([path, entry]) => {
        const indexed = indexedBlobs.get(path)
        return indexed?.oid !== entry.oid || indexed.mode !== entry.mode
      })
      .map(([path]) => path)
    if (unstagedPaths.length)
      await git(
        repository.directory,
        ['add', '--force', '--pathspec-from-file=-', '--pathspec-file-nul'],
        signal,
        {
          input: (function* () {
            for (const path of unstagedPaths) yield `${path}\0`
          })(),
        },
      )
  }
  let matched = 0
  await git(repository.directory, ['ls-files', '--stage', '-z'], signal, {
    consume: async (output) => {
      for await (const record of readNulRecords(output)) {
        const { mode, oid, stage, path } = parseStageRecord(record)
        const entry = files.get(path)
        if (!entry) {
          if (withinSelection(path) && !path.split('/').some(isScanExcluded))
            throw new Error(
              `Git still tracks a path the source no longer contains: ${JSON.stringify(path)}. Nothing was pushed.`,
            )
          continue
        }
        if (mode !== entry.mode || oid !== entry.oid || stage !== '0') {
          throw new Error(
            `Git changed the selected bytes or entry type: ${JSON.stringify(path)}. Inspect .gitattributes, filters, and index flags; nothing was pushed.`,
          )
        }
        matched++
      }
    },
  })
  if (matched !== files.size)
    throw new Error(
      'Git did not stage every selected file. Nothing was pushed.',
    )
  let changed = false
  let deleted = 0
  await git(
    repository.directory,
    ['diff', '--cached', '--name-only', '--no-renames', '-z'],
    signal,
    {
      consume: async (output) => {
        for await (const path of readNulRecords(output)) {
          if (removals.has(path) || replacedIndexPaths.has(path)) deleted++
          else if (!files.has(path))
            throw new Error(
              `Unselected staged change detected: ${JSON.stringify(path)}. Nothing was pushed.`,
            )
          changed = true
        }
      },
    },
  )
  if (deleted !== removals.size + replacedIndexPaths.size)
    throw new Error('Git did not stage every deletion. Nothing was pushed.')
  await appendRevealedIgnoresToExclude(
    repository,
    sources,
    ignoredBeforeRemoval,
    signal,
  )
  return changed
}
