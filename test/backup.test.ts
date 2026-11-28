import { expect, test } from 'bun:test'
import {
  chmod,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { version } from '../package.json'
import { runCommand } from '../src/utils/run-command'
import { createWorld, put, recover, useFixtures } from './helpers'

useFixtures()

test('registers one private clone, restores binary bytes, and drops a file removed from the backed-up directory', async () => {
  // Arrange
  const world = await createWorld()
  await put(
    join(world.source, 'notes', 'binary.dat'),
    new Uint8Array([0, 255, 13, 10, 128]),
  )
  await put(join(world.source, 'notes', 'removed.md'), 'retain me\n')
  await put(join(world.source, 'notes', '.git', 'config'), 'excluded')

  // Act
  await world.cli(['--repo', world.repo, 'notes'])
  await rm(join(world.source, 'notes', 'removed.md'))
  const again = await world.cli(['notes'])
  const third = await world.cli(['notes'])
  const restored = await recover(world)

  // Assert
  expect(again.stdout).toContain('Removed 1 path missing from the source')
  expect(again.stdout).not.toContain('Unchanged')
  expect(third.stdout).toContain('Unchanged')
  expect([...(await readFile(join(restored, 'notes', 'binary.dat')))]).toEqual([
    0, 255, 13, 10, 128,
  ])
  expect(
    await lstat(join(restored, 'notes', 'removed.md')).catch(() => undefined),
  ).toBeUndefined()
  expect(
    await lstat(join(world.repo, 'notes', 'removed.md')).catch(() => undefined),
  ).toBeUndefined()
  expect(
    (await world.git(['show', 'main~1:notes/removed.md'], world.remote)).stdout,
  ).toBe('retain me\n')
  expect(
    await lstat(join(world.repo, 'notes', '.git')).catch(() => undefined),
  ).toBeUndefined()
  expect(
    JSON.parse(
      await readFile(
        join(world.home, '.config', 'laststance-backup', 'config.json'),
        'utf8',
      ),
    ),
  ).toEqual({
    version: 1,
    directory: world.repo,
    branch: 'main',
    repositoryId: 123456,
    githubRepository: 'test-owner/private-backup',
  })
})

test('pushes all manual pending commits even when the selected source is unchanged', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'foo.md'), 'same\n')
  await world.cli(['--repo', world.repo, 'foo.md'])
  await put(join(world.repo, 'manual.md'), 'manual history\n')
  await world.commit('manual commit')
  const localHead = (await world.git(['rev-parse', 'HEAD'])).stdout

  // Act
  await world.cli(['foo.md'])

  // Assert
  expect((await world.git(['rev-parse', 'main'], world.remote)).stdout).toBe(
    localHead,
  )
  expect(
    (
      await world.git(['rev-list', '--count', 'main'], world.remote)
    ).stdout.trim(),
  ).toBe('2')
})

test('retains the backup commit after rejected push and retries without a duplicate commit', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'foo.md'), 'retry\n')
  const hook = join(world.remote, 'hooks', 'pre-receive')
  await put(hook, "#!/bin/sh\necho 'fixture rejects push' >&2\nexit 1\n")
  await chmod(hook, 0o755)

  // Act
  await expect(world.cli(['--repo', world.repo, 'foo.md'])).rejects.toThrow(
    'Local commits are retained',
  )
  const localHead = (await world.git(['rev-parse', 'HEAD'])).stdout
  await rm(hook)
  await world.cli(['foo.md'])

  // Assert
  expect((await world.git(['rev-parse', 'main'], world.remote)).stdout).toBe(
    localHead,
  )
  expect((await world.git(['rev-list', '--count', 'HEAD'])).stdout.trim()).toBe(
    '1',
  )
})

test('reconciles an accepted push with a lost transport response on the next invocation', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'foo.md'), 'accepted\n')

  // Act
  await expect(
    world.cli(['--repo', world.repo, 'foo.md'], {
      BACKUP_TEST_LOST_RESPONSE: '1',
    }),
  ).rejects.toThrow('Push completion is unconfirmed')
  const again = await world.cli(['foo.md'])

  // Assert
  expect(again.stdout).toContain('Unchanged')
  expect(
    (
      await world.git(['rev-list', '--count', 'main'], world.remote)
    ).stdout.trim(),
  ).toBe('1')
})

test.each([
  ['public repository', { BACKUP_TEST_PUBLIC: '1' }, 'verified private'],
  [
    'enabled Actions',
    { BACKUP_TEST_ACTIONS: 'enabled' },
    'Disable it in repository: https://github.com/test-owner/private-backup/settings/actions',
  ],
  ['unverifiable API', { BACKUP_TEST_GH_ERROR: '1' }, 'GitHub API denied'],
])('rejects %s before copying', async (_label, environment, message) => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'foo.md'), 'private\n')

  // Act / Assert
  await expect(
    world.cli(['--repo', world.repo, 'foo.md'], environment),
  ).rejects.toThrow(message)
  expect(
    await lstat(join(world.repo, 'foo.md')).catch(() => undefined),
  ).toBeUndefined()
})

test('stops before push when Actions become enabled after copying', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'foo.md'), 'private\n')

  // Act / Assert
  await expect(
    world.cli(['--repo', world.repo, 'foo.md'], {
      BACKUP_TEST_ACTIONS_AFTER: '3',
    }),
  ).rejects.toThrow('Actions must be disabled')
  expect(
    (await world.git(['show-ref'], world.remote).catch(() => ({ stdout: '' })))
      .stdout,
  ).toBe('')
  expect((await world.git(['rev-list', '--count', 'HEAD'])).stdout.trim()).toBe(
    '1',
  )
})

test('refuses Git attributes that normalize selected bytes', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.repo, '.gitattributes'), '*.txt text eol=lf\n')
  await world.commit()
  await put(join(world.source, 'windows.txt'), 'one\r\ntwo\r\n')

  // Act / Assert
  await expect(
    world.cli(['--repo', world.repo, 'windows.txt']),
  ).rejects.toThrow('Git changed the selected bytes')
  expect((await world.git(['rev-list', '--count', 'HEAD'])).stdout.trim()).toBe(
    '1',
  )
  expect(await readFile(join(world.repo, 'windows.txt'), 'utf8')).toBe(
    'one\r\ntwo\r\n',
  )
})

test.each(['--assume-unchanged', '--skip-worktree'])(
  'rejects a selected path hidden by %s before copying',
  async (flag) => {
    // Arrange
    const world = await createWorld()
    await put(join(world.repo, 'foo.md'), 'original\n')
    await world.commit()
    await world.git(['update-index', flag, 'foo.md'])
    await put(join(world.source, 'foo.md'), 'changed\n')

    // Act / Assert
    await expect(world.cli(['--repo', world.repo, 'foo.md'])).rejects.toThrow(
      'skip-worktree or assume-unchanged',
    )
    expect(await readFile(join(world.repo, 'foo.md'), 'utf8')).toBe(
      'original\n',
    )
  },
)

test.each(['--assume-unchanged', '--skip-worktree'])(
  'rejects deleting a file hidden by %s before copying the directory source',
  async (flag) => {
    // Arrange
    const world = await createWorld()
    await put(join(world.repo, 'notes', 'hidden.md'), 'committed\n')
    await world.commit()
    await world.git(['update-index', flag, 'notes/hidden.md'])
    await put(join(world.repo, 'notes', 'hidden.md'), 'local edit\n')
    await put(join(world.source, 'notes', 'new.md'), 'must not copy\n')

    // Act / Assert
    await expect(world.cli(['--repo', world.repo, 'notes'])).rejects.toThrow(
      'skip-worktree or assume-unchanged',
    )
    expect(await readFile(join(world.repo, 'notes', 'hidden.md'), 'utf8')).toBe(
      'local edit\n',
    )
    expect(
      await lstat(join(world.repo, 'notes', 'new.md')).catch(() => undefined),
    ).toBeUndefined()
  },
)

// Generated by /ship Step 7.
// Value: protects=a hidden local edit at a path the source replaces with another type is never deleted; fails_when=the skip-worktree/assume-unchanged check stops covering replacedIndexPaths; why_new=existing hidden-flag tests cover selected paths and removals, not type replacements; seam=none; no_claim=none beyond protects
test.each(['--assume-unchanged', '--skip-worktree'])(
  'keeps a file hidden by %s when the source has a directory at its path',
  async (flag) => {
    // Arrange
    const world = await createWorld()
    await put(join(world.repo, 'notes', 'z'), 'committed\n')
    await world.commit()
    await world.git(['update-index', flag, 'notes/z'])
    await put(join(world.repo, 'notes', 'z'), 'local edit\n')
    await put(join(world.source, 'notes', 'z', 'child.md'), 'directory\n')

    // Act / Assert
    await expect(world.cli(['--repo', world.repo, 'notes'])).rejects.toThrow(
      'skip-worktree or assume-unchanged',
    )
    expect(await readFile(join(world.repo, 'notes', 'z'), 'utf8')).toBe(
      'local edit\n',
    )
  },
)

test('rejects a submodule inside the selected directory before copying', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.repo, 'seed.txt'), 'seed\n')
  await world.commit()
  const head = (await world.git(['rev-parse', 'HEAD'])).stdout.trim()
  await mkdir(join(world.repo, 'notes', 'vendor'), { recursive: true })
  await world.git([
    'update-index',
    '--add',
    '--cacheinfo',
    `160000,${head},notes/vendor`,
  ])
  await world.git(['commit', '-m', 'track submodule'])
  await put(join(world.source, 'notes', 'new.md'), 'must not copy\n')

  // Act / Assert
  await expect(world.cli(['--repo', world.repo, 'notes'])).rejects.toThrow(
    'submodule',
  )
  expect(
    await lstat(join(world.repo, 'notes', 'new.md')).catch(() => undefined),
  ).toBeUndefined()
})

test('publishes the source directory where the clone tracked a file of the same name', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.repo, 'notes', 'a.md'), 'older\n')
  await put(join(world.repo, 'notes', 'z'), 'file\n')
  await world.commit()
  await put(join(world.source, 'notes', 'a.md'), 'current\n')
  await put(join(world.source, 'notes', 'z', 'child.md'), 'directory\n')

  // Act
  await world.cli(['--repo', world.repo, 'notes'])

  // Assert
  expect(
    (await world.git(['ls-tree', '-r', '--name-only', 'main'], world.remote))
      .stdout,
  ).toBe('notes/a.md\nnotes/z/child.md\n')
  expect(await readFile(join(world.repo, 'notes', 'a.md'), 'utf8')).toBe(
    'current\n',
  )
})

test('backs up two sources in one commit', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'notes', 'a.md'), 'note\n')
  await put(join(world.source, 'cooking', 'too.txt'), 'recipe\n')
  await put(join(world.source, 'cooking', 'other.txt'), 'not selected\n')

  // Act
  const result = await world.cli([
    '--repo',
    world.repo,
    'notes',
    'cooking/too.txt',
  ])

  // Assert
  expect(
    (await world.git(['log', '--format=%s', 'main'], world.remote)).stdout,
  ).toBe('chore(backup): update notes, cooking/too.txt\n')
  expect(
    (await world.git(['ls-tree', '-r', '--name-only', 'main'], world.remote))
      .stdout,
  ).toBe('cooking/too.txt\nnotes/a.md\n')
  expect(result.stdout).toContain('Backed up "notes, cooking/too.txt"')
})

test('reports one total of paths removed across all sources', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'notes', 'keep.md'), 'keep\n')
  await put(join(world.source, 'notes', 'gone.md'), 'gone\n')
  await put(join(world.source, 'cooking', 'keep.txt'), 'keep\n')
  await put(join(world.source, 'cooking', 'gone.txt'), 'gone\n')
  await world.cli(['--repo', world.repo, 'notes', 'cooking'])
  await rm(join(world.source, 'notes', 'gone.md'))
  await rm(join(world.source, 'cooking', 'gone.txt'))

  // Act
  const result = await world.cli(['notes', 'cooking'])

  // Assert
  expect(result.stdout).toContain('Removed 2 paths missing from the source.')
  expect(
    (await world.git(['ls-tree', '-r', '--name-only', 'main'], world.remote))
      .stdout,
  ).toBe('cooking/keep.txt\nnotes/keep.md\n')
})

test.each([
  ['cooking', 'cooking/recipes'],
  ['cooking/too.txt', 'cooking'],
])(
  'rejects %j together with %j because one backup contains the other',
  async (first, second) => {
    // Arrange
    const world = await createWorld()
    await put(join(world.source, 'cooking', 'too.txt'), 'recipe\n')
    await put(join(world.source, 'cooking', 'recipes', 'cake.txt'), 'cake\n')

    // Act / Assert
    await expect(
      world.cli(['--repo', world.repo, first, second]),
    ).rejects.toThrow('Operands overlap in the backup')
    expect(
      await lstat(join(world.repo, 'cooking')).catch(() => undefined),
    ).toBeUndefined()
  },
)

test('rejects one source directory named twice through a symlinked parent', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'real', 'notes', 'a.md'), 'note\n')
  await symlink(join(world.source, 'real'), join(world.source, 'alias'), 'dir')

  // Act / Assert
  await expect(
    world.cli(['--repo', world.repo, 'real/notes', 'alias/notes']),
  ).rejects.toThrow('Two operands select the same source')
  expect(
    await lstat(join(world.repo, 'real')).catch(() => undefined),
  ).toBeUndefined()
})

test('rejects two sources whose names differ only in Unicode normalization', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'Café', 'a.md'), 'composed\n')
  await put(join(world.source, 'Cafe\u0301', 'b.md'), 'decomposed\n')

  // Act / Assert
  await expect(
    world.cli(['--repo', world.repo, 'Café', 'Cafe\u0301']),
  ).rejects.toThrow('Operands overlap in the backup')
  expect((await world.git(['status', '--porcelain'])).stdout).toBe('')
})

test('treats names that differ only in case as one backup exactly when the clone volume does', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'Notes', 'upper.md'), 'upper\n')
  await put(join(world.source, 'notes', 'lower.md'), 'lower\n')
  const foldsCase =
    (await lstat(join(world.repo, '.GIT')).catch(() => undefined)) !== undefined

  // Act
  const result = world.cli(['--repo', world.repo, 'Notes', 'notes'])

  // Assert
  if (foldsCase)
    await expect(result).rejects.toThrow('Operands overlap in the backup')
  else {
    await result
    expect(
      (await world.git(['ls-tree', '-r', '--name-only', 'main'], world.remote))
        .stdout,
    ).toBe('Notes/upper.md\nnotes/lower.md\n')
  }
})

test('copies and deletes nothing when a later source is missing', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'notes', 'keep.md'), 'keep\n')
  await put(join(world.source, 'notes', 'gone.md'), 'gone\n')
  await world.cli(['--repo', world.repo, 'notes'])
  await rm(join(world.source, 'notes', 'gone.md'))
  await put(join(world.source, 'notes', 'new.md'), 'new\n')
  const head = (await world.git(['rev-parse', 'HEAD'])).stdout

  // Act / Assert
  await expect(world.cli(['notes', 'missing'])).rejects.toThrow(
    'Backup failed during preflight',
  )
  expect(await readFile(join(world.repo, 'notes', 'gone.md'), 'utf8')).toBe(
    'gone\n',
  )
  expect(
    await lstat(join(world.repo, 'notes', 'new.md')).catch(() => undefined),
  ).toBeUndefined()
  expect((await world.git(['rev-parse', 'HEAD'])).stdout).toBe(head)
})

test('stops when a parent traversal in the source follows a symlink to another directory', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'notes', 'mine.md'), 'mine\n')
  await put(join(world.root, 'elsewhere', 'notes', 'theirs.md'), 'theirs\n')
  await mkdir(join(world.root, 'elsewhere', 'inner'))
  await symlink(
    join(world.root, 'elsewhere', 'inner'),
    join(world.source, 'link'),
    'dir',
  )

  // Act / Assert
  await expect(
    world.cli(['--repo', world.repo, 'link/../notes']),
  ).rejects.toThrow('through a symlink')
  expect(
    await lstat(join(world.repo, 'notes')).catch(() => undefined),
  ).toBeUndefined()
})

test('stops when a trailing separator asks for a directory but the source is a file', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'plain.md'), 'file\n')

  // Act / Assert
  await expect(world.cli(['--repo', world.repo, 'plain.md/'])).rejects.toThrow(
    'Backup failed during preflight',
  )
  expect(
    await lstat(join(world.repo, 'plain.md')).catch(() => undefined),
  ).toBeUndefined()
})

test('stops when a parent traversal in the source passes through a missing directory', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'notes', 'a.md'), 'note\n')

  // Act / Assert
  await expect(
    world.cli(['--repo', world.repo, 'missing/../notes']),
  ).rejects.toThrow('Backup failed during preflight')
  expect(
    await lstat(join(world.repo, 'notes')).catch(() => undefined),
  ).toBeUndefined()
})

test.skipIf(process.platform === 'win32')(
  'names every destination when copying the second of two sources fails',
  async () => {
    // Arrange
    const world = await createWorld()
    await put(join(world.repo, 'second', 'locked', 'keep.md'), 'retained\n')
    await world.commit()
    await put(join(world.source, 'first', 'a.md'), 'first\n')
    await put(join(world.source, 'second', 'locked', 'keep.md'), 'retained\n')
    await put(join(world.source, 'second', 'locked', 'new.md'), 'blocked\n')
    const locked = join(world.repo, 'second', 'locked')
    await chmod(locked, 0o500)
    try {
      // Act
      const result = world.cli(['--repo', world.repo, 'first', 'second'])

      // Assert
      await expect(result).rejects.toThrow('Backup failed during copying')
      await expect(result).rejects.toThrow(
        'Affected destinations: "first", "second".',
      )
      expect((await world.git(['log', '--format=%s'])).stdout).toBe(
        'fixture setup\n',
      )
    } finally {
      // Restore fixture permissions so cleanup can remove the temporary directory.
      await chmod(locked, 0o755)
    }
  },
)

test.skipIf(process.platform === 'win32')(
  'prints recovery commands that leave a clone the next run accepts after a failed first backup',
  async () => {
    // Arrange
    const world = await createWorld()
    await put(join(world.repo, 'seed.md'), 'seed\n')
    await world.commit()
    await put(join(world.source, '*'), 'literal star\n')
    await put(join(world.source, 'notes', 'a.md'), 'note\n')
    const hook = join(world.repo, '.git', 'hooks', 'pre-commit')
    await put(hook, '#!/bin/sh\nexit 1\n')
    await chmod(hook, 0o755)
    const failure: unknown = await world
      .cli(['--repo', world.repo, '*', 'notes'])
      .catch((error: unknown) => error)
    const message = failure instanceof Error ? failure.message : ''
    const commands = message
      .split('\n')
      .filter((line) => line.startsWith('  git '))
    await rm(hook)

    // Act
    for (const command of commands)
      await runCommand('sh', ['-c', command], { env: world.env })
    const retried = await world.cli(['*', 'notes'])

    // Assert
    expect(message).toContain(
      "--literal-pathspecs rm -r --quiet --cached --ignore-unmatch -- '*' notes",
    )
    expect(commands).toHaveLength(6)
    expect(retried.stdout).toContain('Backed up "*, notes"')
    expect(
      (await world.git(['ls-tree', '-r', '--name-only', 'main'], world.remote))
        .stdout,
    ).toBe('*\nnotes/a.md\nseed.md\n')
  },
)

test.skipIf(process.platform === 'win32')(
  'prints a restore command for a destination the clone already committed',
  async () => {
    // Arrange
    const world = await createWorld()
    await put(join(world.source, 'notes', 'a.md'), 'first\n')
    await world.cli(['--repo', world.repo, 'notes'])
    await put(join(world.source, 'notes', 'a.md'), 'second\n')
    await put(join(world.source, 'notes', 'b.md'), 'added\n')
    const hook = join(world.repo, '.git', 'hooks', 'pre-commit')
    await put(hook, '#!/bin/sh\nexit 1\n')
    await chmod(hook, 0o755)
    const failure: unknown = await world
      .cli(['notes'])
      .catch((error: unknown) => error)
    const message = failure instanceof Error ? failure.message : ''

    // Act
    for (const command of message
      .split('\n')
      .filter((line) => line.startsWith('  git ')))
      await runCommand('sh', ['-c', command], { env: world.env })

    // Assert
    expect(message).toContain(
      '--literal-pathspecs restore --staged --worktree -- notes',
    )
    expect(await readFile(join(world.repo, 'notes', 'a.md'), 'utf8')).toBe(
      'first\n',
    )
    expect((await world.git(['status', '--porcelain'])).stdout).toBe('')
  },
)

test('rejects metadata aliases before writing any selected content', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'notes', 'a.md'), 'would copy\n')
  await put(join(world.source, 'notes', '.GIT', 'config'), 'danger\n')
  const before = await readFile(join(world.repo, '.git', 'config'), 'utf8')

  // Act / Assert
  await expect(world.cli(['--repo', world.repo, 'notes'])).rejects.toThrow(
    'Git metadata alias',
  )
  expect(
    await lstat(join(world.repo, 'notes')).catch(() => undefined),
  ).toBeUndefined()
  expect(await readFile(join(world.repo, '.git', 'config'), 'utf8')).toBe(
    before,
  )
})

test('rejects oversized files before copying their smaller siblings', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'notes', 'a.md'), 'small\n')
  await put(join(world.source, 'notes', 'large.bin'), '')
  await truncate(
    join(world.source, 'notes', 'large.bin'),
    100 * 1024 * 1024 + 1,
  )

  // Act / Assert
  await expect(world.cli(['--repo', world.repo, 'notes'])).rejects.toThrow(
    'exceeds 100 MiB',
  )
  expect(
    await lstat(join(world.repo, 'notes')).catch(() => undefined),
  ).toBeUndefined()
})

test('stages only literal selected filenames and leaves ignored unrelated content alone', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.repo, '.gitignore'), '*\n')
  await world.git(['add', '--force', '.gitignore'])
  await world.git(['commit', '-m', 'ignore fixture'])
  await put(join(world.repo, 'unrelated-secret'), 'must remain untracked')
  const names =
    process.platform === 'win32'
      ? ['[bracket].md', '-draft.md', '日本語 space.md']
      : [
          '*',
          '[bracket].md',
          '-draft.md',
          '日本語 space.md',
          'line\nbreak.md',
          ':(glob)*',
        ]
  for (const name of names) await put(join(world.source, name), 'literal\n')

  // Act
  await world.cli(['--repo', world.repo])
  for (const name of names) await world.cli(['--', name])

  // Assert
  const paths = (
    await world.git(['ls-tree', '-rz', '--name-only', 'HEAD'])
  ).stdout
    .split('\0')
    .filter(Boolean)
    .sort()
  expect(paths).toEqual(['.gitignore', ...names].sort())
  expect(await readFile(join(world.repo, 'unrelated-secret'), 'utf8')).toBe(
    'must remain untracked',
  )
})

test('restores symlink target text without following relative or dangling links', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'notes', 'file.md'), 'target\n')
  await symlink('../missing.md', join(world.source, 'notes', 'dangling'))
  await symlink('file.md', join(world.source, 'notes', 'relative'))

  // Act
  await world.cli(['--repo', world.repo, 'notes'])
  const restored = await recover(world)

  // Assert
  expect(
    (await lstat(join(restored, 'notes', 'dangling'))).isSymbolicLink(),
  ).toBe(true)
  expect(await readlink(join(restored, 'notes', 'dangling'))).toBe(
    process.platform === 'win32' ? '..\\missing.md' : '../missing.md',
  )
  expect(
    (await world.git(['show', 'main:notes/dangling'], world.remote)).stdout,
  ).toBe('../missing.md')
  expect(await readlink(join(restored, 'notes', 'relative'))).toBe('file.md')
})

test('rejects a changed branch, dirty worktree, and changed repository identity', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'foo.md'), 'original\n')
  await world.cli(['--repo', world.repo, 'foo.md'])

  // Act / Assert
  await world.git(['switch', '-c', 'other'])
  await expect(world.cli(['foo.md'])).rejects.toThrow('branch changed')
  await world.git(['switch', 'main'])
  await writeFile(join(world.repo, 'foo.md'), 'dirty\n')
  await expect(world.cli(['foo.md'])).rejects.toThrow('uncommitted changes')
  await world.git(['restore', 'foo.md'])
  await expect(
    world.cli(['foo.md'], { BACKUP_TEST_REPOSITORY_ID: '987654' }),
  ).rejects.toThrow('identity changed')
})

test('rejects non-GitHub effective URL rewrites before invoking transport', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'foo.md'), 'private\n')
  await world.git([
    'config',
    'url.https://example.invalid/.insteadOf',
    'git@github.com:',
  ])

  // Act / Assert
  await expect(world.cli(['--repo', world.repo, 'foo.md'])).rejects.toThrow(
    'GitHub.com',
  )
  expect(
    await lstat(join(world.repo, 'foo.md')).catch(() => undefined),
  ).toBeUndefined()
})

test('does not remove a pre-existing lock even when its owner record looks stale', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'foo.md'), 'private\n')
  const owner = join(world.repo, '.git', 'laststance-backup.lock', 'owner.json')
  await put(owner, '{"pid":999999,"hostname":"old-host"}')

  // Act / Assert
  await expect(world.cli(['--repo', world.repo, 'foo.md'])).rejects.toThrow(
    'Locks never expire automatically',
  )
  expect(await readFile(owner, 'utf8')).toBe(
    '{"pid":999999,"hostname":"old-host"}',
  )
})

test('reports failed commit recovery and leaves copied content available for manual repair', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'foo.md'), 'keep after failure\n')
  const hook = join(world.repo, '.git', 'hooks', 'pre-commit')
  await put(hook, '#!/bin/sh\nexit 1\n')
  await chmod(hook, 0o755)

  // Act / Assert
  await expect(world.cli(['--repo', world.repo, 'foo.md'])).rejects.toThrow(
    'No push was attempted and no files were rolled back',
  )
  expect(await readFile(join(world.repo, 'foo.md'), 'utf8')).toBe(
    'keep after failure\n',
  )
  expect(
    await lstat(join(world.repo, '.git', 'laststance-backup.lock')).catch(
      () => undefined,
    ),
  ).toBeUndefined()
})

test('requires explicit registration without a terminal and reports corrupt config', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'foo.md'), 'private\n')

  // Act / Assert
  await expect(world.cli(['foo.md'])).rejects.toThrow('non-interactive')
  await put(
    join(world.home, '.config', 'laststance-backup', 'config.json'),
    '{broken',
  )
  await expect(world.cli(['foo.md'])).rejects.toThrow(
    'Cannot read configuration',
  )
  expect((await world.cli(['--help'])).stdout).toContain('Usage: backup')
  expect((await world.cli(['--version'])).stdout.trim()).toBe(version)
})

test.each([
  'cooking/too.txt',
  './cooking/too.txt',
  'cooking//recipes/../too.txt',
])(
  'backs up only the selected nested file without copying siblings (%j)',
  async (input) => {
    // Arrange
    const world = await createWorld()
    await put(join(world.source, 'cooking', 'too.txt'), 'selected recipe\n')
    await put(join(world.source, 'cooking', 'other.txt'), 'not selected\n')
    await mkdir(join(world.source, 'cooking', 'recipes'))
    // Act
    const result = await world.cli(['--repo', world.repo, input])
    const restored = await recover(world)
    // Assert
    expect(result.stdout).toContain('"cooking/too.txt"')
    expect(
      (
        await world.git(['log', '-1', '--format=%s'], world.remote)
      ).stdout.trim(),
    ).toBe('chore(backup): update cooking/too.txt')
    expect(
      (await world.git(['ls-tree', '-r', '--name-only', 'main'], world.remote))
        .stdout,
    ).toBe('cooking/too.txt\n')
    expect(await readFile(join(restored, 'cooking', 'too.txt'), 'utf8')).toBe(
      'selected recipe\n',
    )
  },
)

test('creates every missing parent for a deeply selected file', async () => {
  // Arrange
  const world = await createWorld()
  await put(
    join(world.source, 'cooking', 'recipes', 'dinner.txt'),
    'deep recipe\n',
  )
  await put(
    join(world.source, 'cooking', 'recipes', 'other.txt'),
    'not selected\n',
  )
  // Act
  await world.cli(['--repo', world.repo, 'cooking/recipes/dinner.txt'])
  // Assert
  expect(
    (await world.git(['ls-tree', '-r', '--name-only', 'main'], world.remote))
      .stdout,
  ).toBe('cooking/recipes/dinner.txt\n')
  expect(
    await readFile(
      join(world.repo, 'cooking', 'recipes', 'dinner.txt'),
      'utf8',
    ),
  ).toBe('deep recipe\n')
})

test('backs up a nested directory recursively while retaining its full selected hierarchy', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'cooking', 'recipes', 'dinner.txt'), 'dinner\n')
  await put(
    join(world.source, 'cooking', 'recipes', 'dessert', 'cake.txt'),
    'cake\n',
  )
  await put(join(world.source, 'cooking', 'other.txt'), 'not selected\n')
  await put(
    join(world.source, 'cooking', 'recipes', '.git', 'config'),
    'excluded metadata\n',
  )
  // Act
  await world.cli(['--repo', world.repo, 'cooking/recipes'])
  // Assert
  expect(
    (await world.git(['ls-tree', '-r', '--name-only', 'main'], world.remote))
      .stdout,
  ).toBe('cooking/recipes/dessert/cake.txt\ncooking/recipes/dinner.txt\n')
  expect(
    await readFile(
      join(world.repo, 'cooking', 'recipes', 'dessert', 'cake.txt'),
      'utf8',
    ),
  ).toBe('cake\n')
})

test('maps literal tilde and shell-expanded absolute sources identically from outside home', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.home, 'cooking', 'too.txt'), 'home recipe\n')
  // Act
  await world.cli(['--repo', world.repo, '~/cooking/too.txt'])
  const repeated = await world.cli([join(world.home, 'cooking', 'too.txt')])
  // Assert
  expect(repeated.stdout).toContain('Unchanged: "cooking/too.txt"')
  expect(
    (
      await world.git(['rev-list', '--count', 'main'], world.remote)
    ).stdout.trim(),
  ).toBe('1')
  expect(
    (await world.git(['ls-tree', '-r', '--name-only', 'main'], world.remote))
      .stdout,
  ).toBe('cooking/too.txt\n')
  expect(await readFile(join(world.repo, 'cooking', 'too.txt'), 'utf8')).toBe(
    'home recipe\n',
  )
})

test('updates only the mapped file and retains old flattened copies and unrelated committed siblings', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.repo, 'too.txt'), 'old flattened copy\n')
  await put(join(world.repo, 'cooking', 'retained.txt'), 'retained sibling\n')
  await world.commit()
  await put(join(world.source, 'cooking', 'too.txt'), 'first recipe\n')
  await world.cli(['--repo', world.repo, 'cooking/too.txt'])
  // Act
  await put(join(world.source, 'cooking', 'too.txt'), 'updated recipe\n')
  await world.cli(['cooking/too.txt'])
  const repeated = await world.cli(['cooking/too.txt'])
  // Assert
  expect(repeated.stdout).toContain('Unchanged')
  expect(
    (
      await world.git(['rev-list', '--count', 'main'], world.remote)
    ).stdout.trim(),
  ).toBe('3')
  expect(await readFile(join(world.repo, 'too.txt'), 'utf8')).toBe(
    'old flattened copy\n',
  )
  expect(
    await readFile(join(world.repo, 'cooking', 'retained.txt'), 'utf8'),
  ).toBe('retained sibling\n')
  expect(await readFile(join(world.repo, 'cooking', 'too.txt'), 'utf8')).toBe(
    'updated recipe\n',
  )
})

test('drops a skill directory removed from a backed-up .claude directory', async () => {
  // Arrange
  const world = await createWorld()
  const claude = join(world.source, 'zumen-fe', '.claude')
  await put(join(claude, 'settings.json'), '{"model":"opus"}\n')
  await put(join(claude, 'skills', 'keep', 'SKILL.md'), '# keep\n')
  await put(
    join(claude, 'skills', 'apidog-spec-from-hook', 'SKILL.md'),
    '# apidog\n',
  )
  await world.cli(['--repo', world.repo, 'zumen-fe/.claude'])
  await rm(join(claude, 'skills', 'apidog-spec-from-hook'), {
    recursive: true,
  })

  // Act
  await world.cli(['zumen-fe/.claude'])
  const repeated = await world.cli(['zumen-fe/.claude'])

  // Assert
  expect(
    (await world.git(['ls-tree', '-r', '--name-only', 'main'], world.remote))
      .stdout,
  ).toBe(
    'zumen-fe/.claude/settings.json\nzumen-fe/.claude/skills/keep/SKILL.md\n',
  )
  expect(repeated.stdout).toContain('Unchanged')
  expect(
    (
      await world.git(['rev-list', '--count', 'main'], world.remote)
    ).stdout.trim(),
  ).toBe('2')
})

test('drops files removed from a nested directory source and keeps neighbors that share its prefix', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.repo, 'cooking', 'other.txt'), 'other\n')
  await put(join(world.repo, 'cooking', 'recipes2', 'kept.txt'), 'recipes2\n')
  await put(join(world.repo, 'cooking', 'recipes-extra', 'x.txt'), 'extra\n')
  await world.commit()
  const recipes = join(world.source, 'cooking', 'recipes')
  await put(join(recipes, 'dinner.txt'), 'dinner\n')
  await put(join(recipes, 'dessert', 'cake.txt'), 'cake\n')
  await put(join(recipes, 'lunch.txt'), 'lunch\n')
  await world.cli(['--repo', world.repo, 'cooking/recipes'])
  await rm(join(recipes, 'dinner.txt'))
  await rm(join(recipes, 'dessert'), { recursive: true })

  // Act
  const result = await world.cli(['cooking/recipes'])
  const restored = await recover(world)

  // Assert
  expect(result.stdout).toContain('Removed 2 paths missing from the source')
  expect(
    (await world.git(['ls-tree', '-r', '--name-only', 'main'], world.remote))
      .stdout,
  ).toBe(
    'cooking/other.txt\ncooking/recipes-extra/x.txt\ncooking/recipes/lunch.txt\ncooking/recipes2/kept.txt\n',
  )
  expect(
    await lstat(join(world.repo, 'cooking', 'recipes', 'dinner.txt')).catch(
      () => undefined,
    ),
  ).toBeUndefined()
  expect(
    await lstat(join(world.repo, 'cooking', 'recipes', 'dessert')).catch(
      () => undefined,
    ),
  ).toBeUndefined()
  expect(
    await lstat(join(restored, 'cooking', 'recipes', 'dinner.txt')).catch(
      () => undefined,
    ),
  ).toBeUndefined()
  expect(
    await lstat(join(restored, 'cooking', 'recipes', 'dessert')).catch(
      () => undefined,
    ),
  ).toBeUndefined()
  expect(await readFile(join(world.repo, 'cooking', 'other.txt'), 'utf8')).toBe(
    'other\n',
  )
  expect(
    await readFile(join(world.repo, 'cooking', 'recipes2', 'kept.txt'), 'utf8'),
  ).toBe('recipes2\n')
  expect(
    await readFile(
      join(world.repo, 'cooking', 'recipes-extra', 'x.txt'),
      'utf8',
    ),
  ).toBe('extra\n')
  expect(await readFile(join(restored, 'cooking', 'other.txt'), 'utf8')).toBe(
    'other\n',
  )
  expect(
    await readFile(join(restored, 'cooking', 'recipes2', 'kept.txt'), 'utf8'),
  ).toBe('recipes2\n')
  expect(
    await readFile(join(restored, 'cooking', 'recipes-extra', 'x.txt'), 'utf8'),
  ).toBe('extra\n')
})

test('keeps an ignored untracked file while dropping a tracked file removed from the directory source', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.repo, '.gitignore'), '*.log\n')
  await put(join(world.repo, 'notes', 'old.md'), 'old\n')
  await world.commit()
  await put(join(world.repo, 'notes', 'debug.log'), 'local debug output\n')
  await put(join(world.source, 'notes', 'a.md'), 'a\n')

  // Act
  await world.cli(['--repo', world.repo, 'notes'])

  // Assert
  expect(await readFile(join(world.repo, 'notes', 'debug.log'), 'utf8')).toBe(
    'local debug output\n',
  )
  expect(
    (await world.git(['ls-tree', '-r', '--name-only', 'main'], world.remote))
      .stdout,
  ).toBe('.gitignore\nnotes/a.md\n')
})

test('keeps the file when a directory source renames it to a spelling the volume stores as the same file', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'notes', 'strasse.md'), 'street\n')
  await world.cli(['--repo', world.repo, 'notes'])
  await rename(
    join(world.source, 'notes', 'strasse.md'),
    join(world.source, 'notes', 'straße.md'),
  )
  await writeFile(join(world.source, 'notes', 'straße.md'), 'avenue\n')

  // Act
  const second = await world.cli(['notes'])
  const third = await world.cli(['notes'])

  // Assert
  expect(second.stdout).toContain('Removed 1 path missing from the source')
  expect(third.stdout).toContain('Unchanged')
  expect(await readFile(join(world.repo, 'notes', 'straße.md'), 'utf8')).toBe(
    'avenue\n',
  )
  expect(
    (
      await world.git(
        ['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', 'main'],
        world.remote,
      )
    ).stdout,
  ).toBe('notes/straße.md\n')
  expect((await world.git(['status', '--porcelain=v1'])).stdout).toBe('')
})

test('drops an older tracked spelling when the clone already has both names for one file', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'notes', 'strasse.md'), 'street\n')
  await world.cli(['--repo', world.repo, 'notes'])
  const folded = join(world.repo, 'notes', 'straße.md')
  await lstat(folded).catch(async () => {
    await put(folded, 'street\n')
  })
  const blob = (
    await world.git(['hash-object', '--', 'notes/straße.md'])
  ).stdout.trim()
  await world.git([
    'update-index',
    '--add',
    '--cacheinfo',
    `100644,${blob},notes/straße.md`,
  ])
  await world.git(['commit', '-m', 'both spellings'])
  await rename(
    join(world.source, 'notes', 'strasse.md'),
    join(world.source, 'notes', 'straße.md'),
  )
  await writeFile(join(world.source, 'notes', 'straße.md'), 'avenue\n')

  // Act
  const second = await world.cli(['notes'])
  const third = await world.cli(['notes'])

  // Assert
  expect(second.stdout).toContain('Removed 1 path missing from the source')
  expect(third.stdout).toContain('Unchanged')
  expect(await readFile(join(world.repo, 'notes', 'straße.md'), 'utf8')).toBe(
    'avenue\n',
  )
  expect(
    (
      await world.git(
        ['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', 'main'],
        world.remote,
      )
    ).stdout,
  ).toBe('notes/straße.md\n')
  expect((await world.git(['status', '--porcelain=v1'])).stdout).toBe('')
})

test('pushes a deleted tracked ignore file and leaves the ignored file on disk', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'notes', '.gitignore'), '*.log\n')
  await put(join(world.source, 'notes', 'a.md'), 'a\n')
  await world.cli(['--repo', world.repo, 'notes'])
  await put(join(world.repo, 'notes', 'debug.log'), 'local debug output\n')
  await rm(join(world.source, 'notes', '.gitignore'))

  // Act
  const second = await world.cli(['notes'])
  const third = await world.cli(['notes'])

  // Assert
  expect(second.stdout).toContain('Removed 1 path missing from the source')
  expect(third.stdout).toContain('Unchanged')
  expect(await readFile(join(world.repo, 'notes', 'debug.log'), 'utf8')).toBe(
    'local debug output\n',
  )
  expect(
    (
      await world.git(
        ['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', 'main'],
        world.remote,
      )
    ).stdout,
  ).toBe('notes/a.md\n')

  // Act
  await put(join(world.source, 'notes', 'debug.log'), 'now selected\n')
  const fourth = await world.cli(['notes'])

  // Assert
  expect(fourth.stdout).toContain(
    'Backed up "notes" to test-owner/private-backup',
  )
  expect(
    (
      await world.git(
        ['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', 'main'],
        world.remote,
      )
    ).stdout,
  ).toBe('notes/a.md\nnotes/debug.log\n')
  expect(await readFile(join(world.repo, 'notes', 'debug.log'), 'utf8')).toBe(
    'now selected\n',
  )
})

test('drops a tracked skill removed from a .claude directory the clone ignores when its parent is backed up', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.repo, '.gitignore'), '.claude\n')
  await world.commit()
  const skills = join(world.source, 'zumen-fe', '.claude', 'skills')
  await put(join(skills, 'keep', 'SKILL.md'), '# keep\n')
  await put(join(skills, 'old', 'SKILL.md'), '# old\n')
  await world.cli(['--repo', world.repo, 'zumen-fe'])
  await rm(join(skills, 'old'), { recursive: true })

  // Act
  await world.cli(['zumen-fe'])

  // Assert
  expect(
    (await world.git(['ls-tree', '-r', '--name-only', 'main'], world.remote))
      .stdout,
  ).toBe('.gitignore\nzumen-fe/.claude/skills/keep/SKILL.md\n')
  expect(
    await lstat(join(world.repo, 'zumen-fe', '.claude', 'skills', 'old')).catch(
      () => undefined,
    ),
  ).toBeUndefined()
  expect(
    await readFile(
      join(world.repo, 'zumen-fe', '.claude', 'skills', 'keep', 'SKILL.md'),
      'utf8',
    ),
  ).toBe('# keep\n')
})

test('backs up a source-parent alias into unrelated Git metadata without changing its approved destination', async () => {
  // Arrange
  const world = await createWorld()
  const unrelated = join(world.root, 'unrelated')
  await world.git(['init', unrelated])
  await put(
    join(unrelated, '.git', 'too.txt'),
    'selected through parent alias\n',
  )
  await symlink(join(unrelated, '.git'), join(world.source, 'cooking'), 'dir')
  // Act
  await world.cli(['--repo', world.repo, 'cooking/too.txt'])
  // Assert
  expect(
    (await world.git(['ls-tree', '-r', '--name-only', 'main'], world.remote))
      .stdout,
  ).toBe('cooking/too.txt\n')
  expect(
    (await world.git(['show', 'main:cooking/too.txt'], world.remote)).stdout,
  ).toBe('selected through parent alias\n')
})

test('keeps redundant home-prefix separators equivalent to the home-contained absolute source', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.home, 'cooking', 'too.txt'), 'home separators\n')
  // Act
  await world.cli(['--repo', world.repo, '~//cooking/too.txt'])
  const repeated = await world.cli([join(world.home, 'cooking', 'too.txt')])
  // Assert
  expect(repeated.stdout).toContain('Unchanged: "cooking/too.txt"')
  expect(
    (await world.git(['show', 'main:cooking/too.txt'], world.remote)).stdout,
  ).toBe('home separators\n')
  expect(
    (
      await world.git(['rev-list', '--count', 'main'], world.remote)
    ).stdout.trim(),
  ).toBe('1')
})

test('backs up a directory selected with a trailing dot component under its own name', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'notes', 'a.md'), 'note\n')

  // Act
  await world.cli(['--repo', world.repo, 'notes/.'])

  // Assert
  expect(
    (await world.git(['ls-tree', '-r', '--name-only', 'main'], world.remote))
      .stdout,
  ).toBe('notes/a.md\n')
})

test('keeps a local file on disk and the next backup clean after the source stops ignoring it', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'notes', '.gitignore'), '*.log\n')
  await put(join(world.source, 'notes', 'a.md'), 'a\n')
  await world.cli(['--repo', world.repo, 'notes'])
  await put(join(world.repo, 'notes', 'debug.log'), 'local debug output\n')
  await put(join(world.source, 'notes', '.gitignore'), '*.tmp\n')

  // Act
  const second = await world.cli(['notes'])
  const third = await world.cli(['notes'])

  // Assert
  expect(second.stdout).toContain(
    'Backed up "notes" to test-owner/private-backup',
  )
  expect(third.stdout).toContain('Unchanged')
  expect(await readFile(join(world.repo, 'notes', 'debug.log'), 'utf8')).toBe(
    'local debug output\n',
  )
  expect(
    (await world.git(['ls-tree', '-r', '--name-only', 'main'], world.remote))
      .stdout,
  ).toBe('notes/.gitignore\nnotes/a.md\n')
})

test('deletes a removed file from the clone when it is a hard link to a file the source keeps', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'notes', 'keep.md'), 'same bytes\n')
  await put(join(world.source, 'notes', 'old.md'), 'same bytes\n')
  await world.cli(['--repo', world.repo, 'notes'])
  await rm(join(world.repo, 'notes', 'old.md'))
  await link(
    join(world.repo, 'notes', 'keep.md'),
    join(world.repo, 'notes', 'old.md'),
  )
  await rm(join(world.source, 'notes', 'old.md'))

  // Act
  const second = await world.cli(['notes'])
  const third = await world.cli(['notes'])

  // Assert
  expect(second.stdout).toContain('Removed 1 path missing from the source')
  expect(third.stdout).toContain('Unchanged')
  expect(await readdir(join(world.repo, 'notes'))).toEqual(['keep.md'])
  expect(
    (await world.git(['ls-tree', '-r', '--name-only', 'main'], world.remote))
      .stdout,
  ).toBe('notes/keep.md\n')
})

test.skipIf(process.platform === 'linux')(
  'rejects the clone itself as a source when it is written in another letter case',
  async () => {
    // Arrange
    const world = await createWorld()
    await put(join(world.source, 'notes', 'a.md'), 'a\n')
    await world.cli(['--repo', world.repo, 'notes'])
    const respelled = join(
      dirname(world.repo),
      basename(world.repo).toUpperCase(),
    )

    // Act
    const result = world.cli([respelled])

    // Assert
    expect(respelled).not.toBe(world.repo)
    const [clone, alias] = await Promise.all([
      lstat(world.repo),
      lstat(respelled).catch(() => undefined),
    ])
    // A case-sensitive volume has no such directory, so the run fails as a missing source instead.
    await expect(result).rejects.toThrow(
      alias?.ino === clone.ino && alias.dev === clone.dev
        ? 'Source and destination/metadata directories must not overlap.'
        : 'ENOENT',
    )
  },
)
