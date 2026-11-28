# @laststance/backup

Copy files and directories into an existing private GitHub clone, commit the change, and push it. Each run records the sources as they are at that moment: after `backup notes`, the tracked files under `<clone>/notes` in the pushed commit are the files of `notes`.

```sh
backup foo.md
backup notes cooking/too.txt
```

## Install and register

Requires Node.js 24+, Git 2.31+, and the [GitHub CLI](https://cli.github.com/). Development uses Bun 1.4.0.

```sh
npm install --global @laststance/backup
gh auth login

# Create/clone your private destination yourself, then disable its Actions.
# GitHub: repository Settings → Actions → General → Disable actions.
backup --repo ~/private-backup
backup foo.md
backup ./notes
```

The destination must be a clean, existing clone, checked out on the branch you want to back up to. Git commit identity and push authentication must already work. `gh` needs permission to read the repository and its Actions settings (the latter requires administration read access). The CLI never creates a repository or changes GitHub settings.

If no destination is registered, an interactive invocation asks for its directory. In scripts, provide `--repo <directory>`. Registration alone does not copy or push. To register and back up in one command:

```sh
backup --repo ~/private-backup ./notes
backup -- -draft.md
```

One destination is saved in `~/.config/laststance-backup/config.json`: its canonical local path, branch, GitHub repository ID, and name. No credentials are stored. Register again with `--repo` to change it. Source paths are supplied on each invocation.

Show usage with `backup --help` (`-h`) or the installed version with `backup --version` (`-v`).

## Copy and push behavior

Relative sources preserve their path from the directory where you run the command. Home-relative sources (`~/…`) and absolute sources inside your home preserve their path below your home directory, regardless of where you run the command.

| Input | Destination |
| --- | --- |
| `backup cooking/too.txt` | `<clone>/cooking/too.txt` only |
| `backup ./cooking/too.txt` | `<clone>/cooking/too.txt` only |
| `backup ~/cooking/too.txt` | `<clone>/cooking/too.txt` only |
| `backup /home/example/cooking/too.txt` (home is `/home/example`) | `<clone>/cooking/too.txt` only |
| `backup cooking` | `<clone>/cooking/…`, recursively |
| `backup cooking/recipes` | `<clone>/cooking/recipes/…`, recursively |
| `backup /var/tmp/cooking/too.txt` (outside home) | `<clone>/too.txt` |

Missing parent directories are created automatically. Selecting one file does not copy its siblings. An absolute source outside your home uses its basename. `backup .` and `backup ~` put the selected directory under its own basename rather than merging it into the clone root. The destination name comes from the path as written; resolving a source-parent symlink does not rename it. The source must be where its written path says: a missing directory anywhere in the path stops the run, and so does a path such as `link/../notes` or `link/.` whose `..` or `.` follows a symlink to another location, because the destination name would no longer describe the content. Pass that location directly.

Relative paths may contain `.` or `..` when normalization stays inside the invocation directory. To select a source outside that directory, use an absolute or home-relative path. Filesystem roots, empty source strings, and ambiguous Windows drive-relative paths such as `C:foo` are rejected. On Windows, native path separators are accepted; a backslash in a POSIX filename remains literal. Use `backup -- -draft.md` for a source beginning with a dash.

**Upgrading from 0.5.0:** 0.5.0 copied like `cp -R`: every operand went to the clone root under its basename, and files deleted from a source stayed in the clone. 0.6.0 returns to the 0.4.0 mapping in the table above and deletes again. Check your clone before the first 0.6.0 run:

- A directory backup deletes the tracked files under its destination that the source no longer contains. That includes files 0.5.0 kept after you deleted them from the source. They leave the branch tip and stay in earlier commits.
- Basename copies that 0.5.0 wrote at the clone root (for example `<clone>/too.txt` from `backup cooking/too.txt`) stay until a 0.6.0 backup maps to that same path. A backup whose destination is that path replaces what is there with the new source, even when a different source produced it. For example, 0.5.0 read a quoted `'~/notes'` as a directory named `~` below the working directory, and 0.6.0 reads it as `notes` in your home; both write `<clone>/notes`. Compare such destinations with their source first, and delete leftovers you no longer want with `git rm`.
- `dir/.` no longer merges a directory's contents into the clone root. It selects `dir`.
- 0.5.0 could leave a copied file without owner-read permission. 0.6.0 reports such a file as an uncommitted change. Run `chmod u+r <file>` in the clone, or `git restore -- <file>`, then retry.

**Upgrading from 0.3.0:** a directory backup now deletes tracked files under that directory that the source no longer contains. Deleted files leave the branch tip and stay in earlier commits. Before the first 0.4.0 run, compare `git ls-files -- <directory>` in the clone with the source directory.

**Upgrading from 0.1.1:** nested relative sources and absolute sources inside your home now keep their directory structure. Previously flattened backups outside the selected path remain in place. For example, an old `<clone>/too.txt` remains after a new backup creates `<clone>/cooking/too.txt`. Nothing is moved.

- Several sources in one command produce one commit. Every source is read completely before anything is copied or deleted: a missing or unreadable source stops the run with the clone's files unchanged, so a read failure never deletes a backup. Sources whose destinations are equal or nested (`backup cooking cooking/too.txt`), or that name one source twice, are rejected. Names that differ only in case overlap when the clone's volume ignores case; names that differ only in Unicode normalization always overlap.
- The source alone decides the result under each selected path. A directory backup deletes tracked files and symlinks under that directory when the source no longer contains them. A file or symlink backup updates only that path. A destination entry of another type is replaced by the source's entry: a tracked directory becomes a file, a file becomes a directory, and a symlink is unlinked, never followed. Replacement deletes tracked files only, which earlier commits still hold. If a directory to replace contains anything Git does not track (an ignored file, another repository), or an ignored untracked file sits where the source has a directory, the run stops before changing the clone; move that entry away and retry. Tracked paths outside the selection stay. Ignored files that Git does not track also stay. A file whose names are one directory entry on the destination volume stays on disk. The clone records the spelling from the source. Deleting a tracked ignore file does not block the push or a later unchanged backup. The files it hid stay on disk until a later backup selects them. `one/foo.md` and `two/foo.md` have separate destinations.
- Parents of a selected path must be ordinary directories. A file, symlink, submodule, Git metadata path, or conflicting tracked ancestor above the selection stops the backup before payload copying. Parents are checked again while copying; avoid changing the destination concurrently.
- Files hidden by `.gitignore` are included when selected. Exact `.git` entries at every source depth are excluded; metadata aliases such as `.GIT` reject the operation.
- Regular file bytes, the owner's executable bit where Git tracks filesystem modes, and symlink target text/types are checked against the staged Git blobs before committing. With `core.fileMode=false` (usual on Windows) the filesystem has no executable bit to read, so existing Git executable modes are preserved and new regular files use `100644`. This is the one case where the result depends on what the clone held before. Symlinks are copied without following them. On Windows, creating/restoring symlinks requires Developer Mode or suitable privileges.
- Git for Windows stores symlink target separators as `/` and restores native `\` separators on checkout. Backup verifies that Git representation on Windows; Unix symlink target text remains literal. Regular file bytes are never normalized.
- Files over 100 MiB, special files, overlapping source/destination paths, sparse checkouts, selected submodules, and submodules inside a selected directory are rejected. Empty directories, timestamps, ownership, extended attributes, and hardlink relationships are not preserved by Git.
- Git attributes/filters that change bytes, index flags that hide changes to selected or deleted paths, and modifying commit hooks cause a visible failure. The CLI does not rewrite attributes or your Git configuration. Automatic CRLF conversion is disabled for its Git commands.
- Git configuration, hooks, and configured transports are trusted and run with your user privileges. Global/system configuration locations (including `GIT_CONFIG_GLOBAL` and `GIT_CONFIG_SYSTEM`) are honored; repository/index/object redirection variables are removed from backup's Git commands.
- The remote must resolve to one GitHub.com private repository for both fetch and push. Privacy, identity, and **Actions disabled** are checked before copying and again before push. An unverifiable check fails closed.
- The registered branch is fetched and fast-forwarded before copying. Divergent histories, dirty working trees, detached HEAD, and branch changes stop the operation. No force push is used.
- **All pending commits on the registered branch are pushed, including manual commits.** An unchanged source still pushes pending history. With no changes and no pending commits, the command reports `Unchanged`.
- Repeated backups are incremental. Each source scan records its Git blob IDs with every entry's inode, size, mode, mtime, and ctime in `<git-common-dir>/laststance-backup-manifests/`, which is never committed. Deletion does not read those records. Later runs reread only entries whose metadata changed, and files already committed with the same bytes and mode are neither rewritten in the clone nor re-added to the index. As with rsync's quick check, a content change that preserves all of that metadata is not detected. Entries changed within 10 seconds of a scan are always reread, and a missing or corrupt manifest causes a full rehash. A manifest that cannot be written prints a warning without stopping the backup. To force a full rehash, delete that directory.
- A changed backup uses `chore(backup): update <relative-path>`, such as `chore(backup): update cooking/too.txt`; several sources are joined with `, `. A repository lock serializes CLI invocations, including linked worktrees. Avoid running other Git commands or changing source/destination files during a backup; the lock does not control other programs.

## Recover your files

Recover into a new directory. Local override attributes prevent committed `.gitattributes` from applying checkout conversions or smudge filters. These commands work in a POSIX shell or Git Bash:

```sh
git clone --no-checkout git@github.com:OWNER/PRIVATE-REPO.git recovered-backup
cd recovered-backup
printf '* -text -filter -ident -working-tree-encoding\n' > .git/info/attributes
git -c core.autocrlf=false -c core.symlinks=true checkout --force main
```

Replace `main` with the registered branch or a specific backup commit. On Windows, use a filesystem and account that can create symlinks if the backup includes them. Copy the recovered files to their intended location after inspecting them. The test suite runs this procedure against a real bare remote and compares binary bytes, CRLF text, executable bits, and symlink targets.

For a single regular file, Git can emit its stored bytes directly:

```sh
git show 'COMMIT:notes/foo.md' > /absolute/recovery/foo.md
```

This last command recovers bytes only; use the checkout procedure for symlinks and executable modes. There is no restore subcommand.

## Failures and retries

Errors identify the failed phase and exit nonzero. Git/gh commands time out after two minutes. The CLI never reports an unconfirmed push as successful.

Synchronization runs before the sources are read and fast-forwards the branch, working tree and index to the remote. A failure before copying starts (validation, preflight) changes nothing beyond that fast-forward. If copying, staging, or committing fails, copied files, deletions and index changes from any of the sources may remain, with no push. Nothing is rolled back. The error lists every destination of the run and prints the commands for it, quoted for your shell and with literal pathspecs:

1. Inspect: `git status --short --ignored`, `git diff`, `git diff --cached`.
2. Undo changes to tracked paths: `git restore --staged --worktree -- <destination>` for a destination the previous commit contains, or `git rm -r --cached --ignore-unmatch -- <destination>` for a first backup. This applies only while HEAD has not advanced; the error names the commit to compare with.
3. Remove untracked files the copy created: preview with `git clean -n -d -- <destination>`, then `git clean -f -d -- <destination>`.

Copied files that match the clone's ignore rules can remain after step 3. They do not block the next run. Everything backup deletes or replaces with another type is tracked, so step 2 brings it back. One overwrite is outside that: an ignored file Git does not track, sitting at a selected path where the source has an entry of the same type, is overwritten by the source, as in earlier releases. On Windows the commands are quoted for PowerShell.

If push fails or its response is lost, local commits remain. Fix authentication, network, branch, or GitHub settings and rerun the same command. It fetches first, recognizes history already accepted by the remote, and pushes remaining commits without creating a duplicate backup commit for unchanged content.

Ctrl-C releases this invocation's lock after cancellation on Unix. A hard kill/crash can leave `<git-common-dir>/laststance-backup.lock`. Inspect its `owner.json` (hostname and PID), confirm that process has stopped, inspect the working tree, then remove only that lock directory manually. Locks are never deleted based on their age. Windows forced termination may also require this recovery.

## Development

```sh
bun install --frozen-lockfile
bun run check
bun run dev -- --help
bun run bench -- --files 2000
npm pack
```

Bun builds TypeScript into one Node ESM CLI with no npm runtime dependencies. `prepack` builds the distributable. `bun run check` runs type checking, build, real-Git behavior tests, and an isolated npm tarball installation/Node/recovery test. Tests run the built `dist/cli.js`; `bunfig.toml` preloads `test/setup.ts`, which rebuilds it, and `useFixtures()` sets each CLI test file's 30-second timeout, so a bare `bun test` or a single-file run matches `bun run check`. `bun run bench` measures initial, unchanged, and five-file-changed backups of a generated tree on macOS or Linux (`--files`, `--bytes`, and `--cli <bundle>` to compare builds; defaults are the 20,000 × 16 KiB tree behind the 0.3.0 figures). CI is configured to run the same suite on macOS, Linux, and Windows; POSIX signal, permission, and terminal tests are Unix-only. Terminal tests use Python 3's standard-library PTY module on Unix. The large-tree test covers 10,000 paths totaling over 2 MiB, and streamed output is tested with a slow consumer.

## Release

The initial release requires a maintainer with publish access to the `@laststance` npm scope:

```sh
bun install --frozen-lockfile
bun run check
npm pack
npm publish ./laststance-backup-0.1.0.tgz --access public
npm view @laststance/backup version
```

Use the tarball matching the package version. `npm publish` can require interactive authentication/2FA; a successful login alone does not prove publication.

Subsequent releases use `.github/workflows/release.yml`: update the package version and [changelog](CHANGELOG.md), merge verified changes, configure npm's trusted publisher for GitHub owner `laststance`, repository `backup`, workflow `release.yml`, and allowed action **publish**, then push a matching `v<package-version>` tag. The workflow verifies the tag, tests on all three operating systems, and publishes using OIDC. A manual workflow run only validates the current version unless it runs on its matching tag.

GitHub merge, npm trusted-publisher setup, tagging, and registry publication are separate steps. The workflow cannot create the initial npm package or configure npm account access. See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) for the current account setup and CLI requirements.

## License

MIT
