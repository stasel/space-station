# Space station

Space station is a control panel for the Docker services on one server, for your LAN. You create services from a public
Docker image or a GitHub repository with a Dockerfile, edit their variables, ports, volumes and limits, review the
staged changes, and deploy. Deploys are health-checked and roll back on their own when the new version fails.

- **Services** from a Docker image or a GitHub repository (a branch, or a pinned commit; private repositories through
  a token). Typing `owner/` suggests that owner's repositories, and typing an image name suggests Docker Hub images
  with their pull counts. Builds run with `docker buildx`, and their logs stream live. Choosing an image pulls it,
  with its progress and a Cancel button, to list its ports and fill in its volumes.
  Space station pulls without signing in to the registry, so pulls from Docker Hub fall under its limit for anonymous
  pulls, which is low. When the registry can't be reached, the copy the server already has is used, with a warning,
  and deploys do the same. An update uses that copy only when it is already the newer image; otherwise it fails, and
  the running version stays.
- **Duplicate a service** from its card's menu or its General tab: the copy is staged with every setting, secret
  variables included, even when the original was never deployed. It gets new empty volumes of its own. The copy can
  go to another project.
- **Staged changes**: every edit is a draft until you deploy it, shown as a diff with secrets masked. Each change is
  tagged as live (no restart), start-first or recreate.
- **Deploys** come with a health gate and automatic rollback. Proxied services switch over with zero downtime. You can
  roll back to any of the last deployments, or deploy any commit.
- **Start-first deploys** run the new container next to the old one. The proxy and the private DNS names
  (`api`, `api.myproject.internal`) switch to it only once it is healthy, so until then every request from the proxy
  or from other services' active containers reaches the old container, and a version that isn't ready or fails its
  health check gets none of them. Only a container that is itself still starting, of another service deploying at
  the same time, can reach it. Both answer the private names for another 3 seconds, then the old one stops; a new
  connection made to it then can be refused, reset or time out ([details](docs/server-setup.md#private-dns-names)).
  A deploy that needs a new container starts it first only when the old container is running and the service uses
  bridge networking (not host), publishes no host ports, has no volumes or bind mounts, and neither it nor the
  container it replaces has devices or GPUs or is privileged; otherwise it recreates: the old container stops before
  the new one starts, a brief downtime.
- **Depends on**: a service lists the services of its project it needs (a database, a cache), as Compose's
  `depends_on`, on its General tab. Starting it starts them first, each once the one before passes its health check;
  stopping one of them stops the services that need it first, after a dialog that names them. Staged changes deploy in
  that order too. Restart acts on the one service. The canvas draws each dependency as a solid arrow
  ([details](docs/depends-on.md)).
- **Image updates**: Space station checks every 6 hours (Settings → Updates) whether a service's tag names a newer
  image than the one it runs, e.g. `postgres:17` once 17.7 is out, and whether its branch has a newer commit. A small
  arrow in the accent colour on the service card and its sheet shows it, and **Update** under its Source (or in its
  card's menu) deploys it, health-checked and rolled back like any deploy. A newer version beyond the tag, such as
  `18` for `17`, shows as a violet arrow: you move to it by changing the tag. Services can update
  automatically, each with its own switch, once a day at an hour you choose; each new version is tried once, or up to
  three times, a day apart, while its image cannot be pulled. The checks never pull, and private images are not
  checked ([details](docs/server-setup.md#image-updates)).
- **Drift detection**: every minute Space station compares each running container with its deployment (running or
  stopped, image, variables, limits, ports, mounts, networks and DNS names) and shows what changed behind its back,
  e.g. a `docker update` or `docker network disconnect` by hand, with a redeploy to fix it. It never changes anything
  on its own ([details](docs/server-setup.md#drift-detection)).
- **Why a service is down**: when a service that should run crashed, keeps crashing, ran out of memory or fails its
  health check, or Docker refused to start it, its General tab says why: what happened, with the exit code and what it
  means, how often Docker restarted it, and the last lines it printed before it went down, or Docker's own error, or
  what the last health check printed. Secrets are masked in them.
- **Notifications**: Space station tells you when a deploy fails, a service goes down or is back online, an update is
  available or was installed automatically, the database copy fails, a certificate fails, or a disk is nearly full. The
  bell at the top right counts what you haven't seen, in red when there is a problem among it, and opens the list, which
  you can clean up.
  Channels send the same to your phone (ntfy or Gotify) or to a webhook, each with its own choice of events (Settings →
  Notifications). A problem is told once, not with every check, and links to the service
  ([details](docs/server-setup.md#notifications)).
- **Restarts mid-deploy**: when Space station stops during a deploy, the next start fails that deployment and puts the
  previous container back. Space station is reachable at once while this runs in the background; the service shows as
  Recovering, and its deploys and actions wait until it is done.
- **Variables**: per service, shared per project and server-wide (Settings → Variables, for values such as `TZ`,
  `PUID` and `PGID`), with references (`${{shared.KEY}}`, `${{db.PASSWORD}}`, `${{global.TZ}}`). They
  are encrypted at rest, and a secret comes back to the browser only when you reveal, copy or edit it, which is
  audited; it is masked in the build and deploy logs, but not in what an app itself prints to its log. The editor
  suggests the names your other services use, completes a reference as you type `${{` (names only, never a value), and
  shows what a reference resolves to when you hover it (a secret stays hidden). The image name and mounts take
  references too (`nginx:${{global.NGINX_VERSION}}`,
  `${{global.STORAGE_ROOT}}/media`): a change of the variable redeploys the services that use it, and a deployment
  keeps what it resolved to, so a rollback runs the same image and folders.
- **Ports**: other containers on a service's networks reach all its ports. Port mappings forward a host port to a
  container port (TCP/UDP, e.g. Postgres for LAN clients); HTTP addresses are hostnames on your domains (HTTPS) that
  the proxy forwards to a TCP port. An address can have the proxy read uploads in full before passing them on, and
  turn HTTP/3 off, which a speed test needs to measure uploads right. The ports the image exposes, and those a scan of
  the running container finds, are listed next to them for reference.
- **Domains**: Space station runs its own Caddy, with one wildcard certificate per domain through DNS-01 (DigitalOcean
  or Cloudflare). This works on a LAN-only server, and service names stay out of certificate logs. Space station
  itself can have a name there too, such as `station.example.com`, over HTTPS only
  ([details](docs/server-setup.md#reaching-space-station-by-name)). LAN hosts give a device outside Docker a name
  with the same certificate, such as `dns2.example.com` → `10.0.1.11:80`, also when the device serves only HTTPS with
  a self-signed certificate. Every upstream gets the `Host` the browser asked for, and the client's address in
  `X-Forwarded-For` and `X-Real-IP`.
- **Networking and storage**: a private network and DNS names per project (`db.myproject.internal`) that lead only
  to each service's active container while it runs, shared networks, volumes and bind mounts. A project or shared
  network can have its own address block, checked against your LAN IP and every Docker network (or suggested free),
  and a shared one can be internal. The Networks page lists every network, shared and per project, with its addresses
  and its members' addresses, and a service's Networking tab shows its own. A block changed once the network exists is
  applied by recreating the network, which puts its containers back in place with new addresses, nothing restarted
  ([details](docs/server-setup.md#network-addresses)).
- **Volumes as folders**: each volume is a folder of the server, `volumes/<name>` in Space station's data folder, that
  services of any project can mount, so you can read, copy and back it up like any folder. A service picks one of
  the server's volumes (with who uses it and its size) or names a new one, and a host folder field suggests the
  server's own folders as you type, also when Space station runs in a container. The Volumes page shows each one's
  folder, size, state and the services that use it
  ([details](docs/server-setup.md#the-data-folder-and-volumes)).
- **Limits**: CPU, memory (sliders up to what the server has), swap, processes and `/dev/shm`, plus any of Docker's
  ulimits with a soft and a hard limit (`nofile`, `nproc`, `memlock`, `core`, `stack`…; -1 is unlimited), e.g. more
  open files for a database: Docker 29 starts containers with 1024
  ([details](docs/server-setup.md#limits-and-ulimits)).
- **Resources**: one table of every service on the server, with its CPU and memory now, the limits it runs with and
  its highest minute of the last 7 days (the highest one-minute average, deploys left out), sortable by any column.
  A totals row sets their use against the server's CPUs and memory, and the sum of the memory limits against its
  memory. After a day of samples, a mark says when a memory limit is near what the service uses, far above it, or
  missing, with a limit that would leave room, and links to the service's limits. Each service's Metrics tab charts
  its CPU, memory and network over the last 10 minutes to 7 days; the last 10 minutes are live, with a point every
  2 seconds.
- **Server metrics**: the System page shows how loaded the server itself is, with its CPU, memory and temperature now
  and over the last hour to 7 days, and how much is free on the disks your volumes and Docker's images are on. When one
  is nearly full, an alert there says what helps, and you get a notification
  ([details](docs/server-setup.md#when-a-disk-is-nearly-full)).
- **GPUs**: Space station finds the server's NVIDIA, Intel and AMD graphics cards, and a drop-down on a service's
  Advanced tab gives the container one. An Intel or AMD card needs no setup: choosing it fills in the device and the
  group. An NVIDIA card needs NVIDIA's driver and the NVIDIA Container Toolkit on the server, and the page says which
  is missing and how to set it up ([details](docs/server-setup.md#gpus)); then a service gets all of them, a number,
  or the ones you choose, as with `docker run --gpus`.
- **Supplementary groups**: a container can join extra groups, by name or number, e.g. `dialout` for a USB serial
  dongle or the render group's number for `/dev/dri`, when its image runs as a user that is not root.
- **Volume backups**: download any volume's folder as a `.tar.gz` from the Volumes page. Each download is
  recorded in the audit log, and [docs/server-setup.md](docs/server-setup.md#backups) shows how to restore one.
- **Files**: open a volume's files in the browser, from the Volumes page or a service's Volumes tab: the folder tree
  beside a text editor with line numbers, syntax colours (YAML, JSON, TOML, INI, nginx, shell, XML) and find and
  replace. Edit several files and save each as you go: the tree marks the ones with unsaved edits, and Discard takes
  a file's edits out again. A save only writes the file; you restart the services that read it yourself. A YAML or
  JSON file that no longer reads as one gets a warning, each file keeps its last 20 versions to go back to, and the
  page says when a file changed on the server while you were editing it ([details](docs/server-setup.md#files)).
- **Terminal**: a shell in a service's running container, on its Terminal tab (bash when the image has it, else sh), as
  the container's user or, when you ask, as root. It stays open while you look at other tabs, and ends when you close
  the service or sign out. Each terminal that opens is recorded in the audit log.
- **Accent colour**: pick one of sixteen colours at the top of Settings (blue by default); every browser, the sign-in
  page and the tab's icon (favicon) follow it. The page itself stays near-black whatever the colour.
- **Service icons**: each service has an icon and a colour, guessed from its image or repository, or picked from line
  icons and single-colour logos of self-hosted apps, with search.
- **Cleanup**: once a day Space station removes what it pulled, built or created that nothing uses any more: pulled
  images unused for 7 days, built images, leftover helper containers, and networks whose project or shared network
  is gone. Never volumes, and never the version a service would roll back to. "Clean up now" on the System page
  shows what it would remove, with sizes, and removes it without the wait once you confirm
  ([details](docs/server-setup.md#cleanup)).
- **Project settings**: each project's own page (the gear on the project page) renames it, edits its shared
  variables, exports it, and deletes it with its services at once, typed to confirm. Its volumes are kept unless you
  tick "Also delete its volumes", and even then one a service of another project mounts stays; the dialog lists which.
- **Command palette**: press ⌘K (Ctrl+K on Windows and Linux) to jump to a project, service or page, or to add a
  service, import a Compose file, open the project's settings, review the staged changes or sign out.
- **Context menus**: right-click a service card (or press Shift+F10 on it) to open its logs, terminal or
  deployments, stop, start, restart, redeploy or update it, open its address, copy its private hostname, or duplicate,
  discard or delete it; right-click the project's empty space to add a service from an image or a GitHub repository,
  import a Compose file, or open the project's settings.
- **A way in**: paste a Compose file or `docker run` commands, or open the file, with its `.env` if it has one
  (Import on the Projects page or a project's page, the project's right-click menu, or ⌘K). The Import dialog shows what each service becomes and
  what is left out before it stages anything, as a new project or into one you have. Placeholder passwords such as
  `changeme` become random secrets, a password a service shares with a service it depends on becomes a reference to
  it, volumes get the project's name in front, and a host port already in use is flagged. Nothing deploys until you
  review it ([details](docs/import.md)).
- **A way out**: export any project as a `docker-compose.yml` that runs the same containers without Space station
  (Project settings → Export).

Space station talks to the Docker Engine API directly. It doesn't use docker compose, and it only touches Docker
objects it labelled itself, with one exception: images it pulled itself, which a daily clean-up removes once nothing
has used them for 7 days, and the System page's "Clean up now" as soon as nothing uses them (never the version a
service would roll back to). Docker's build cache, which every build on the host shares, is left to Docker's own
garbage collection. The System page's "Clean up now" can also empty it, and remove untagged images from other Docker
work, but only when you tick those options and confirm ([docs/server-setup.md](docs/server-setup.md#build-cache)).

## Install on a server

See [docs/server-setup.md](docs/server-setup.md). In short, on a Linux server with Docker Engine 29 or newer:

```bash
git clone <this repository> /opt/space-station && cd /opt/space-station
cp deploy/.env.example deploy/.env     # set SPACE_STATION_BIND_IP
install -d -m 700 /srv/space-station   # the data folder, SPACE_STATION_HOST_DATA_DIR
docker compose -f deploy/docker-compose.yml up -d --build
docker logs space-station                      # the one-time setup token
```

## Development

You need Node 26 and Docker (Docker Desktop on a Mac works).

```bash
npm install
npm run dev
```

The API runs on `127.0.0.1:3000` and the web app on <http://localhost:5173>. The first start prints a one-time setup
token for the admin account. The dev instance keeps its data in `apps/server/data`, its volumes' folders included, so
Docker must see that folder: on Docker Desktop, keep the checkout in a shared folder (your home folder is shared by
default; Settings → Resources → File sharing). To run the proxy on Docker Desktop without taking ports 80/443, set
`SPACE_STATION_CADDY_HTTP_PORT` and `SPACE_STATION_CADDY_HTTPS_PORT` in `apps/server/.env`.

| Command               | What it does                                                                                                                                              |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run dev`         | API (Node runs the TypeScript directly, restarting on changes) and Vite.                                                                                  |
| `npm run check`       | Biome (lint and format check) and TypeScript in every workspace.                                                                                          |
| `npm test`            | Unit tests.                                                                                                                                               |
| `npm run test:docker` | Integration tests against the local Docker daemon. Each run uses its own instance id and removes what it created. The GitHub tests need network access.   |
| `npm run test:e2e`    | Builds the web app, then Playwright tests in the installed Google Chrome against a throwaway instance on port 3917. Needs Docker; cleans up after itself. |
| `npm run smoke`       | Boots a throwaway instance and checks `/api/health`.                                                                                                      |
| `npm run dev:reset`   | Lists the dev instance's Docker objects and volumes' folders. Add `-- --yes` to remove them, and `--data` to also delete `apps/server/data`.              |
| `npm run build`       | Builds the web app into `apps/web/dist`. The production server serves it.                                                                                 |

### Layout

```
packages/shared   zod schemas (service spec, ports, variables), .env parser, diffs, status mapping
apps/server       Fastify + tRPC API, deploy engine, Docker adapter, Caddy manager, GitHub builds, SQLite
apps/web          React 19 + Vite, Tailwind v4 + shadcn/ui, TanStack Router and Query
e2e               Playwright tests against a throwaway instance
deploy            Space station's Dockerfile and bootstrap compose file
docs              server setup, architecture, development, notifications, GPUs
```

- [docs/architecture.md](docs/architecture.md): how Space station works inside, with a code map per feature.
- [docs/depends-on.md](docs/depends-on.md): Depends on, its rules, how it is built and why.
- [docs/development.md](docs/development.md): environment variables, conventions, recipes, tests and dev problems.
- [docs/files.md](docs/files.md): how the Files page of a volume works, its rules, and how and why it was built so.
- [docs/gpus.md](docs/gpus.md): how GPUs for services work, and how and why they were built that way.
- [docs/image-updates.md](docs/image-updates.md): how image updates work, and how they were built.
- [docs/import.md](docs/import.md): how Compose and `docker run` import reads, plans and stages, and how it was built.
- [docs/notifications.md](docs/notifications.md): how notifications work, how to extend them, and how they were built.
- [docs/variables.md](docs/variables.md): variable references and secrets, what is shown where, and how it was built.
- [AGENTS.md](AGENTS.md): instructions for coding agents (`CLAUDE.md` points Claude Code to it).

## Security model

- One admin account, meant for your LAN. Access to Space station means access to the Docker socket, which is
  root-equivalent on the host.
- Sessions are stored server-side, with HttpOnly and SameSite=Strict cookies, and expired ones are removed daily. A
  session signed in over plain HTTP also needs a session key that the browser keeps for Space station's own origin
  and sends with every request: browsers send a cookie to every port of an address, so other services on the same IP
  get the cookie, but not the key, and can't use it. Space station checks the Host header against an allowlist and
  requires a same-origin Origin header on every change and WebSocket. The audit log keeps a year of entries.
- Sign-ins are limited per address (an IPv6 address counts by its /64) and per account: once more than 20 attempts in
  15 minutes came from at least 3 addresses it doesn't know, the account takes sign-ins only from addresses it signed
  in from or used Space station from in the last 30 days, until the 15 minutes are over. One address alone is held to
  its own 20 and can't lock anyone else out. Restarting Space station clears these limits. Only a few password checks
  run at once.
- Variables, DNS tokens, the GitHub token and the notification channels' tokens are encrypted with AES-256-GCM under a
  master key. The key is kept in its own file next to the database (`/data/master.key`), and neither the database nor
  its daily copies contain it: back it up separately, and keep it out of copies of the database. When the key file of
  an existing database is missing, damaged or doesn't belong to it, Space station refuses to start rather than create a
  new key.
- The update checks ask the registries of the images in use anonymously: no credentials are sent. They ask GitHub with
  your token when you connected one.
- Notifications leave the server only through the channels you add. A message holds names, statuses and a failed
  deployment's error, with secrets and the passwords in addresses masked. That error can quote a line the build or the
  health check printed, or the value of a variable that isn't secret. A channel's token, or the value of a webhook's
  header, goes in a request header, never in the address. It never comes back to the browser, it is masked in errors,
  and it is sent only to the server it was entered for: redirects are not followed, and the address of another server
  needs the token again.
- The Terminal tab is a shell in a service's container, behind the same session and Origin checks as the rest. Each
  terminal that opens is audited (with "as root" when root was chosen); what is typed is never stored or logged. On
  the direct port it travels as plain HTTP, like everything else there: use a domain with HTTPS off your own LAN.
- The Files page reads and writes a volume's files through a helper container that mounts that volume's folder and
  nothing else, without a network: a symbolic link a service planted in its volume cannot lead to the server's files
  or to Space station's own. Every save, new file, rename and delete is audited with the path and the sizes, never
  the content. The versions a file's history keeps are encrypted under the master key, as config files hold
  passwords.
- Space station runs `docker` and `git` without a shell, with an explicit environment. Tokens reach `git` through
  environment config, never through the command line.
