# Changelog

## [0.6.0.0] - 2026-11-28

### Changed

- Record the sources as they are at run time again. A directory backup deletes tracked files the source no longer contains, as in 0.4.0. This is a breaking change from 0.5.0, which copied like `cp -R` and kept those files. Read "Upgrading from 0.5.0" in the README before the first run.
- Return to the 0.4.0 path mapping: relative sources keep their path below the working directory, `~/…` and absolute sources inside home keep their path below home, other absolute sources use their basename. The 0.5.0 basename mapping and the `dir/.` merge into the clone root are removed.
- Replace a destination entry whose type differs from the source instead of rejecting the backup. A replacement deletes tracked files only. The run stops before changing the clone when it would have to delete something Git does not track.
- Stop before the backup copies or deletes anything when any source is missing or unreadable. 0.5.0 copied the remaining sources. Synchronization runs first, so the clone may already have been fast-forwarded to the remote, including files the remote deleted.
- No longer run the host's `cp`. Collisions, type changes and permissions follow the same rules on macOS, Linux and Windows.

### Added

- Keep several sources in one command and one commit (`backup notes cooking/too.txt`). Sources whose destinations overlap, or that name one source twice, are rejected before anything is written.
- Print recovery commands after a failed copy, staging or commit: one set for all destinations of the run, shell-quoted and with literal pathspecs.

### Fixed

- Stop when a source such as `link/../notes` reaches another location through a symlink, or passes through a missing directory. The path was normalized as text before, which could back up a different directory than the one the operating system reaches.
- Record a file as executable only when its owner may execute it, which is the bit Git stores.

### Security

- Never follow a symlink at or below a selected destination: it is unlinked and the source's entry is written in its place.

## [0.5.0.0] - 2026-11-18

- Copy one or more operands into the registered clone with native `cp -R` and publish their combined result in one commit. Nested file operands now use their basename. Use `dir/.` to merge directory contents into the clone root.
- Retain destination-only files when merging directories. Existing files take the overwrite behavior and permissions of the host's `cp -R`. A failed copy can leave partial local results and stops before commit or push.

## [0.4.0.0] - 2026-11-10

### Changed

- Delete tracked files and symlinks under a backed-up directory when the source no longer contains them, so the clone and the pushed commit match the source. This is a breaking change. Earlier versions kept those files. A file or symlink backup still changes only that path.
- Keep every path outside the selection, including previously flattened backups and siblings such as `cooking/recipes2` next to `cooking/recipes`. Ignored files that Git does not track also stay.
- Report `Removed N paths missing from the source.` after a backup that deletes files.

### Fixed

- Keep a file on disk when its old and new names are one directory entry on the destination volume. The clone records the source spelling, and a later unchanged backup reports Unchanged.
- Deleting a tracked ignore file still pushes. The files it hid stay on disk and do not block that backup or the next one. A later backup includes one of those files when the source selects it.

### Security

- Reject a backup before copying when it would delete a submodule or a path with assume-unchanged or skip-worktree set. `git status` does not show edits hidden by those flags, and deleting the file would discard them.

## [0.3.0.0] - 2026-11-03

### Changed

- Repeat a backup of a large directory in seconds. Unchanged files are recognized from their recorded inode, size, mode, mtime, and ctime, so they are neither reread nor recopied: 20,000 files (320 MB) that took 25–146 s to recheck now finish in about 2 s.
- Leave files already committed with the same bytes and mode untouched in the clone instead of rewriting them on every run.
- Keep those records in `<git-common-dir>/laststance-backup-manifests/`, never in the backed-up content. A missing or corrupt record triggers a full recheck, a record that cannot be written prints a warning without stopping the backup, and deleting the directory forces a full recheck.
- Like rsync's quick check, a content change that keeps all of that metadata identical is not detected. Files changed within 10 seconds of a scan are always reread.

## [0.2.0.0] - 2026-10-07

### Changed

- Preserve the hierarchy of relative sources: `backup cooking/too.txt` now saves only that file at `cooking/too.txt`, creating missing parent directories. Directory sources continue to copy recursively at their selected path.
- Preserve home-relative paths for `~/…` and absolute sources inside the user's home. Absolute sources outside home retain basename-only copying.
- Keep previously flattened backups in place when a later backup creates the new nested path. No automatic moves or deletions occur.

### Fixed

- Treat redundant separators after `~/` as home-relative and preserve literal backslashes in POSIX filenames.
- Accept fully absolute and home-relative sources even if the invocation directory has been removed.

### Security

- Validate all destination ancestors before creating directories or copying selected files, including symlink, submodule, metadata, and tracked-path conflicts.
- Reject relative paths that escape the invocation directory and ambiguous Windows drive-relative paths. Use an absolute or home-relative source when selecting files outside the invocation directory.

## [0.1.1.0] - 2026-10-03

### Fixed

- Include the repository's GitHub Actions settings URL and disable steps in the rejection shown when destination Actions are enabled.
- Accept underscore owner names so Enterprise Managed User accounts can register their private repositories.

### Security

- Reject enterprise-internal repositories, which report `private: true` yet remain readable by every enterprise member.
- Apply one strict `owner/repo` grammar to remote URLs, API metadata, and stored configuration, rejecting dot-segment and overlong names.

## [0.1.0.0] - 2026-09-09

### Added

- Back up one file or directory to a registered existing private GitHub clone with `backup <path>`.
- Preserve selected file bytes and symlinks, retain destination-only files, and reject unsafe paths or type conflicts before copying.
- Verify private repository identity and disabled Actions, then commit and push all pending registered-branch history.
- Recover after failed pushes without duplicate commits, with explicit manual recovery guidance for interrupted copies and commits.
- Install as a Node.js CLI from npm and recover saved files using the documented Git procedure.
