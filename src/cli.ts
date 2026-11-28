#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline/promises'
import { backup } from './backup'
import { loadConfig } from './config'
import { INTERRUPTED_EXIT_CODE, TERMINATED_EXIT_CODE } from './constants'
import { version } from '../package.json'

const HELP = `Usage: backup [--repo <directory>] <source> [<source> ...]

Copy sources into an existing private GitHub clone, commit once, and push.
Each run records the sources as they are now.
Relative sources retain their path below the current working directory.
Absolute sources beneath home (including ~/) retain their path below home;
absolute sources outside home use their basename. Missing parents are created.
Existing parents must be directories, not files, symlinks, or submodules;
Git metadata paths and conflicting tracked spellings are rejected.
A directory source deletes tracked files it no longer contains.
A destination entry of another type is replaced by the source's entry.
Paths outside the selected paths are kept. Sources must not overlap.
A missing or unreadable source stops the run before anything is copied.

Options:
  --repo <directory>  Register an existing private clone (alone: setup only)
  -h, --help          Show help
  -v, --version       Show version

Examples:
  backup --repo ~/private-backup
  backup cooking/too.txt
  backup ~/cooking/too.txt
  backup ./notes
  backup notes cooking/too.txt
  backup -- -draft.md

Requires Node >=24, Git >=2.31, and authenticated GitHub CLI (gh).
GitHub Actions must be disabled on the destination repository.
All pending commits on the registered branch are included in the push.
`

const controller = new AbortController()
const interrupt = () => {
  process.exitCode = INTERRUPTED_EXIT_CODE
  controller.abort()
}
const terminate = () => {
  process.exitCode = TERMINATED_EXIT_CODE
  controller.abort()
}
process.once('SIGINT', interrupt)
process.once('SIGTERM', terminate)

try {
  const { values, positionals } = parseArgs({
    options: {
      repo: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
    allowPositionals: true,
    strict: true,
  })
  if (
    values.help ||
    (positionals.length === 0 && !values.repo && !values.version)
  ) {
    process.stdout.write(HELP)
  } else if (values.version) {
    console.log(version)
  } else {
    let directory = values.repo
    const config = directory ? undefined : await loadConfig()
    if (!directory && !config) {
      if (!process.stdin.isTTY || !process.stdout.isTTY)
        throw new Error(
          'No destination registered in this non-interactive session. Use backup --repo <existing-private-clone> <source>.',
        )
      const prompt = createInterface({
        input: process.stdin,
        output: process.stdout,
      })
      try {
        directory = await prompt.question(
          'Existing private GitHub clone directory: ',
          { signal: controller.signal },
        )
        if (!directory.trim())
          throw new Error('Registration cancelled: no directory entered.')
      } finally {
        prompt.close()
      }
    }
    console.log(
      await backup(
        {
          ...(directory ? { directory } : {}),
          ...(config ? { config } : {}),
          sources: positionals,
        },
        controller.signal,
      ),
    )
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode ||= 1
} finally {
  process.removeListener('SIGINT', interrupt)
  process.removeListener('SIGTERM', terminate)
}
