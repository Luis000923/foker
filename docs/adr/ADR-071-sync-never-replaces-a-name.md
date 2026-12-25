# ADR-071 · `foker sync` never replaces a name

- **Status**: Proposed.
- **Extends**: ADR-068 (formal verification).

## Context

`foker sync` compared each file with its plan and then replaced it with `rename`. An editor or an agent that saved between
the two lost the change without a message. Another comparison only makes the window smaller: editors and agents do not take
Foker's lock, and no portable system call replaces a file only if it still has a given content.

## Decision

1. The file is moved aside first, to a name of the transaction. The new content takes the free name with a hard link,
   which fails when the name exists. What was moved is compared **after** the move. An edit that fell in the window is in
   the moved file: the run is undone and the edit goes back to its place.
2. The rollback takes the same steps in the other direction. A name that somebody else took is left alone, and the
   previous content is kept in `.foker/backups/sync-<txid>/`.
3. The commit point is one atomic write of the journal. All the moved files are compared right before it, and each one
   again before it is removed; a late change is kept in the backups and named in a warning.
4. The journal has version 2. Journals of version 1 are still recovered. Older versions refuse version 2 and touch
   nothing.

## Guarantees by system

| System | What takes the free name | Left over |
| --- | --- | --- |
| Linux and macOS (ext4, btrfs, xfs, APFS) | hard link, fails if the name exists | a write through a handle opened before the move, after the last comparison |
| Windows (NTFS) | hard link, the same | the same; a file open without sharing cannot be moved: after some retries the run is undone |
| No hard links (FAT, some network mounts) | exclusive copy, fails if the name exists | also, the new file can be seen while it is written |

For an instant a file has no name, and a program that opens it then does not find it. A power cut is not covered.
