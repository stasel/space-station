# Files

The Files page of a volume lists the volume's folder and opens its text files in an editor, so that a config file is
changed in the browser and not over SSH. Every save keeps the version before it, to compare with and to go back to.

This page is the reference for the feature: how it works, where the code is, how and why it was built this way, and
what to watch for when you change it. It is for people and agents who change the code. What the page does for its
user is in [server-setup.md](server-setup.md#files); the rest of the system is in [architecture.md](architecture.md).

**Status:** built on 24 December 2026 and shipped the next day as one commit, `7a929a4`.

- [In short](#in-short)
- [What the page does](#what-the-page-does)
- [Where the code is](#where-the-code-is)
- [How it works](#how-it-works): [the helper container](#the-helper-container), [the scripts](#the-scripts),
  [a save](#a-save-step-by-step), [the history](#the-history),
  [new file, new folder, rename, delete](#new-file-new-folder-rename-delete),
  [the services of a volume](#the-services-of-a-volume), [the syntax check](#the-syntax-check), [the API](#the-api),
  [the page](#the-page), [the editor](#the-editor), [live updates](#live-updates)
- [Security](#security)
- [When something goes wrong](#when-something-goes-wrong)
- [Rules to keep](#rules-to-keep)
- [How it was built](#how-it-was-built)
- [Tests](#tests)
- [Changing it](#changing-it)
- [Limits](#limits)

## In short

- The page is at `/volumes/<volume>/files`, with the open file in the address (`?file=<path>`).
- Space station's own process never opens a file of a volume. Every call runs a small script in a busybox helper
  container that mounts that volume's folder and nothing else. One helper per volume is kept for a few minutes.
- A save writes the file and nothing else: no dialog, and no service is restarted. It names the content it replaces
  by its SHA-256, so a file that changed on the server meanwhile is never written over unseen.
- What a save replaces and what it writes are kept in the database, sealed with the master key: 20 versions a file,
  64 MiB over all files.
- Text files of up to 512 KB open in the editor (CodeMirror 6, in a chunk of its own). Anything else is listed and
  says why it does not open.

```
the browser: pages/volume-files.tsx (the tree, and an editor per open file)
   │ files.* (trpc/routers/files.ts)
   │
   ├── list, read, count ─────────────────────▶ VolumeFileStore (app.files)
   │                                              docker/volume-files.ts
   ├── save, createFile, createFolder,              │ one script per call, by docker exec
   │   rename, remove ──▶ FileSaves ──────────▶     ▼
   │                      (app.fileSaves)         the volume's helper container: busybox, no network,
   │                      engine/file-saves.ts    only <data dir>/volumes/<volume> mounted
   │                        │ a lock per volume
   │                        ├──▶ the audit log, `files` on the bus
   │                        ▼
   ├── history, version ──▶ core/file-history.ts ──▶ table file_versions (sealed with the master key)
   │
   └── check ──▶ core/file-syntax.ts (YAML and JSON)
```

## What the page does

- **Ways in.** A click on a volume's row on the Volumes page, or the row's folder button, and the folder button of a
  volume mount on a service's Volumes tab, for a volume whose folder is there. The page has no entry of its own in
  the sidebar or the command palette: it belongs to a volume.
- **The header** names the services that mount the volume, each with its status and where its container has it. The
  open file's bar gives the file's path in each of those containers, with a copy button.
- **The tree** lists a folder when it is first opened. The arrow keys, Home and End move over the rows, Enter opens,
  F2 renames and Delete deletes. New file, New folder and Refresh are above it. A right click, a long press or a
  row's "…" button opens the row's menu: New file, New folder, Rename, Copy path, Delete.
- **What opens.** Text (UTF-8 without NUL bytes) of up to 512 KB. A larger file, a binary file, a socket or a device
  says why it does not open. A symbolic link opens the file it leads to inside the volume, and the address then
  names that file.
- **Save** (the button, Ctrl+S, Cmd+S on a Mac) writes the file at once and says "Saved app.conf".
- **Several files.** A file with unsaved edits keeps them, with its undo history, while another file is shown. The
  tree marks it with a dot, and a closed folder that holds one too. Leaving the page asks once for all of them.
  Going from one file of the volume to another never asks.
- **Discard** puts the saved text back as one step of the undo history, so an undo brings the edits back.
- **Changed on the server.** A file without unsaved edits shows the new copy. One with edits keeps them, and a
  notice offers "Show the change" and "Load it". A save replaces that change, as the notice says.
- **A syntax warning** for YAML and JSON that do not parse, in the status line under the editor, with the line. It
  never holds back a save.
- **History** lists the file's versions, compares one with the file as it is now, and opens one in the editor as an
  unsaved edit. Saving that is the way back from a change that did not work.
- **A phone** shows the tree while no file is open and the editor while one is, with long lines wrapped.

## Where the code is

| Part                                                         | Where                                                               |
| ------------------------------------------------------------ | ------------------------------------------------------------------- |
| path rules, limits, text and line endings, the version types | `packages/shared/src/files.ts`                                      |
| the line diff                                                | `packages/shared/src/text-diff.ts`                                  |
| reaching the files: the helper and its scripts (`app.files`) | `apps/server/src/docker/volume-files.ts`                            |
| a command that reads bytes from its input                    | `execCollect` in `apps/server/src/docker/exec.ts`                   |
| the checks before a volume's folder is mounted               | `prepareVolumeBackup` in `apps/server/src/docker/volume-backup.ts`  |
| a save, a new file or folder, a rename, a delete             | `apps/server/src/engine/file-saves.ts` (`app.fileSaves`)            |
| the history and its table                                    | `apps/server/src/core/file-history.ts`, `011_file_versions.sql`     |
| the YAML and JSON check                                      | `apps/server/src/core/file-syntax.ts`                               |
| the API                                                      | `apps/server/src/trpc/routers/files.ts`                             |
| the history that goes with a deleted volume                  | `Engine.removeVolume` in `apps/server/src/engine/engine.ts`         |
| where the two objects are made and closed                    | `apps/server/src/bootstrap.ts`, `app.ts`                            |
| the page: its panes, Save, Discard, the notices              | `apps/web/src/pages/volume-files.tsx`                               |
| the tree, its menu and its dialogs                           | `apps/web/src/features/file-tree.tsx`                               |
| the editor                                                   | `apps/web/src/features/file-editor.tsx`                             |
| the history dialog, a diff on screen                         | `apps/web/src/features/file-history.tsx`, `text-diff.tsx`           |
| what the page decides (pure, unit-tested)                    | `apps/web/src/lib/files.ts`                                         |
| the route and its `?file=`                                   | `volumeFilesRoute` in `apps/web/src/router.tsx`                     |
| refetching on a change, the batch of its own                 | `apps/web/src/lib/live.ts`, `readsFiles` in `lib/trpc.ts`           |
| the Volumes page's row and button                            | `pages/volumes.tsx`, `filesBlocked` in `lib/volumes.ts`             |
| a click on a table row                                       | `isRowClick` in `apps/web/src/lib/utils.ts`                         |
| the folder button of a mount, the caption under it           | `FilesLink` in `features/mounts-editor.tsx`, `lib/volume-picker.ts` |

## How it works

### The helper container

Space station's own process never opens a file of a volume. `DockerVolumeFiles` (`app.files`, behind the
`VolumeFileStore` interface) runs every call as a script in a helper container, for three reasons:

- **Links.** A volume's files belong to the containers that write them, and one of those can plant a symbolic link.
  Followed by Space station's process, a link could name the master key or the database. Inside the helper it can
  only lead to the helper's own file system, which holds busybox and is read-only.
- **Owners.** The helper runs as root with the capabilities that read and write other users' files, so a file opens
  and saves whoever owns it, also where Space station runs as a user (development).
- **Paths.** The helper mounts the folder by the path Docker sees, which is the server's when Space station runs in
  a container.

| Setting                         | Value                                                                          |
| ------------------------------- | ------------------------------------------------------------------------------ |
| image, command                  | `busybox:1.37` (`PROBE_IMAGE`), `sleep 480`                                    |
| mounts                          | the volume's folder at `/folder`, read-write; 2 MiB of memory at `/tmp`        |
| user, capabilities              | root; all dropped, then `DAC_OVERRIDE`, `FOWNER`, `CHOWN`; `no-new-privileges` |
| network, root file system, logs | none, read-only, none                                                          |
| labels                          | this instance's, the role `probe`, `space-station.volume=<volume>`             |
| removal                         | `AutoRemove`: it is gone when its sleep ends                                   |

Before a helper starts, `prepareVolumeBackup` (shared with the volume backups) checks that the name is a volume's,
that the volume is not being deleted, that its folder is there and is a folder (never a link or a file in its place),
and that the storage check passes: the path Docker sees leads to the folder Space station shows. It pulls the image
when the server has none.

**One helper per volume, kept.** Starting a container takes a second or more and running a command in one takes
milliseconds, and a page asks many times in a row: each folder opened, the file, the save. So a helper stays, as the
health gate keeps its probe helper (`HttpProber` in `engine/health.ts`):

| Constant               | Value      | Meaning                                                                  |
| ---------------------- | ---------- | ------------------------------------------------------------------------ |
| `HELPER_IDLE_MS`       | 5 minutes  | kept this long after its last call                                       |
| `HELPER_LIFE_SECONDS`  | 8 minutes  | its `sleep`: it removes itself then, in use or not                       |
| `HELPER_FRESH_MS`      | 5 min 30 s | it takes new calls this long. Later ones get a new helper                |
| `HELPERS_MAX`          | 4          | volumes with a helper at once; the one unused for longest gives way      |
| `STALE_HELPER_SECONDS` | 10 minutes | in `volume-backup.ts`: a backup download removes helpers older than this |

These times depend on each other. The life must be shorter than `STALE_HELPER_SECONDS`, or a download would remove a
helper in the middle of a write. What is left of the life after `HELPER_FRESH_MS` must see the longest call through
(a delete, 120 s, and Docker's own calls around it), or the end of the sleep would cut a write short and leave a file
half written. So a helper that is too old gets no new call: the next call starts a new helper, and the old one goes
once the calls it still runs are over. A unit test holds the times together (`volume-files.test.ts`, "a helper").

A helper also goes when the store closes (`app.files.close()`, as Space station stops), when Space station starts
(`removeStaleHelpers` in `bootstrap.ts`, for what a process that died left behind) and when its volume is deleted
(`Engine.removeVolume`). The last two already cleared the backup helpers, which carry the same labels, so they needed
no change. While a volume is being deleted no call of it starts (`volumeBeingDeleted`).

**Deadlines.** A script may take 30 s, a write 60 s, a delete 120 s and the helper's start 60 s. A call that gets no
answer ends as "The files of volume … did not answer in time" and does not hold the page. A start that only takes
long is kept: the next call waits for the same helper. A helper that Docker says is gone or not running is made anew
once, and the call runs again.

### The scripts

Each call is a shell script, run as `sh -c <script> sh <arguments>`. A path reaches the script as arguments (`$1`,
`$2`), never as part of its text, so no name is ever read as code. A path travels as its folder and its last name.
`folder` (in `PREAMBLE`, the start of every script) resolves the folder with `realpath`, links followed, and ends the
script when that leads out of `/folder` or is no folder. The name is then used as it is, so a link is renamed or
removed itself, never what it leads to.

- **`list`**: one `find … -exec stat` gives a record per entry, `type|size|mtime|uid|gid|mode|./name//`. The two
  slashes end a record: a name cannot hold a slash, whatever else it holds (a line feed, a bar).
  `parseFolderListing` reads at most 1 MiB of them and gives at most 2000 entries (`FOLDER_ENTRIES_MAX`), folders
  first, with `truncated` when there were more. An entry whose name no call could name (bytes that are no UTF-8, a
  control character) is counted as `hidden`, not listed.
- **`read`**: the stat of what the path leads to and, for a regular file of at most 512 KB (`FILE_EDIT_MAX`), its
  bytes. A link is followed when it leads into the volume, and the answer's `path` is where it leads. One that leads
  out of the volume, or nowhere, is refused in words that name its target. The router reads the bytes as text
  (`decodeFileText`): UTF-8 without a NUL byte, with a byte order mark taken off and remembered.
- **`write`**: see below.
- **`createFolder`**: `mkdir`, then the parent's owner and permissions.
- **`rename`**: `mv`, never onto something that is there.
- **`remove`**: `rm -rf` of the name. It says so when not everything went.
- **`count`**: how many files and folders a folder holds at any depth, up to 1000 (`COUNT_MAX`), for the question a
  delete asks.

**A write** takes the path, the SHA-256 the file must have now (or `new`), and the new bytes on its standard input:

1. The file must still be what the caller read. Otherwise the write is refused: `changed` when the file holds
   something else, `not-found` when it is gone, `exists` when the name of a new file is taken.
2. The new bytes go to the helper's memory first, where their SHA-256 is checked. A connection that drops halfway
   never reaches the file.
3. The file's old content is copied to memory too. Then the file is written in place and read back. In place means
   that it keeps its owner, its permissions and its inode: a hard link, or a container that mounts the one file,
   still sees it.
4. When that write fails (a full disk), the old content is written back and checked, and the error ends in "It is as
   it was". When even that fails, the error is `damaged`.
5. A new file gets its folder's owner, and its folder's permissions without the execute bits. One that cannot be
   written whole is removed again.

One write of a volume runs at a time, as they share the helper's memory.

**Bytes on the standard input.** `execCollect` writes them and then leaves the input open. Docker Desktop does not
always pass on the end of the input, and a command that waited for it would never end. So the script is told how many
bytes come and reads exactly that many (`head -c`). It reads them on every way out (`quit`): a command that ends
before it read its input breaks the connection its output comes back on.

**Errors.** A script ends with an exit code, which `failure` turns into a `VolumeFileError` with a code and a
message in words for the page. The router answers by the code (`refuse`):

| Code          | When                                                                         | The router answers  |
| ------------- | ---------------------------------------------------------------------------- | ------------------- |
| `not-found`   | nothing is at the path (any more), or the volume has no folder               | NOT_FOUND           |
| `changed`     | the file is not what the editor opened                                       | CONFLICT            |
| `unavailable` | not now: the storage check fails, the volume is being deleted, no helper     | PRECONDITION_FAILED |
| `link`        | a link at the path, or in it, leads out of the volume or nowhere             | BAD_REQUEST         |
| `wrong-kind`  | a file where a folder was asked for, or the reverse                          | BAD_REQUEST         |
| `exists`      | something is at the path already                                             | BAD_REQUEST         |
| `refused`     | nothing the page saves: no text file, the same text, more than 512 KB        | BAD_REQUEST         |
| `failed`      | the command failed or did not answer in time; a failed write changed nothing | BAD_REQUEST         |
| `damaged`     | a write failed halfway and the old content could not be written back         | BAD_REQUEST         |

The page acts on two of them. NOT_FOUND closes a folder in the tree, and says of an open file that it is gone.
CONFLICT makes the page read the file again and show what changed.

### A save, step by step

1. The page calls `files.save` with the volume, the path, the text with the file's own line endings, whether the file
   starts with a byte order mark, and `expect`: the SHA-256 of the copy the save replaces, which is the newest copy
   of the file the page has.
2. The router checks the input (a path that stays inside the volume, at most 512 KB, a SHA-256) and turns the text
   into bytes (`encodeFileText`).
3. `FileSaves.save` runs under the volume's lock (a `KeyedMutex`), so one change of a volume's files runs at a time.
4. It reads the file. The path becomes the one the read answers with: a link's target is the file that is saved, and
   the one with a history.
5. It refuses what is no file (`wrong-kind`), what is no text or too large (`refused`), a file that is not what the
   editor opened (`changed`), and a text the file holds already (`refused`).
6. It keeps what the file holds as a `found` version, unless that is the newest version already or the file is empty.
   This comes before the write, so the old content survives a write that fails halfway.
7. It writes through `app.files.write`, which checks the SHA-256 once more, inside the helper, right before it
   writes.
8. It keeps what it wrote as a `saved` version, with who saved.
9. It audits `file.save` (the target is `<volume>:<path>`, the detail `<bytes before> to <bytes after> bytes`) and
   sends `files` on the bus.
10. The page takes the saved text as the new saved copy, says "Saved …", and asks for the `files.*` queries again.

Nothing is restarted. Most apps read their config as they start, so a change counts once the user restarts the
services that read the file, from the service's own controls.

### The history

`file_versions` (migration 011) has a row per version: the volume, the path, when, the kind, who, the SHA-256, the
size and the content. The content is the file's text, sealed with the master key (`app.box`) like a secret variable:
config files hold passwords, and a copy of the database alone must not give them away.

- **Two kinds.** `saved` is what a save wrote, with the user's name. `found` is what a save came upon in the file
  when that was no version yet: the file as its image or app made it, or as a shell changed it since. The page calls
  it "Written outside Space station".
- **Limits.** `keepVersion` keeps 20 versions a file (`FILE_VERSIONS_KEEP`) and 64 MiB of content over all files
  (`FILE_HISTORY_MAX_BYTES`). The oldest go first, never the one just kept.
- **A rename** on the page moves the history, and that of every file in a renamed folder (`moveVersions`). What the
  new path had of history goes: it was of a file that is no longer there. Paths are matched with `substr`, not
  `LIKE`, whose wildcards (`%`, `_`) a path may hold.
- **A delete** on the page drops the history of what went (`dropVersions`), and so does a delete of the volume
  (`Engine.removeVolume`). A new file or folder drops what an earlier one of its name had.
- **A version belongs to its file.** `versionContent` gives one only by its id together with its volume and path.
- **Only text** has a history, as only text is edited. An id is never used again (`AUTOINCREMENT`), so a file's
  versions stay in the order they were kept.

What happens to a file outside Space station is not seen here. The next save finds what the file holds then and
keeps it as a `found` version.

### New file, new folder, rename, delete

All four go through `FileSaves`, under the volume's lock, and end with an audit entry and `files` on the bus.

| Change         | What it does                                                             | Audit                            |
| -------------- | ------------------------------------------------------------------------ | -------------------------------- |
| `createFile`   | writes an empty file with `expect: 'new'`, so it gets its folder's owner | `file.create`                    |
| `createFolder` | makes the folder with its parent's owner and permissions                 | `file.create`, detail `a folder` |
| `rename`       | moves the file or folder and its history                                 | `file.rename`, detail `to <to>`  |
| `remove`       | counts what a folder holds, removes it, drops the history of what went   | `file.delete`, with the count    |

The router refuses a rename to the same name and a folder moved into itself. A delete tells the pages even when it
failed halfway, since what is left has to be listed again.

### The services of a volume

`files.services` (`FileSaves.services`) names the services that use the volume, for the page's header:

- They come from `volumeUsers` (`core/usage.ts`): the services whose settings, staged changes or current deployment
  mount the volume, or mount its folder or a folder in it as a host folder.
- Each has its status (`Engine.status`) and its mounts: the path in the container, read-only or not, and the folder
  of the volume that is mounted there (empty for the volume itself).
- The mounts are those of the running deployment when it has any of this volume. Otherwise they are those of the
  service's settings (the staged ones when there are any), which a deploy has yet to give the container.

The page turns them into the file's path in each container (`containerPaths` in `lib/files.ts`).

### The syntax check

`files.check` gives the first problem a parser finds in a text, or null. `syntaxKindOf` picks the parser by the
file's name: `.yml` and `.yaml` are YAML (`parseAllDocuments` of the `yaml` package), `.json` is JSON (`JSON.parse`).
The answer has the line and the column where the parser names them, and its message without the place and without
the excerpt it quotes.

- It is a warning and never a refusal. Some apps read a dialect of their own (comments in JSON, templates in YAML),
  and the file is the user's.
- It is a mutation only so that the text travels in the request's body and not in its address. It changes nothing.
- It runs on the server, which has the `yaml` package already. The web app does not bundle it.
- The page asks when a file opens and then 600 ms after the last keystroke (`CHECK_AFTER_MS`), only for the file it
  shows.

### The API

All procedures are `protectedProcedure`. The volume is a slug, and a path passes `filePathProblem`
(`packages/shared/src/files.ts`): relative, names joined by `/`, no empty name, no `.` or `..`.

| Procedure                          | Kind     | What it gives or does                                                |
| ---------------------------------- | -------- | -------------------------------------------------------------------- |
| `files.services`                   | query    | the services that use the volume, with status and mounts             |
| `files.list`                       | query    | a folder's entries. The empty path is the volume's folder            |
| `files.read`                       | query    | `{ path, stat, text, sha256, why, syntax, versions }`                |
| `files.check`                      | mutation | the first syntax problem of a text, or null                          |
| `files.save`                       | mutation | `{ volume, path, text, bom, expect }` gives `{ path, sha256, stat }` |
| `files.createFile`, `createFolder` | mutation | an empty file, a folder                                              |
| `files.rename`                     | mutation | `{ volume, from, to }`                                               |
| `files.count`                      | query    | how many files and folders a folder holds, up to 1000                |
| `files.remove`                     | mutation | deletes a file, a link or a folder with everything in it             |
| `files.history`                    | query    | a file's versions, newest first, without their content               |
| `files.version`                    | query    | one version with its text                                            |

In `files.read`, `text` is null when the editor does not open the file, and `why` says why: `folder`, `other`,
`too-large` or `binary`. `text` is `{ text, bom }`: the text without its byte order mark, and whether the file has
one. Reads write no audit entry.

### The page

`VolumeFilesPage` renders `VolumeFiles` with the volume as its key, so another volume's page starts over. The file
shown is the route's `?file=`. Its state is small:

- `edited`: the paths of the files with unsaved edits.
- `panes`: those paths and the file shown, sorted by name. Each is a `<section>` with its own `files.read` query and
  its own editor, and all but the one shown are hidden. That is how a file with edits keeps its text and its undo
  history: its editor stays, and nothing is stored and restored. They are sorted by name so that a file that gets
  edits or loses them never moves another's pane: an editor that moves in the page loses the focus.
- `editors`: a handle per pane (`draft()`, `focus()`), for the tree's callbacks. `carried` holds unsaved text on its
  way to a file's new path after a rename.

**Three texts.** A pane (`Editing`) holds `base`, the copy the editor counts as saved, `theirs`, a newer copy the
server sent while the editor had edits, and `text`, the editor's own. The newest of `base` and `theirs` is what the
text is unsaved against, what a save replaces (`expect`) and what Discard goes back to.

When a new copy comes from the server, `onServerCopy` (`lib/files.ts`) says what it means:

| The server's copy           | The editor   | Answer     | What the page does                                          |
| --------------------------- | ------------ | ---------- | ----------------------------------------------------------- |
| is the one counted as saved | any          | `none`     | nothing                                                     |
| holds the editor's text     | any          | `rebase`   | only what counts as saved moves: its own save answered late |
| is another                  | has no edits | `reload`   | shows the new copy, with a new undo history                 |
| is another                  | has edits    | `conflict` | keeps the text, sets `theirs`, shows the notice             |

The editor's text is the user's until they save: the page replaces it on its own only when it holds no edits.

- **Save** sends `text` with the line endings and the byte order mark of the copy it replaces. A CONFLICT or
  NOT_FOUND reads the file again, which leads to the notice.
- **Discard** and the notice's "Load it" are one function. It puts the newest copy's text in the editor as an edit
  the user can undo.
- **Line endings.** The editor holds line feeds only (`splitLineEndings`). A file whose every line break is CRLF is
  written back with CRLF. One that mixes both is written with line feeds.
- **Leaving.** One `useBlocker` asks when the address leaves the page, by the names of up to three files
  (`leaveQuestion`), and lets the browser ask when the tab closes. Another file of the same volume is the same page
  and never asks.
- **Ctrl/Cmd+S** is a listener on the document, of the pane shown only. It does nothing while a dialog is open.
- **A rename** in the tree carries each open file's unsaved text to its new path, and the address follows. The pane
  is made anew, so the undo history of a renamed file starts over.

**The tree** (`features/file-tree.tsx`) asks `files.list` for the volume's folder and for each open folder, and
builds its rows with `treeRows`. It is a `role="tree"` with one row in the tab order. A folder that is gone closes.
The keys are `treeStep`'s, and the dot is `rowEdited`'s: a file with edits, and a closed folder with such a file
anywhere in it. The dialog that names a file or folder checks the name with `fileNameProblem`, and against what the
folder is known to hold, before it asks the server. The one that deletes says how much a folder holds
(`files.count`).

**The history dialog** (`features/file-history.tsx`) lists `files.history`, loads one version's text
(`files.version`) and shows its diff to the file as it is on the server now (`diffLines`). "Open in the editor" puts
that text in the editor as an edit the user can undo.

**The diff** (`packages/shared/src/text-diff.ts`) is Myers' algorithm over lines, after the lines both texts start
and end with are set aside. Each change comes with three unchanged lines around it, and a line that replaces another
has the part that differs marked. Texts that differ in more than 2000 lines are not matched up: the diff says so and
shows the old text as removed and the new one as added.

### The editor

`features/file-editor.tsx` is CodeMirror 6, loaded in a chunk of its own when the first file opens, as xterm.js is
for the terminal. A chunk that is missing after an update shows "Reload the page" (`lib/code-chunks.ts`).

- **The page owns the text.** The editor starts from a text, reports every change, and takes another text only
  through its handle: `setText(text, { undoable })`. An undoable one is a step of its own in the undo history
  (`isolateHistory`). Any other starts the editor over, with an empty history.
- **Syntax colours** follow `fileLanguage` (`lib/files.ts`): YAML, JSON, TOML, INI, nginx, shell and XML, by the
  file's name. A `.conf` is nginx's when its text has one of nginx's blocks, and `key = value` lines otherwise. A
  file with a shell's first line is a script.
- **Tab** indents with what the file indents with (`indentOf`). Escape and then Tab leave the editor, which its
  description tells a screen reader.
- **A lone carriage return** stays the character it is (`EditorState.lineSeparator`), so the editor never shows a
  line break the file does not have.
- **Colours** are the app's own variables. The app is dark only, and so is the editor's theme.

### Live updates

- `files` on the bus, with the volume, after every change through `FileSaves` and after a volume delete that dropped
  a history. `lib/live.ts` asks for every `files.*` query again: the tree, the open files, the history.
- `files.services` is also asked again on the `project`, `service` and `deployment` kinds, so the statuses in the
  header follow a deploy or a stop.
- `files.list`, `files.read` and `files.count` travel in a batch of their own (`readsFiles` in `lib/trpc.ts`). A
  helper that has to start first takes a second or more, and the page's other queries do not wait for it.
- What something else writes (the app itself, a shell) is on no bus. The page reads again when the window takes the
  focus, as every query of the web app does once its answer is 10 s old, with the tree's Refresh, and when a save is
  refused as a conflict.

## Security

- **A link cannot lead out.** The helper mounts one volume's folder and nothing else, has no network, and its own
  file system is read-only. Where a link leads is checked all the same (`realpath` under `/folder`), so the page says
  "leads out of the volume" rather than show busybox's files.
- **A name is never code.** A path is checked twice, by `filePathProblem` at the API and by `realpath` in the
  script, and reaches a script as arguments.
- **Only its own helpers.** A helper carries this instance's labels. The store removes only the containers it
  created itself, by the handle it got when it created them.
- **Content stays out of the records.** The audit log has the path and the sizes of a save, a new file, a rename and
  a delete, never content. No log line has content. `files.check` is a mutation so that a text is never part of an
  address. Reads are not recorded.
- **The history is sealed** with the master key. Without `master.key`, a copy of the database gives away no file.
- **The session.** Every procedure needs the signed-in admin, like the rest of the API. Whoever has that session can
  read and change every file of every volume, which is no more than the Docker socket already gives them.

## When something goes wrong

| What happens                                          | What Space station does                                                          |
| ----------------------------------------------------- | -------------------------------------------------------------------------------- |
| Docker is slow to start the helper                    | waits 60 s, then "did not answer in time"; the next call finds the helper        |
| the helper is gone (its life ended, Docker restarted) | makes a new one and runs the call again, once                                    |
| the connection drops while a save's bytes travel      | the bytes are checked in the helper's memory first: the file is untouched        |
| the disk is full                                      | writes the old content back; the error ends in "It is as it was"                 |
| the old content cannot be written back either         | `damaged`; the error says that the history's newest version has it               |
| the helper is removed in the middle of a write        | the file can hold part of the new text; the history's newest version has the old |
| the file changed between opening and saving           | CONFLICT; the page reads it again and shows the change                           |
| the volume is deleted while its page is open          | calls end as "is being deleted", then as "not found"; the history is gone        |
| Space station stops                                   | removes its helpers; one it missed removes itself within 8 minutes               |

## Rules to keep

1. **No file of a volume is opened by Space station's own process**, for reading or for writing. Go through
   `app.files`. The Volumes page's sizes are no exception: they count what `lstat` says and follow no link.
2. **A path is an argument of a script, never part of its text.** A new script starts with `folder "$1"`.
3. **A script that takes bytes reads exactly as many as it was told, on every way out.**
4. **Every change goes through `FileSaves`**: the lock, the history, the audit entry and the bus. A procedure never
   calls `app.files.write` itself.
5. **Content never reaches a log, the audit log or an address.**
6. **The helper's times stay in order** (see [the helper container](#the-helper-container)). Change one, and the unit
   test "a helper" says whether the others still fit.
7. **A save names what it replaces.** Never write without `expect`.
8. **The editor's text is the user's.** The page replaces it on its own only when it holds no edits.
9. **A save only saves.** The owner chose this: see [how it was built](#how-it-was-built). Ask before adding a
   question, a reminder or a restart to it.
10. **Migration 011 is frozen.** A change of the table is a new migration.
11. **Keep this page current** with the change that makes it wrong.

## How it was built

A coding agent built it on 24 December 2026, and it shipped the next day as one commit (`7a929a4`). The owner had
given a free hand: think of one feature, plan it and build it, without committing anything, and show screenshots.
They tried the result, asked for the changes below, and then said to ship it.

**Choosing it.** The first proposal was a start page with the server's apps as tiles. The owner turned it down: they
run a dashboard for that already. Asked what they still do by hand over SSH, they named two chores: editing config
files, and backups. Files was picked as the more frequent one, and as one where Space station can do better than a
shell, since it knows which services read a volume. The owner approved the plan, and with it CodeMirror 6 as new
packages.

**The order of the work** was from the inside out:

1. The shared rules, with their unit tests: paths, limits, what counts as text, line endings, the line diff.
2. The helper and its scripts, with a Docker test of every operation, before anything was built on them.
3. The history and its migration, the saves and the API, with a Docker test of a save in a volume that a running
   service mounts.
4. The page: first what it decides (`lib/files.ts`, pure), then the editor, the tree, the dialogs and the page.
5. The unit tests of the server's parts, against a store that keeps files in memory (`file-fakes.ts`), and of
   `lib/files.ts`. Then the e2e spec.
6. The docs, then a look at the real thing: screenshots from a throwaway instance (`node e2e/server.ts`) with an
   nginx service whose config was in a volume. The dev instance was never used.

### The first version, and what the owner changed

The first version did more on a save, as the approved plan said. It asked first, in a dialog with the line diff of
the change, the syntax warning, and a tick per service to restart. After the write it restarted the ticked services
and waited for each as a deploy does: its health check, then a watch for crashes. When a service did not come back
up, or exited three times in a row, the old file was put back and the services were restarted again, and a notice
showed the service's last output. This net covered only a service that was online before the save, so that repairing
one that was already down was never undone.

It worked, had its tests, and the owner tried it live. Using it changed what they wanted, in two messages:

- On the Volumes page, a click on a volume's row opens its files, and the button is a folder, larger than the other
  icons. On a service's Volumes tab, a mount says only the volume's size ("Existing volume" went), and the link
  under the row became the same folder button before Read-only.
- In the editor: a Discard button, a mark in the tree on files with edits, and several files edited without a
  question per save. In the owner's words: "Just let me edit and save the files. the user will restart the service
  manually without a dialog reminding him."

That left the automatic put-back without a base, as it needs the restart to know whether a change worked. The agent
proposed to remove it, and the owner agreed. So these went before the commit, and are in no commit: the save dialog,
the restart, the wait and the put-back (`files.watch`, a `file-watch` bus kind, a `file.put_back` audit action, a
`note` column of `file_versions`, and options that `Engine.waitHealthy` had gained). The way back from a bad change
is now the History dialog, by hand.

What to take from it, in the builder's reading: the owner wants a routine action to act at once, with no dialog that
asks or reminds, in line with the quiet interface that [development.md](development.md#ui-text) asks for. They saw
it by using the page, not by reading the plan, so show a flow like this early, before its tests and docs are done.

### Decisions, and why

| Decision                                           | Why                                                                            |
| -------------------------------------------------- | ------------------------------------------------------------------------------ |
| files through a helper container                   | links, owners and the path Docker sees (see above)                             |
| one helper per volume, kept 5 minutes              | a start takes a second or more; the plan said 1 minute, too short for an edit  |
| a file is written in place, not renamed into place | it keeps its owner, mode and inode. The price: a write is not atomic           |
| a save names the SHA-256 it replaces               | a change by the app or another tab is never written over unseen                |
| the history is in the database, sealed             | config files hold passwords, and the volume holds nothing of Space station's   |
| a `found` version before a save                    | what the app or a shell wrote is in no other place                             |
| text of up to 512 KB only                          | a config file is far smaller, and a save travels as one request                |
| CodeMirror 6, in its own chunk                     | line numbers, find and replace, an undo history, colours; approved as packages |
| a save writes the file and nothing else            | the owner's choice: a change often spans several files                         |
| a pane per edited file, kept and hidden            | each keeps its undo history, with no state to store and restore                |
| the syntax check warns in the status line          | apps read dialects; the status line is where it was quiet once the dialog went |
| leaving asks once, another file never asks         | panes keep the edits, so only leaving the page can lose them                   |
| no sidebar entry                                   | the page belongs to a volume, and opens from where volumes are listed          |
| volumes only                                       | a host folder is any path of the server; the Terminal tab reaches the rest     |

### What the build ran into

Found while building, by the tests or by trying the page. Worth knowing before you change this code:

- **The end of the input does not always come.** On Docker Desktop the end of a command's standard input is not
  always passed on, and a command that waits for it never ends. Hence the count of bytes, and `quit`.
- **A slow Docker held the whole page.** The first click on a volume starts its helper, and the page's other queries
  were in the same batch. Hence the batch of its own, a deadline on every call, and the helper kept for 5 minutes.
- **A backup download would have removed a helper mid-write.** It clears helpers older than 10 minutes that it does
  not know. Hence the life of 8 minutes, `HELPER_FRESH_MS`, and the unit test that holds the times together.
- **A name can hold anything but a slash**: a line feed, a bar, a quote. Hence records that end in `//`.
- **A path can hold `%` and `_`**, which `LIKE` reads as wildcards: a rename of `a_b` would have moved the history of
  `axb` too. Hence `substr`.
- **An empty file made a version nobody needs.** A file just made had "Written outside Space station" as its first
  version. An empty file is not kept as `found`.
- **The shared package is type-checked without a host's types.** `TextEncoder` and `TextDecoder` are declared in
  `packages/shared/src/files.ts`.
- **Discard joined the last typed undo step.** One undo then took the Discard and the last typed character
  together. The e2e test caught it, and `isolateHistory` fixed it.
- **A click in a tooltip reached the table row.** React hands a portal's clicks to the row it was rendered from.
  `isRowClick` checks that the click's target is inside the row.
- **A long syntax warning wrapped the status line** and pushed the syntax's name to a second line. It is cut short
  now, with the whole of it as its title.
- **Typing several lines into CodeMirror in a test** piles up its own indentation. The e2e tests type one line, or
  write through the API (`writeElsewhere`). Its find field acts on key events: Playwright's `fill()` sends none, so
  no match is marked, while `pressSequentially` works.

## Tests

| File                                           | Covers                                                                         |
| ---------------------------------------------- | ------------------------------------------------------------------------------ |
| `packages/shared/test/files.test.ts`           | names and paths, sorting, text and byte order mark, line endings               |
| `packages/shared/test/text-diff.test.ts`       | the diff: hunks, line numbers, the last line break, too many changes           |
| `apps/server/test/unit/volume-files.test.ts`   | the listing's parser, the write command's arguments, the helper's times        |
| `apps/server/test/unit/file-history.test.ts`   | versions, the sealed content, both limits, rename, delete                      |
| `apps/server/test/unit/file-saves.test.ts`     | a save and what it refuses, the lock, new, rename, delete, the services        |
| `apps/server/test/unit/files-api.test.ts`      | every procedure, the answers' codes, the audit entries, signed-in only         |
| `apps/server/test/unit/file-syntax.test.ts`    | the YAML and JSON check                                                        |
| `apps/server/test/unit/web-files.test.ts`      | `lib/files.ts`, and `filesBlocked` of the Volumes page                         |
| `apps/server/test/docker/volume-files.test.ts` | every operation through a real helper: owners, links, a full disk, the helper  |
| `apps/server/test/docker/file-saves.test.ts`   | a save where a container reads it; nothing restarts; the history, a conflict   |
| `e2e/files.spec.ts`, project `files`           | the ways in, Save and Discard, several files, both notices, the tree's dialogs |

```bash
npx vitest run --project unit file text-diff
```

```bash
npx vitest run --project docker apps/server/test/docker/volume-files.test.ts apps/server/test/docker/file-saves.test.ts
```

```bash
npm run build && npx playwright test --project files
```

The `files` project depends on `auth` only. It makes a project of its own with a busybox that writes `app.conf` into
its volume as it first starts. It uses the fixed port 3917: one e2e run at a time.

Two more places test what the feature changed elsewhere: `web-mount-pickers.test.ts` (the caption under a volume
mount) and `e2e/volumes.spec.ts` (the Volumes page's row).

To try the page by hand, use a throwaway instance and never the dev instance: `npm run build`, then
`node e2e/server.ts` (port 3917, its own data folder and Docker prefix, the account of `e2e/fixtures.ts`). Stop it
before an e2e run. It serves the web app as built when it started, so build first and start it again after a change.

## Changing it

- **A new syntax colour:** add it to `FileLanguage`, `LANGUAGE_NAME` and `BY_ENDING` in `lib/files.ts` and to
  `LANGUAGE` in `file-editor.tsx`. `@codemirror/legacy-modes` has most formats. Another package needs the owner's
  word.
- **Another syntax checked:** a case in `syntaxKindOf` and a function beside `yamlProblem` in `core/file-syntax.ts`,
  and its name in `syntaxProblemText`. `.jsonc` and `.jsonl` are left unchecked on purpose, and a test says so:
  `JSON.parse` does not read them.
- **A new file operation:** a script in `volume-files.ts` that starts with `folder "$1"`, a method of
  `VolumeFileStore` and of the unit tests' store (`file-fakes.ts`), a method of `FileSaves` when it changes
  anything, a procedure, and a Docker test that runs it for real.
- **A larger file:** `FILE_EDIT_MAX` sets the helper's memory and the API's limit with it. A save travels as one
  JSON request, in which a quote or a line feed takes two bytes, and a request is 2 MiB at most (`BODY_LIMIT` in
  `http/server.ts`).
- **The helper's times:** see [the helper container](#the-helper-container).
- **A restart after a save:** it was built once and removed at the owner's request. Ask first. It needs
  `Engine.restart` for each service and a wait for its health, and a rule for a service that was already down.
- **A text of the page:** the e2e spec and `web-files.test.ts` match on several ("Saved", "Unsaved", the notices,
  the leave question). Search them before rewording.
- **Another place that links here:** use the route `/volumes/$volume/files`, with `?file=<path>` to open a file.
  There is something to open when the volume's folder is there: `filesBlocked` says so for a row of `volumes.list`.

## Limits

- **Volumes only.** Host folder mounts and a container's own file system are not on the page. The Terminal tab
  reaches those.
- **Text only, UTF-8, up to 512 KB.** A file in another encoding counts as binary. There is no upload and no
  download of one file; the volume's backup is its whole folder.
- **A folder lists its first 2000 entries**, and names that are no UTF-8 or hold a control character are counted,
  not listed.
- **No restart and no put-back** after a save, by the owner's choice.
- **A write is not atomic.** The file is written in place, so a reader in that instant can see part of it, and a
  helper that dies in the middle leaves part of it. The old content is in the history.
- **The history sees only the page's own changes.** A file renamed or deleted outside Space station keeps its
  versions under the old path until its volume is deleted or the limits push them out.
- **The history lives in the database**: up to 64 MiB of content, and about a third more as it is stored.
- **The page renames in place.** `files.rename` can move a file to another folder; the dialog takes a name only.
- **No search** by name or content across the volume, no way to change an owner or permissions, and no selection of
  several files.
- **The syntax check knows YAML and JSON.** An nginx config that does not parse is not noticed.
- **Four volumes have a helper at once.** A fifth takes the place of the idle one unused for longest.
- **Tested in Chrome only**, as of `7a929a4`. The whole e2e suite last ran before the rework that followed the
  owner's changes; the projects of the pages it touched ran after it.
