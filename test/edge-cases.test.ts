import { expect, test } from 'bun:test'
import { chmod, lstat, mkdir, readFile, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createWorld, nodePath, projectRoot, put, useFixtures } from './helpers'
import { runCommand } from '../src/utils/run-command'
import { readNulRecords } from '../src/utils/read-nul-records'
import { maybeLstat } from '../src/utils/maybe-lstat'
import { quoteShellArgument } from '../src/utils/quote-shell-argument'

useFixtures()

test.each([
  ['file', 'directory', '100644 notes/a.md\n100644 notes/z\n'],
  ['file', 'symlink', '100644 notes/a.md\n100644 notes/z\n'],
  ['directory', 'file', '100644 notes/a.md\n100644 notes/z/file.md\n'],
  ['directory', 'symlink', '100644 notes/a.md\n100644 notes/z/file.md\n'],
  ['symlink', 'file', '100644 notes/a.md\n120000 notes/z\n'],
  ['symlink', 'directory', '100644 notes/a.md\n120000 notes/z\n'],
])(
  'publishes the source %s where the clone tracked a %s',
  async (sourceKind, destinationKind, expectedTree) => {
    // Arrange
    const world = await createWorld()
    await put(join(world.repo, 'notes', 'a.md'), 'older\n')
    await put(join(world.source, 'notes', 'a.md'), 'current\n')
    for (const [root, kind] of [
      [world.source, sourceKind],
      [world.repo, destinationKind],
    ]) {
      if (!root) throw new Error('Missing fixture root')
      const path = join(root, 'notes', 'z')
      if (kind === 'directory') await put(join(path, 'file.md'), 'nested\n')
      else if (kind === 'symlink') await symlink('../missing', path)
      else await put(path, 'regular\n')
    }
    await world.commit()

    // Act
    await world.cli(['--repo', world.repo, 'notes'])

    // Assert
    const tree = (await world.git(['ls-tree', '-r', 'main'], world.remote))
      .stdout
    expect(tree.replaceAll(/ blob [0-9a-f]+\t/g, ' ')).toBe(expectedTree)
    expect(
      (await world.git(['show', 'main:notes/a.md'], world.remote)).stdout,
    ).toBe('current\n')
    expect((await world.git(['status', '--porcelain'])).stdout).toBe('')
  },
)

test('replaces a tracked directory with the source file selected by a file operand', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.repo, 'thing', 'a.md'), 'old a\n')
  await put(join(world.repo, 'thing', 'deep', 'b.md'), 'old b\n')
  await put(join(world.repo, 'other.md'), 'unselected\n')
  await world.commit()
  await put(join(world.source, 'thing'), 'now a file\n')

  // Act
  const result = await world.cli(['--repo', world.repo, 'thing'])

  // Assert
  expect(
    (await world.git(['ls-tree', '-r', '--name-only', 'main'], world.remote))
      .stdout,
  ).toBe('other.md\nthing\n')
  expect((await world.git(['show', 'main:thing'], world.remote)).stdout).toBe(
    'now a file\n',
  )
  expect(result.stdout).toContain(
    'Replaced 1 entry whose type changed in the source.',
  )
  expect(result.stdout).not.toContain('missing from the source')
})

test('replaces a destination symlink with the source directory without writing through the link', async () => {
  // Arrange
  const world = await createWorld()
  await mkdir(join(world.root, 'outside'))
  await mkdir(join(world.repo, 'notes'))
  await symlink(
    join(world.root, 'outside'),
    join(world.repo, 'notes', 'z'),
    'dir',
  )
  await world.commit()
  await put(join(world.source, 'notes', 'z', 'file.md'), 'inside the clone\n')

  // Act
  await world.cli(['--repo', world.repo, 'notes'])

  // Assert
  expect(
    await lstat(join(world.root, 'outside', 'file.md')).catch(() => undefined),
  ).toBeUndefined()
  expect(
    await readFile(join(world.repo, 'notes', 'z', 'file.md'), 'utf8'),
  ).toBe('inside the clone\n')
})

test('stops without deleting anything when a directory to replace holds an ignored file', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.repo, '.gitignore'), '*.tmp\n')
  await put(join(world.repo, 'notes', 'a.md'), 'older\n')
  await put(join(world.repo, 'notes', 'z', 'file.md'), 'tracked\n')
  await world.commit()
  await put(join(world.repo, 'notes', 'z', 'cache.tmp'), 'only copy\n')
  await put(join(world.source, 'notes', 'a.md'), 'current\n')
  await put(join(world.source, 'notes', 'z'), 'now a file\n')

  // Act / Assert
  await expect(world.cli(['--repo', world.repo, 'notes'])).rejects.toThrow(
    'Git does not track "notes/z/cache.tmp"',
  )
  expect(
    await readFile(join(world.repo, 'notes', 'z', 'cache.tmp'), 'utf8'),
  ).toBe('only copy\n')
  expect(
    await readFile(join(world.repo, 'notes', 'z', 'file.md'), 'utf8'),
  ).toBe('tracked\n')
  expect(await readFile(join(world.repo, 'notes', 'a.md'), 'utf8')).toBe(
    'older\n',
  )
  expect((await world.git(['status', '--porcelain'])).stdout).toBe('')
})

test('keeps a nested repository when the source has a file at its ignored directory', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.repo, '.gitignore'), '/notes/z/\n')
  await put(join(world.repo, 'notes', 'a.md'), 'older\n')
  await world.commit()
  await mkdir(join(world.repo, 'notes', 'z'))
  await world.git(['init', '-b', 'main'], join(world.repo, 'notes', 'z'))
  await put(join(world.source, 'notes', 'z'), 'now a file\n')

  // Act / Assert
  await expect(world.cli(['--repo', world.repo, 'notes'])).rejects.toThrow(
    'Cannot replace "notes/z"',
  )
  expect(
    (await lstat(join(world.repo, 'notes', 'z', '.git'))).isDirectory(),
  ).toBe(true)
})

test('stops when the source has a directory where the clone keeps an ignored untracked file', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.repo, '.gitignore'), 'build\n')
  await put(join(world.repo, 'notes', 'a.md'), 'older\n')
  await world.commit()
  await put(join(world.repo, 'notes', 'build'), 'local artifact\n')
  await put(join(world.source, 'notes', 'build', 'out.md'), 'directory\n')

  // Act / Assert
  await expect(world.cli(['--repo', world.repo, 'notes'])).rejects.toThrow(
    'Git does not track "notes/build"',
  )
  expect(await readFile(join(world.repo, 'notes', 'build'), 'utf8')).toBe(
    'local artifact\n',
  )
})

test.skipIf(process.platform === 'win32')(
  'records a file as non-executable when only group and others may execute it',
  async () => {
    // Arrange
    const world = await createWorld()
    await put(join(world.source, 'tool.sh'), '#!/bin/sh\n')
    await chmod(join(world.source, 'tool.sh'), 0o674)

    // Act
    await world.cli(['--repo', world.repo, 'tool.sh'])

    // Assert
    expect(
      (await world.git(['ls-tree', 'main', 'tool.sh'], world.remote)).stdout,
    ).toStartWith('100644 blob ')
  },
)

test('treats a path below a regular file as absent instead of failing', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'plain.md'), 'file\n')

  // Act
  const stats = await maybeLstat(join(world.source, 'plain.md', 'child'))

  // Assert
  expect(stats).toBeUndefined()
})

test.skipIf(process.platform === 'win32')(
  'reports partial copy failure and succeeds after deliberate repair',
  async () => {
    // Arrange
    const world = await createWorld()
    await put(join(world.repo, 'notes', 'a.md'), 'old\n')
    await put(join(world.repo, 'notes', 'locked', 'keep.md'), 'retained\n')
    await world.commit()
    await put(join(world.source, 'notes', 'a.md'), 'new\n')
    await put(
      join(world.source, 'notes', 'locked', 'new.md'),
      'copy after repair\n',
    )
    const locked = join(world.repo, 'notes', 'locked')
    await chmod(locked, 0o500)
    try {
      // Act / Assert
      await expect(world.cli(['--repo', world.repo, 'notes'])).rejects.toThrow(
        'failed during copying',
      )
      expect(await readFile(join(world.repo, 'notes', 'a.md'), 'utf8')).toBe(
        'new\n',
      )
      expect(
        (
          await world
            .git(['show-ref'], world.remote)
            .catch(() => ({ stdout: '' }))
        ).stdout,
      ).toBe('')
    } finally {
      await chmod(locked, 0o755)
    }
    await world.git(['restore', 'notes/a.md'])
    await world.cli(['notes'])
    expect(
      (await world.git(['show', 'main:notes/locked/new.md'], world.remote))
        .stdout,
    ).toBe('copy after repair\n')
  },
)

test.skipIf(process.platform === 'win32')(
  'stops before committing when a file missing from the directory source cannot be deleted',
  async () => {
    // Arrange
    const world = await createWorld()
    await put(join(world.repo, 'notes', 'a.md'), 'deletable\n')
    await put(join(world.repo, 'notes', 'locked', 'b.md'), 'undeletable\n')
    await world.commit()
    await put(join(world.source, 'notes', 'new.md'), 'new\n')
    const locked = join(world.repo, 'notes', 'locked')
    await chmod(locked, 0o500)
    try {
      // Act / Assert
      await expect(world.cli(['--repo', world.repo, 'notes'])).rejects.toThrow(
        'Could not delete "notes/locked/b.md" from the clone',
      )
      expect(await readFile(join(locked, 'b.md'), 'utf8')).toBe('undeletable\n')
      expect(
        (await world.git(['rev-list', '--count', 'HEAD'])).stdout.trim(),
      ).toBe('1')
      expect(
        (
          await world
            .git(['show-ref'], world.remote)
            .catch(() => ({ stdout: '' }))
        ).stdout,
      ).toBe('')
    } finally {
      await chmod(locked, 0o755)
    }
  },
)

test.skipIf(process.platform === 'win32')(
  'preserves the previous registration when saving a new destination fails',
  async () => {
    // Arrange
    const world = await createWorld()
    const other = await createWorld()
    await world.cli(['--repo', world.repo])
    const directory = join(world.home, '.config', 'laststance-backup')
    const before = await readFile(join(directory, 'config.json'), 'utf8')
    await chmod(directory, 0o500)
    try {
      // Act / Assert
      await expect(world.cli(['--repo', other.repo])).rejects.toThrow('EACCES')
      expect(await readFile(join(directory, 'config.json'), 'utf8')).toBe(
        before,
      )
    } finally {
      await chmod(directory, 0o700)
    }
    await world.cli(['--repo', other.repo])
    expect(
      JSON.parse(await readFile(join(directory, 'config.json'), 'utf8'))
        .directory,
    ).toBe(other.repo)
  },
)

test.each([
  'null',
  '[]',
  '{"version":2}',
  '{"version":1,"directory":"relative","branch":"main","repositoryId":1,"githubRepository":"owner/repo"}',
])('rejects schema-invalid configuration %s', async (json) => {
  // Arrange
  const world = await createWorld()
  await put(
    join(world.home, '.config', 'laststance-backup', 'config.json'),
    json,
  )
  // Act / Assert
  await expect(world.cli(['foo.md'])).rejects.toThrow(
    'Cannot read configuration',
  )
})

test.each([
  [
    'multiple fetch URLs',
    [
      'remote',
      'set-url',
      '--add',
      'origin',
      'git@github.com:test-owner/extra.git',
    ],
    'Exactly one',
  ],
  [
    'different push URL',
    [
      'remote',
      'set-url',
      '--push',
      'origin',
      'git@github.com:test-owner/extra.git',
    ],
    'fetch and push repositories differ',
  ],
])('rejects %s before copying', async (_label, args, message) => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'foo.md'), 'private\n')
  await world.git(args)
  // Act / Assert
  await expect(world.cli(['--repo', world.repo, 'foo.md'])).rejects.toThrow(
    message,
  )
  expect(
    await lstat(join(world.repo, 'foo.md')).catch(() => undefined),
  ).toBeUndefined()
})

test.each([
  [
    'archived',
    '{"private":true,"id":123456,"full_name":"test-owner/private-backup","archived":true}',
    'archived',
  ],
  [
    'invalid identity',
    '{"private":true,"id":"123456","full_name":"test-owner/private-backup"}',
    'invalid repository identity',
  ],
  [
    'dot-segment full_name',
    '{"private":true,"id":123456,"full_name":"test-owner/.."}',
    'invalid repository identity',
  ],
  [
    'overlong full_name',
    `{"private":true,"id":123456,"full_name":"${'o'.repeat(40)}/${'r'.repeat(101)}"}`,
    'invalid repository identity',
  ],
  [
    'internal visibility',
    '{"private":true,"visibility":"internal","id":123456,"full_name":"test-owner/private-backup"}',
    'verified private GitHub repository',
  ],
])('rejects %s GitHub metadata', async (_label, metadata, message) => {
  // Arrange
  const world = await createWorld()
  // Act / Assert
  await expect(
    world.cli(['--repo', world.repo], { BACKUP_TEST_METADATA: metadata }),
  ).rejects.toThrow(message)
})

test.each([
  ['https', 'https://github.com/test-owner/private-backup'],
  ['https with .git', 'https://github.com/test-owner/private-backup.git'],
  ['ssh URL', 'ssh://git@github.com/test-owner/private-backup.git'],
  ['ssh URL port 22', 'ssh://git@github.com:22/test-owner/private-backup.git'],
  [
    'ssh.github.com port 443',
    'ssh://git@ssh.github.com:443/test-owner/private-backup.git',
  ],
  [
    'underscore owner (managed user)',
    'git@github.com:test_owner/private-backup.git',
  ],
])('accepts %s remote URL during registration', async (_label, url) => {
  // Arrange
  const world = await createWorld()
  await world.git(['remote', 'set-url', 'origin', url])
  // Act / Assert
  await world.cli(['--repo', world.repo])
})

test.each([
  [
    'dot-segment repository',
    'git@github.com:test-owner/..',
    'does not identify a GitHub repository',
  ],
  [
    'dot repository',
    'git@github.com:test-owner/.',
    'does not identify a GitHub repository',
  ],
  [
    'missing repository segment',
    'https://github.com/test-owner',
    'does not identify a GitHub repository',
  ],
  [
    'spaced repository name',
    'git@github.com:test-owner/re po.git',
    'does not identify a GitHub repository',
  ],
  [
    'underscore-prefixed owner',
    'git@github.com:_owner/private-backup.git',
    'does not identify a GitHub repository',
  ],
  [
    'overlong name',
    `git@github.com:${'o'.repeat(40)}/${'r'.repeat(101)}`,
    'does not identify a GitHub repository',
  ],
  [
    'non-GitHub host',
    'https://gitlab.com/test-owner/private-backup',
    'GitHub.com HTTPS or SSH endpoint',
  ],
])(
  'rejects %s remote URL during registration',
  async (_label, url, message) => {
    // Arrange
    const world = await createWorld()
    await world.git(['remote', 'set-url', 'origin', url])
    // Act / Assert
    await expect(world.cli(['--repo', world.repo])).rejects.toThrow(message)
  },
)

test('rejects a registered branch missing from a nonempty remote', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'foo.md'), 'private\n')
  await world.cli(['--repo', world.repo, 'foo.md'])
  await world.git(['branch', 'other', 'main'], world.remote)
  await world.git(['update-ref', '-d', 'refs/heads/main'], world.remote)
  // Act / Assert
  await expect(world.cli(['foo.md'])).rejects.toThrow(
    'missing from the nonempty remote',
  )
})

test('rejects detached HEAD, sparse checkout, and overlapping sources before copying', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'foo.md'), 'private\n')
  await world.cli(['--repo', world.repo, 'foo.md'])
  // Act / Assert
  await world.git(['checkout', '--detach', 'HEAD'])
  await expect(world.cli(['foo.md'])).rejects.toThrow('Detached HEAD')
  await world.git(['checkout', 'main'])
  await world.git(['config', 'core.sparseCheckout', 'true'])
  await expect(world.cli(['foo.md'])).rejects.toThrow('Sparse checkouts')
  await world.git(['config', 'core.sparseCheckout', 'false'])
  await expect(world.cli([join(world.repo, 'foo.md')])).rejects.toThrow(
    'must not overlap',
  )
  await expect(world.cli([world.root])).rejects.toThrow('must not overlap')
})

test('preserves a BOM character in filenames through scanning and NUL records', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'notes', '\ufeffname.md'), 'selected\n')
  const records: string[] = []
  // Act
  await world.cli(['--repo', world.repo, 'notes'])
  for await (const record of readNulRecords(
    (async function* () {
      yield Buffer.from('\ufeffname.md\0')
    })(),
  ))
    records.push(record)
  // Assert
  expect(records).toEqual(['\ufeffname.md'])
  expect(
    (await world.git(['show', 'main:notes/\ufeffname.md'], world.remote))
      .stdout,
  ).toBe('selected\n')
})

test('streams multi-megabyte output to a slow consumer without truncation or deadlock', async () => {
  // Arrange
  let bytes = 0
  // Act
  await runCommand(
    nodePath,
    ['-e', 'process.stdout.write(Buffer.alloc(4 * 1024 * 1024, 120))'],
    {
      consume: async (output) => {
        for await (const chunk of output) {
          bytes += chunk.length
          await delay(1)
        }
      },
    },
  )
  // Assert
  expect(bytes).toBe(4_194_304)
})

test('reports a missing Git executable without registering or copying', async () => {
  // Arrange
  const world = await createWorld()
  const emptyPath = join(world.root, 'empty-path')
  await mkdir(emptyPath)
  // Act / Assert
  await expect(
    world.cli(['--repo', world.repo, 'foo.md'], { PATH: emptyPath }),
  ).rejects.toThrow('ENOENT')
  expect(
    await lstat(
      join(world.home, '.config', 'laststance-backup', 'config.json'),
    ).catch(() => undefined),
  ).toBeUndefined()
})

test.skipIf(process.platform === 'win32')(
  'prompts for a private clone on first use in a terminal',
  async () => {
    // Arrange
    const world = await createWorld()
    await put(join(world.source, 'foo.md'), 'interactive\n')
    const entry = join(projectRoot, 'dist', 'cli.js')
    const args = [
      join(projectRoot, 'test', 'fixtures', 'terminal.py'),
      nodePath,
      entry,
      'foo.md',
      world.repo,
    ]
    // Act
    const result = await runCommand('python3', args, {
      cwd: world.source,
      env: world.env,
      timeoutMs: 15_000,
    })
    // Assert
    expect(result.stdout).toContain('Existing private GitHub clone directory:')
    expect(
      (await world.git(['show', 'main:foo.md'], world.remote)).stdout,
    ).toBe('interactive\n')
  },
)

test.each([
  ['../cooking/too.txt', 'Use an absolute or home-relative path'],
  ['', 'source path cannot be empty'],
  [process.platform === 'win32' ? 'C:\\' : '/', 'filesystem root'],
  ['cooking/.git/../too.txt', 'Git metadata alias'],
])(
  'rejects invalid selected paths before copying or pushing (%j)',
  async (input, message) => {
    // Arrange
    const world = await createWorld()
    await put(join(world.source, 'cooking', 'too.txt'), 'must not copy\n')
    // Act / Assert
    await expect(world.cli(['--repo', world.repo, input])).rejects.toThrow(
      message,
    )
    expect(
      await lstat(join(world.repo, 'cooking')).catch(() => undefined),
    ).toBeUndefined()
    expect(
      (
        await world
          .git(['show-ref'], world.remote)
          .catch(() => ({ stdout: '' }))
      ).stdout,
    ).toBe('')
  },
)

test.each(['file', 'symlink', 'submodule'])(
  'rejects a destination ancestor that is a %s before copying a selected nested file',
  async (kind) => {
    // Arrange
    const world = await createWorld()
    await put(join(world.source, 'cooking', 'too.txt'), 'must not copy\n')
    await put(join(world.repo, 'seed.txt'), 'seed\n')
    await world.commit()
    if (kind === 'file') {
      await put(join(world.repo, 'cooking'), 'keep this file\n')
      await world.commit()
    } else if (kind === 'symlink') {
      await mkdir(join(world.root, 'outside'))
      await symlink(
        join(world.root, 'outside'),
        join(world.repo, 'cooking'),
        'dir',
      )
      await world.commit()
    } else {
      const head = (await world.git(['rev-parse', 'HEAD'])).stdout.trim()
      await mkdir(join(world.repo, 'cooking'))
      await world.git([
        'update-index',
        '--add',
        '--cacheinfo',
        `160000,${head},cooking`,
      ])
      await world.git(['commit', '-m', 'track submodule'])
    }
    // Act / Assert
    await expect(
      world.cli(['--repo', world.repo, 'cooking/too.txt']),
    ).rejects.toThrow(
      kind === 'submodule' ? 'submodule' : 'entry type conflicts',
    )
    expect(
      await lstat(join(world.root, 'outside', 'too.txt')).catch(
        () => undefined,
      ),
    ).toBeUndefined()
    expect(
      (
        await world
          .git(['show-ref'], world.remote)
          .catch(() => ({ stdout: '' }))
      ).stdout,
    ).toBe('')
  },
)

test.each(['--assume-unchanged', '--skip-worktree'])(
  'backs up a selected file without rejecting flags on its unselected sibling (%s)',
  async (flag) => {
    // Arrange
    const world = await createWorld()
    await put(join(world.repo, 'cooking', 'keep.txt'), 'retained sibling\n')
    await world.commit()
    await world.git(['update-index', flag, 'cooking/keep.txt'])
    await put(join(world.source, 'cooking', 'too.txt'), 'selected\n')
    // Act
    await world.cli(['--repo', world.repo, 'cooking/too.txt'])
    // Assert
    expect(
      (await world.git(['show', 'main:cooking/too.txt'], world.remote)).stdout,
    ).toBe('selected\n')
    expect(
      await readFile(join(world.repo, 'cooking', 'keep.txt'), 'utf8'),
    ).toBe('retained sibling\n')
  },
)

// Generated by /ship Step 7.
// Value: protects=missing-parent creation failures report recovery without staging or pushing; fails_when=mkdir permission errors are swallowed or the CLI reports a successful backup; why_new=the existing permission test fails copying into an existing directory, not creating a missing parent; seam=none
test.skipIf(process.platform === 'win32')(
  'reports recovery and leaves no selected files when a missing destination parent cannot be created',
  async () => {
    // Arrange
    const world = await createWorld()
    await put(join(world.repo, 'cooking', 'keep.txt'), 'retained sibling\n')
    await world.commit()
    await put(
      join(world.source, 'cooking', 'recipes', 'too.txt'),
      'must not copy\n',
    )
    const locked = join(world.repo, 'cooking')
    await chmod(locked, 0o500)
    try {
      // Act
      const result = world.cli([
        '--repo',
        world.repo,
        'cooking/recipes/too.txt',
      ])

      // Assert
      await expect(result).rejects.toThrow('Backup failed during copying')
      await expect(result).rejects.toThrow('No push was attempted')
      expect(
        await lstat(join(locked, 'recipes')).catch(() => undefined),
      ).toBeUndefined()
      expect(await readFile(join(locked, 'keep.txt'), 'utf8')).toBe(
        'retained sibling\n',
      )
      expect(
        (await world.git(['diff', '--cached', '--name-only'])).stdout,
      ).toBe('')
      expect(
        (
          await world
            .git(['show-ref'], world.remote)
            .catch(() => ({ stdout: '' }))
        ).stdout,
      ).toBe('')
    } finally {
      // Restore fixture permissions so cleanup can remove the temporary directory.
      await chmod(locked, 0o755)
    }
  },
)

// Generated by /ship Step 7.
// Value: protects=a printed recovery command names a destination containing a single quote exactly; fails_when=quoteShellArgument stops closing and reopening quotes around an embedded apostrophe; why_new=the recovery end-to-end test only covers '*' and plain names; seam=none; no_claim=Windows cmd/PowerShell quoting (POSIX sh only)
test.skipIf(process.platform === 'win32')(
  'quotes a recovery path with an apostrophe and a glob so the shell passes it unchanged',
  async () => {
    // Arrange
    const destination = "it's * $HOME"

    // Act
    const result = await runCommand('sh', [
      '-c',
      `printf %s ${quoteShellArgument(destination)}`,
    ])

    // Assert
    expect(result.stdout).toBe("it's * $HOME")
  },
)

// Generated by /ship Step 7.
// Value: protects=a FIFO at a selected destination path stops the run before anything is copied or replaced; fails_when=validateDestination classifies a special file as a file or replaceable entry; why_new=type-replacement tests cover only files, directories and symlinks; seam=none; no_claim=sockets and device nodes (FIFO stands in for every special file)
test.skipIf(process.platform === 'win32')(
  'stops before copying when the clone has a named pipe where the source has a file',
  async () => {
    // Arrange
    const world = await createWorld()
    await put(join(world.repo, '.gitignore'), 'z\n')
    await put(join(world.repo, 'notes', 'a.md'), 'older\n')
    await world.commit()
    await runCommand('mkfifo', [join(world.repo, 'notes', 'z')])
    await put(join(world.source, 'notes', 'a.md'), 'current\n')
    await put(join(world.source, 'notes', 'z'), 'regular\n')

    // Act / Assert
    await expect(world.cli(['--repo', world.repo, 'notes'])).rejects.toThrow(
      'Unsupported destination entry: "notes/z"',
    )
    expect((await lstat(join(world.repo, 'notes', 'z'))).isFIFO()).toBe(true)
    expect(await readFile(join(world.repo, 'notes', 'a.md'), 'utf8')).toBe(
      'older\n',
    )
  },
)

test('stops before deleting a tracked symlink that the clone checks out as a plain file', async () => {
  // Arrange
  const world = await createWorld()
  await put(join(world.source, 'notes', 'target.txt'), 'target\n')
  await symlink('target.txt', join(world.source, 'notes', 'link'))
  await world.cli(['--repo', world.repo, 'notes'])
  await world.git(['config', 'core.symlinks', 'false'])
  await rm(join(world.repo, 'notes', 'link'))
  await world.git(['checkout', '--', 'notes/link'])

  // Act / Assert
  await expect(world.cli(['notes'])).rejects.toThrow('core.symlinks=false')
  expect(await readFile(join(world.repo, 'notes', 'link'), 'utf8')).toBe(
    'target.txt',
  )
  expect((await world.git(['status', '--porcelain'])).stdout).toBe('')
})

test.skipIf(process.platform !== 'win32')(
  'quotes a recovery path for PowerShell so a subexpression in a filename stays text',
  () => {
    // Arrange / Act
    const quoted = quoteShellArgument("$(calc) it's %TEMP%")

    // Assert
    expect(quoted).toBe("'$(calc) it''s %TEMP%'")
  },
)

test.skipIf(process.platform !== 'win32')(
  'quotes a recovery path for PowerShell so a typographic apostrophe in a filename cannot end the argument',
  () => {
    // Arrange / Act
    const quoted = quoteShellArgument('notes’; Write-Output INJECTED; #')

    // Assert
    expect(quoted).toBe("'notes’’; Write-Output INJECTED; #'")
  },
)
