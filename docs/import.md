# Import

Paste a Compose file or `docker run` commands, with a `.env` if there is one, and Space station stages the services
into a new project or an existing one. It shows first how each service maps and what it leaves out. Space station never
runs Compose and an import never deploys: the services land as staged changes, reviewed and deployed like any other.

This page is the reference for the feature: what it does, how the code is laid out, why it works this way, and what to
watch for when you change it. For the rest of the system, read [architecture.md](architecture.md).

**Status:** shipped in `da2a2b1` (2026-12-18). Later changes are listed under [History](#history).

## In short

- **Where it opens.** Import on the Projects page (header and empty state), Import on a project's page (header and
  empty state), "Import Compose file or docker run" in the canvas's right-click menu, and the command palette (⌘K), into
  the current project or as a new one.
- **What the user does.** Paste or drop the text. A file named `.env` (or `*.env`) goes in the `.env` field instead.
  For a new project, check the name and slug the file suggests. Untick the services to leave out, then click **Stage 3
  services**.
- **What they see first.** A preview per service, as they type: its image, slug, port mappings, volumes, host folders,
  variables, limits, command and health check, and a line for each warning or part left out. Notes that lose nothing
  sit behind the service's info button.
- **What happens next.** A toast such as "Staged 2 services, 1 secret generated". A new project opens with its services
  as staged cards; an existing one shows them on its canvas. **Review & deploy** does the rest. Nothing is pulled before
  that.

Every part of the file that has no setting in Space station gets a note. An import never drops something silently.

## How it works

```
text + .env ──▶ translate() ──────────────▶ ImportDraft ──▶ fullPlan() ─────────────────────▶ ImportPlan
                compose.ts or docker-run.ts   per service:    slugs, volume names, references,
                pure, knows nothing of the    a spec, mounts, Depends on, shared variables,
                server                        depends_on,     placeholder secrets, the spec
                                              notes           checks, host ports

imports.preview ──▶ previewImport(): the plan with every secret value blanked ──▶ the dialog
imports.stage ────▶ applyImport(): plans again, refuses what can't be staged,
                    one transaction ──▶ a project (when new), shared variables, staged services
```

Reading is split from planning on purpose. The two importers turn text into an `ImportDraft` and never touch the
database or Docker, so most of the tests need no server. `plan.ts` is the only part that looks at what the server
already has.

### Which format

`translate()` reads the text as `docker run` when any line starts a `docker run`, `docker create` or `podman run`
(after an optional `$ ` prompt and `sudo`). Otherwise it reads YAML. A text that is neither gets "Paste a Compose file
or a docker run command".

### Reading a Compose file (`import/compose.ts`)

- **YAML** is read with the `yaml` package: duplicate keys are refused, merge keys (`<<: *defaults`) and anchors are
  followed (at most 1000 aliases), and an error carries its line, which the dialog shows. A whole number too big for
  JavaScript (an 18-digit id) stays the text it was written as.
- **Services** are under `services:`, or at the top in a file of Compose's first format (each with an `image` or
  `build`), with an info note.
- **Each service is filled in from the `.env` before any setting is read**, as Compose does (`filledIn`). So a port, a
  limit or a switch may be a `${VAR}`. The one exception is `environment`, read as written so that its `${VAR}`s become
  references (next section).
- **Switches** accept what YAML and a filled-in text can give: `true`, `yes`, `on`, `1` and their opposites.
- **What is read** is the list `handled` at the end of `translateService`. What Space station has no setting for is in
  `LEFT_OUT`, each with its own words ("Logging options are left out: Space station keeps Docker’s logs"). Any other
  key gets "`<key>` is left out". `version`, `annotations`, `attach`, `pull_policy` and `x-*` keys are left out without
  a note.

| Compose                                                                                              | Becomes                                                                                    |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `image`                                                                                              | An image source. With `build` too, the image runs and `build` is left out                  |
| `build` with a GitHub URL (`https://github.com/o/r.git#ref:folder`)                                  | A GitHub source. No ref, or a commit, builds branch `main`, with a warning                 |
| `build` with a local folder                                                                          | Nothing to run: the service is listed but can't be ticked                                  |
| `environment`, `env_file`                                                                            | Variables, `env_file` first and `environment` over it. Secret when the name looks like one |
| `command`, `entrypoint`, `user`, `working_dir`                                                       | The Deploy settings                                                                        |
| `restart`, `stop_signal`, `stop_grace_period`, `init`, `healthcheck`                                 | The same settings. A health check becomes a command check, or none when turned off         |
| `mem_limit`, `cpus`, `pids_limit`, `memswap_limit`, `shm_size`, `ulimits`, `deploy.resources.limits` | Resources                                                                                  |
| `ports` (short and long syntax)                                                                      | Port mappings. A port published on IPv4 and IPv6 is mapped once                            |
| `expose`                                                                                             | Nothing: other services reach every port (info)                                            |
| `volumes`, `tmpfs`                                                                                   | Mounts, see [Volumes and folders](#volumes-and-folders)                                    |
| `privileged`, `cap_add`, `cap_drop`, `devices`, `group_add`, `extra_hosts`, `sysctls`, `labels`      | Advanced. Privileged gets a warning; `space-station.*` labels are left out                 |
| `gpus`, `deploy.resources.reservations.devices`, `runtime: nvidia`, CDI names under `devices`        | GPUs, see [gpus.md](gpus.md#import-and-export)                                             |
| `network_mode: host`                                                                                 | Host network mode. Another mode is left out                                                |
| `networks`, aliases, fixed addresses, `container_name`, `hostname`                                   | Left out: the project's services share its network and reach each other by service name    |
| `depends_on`, `links`                                                                                | Depends on, see [Planning](#planning). `condition:` is dropped                             |
| `profiles`                                                                                           | Imported all the same (info)                                                               |
| `deploy.replicas` above 1, `scale`                                                                   | Left out: one container per service                                                        |
| Top-level `secrets`, `configs`, `include`; `extends`                                                 | Left out, or not followed, with a note                                                     |

### Reading `docker run` commands (`import/docker-run.ts`)

One service per command, which is what a README's quick start pastes.

- **Lines** ending in a backslash are joined, comment lines dropped, and a line is split into commands at an unquoted
  `;`, `&&`, `||`, `|` or a `&` that stands alone (`splitLine`). This happens before the quotes are taken off, as only
  the quotes tell a `;` that ends a command from one inside an argument. Redirections (`> /dev/null`, `2>&1`) are
  dropped. A `<` stays, because READMEs write `<your-token>`.
- **Other Docker commands** (`docker pull`, `docker volume create`) are skipped with a note.
- **Flags** follow Docker's rules: short ones written together (`-dit`), values after `=` or as the next word. `VALUE`
  lists the flags that take a value. Any other flag is read as a switch, so an unknown flag never swallows the image.
  `QUIET` lists the switches that only matter in a terminal (`-d`, `-i`, `-t`, `--rm`).
- **Nothing is expanded.** A shell would have done it, so `$HOME` and `-e` values stay as written. A mount source that
  starts with a shell variable is a folder whose place nobody knows (next section).
- **The name** is `--name`, else the image's name. Two commands of the same image get two slugs.

### Interpolation and shared variables

`Interpolator` (`import/common.ts`) does Compose's interpolation over the pasted `.env`: `$NAME`, `${NAME}`,
`${NAME:-default}`, `${NAME-default}`, `${NAME:?error}`, `${NAME:+other}`, and `$$` for a `$`. `docker run` commands get
none.

- **In a variable's value**, a `${NAME}`, whole or part of the value, becomes a reference to the project's shared
  variable `NAME`: `${{shared.NAME}}`. The shared variable gets the value from the `.env`, else the default, else stays
  empty with a warning. What was one value in the `.env` stays one value, set in one place.
- **Anywhere else** (image, ports, paths, commands) the value is written in, as Compose would.
- **Defaults that disagree.** Compose fills in each place on its own. A place whose default differs from the shared
  variable's value keeps its own default written in (`conflicting`, an info note). A place with no default, which
  Compose would leave empty, uses the shared variable and its default (`borrowed`, an info note).
- **The `.env` itself** is read as Compose reads one (`composeEnv` in `plan.ts`): a `${NAME}` in a value is filled in
  from the lines above, but not in single quotes or after `\$`. A value that uses a name with nothing above it gets a
  warning to quote it. For `docker run`, `--env-file` takes the values as written.
- **A secret** is a shared variable or a variable whose name looks like one (`looksSecret` in
  `packages/shared/src/secret-names.ts`, the same rule as the Secret switch elsewhere).
- **Into an existing project**, a shared variable it already has keeps its value.

### Volumes and folders

Service volumes are the server's, each a folder in Space station's data folder ([architecture.md](architecture.md)).
The draft keeps each mount as the file wrote it (`DraftMount`, with an `origin` that says which mounts are the same
volume). `plan.ts` names the volumes.

| Written                                                           | Becomes                                                                                |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `db-data:/var/lib/postgresql/data` (a named volume)               | Volume `<project>-db-data`, new                                                        |
| An `external` volume                                              | The server's volume of exactly that name. A warning when the server does not have it   |
| `/srv/media:/media` (an absolute path)                            | A host folder mount                                                                    |
| `./config:/config`, `../x`, `~/x`, `$PWD/x`, `$HOME/x`, `$DATA/x` | A new volume named from the path's last two parts, with a warning to copy the files in |
| `./nginx.conf:/etc/nginx/nginx.conf` (one file)                   | Left out: a volume is a folder, and Docker refuses a folder over a file of the image   |
| `/var/lib/data` alone (an anonymous volume)                       | A named volume `<service>-<last part>`, with an info note                              |
| `/var/run/docker.sock`                                            | A host folder mount, with a warning that it controls every container                   |
| `tmpfs`, `--tmpfs`, `type: tmpfs`                                 | A tmpfs mount                                                                          |

A volume name is never one a service already uses or one that has a folder (`uniqueVolumeName`). An import never shares
a database's data with another service by accident: only an `external` volume is shared, because the file says so.
A file is told apart from a folder by its name (`FILE_NAME` in `common.ts`): `/etc/nginx/conf.d` is a folder.

### Planning

`fullPlan` in `import/plan.ts` places the draft on this server, in this order:

1. **The project.** For a new one, the name typed, else the file's `name:`, else the only service's name. The slug is
   checked like any new project's (`newProjectSlugProblem` in `core/slugs.ts`).
2. **Slugs** from the services' names, numbered when taken, and checked like any new service's (`newServiceSlugProblem`,
   which `services.create` uses too).
3. **Volume names**, as above.
4. **Values shared with a dependency.** A variable whose value equals a variable of a service it depends on, where
   either name looks like a secret, becomes a reference to it: `DB_PASSWORD: ${{db.POSTGRES_PASSWORD}}`. The two stay
   one value, and the canvas draws the arrow. Values shorter than 4 characters are left alone.
5. **Depends on**, from `depends_on` and `links`, for the services imported with it. One that is unticked or not
   importable is left out, with a note.
6. **Shared variables**, from the `${NAME}`s in variables.
7. **Placeholder secrets.** A secret whose value is a placeholder (`isPlaceholder`: `changeme`, `example`, `password`,
   `<your token>`, `your_…`, …) is marked for a random value, the same one wherever the file repeats it. Only when every
   place the placeholder appears is a whole secret's value: one also inside a URL, a plain variable or a command
   (`redis-server --requirepass changeme`) is left as it is, with a warning to change it everywhere.
8. **Checks.** Each service's spec must pass `serviceSpecSchema` and have at most `MAX_PORTS` port mappings, or it
   carries errors and can't be staged. A host port another service, Space station or the proxy maps gets a warning (the
   proxy's ports also while there is no domain). The review refuses those later.

Limits: 512 KiB of text, 64 KiB of `.env`, 50 services. More gets an error asking to import in parts.

### Staging (`applyImport`)

`imports.stage` plans again from the same input rather than trusting what the browser saw. It refuses an unreadable
file, a project problem, no service chosen, or a chosen service with errors. Then, in one transaction:

- creates the project when it is new;
- adds the shared variables the project lacks to its draft (one it has stays as it is);
- inserts each chosen service with its spec as its draft, after the project's other services, with the icon the dialog
  guessed from its image. With no deployment yet, the review lists each one as new.

Placeholder values are replaced here, so the random values never reach the browser before they are stored. It audits
`project.create` (when new) and `project.import` (the format, the slugs, how many placeholders it replaced), and calls
`app.bus.change` for the projects list and the project.

### The dialog (`features/import-dialog.tsx`)

- **Live preview.** The input is sent to `imports.preview` a quarter of a second after the last change (`useDebounced`).
  An answer to an older request is dropped. The last preview stays on screen while the next one loads.
- **Stage** is a `BlockedButton` that says why it can't run (`stageBlocked` in `lib/import.ts`). It waits for the
  preview of exactly what is on screen, so a click can't stage what the preview no longer says.
- **Notes.** Errors, warnings and parts left out show under the service. Info notes go behind its info button. File-wide
  notes (networks, `${VAR}`s without a value) show below the services.
- **Shared variables** are listed below the services: a value, `••••••••` for a secret, "generated", "no value", or "the
  project’s own, kept".
- **Facts** are small chips: port mappings, each volume (new, or one the server has), host folders, variable count,
  limits, command, health check, values linked to a dependency.
- **A ticked box** follows the server's rule in the browser too (`included`), so a quick second click is not undone by a
  preview that was still on its way.
- **The project fields.** An empty field means "what the file suggests". One the user emptied is caught in the browser
  (`emptiedProjectProblem`), since the server can't tell it from one never typed.
- **Generate N placeholder secrets** is on by default. Off, each placeholder is listed under its service.
- **After staging**, the project's query is invalidated, and a new project opens.

`lib/import.ts` holds the dialog's pure helpers (texts, counts, the blocked reason). The unit tests import it, so it
imports nothing from the web app.

## Where the code is

| Part                                                     | Where                                                                                                           |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| The draft, notes, interpolation, value and mount parsers | `apps/server/src/import/common.ts`                                                                              |
| Compose files                                            | `apps/server/src/import/compose.ts` (`translateCompose`, `readYaml`)                                            |
| `docker run` commands                                    | `apps/server/src/import/docker-run.ts` (`translateDockerRun`)                                                   |
| Format, plan, preview, stage, placeholders               | `apps/server/src/import/plan.ts`                                                                                |
| The API                                                  | `apps/server/src/trpc/routers/imports.ts` (`imports.preview`, `stage`)                                          |
| Slug checks shared with new projects and services        | `apps/server/src/core/slugs.ts`                                                                                 |
| Names that look like a secret's                          | `packages/shared/src/secret-names.ts` (`looksSecret`)                                                           |
| `.env` parsing, unique volume names, numbered slugs      | `packages/shared/src` (`parseDotenv`, `uniqueVolumeName`, `numberedSlug`)                                       |
| The dialog                                               | `apps/web/src/features/import-dialog.tsx`                                                                       |
| Its words and rules                                      | `apps/web/src/lib/import.ts`                                                                                    |
| Where it opens                                           | `pages/projects.tsx`, `pages/project.tsx`, `features/project-canvas-menu.tsx`, `components/command-palette.tsx` |

## How it was built

The owner gave a free hand for one feature over the holidays: "think, plan and implement", no feature named. Import was
chosen because a README's Compose file or `docker run` line is how most people meet a self-hosted app, and until then
every setting had to be typed again in the New service dialog. Space station already had a Compose export; this was the
way in.

It was built server first: the two pure importers and their tests, then the plan, the API, the dialog, and an
end-to-end test. Two refactors came out of it: the slug checks of `projects.create` and `services.create` moved to
`core/slugs.ts` so the import checks slugs the same way, and `looksSecret` moved from the web app to the shared package
so the server marks the same names secret as the browser does.

After the first screenshots the owner asked whether a container could be imported into an existing project. Compose and
`docker run` could, from the canvas menu and the palette. A running container that Space station did not create could
not, and still can't ([What it does not do](#what-it-does-not-do)). The owner asked for an Import button on the project
page too. With it, the page header overflowed on phones and on tablets with the sidebar open, so the header became a CSS
container that gives way by its own width (the top bar in [architecture.md](architecture.md)). Both shipped with the
feature.

### Decisions

| Decision                                                            | Why                                                                                                                        |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Stage, never deploy                                                 | The review is where the user sees and changes what will run. A pasted file pulls images and opens ports only after it      |
| Translate into Space station's own settings, never run Compose      | Space station calls the Docker Engine API and owns what it creates. A service imported is like one made by hand            |
| A note for everything left out                                      | A silent drop looks like an import that worked. The user should know what to set up another way                            |
| Notes in three levels: info, warn, skip                             | Warnings and parts left out need to be seen; "done another way, nothing lost" would bury them                              |
| The preview is a mutation, like the stage                           | Its input is a whole file with its secrets, which must not go in a URL, where logs keep it                                 |
| The preview blanks every secret value                               | The browser has the text it sent. The values the import generates it never needs to see                                    |
| Stage plans again on the server                                     | What was previewed may be stale or changed; the server's checks are the ones that count                                    |
| `${VAR}` in variables becomes a shared variable                     | The `.env` was one value used in several places. A shared variable keeps it that way, editable once                        |
| Volumes get the project's slug in front and are never reused        | Two imports of the same file must not share one database's folder. An `external` volume is the one way to share on purpose |
| `./folder` becomes a volume, not a host folder                      | Nobody knows where the file was on the server. The warning tells the user to copy the files in                             |
| A placeholder secret gets a random value, but only where it is safe | `changeme` deployed as a password is a risk. One that also sits in a URL or a command would split into two values          |
| A value equal to a dependency's secret becomes a reference          | `POSTGRES_PASSWORD` and `DB_PASSWORD` written twice are one value. A reference keeps them equal and draws the arrow        |
| Unknown `docker run` flags are switches                             | A flag that wrongly took a value would swallow the image name                                                              |
| Nothing is expanded in `docker run`                                 | A shell would have expanded it with values nobody has here. Keeping `$HOME` as written is honest                           |

### What the checks caught

The code review of 2026-12-23 (`34d77ec`) went through the importers. These were real mistakes, worth knowing before a
change here:

- Names with dots or dashes in variables and labels were refused, and long numbers lost digits.
- Settings were read before they were filled in from the `.env`, so a `${PORT}` in a port, or a quoted switch, was lost.
- A file of anchors to anchors could blow up in size. Shared parts are now read once (`filledIn`'s `done` map).
- `docker run` split commands after taking the quotes off, so a `;` inside an argument ended the command.
- `-dit`, `--flag=value` and a switch turned off with `=false` were misread.
- A placeholder that a command also had was replaced in the variable only, which left the app with two passwords.
- A single file mounted in the long syntax, and a source from a shell variable, became empty volumes silently.
- The proxy's ports were not flagged while there was no domain, and a service with more port mappings than allowed
  could be staged.
- An emptied project name was replaced by the file's suggestion on the server while the field showed empty.

Earlier lessons from the first build: tRPC reserves the procedure name `apply`, hence `imports.stage`. The e2e server
keeps the built `index.html` it started with, so restart it after `npm run build`.

## History

- **2026-12-18, `da2a2b1`**: the feature, the Import buttons and menu entries, and the header that fits phones.
- **2026-12-20, `b0dd9cb`**: `depends_on` and `links` fill Depends on. Before, they only told which secrets to link.
- **2026-12-22, `7bfedef`**: GPUs from `gpus:`, device reservations, `--gpus`, CDI names and `runtime: nvidia`.
- **2026-12-23, `34d77ec`**: the code review's fixes above, each with its test.

## What it does not do

- **Adopt a running container.** Space station only touches containers with its own labels, so it can't take over one
  started by hand or by Compose. A way to build it: read `docker inspect`, turn it into a draft like the importers do,
  and let the first deploy replace the old container, which the user then removes.
- **Build from a local folder.** Push it to GitHub and add a GitHub service.
- **Keep networks.** One project network for all; aliases and fixed addresses are lost, with a note. External networks
  get a warning to join a shared network by hand.
- **Merge several files.** `include`, `extends` and override files are not followed. `docker compose config` prints one
  merged file whose long syntax the importer reads, though nobody has tried that end to end.
- **Copy files.** A `./folder` volume starts empty, and a single mounted file is left out.
- **Keep Compose's `condition:`.** Every dependency becomes "wait until healthy" ([depends-on.md](depends-on.md)).
- **Check the image.** Nothing is pulled until the deploy, so a wrong tag shows there.
- **Run more than one container per service**: `replicas` and `scale` are left out.

## Changing it

- **A new Compose key**: read it in `translateService` under its part (source, variables, deploy, resources, ports,
  mounts, advanced, networking, order) and add it to `handled`. A key with no setting gets its words in `LEFT_OUT`.
- **A new `docker run` flag**: one that takes a value must be in `VALUE`, or the next word is taken for the image.
  Short forms go in `SHORT`.
- **A new spec setting**: if Compose or `docker run` has it, read it in both importers and write it in the export
  (`engine/compose.ts`), so a file exported and imported again comes back the same.
- **Keep the importers pure.** `common.ts`, `compose.ts` and `docker-run.ts` take text and give a draft. Anything that
  reads the server belongs in `plan.ts`.
- **Secrets**: a new field that can hold one must be blanked in `previewImport` too.
- **Every service passes `serviceSpecSchema`** before it is staged. Don't stage around it: the review and the deploy
  trust stored specs.
- **Notes are UI text**: follow the rules in [development.md](development.md) (UI text). The tests compare their full
  text.
- **Slugs and volume names** come from `core/slugs.ts`, `numberedSlug` and `uniqueVolumeName`. Don't add another rule.

## Tests

| File                                   | Covers                                                                                                                       |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/test/unit/import.test.ts` | Values, mounts and interpolation; Compose files; `docker run`; preview and stage against a real database; the dialog's words |
| `apps/server/test/unit/gpus.test.ts`   | GPUs in both importers                                                                                                       |
| `e2e/import.spec.ts`                   | A Compose file staged as a new project from the Projects page; the project page's Import; `docker run` from the canvas menu  |
| `e2e/context-menus.spec.ts`            | The canvas menu's Import item                                                                                                |

```bash
npx vitest run --project unit import gpus
npm run build && npx playwright test --project import
```

The e2e project stages only, never deploys, and deletes its projects at the end.
