# Server setup

This guide installs Space station on a Linux server on your LAN. Space station runs as one container. It talks to the
Docker Engine through the mounted Docker socket, and runs every service, and its own Caddy proxy, as separate
containers.

What you need:

- A Linux server (x86-64 or arm64) with **Docker Engine 29 or newer**, including the **buildx** and **compose**
  plugins, plus `git`.
- For HTTPS on your own domain: a domain whose public DNS is hosted at **DigitalOcean** (or Cloudflare), and a LAN
  DNS server that can hold a wildcard record (your router, Pi-hole, AdGuard Home, Unbound…).

Nothing has to be reachable from the internet. Certificates are proven through your DNS provider's API (ACME DNS-01),
so you don't need port forwarding.

> **Security.** Access to the Docker socket is equivalent to root on the host. Anyone who can sign in to Space station
> can
> run any container with any host mount. Keep Space station on your LAN, behind a strong password.

## 1. Docker Engine

Install Docker Engine from Docker's own repository (the distribution packages are often old):
<https://docs.docker.com/engine/install/>. The `docker-ce`, `docker-ce-cli`, `docker-buildx-plugin` and
`docker-compose-plugin` packages are all you need.

```bash
docker version --format '{{.Server.Version}}'   # 29.x or newer
docker buildx version
```

### Network address pools (recommended)

Each project gets two Docker networks, its own and one for its private DNS names (see
[Private DNS names](#private-dns-names)), and so does each shared network. Docker's default pools hold about 30
networks: they run out of `172.17–31.x` after a handful of projects, then continue in `192.168.x.x`. That can collide
with your LAN or VPN, and then the server can no longer reach those machines. Give Docker a private range of its own in
`/etc/docker/daemon.json`:

```json
{
  "default-address-pools": [{ "base": "10.201.0.0/16", "size": 24 }]
}
```

This allows 256 networks: Space station needs two, plus two per project and two per shared network. Pick any private
range your LAN and VPNs don't use. Then restart Docker:

```bash
sudo systemctl restart docker
```

The pool applies to new networks only. Space station sets the log driver and its limits (10 MB × 5 files) on every
container it creates, so you don't need to set log defaults here.

### Build cache

Services built from GitHub go through Docker's own builder, so their cache sits in Docker's build cache together with
that of every other build on the host. Space station never prunes it, because it can't tell its own cache apart. Docker
cleans the cache up on its own (BuildKit's garbage collection, on by default). To cap its size, add a `builder` entry
to the same `/etc/docker/daemon.json` and restart Docker:

```json
{
  "default-address-pools": [{ "base": "10.201.0.0/16", "size": 24 }],
  "builder": { "gc": { "enabled": true, "defaultKeepStorage": "20GB" } }
}
```

The System page shows how much the build cache holds. `sudo docker builder prune` clears the unused part by hand, for
every build on the host.

## 2. LAN DNS: a wildcard record

Services get hostnames like `app.example.com`. On your LAN, those names must resolve to the server's LAN IP. Add one
wildcard record on your LAN DNS server. Your public DNS at DigitalOcean doesn't change.

| LAN DNS           | How                                                                                                                                                              |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pi-hole, dnsmasq  | Add a file `/etc/dnsmasq.d/99-space-station.conf` with `address=/example.com/192.168.1.10`. This covers `example.com` and every name below it. Then restart DNS. |
| AdGuard Home      | Filters → DNS rewrites → add `*.example.com` → `192.168.1.10` (and `example.com` if you route the bare domain).                                                  |
| Unbound, OPNsense | `local-zone: "example.com." redirect` with `local-data: "example.com. A 192.168.1.10"`.                                                                          |
| Router            | Look for "DNS rewrite", "local DNS" or "host override" with wildcard support.                                                                                    |

Space station checks this record. The Domains page shows whether a random subdomain resolves to the server.

## 3. A DigitalOcean API token

Caddy proves that you own the domain by creating a temporary `_acme-challenge` TXT record through the API.

1. In the DigitalOcean control panel: **API → Tokens → Generate New Token**.
2. Choose **Custom Scopes**, and tick **domain** with create, read, update and delete. No other scopes are needed.
3. Optionally set an expiry. When the token expires, certificate renewals fail. Caddy starts renewing about 30 days
   before a certificate expires, so the old certificate keeps working meanwhile: the domain's badge on the Domains
   page turns to "renewal failing" with the expiry date and Caddy's error, and stays so until you paste a new token
   (DNS API keys → Rename or rotate). Let's Encrypt no longer emails before a certificate expires, so this badge is
   the only warning. It also warns when fewer than 20 days remain without a renewal.

On Cloudflare, use **My Profile → API Tokens → Create Token** with the "Edit zone DNS" template. Give it Zone → DNS
→ Edit, plus Zone → Zone → Read, for the zones you use. An account-owned API token (created under **Manage Account**
in the Cloudflare dashboard) with the same permissions works too.

You paste the token in Space station later. Space station stores it encrypted, and only Space station and the proxy's
private config volume ever hold it.

## 4. Install Space station

```bash
sudo git clone <this repository> /opt/space-station
cd /opt/space-station
sudo cp deploy/.env.example deploy/.env
sudo nano deploy/.env            # set SPACE_STATION_BIND_IP to the server's LAN IP
sudo docker compose -f deploy/docker-compose.yml up -d --build
```

The image builds on the server, so it matches the server's CPU architecture. The first build takes a few minutes.

Get the one-time setup token from the log:

```bash
sudo docker logs space-station 2>&1 | grep -A2 "setup token"
```

Open `http://<server LAN IP>:3000`, paste the token, and create the admin account (one admin, password of 10 or more
characters).

Settings in `deploy/.env`:

| Variable                                                          | Meaning                                                                                                                                                                     |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SPACE_STATION_BIND_IP`                                           | Address Space station's port 3000 listens on. Required. Never `0.0.0.0` on a host with a public IP: Docker-published ports bypass ufw and firewalld.                        |
| `SPACE_STATION_ALLOWED_HOSTS`                                     | Host names you type to reach port 3000 (e.g. `myserver.lan`). IP addresses always work. Space station rejects unknown `Host` headers, which protects against DNS rebinding. |
| `SPACE_STATION_ACME_CA`                                           | ACME directory URL. Set it to Let's Encrypt staging while you try things out (see below).                                                                                   |
| `SPACE_STATION_CADDY_HTTP_PORT`, `SPACE_STATION_CADDY_HTTPS_PORT` | Host ports of the proxy, default 80 and 443.                                                                                                                                |

## 5. First steps in Space station

1. **Settings → Server.** Press **Detect** next to "Server LAN IP" (or type it in). Ports you expose on the host
   bind to this address, and the DNS check compares against it. Let's Encrypt needs no email address, so Space
   station does not ask for one.
2. **Domains → Add domain.** Keep the certificate mode **Let's Encrypt via DNS**. With no DNS key yet, the dialog
   asks for one: pick DigitalOcean, give the key a label, paste your token and press **Check and save key**. Space
   station checks the token with DigitalOcean before it saves it; a refused token says why and stays in the field.
   Later domains pick the key from the list, or add another with **New DNS key…**. The first key makes Space station
   build its proxy image: Caddy plus the DNS modules, built once on the server, which takes a few minutes. Then type
   the domain and press **Add domain**. While the proxy image is being built, the proxy card on the Domains page
   shows the progress, and the proxy starts once it is done. The wildcard certificate then usually arrives within a
   minute or two. Your keys are listed under **DNS API keys** on the Domains page, where **Test** checks one again.
3. **Domains → Space station address.** Give Space station its own name, e.g. `station.example.com`: type the
   subdomain, pick the domain and press **Use**. From then on you use Space station over HTTPS, and its session
   cookie is no longer shared with other services on the same IP. Settings and the Networks page link there too. See
   [Reaching Space station by name](#reaching-space-station-by-name) for the rules, closing port 3000 and what to do
   when the name does not load.
4. **Settings → GitHub** (optional). Add a fine-grained token with _Contents: Read-only_ to build private repositories.
   Public repositories work without one, and typing `owner/` in the Repository field suggests that owner's
   repositories. A token also lists your own repositories as soon as you click the field, and raises GitHub's rate
   limit.

### The proxy image

The proxy runs one Caddy image with the modules of every supported DNS provider compiled in, so adding a key or a
domain, with either provider, needs no other build. Once that image exists, the proxy keeps running it, whatever the
domains are. An install with only internal-CA or HTTP-only domains and no DNS key runs the official `caddy` image
instead, until its first DNS key or DNS-01 domain. There is no Dockerfile for the image in `deploy/`: Space station
builds it from the Dockerfile text in `apps/server/src/caddy/image.ts` and tags it
`space-station/caddy-dns:<Caddy version>-<hash of that text>`, so a Space station upgrade that changes the Caddy version or the
modules builds it once more and switches the proxy once. To rebuild it by hand, for example for fixes in its base
image, remove the proxy and the image, then restart Space station, which builds it again. Your domains, Space
station's own address included, are unreachable until that is done.

```bash
sudo docker images space-station/caddy-dns     # shows the tag
sudo docker rm -f space-station-caddy && sudo docker image rm space-station/caddy-dns:<tag> && sudo docker restart space-station
```

### Try certificates on staging first

Let's Encrypt limits how many certificates you can get per week. While you experiment, add this line to
`deploy/.env`, then run `up -d` again:

```
SPACE_STATION_ACME_CA=https://acme-staging-v02.api.letsencrypt.org/directory
```

Staging certificates aren't trusted by browsers, but issuing one proves that the token and DNS work. Remove the line
and run `up -d` once more to get real certificates.

## Reaching Space station by name

Until you give it a name, Space station answers on `http://<server LAN IP>:3000` only. Its own name, such as
`station.example.com`, goes through the proxy like a service's subdomain. Set it on the Domains page under **Space
station address** (`/domains#space-station-address`; Settings, the Networks page and the command palette link
there): the subdomain is yours to choose (`station` at first, `@` for the bare domain), then pick the domain and
press **Use**. **Remove** goes back to the port only.

- **HTTPS only.** The domain must get its certificates from Let's Encrypt or the local CA: on plain HTTP, Space
  station's password and session cookie would cross the network in the clear. The section lists only those
  domains, and with none it says so and offers **Add a domain**. Space station refuses a plain HTTP domain for the
  address, and the domain that carries it can neither switch to Plain HTTP (its certificate settings say why) nor be
  removed: move the address to another domain, or remove it, first. An address an older Space station saved on a
  plain HTTP domain keeps working, and the section warns about it until you move it.
- **LAN DNS.** The wildcard record from section 2 already covers `station.example.com`. The bare domain (`@`) needs
  a record of its own on your LAN DNS, and a certificate of its own, which the proxy requests once the address uses
  it; the section says so under your choice before you press **Use**.
- **No other setting.** Space station accepts its name in the `Host` header as soon as it is set; it does not go in
  `SPACE_STATION_ALLOWED_HOSTS`. The proxy reaches Space station over Docker's internal network, not over port 3000.
- **Closing port 3000.** Once the name works, set `SPACE_STATION_BIND_IP=127.0.0.1` in `deploy/.env` and run the
  `up -d` command again: port 3000 then answers on the server itself only. When the proxy is down, reach Space
  station through an SSH tunnel: `ssh -L 3000:127.0.0.1:3000 <server>`, then open `http://localhost:3000`.
- **When the name does not load.** The proxy serves it only while it runs (the proxy card on the Domains page) and
  once the domain's certificate is issued (the domain's card, a line under your choice before **Use**, and a line
  under the address while it is not). With the local CA, browsers warn until you install its root certificate
  (**Root certificate** on the proxy card). A failed DNS check on the domain's card means your LAN DNS does not send
  the name to the server. Meanwhile Space station is still on port 3000, or through the SSH tunnel once that port is
  closed.
- **Moving or removing it from a tab that uses the name** asks first: Space station stops answering on the old name
  at once, so the tab moves to the new one, where you sign in again (a session belongs to one name).

## Ports

| Port             | Who                          | Notes                                                                                                     |
| ---------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------- |
| 3000/tcp         | Space station                | Bound to `SPACE_STATION_BIND_IP`.                                                                         |
| 80/tcp           | proxy                        | Redirects to HTTPS; serves HTTP-only domains. Bound to the server LAN IP; all interfaces until it is set. |
| 443/tcp, 443/udp | proxy                        | HTTPS and HTTP/3. Bound to the server LAN IP; all interfaces until it is set.                             |
| your choice      | services exposed on the host | E.g. 5432 for Postgres. Space station refuses ports that are already taken.                               |

## Private DNS names

Inside Docker, a service answers to `<service>` within its project and to `<service>.<project>.internal`, which also
works on its shared networks. From an active container, these names lead only to the service's active container,
while that one runs:

- Each project has a second, internal network for them, `p-<project>_names`, and each shared network has
  `s-<network>_names`. An active container is on these with its names, at a higher endpoint priority (Docker's
  `gw-priority`), and Docker's DNS answers a container from its networks in that order. The same names on
  `p-<project>` and `s-<network>`, which every container has from its start, serve containers that aren't active yet,
  such as a new one during its health check, and every container while the service's active container isn't running
  (both below).
- In a start-first deploy the new container joins the names networks when it is activated: after its health check and
  crash watch, together with the proxy switch. Until then, a version that isn't ready, or fails, gets no traffic from
  the proxy or from active containers. Both containers answer for the next 3 seconds; then the old one stops and
  leaves the names networks.
- A container that isn't active yet is the exception: a new one of any service during its health check and crash
  watch (start-first or recreate), or the first one of a new service. It resolves the names on `p-<project>` and
  `s-<network>`, where every container of a service answers, a new one still being checked included. So when two
  services deploy at the same time, one's starting container can reach the other's new version before it is active,
  or one that then fails, and keep its connections to it. When one deploy of staged changes covers both, a variable
  of `web` that refers to `api` (`${{api.KEY}}`) avoids that: `web` deploys once `api`'s deploy is done. Services
  that only name each other in plain values (`http://api`) deploy side by side, as do separate redeploys.
- A service with no running active container is the other exception: during a recreate deploy, which stops the old
  container before it starts the new one, and until a new service's first container is activated. Docker's DNS then
  finds the name on no names network and answers from `p-<project>` and `s-<network>`, so every container reaches the
  new one during its health check and crash watch, even one that then fails.
- Docker's DNS lists a container until a moment after its process has ended. So while the old container shuts down, a
  new connection to it can be refused (for its whole shutdown, if the app stops accepting connections when it gets
  the stop signal), and one made just as Docker takes its address away goes unanswered until the client's connect
  timeout; clients that retry reach the new one. Taking a running container off a network first would avoid that,
  but it cuts the container's open connections without telling the other side, so they would hang instead.
- The names networks are internal (no gateway), so they never change how a container reaches the outside.
- Services talk to each other over the names networks: a name leads to the service's address there, and its clients
  connect from their own address there. So a service must listen on all its addresses (`0.0.0.0`, the default of most
  images), not on one only, and an allow-list by address (a `pg_hba.conf` line, a MySQL user's host) must include the
  names networks. The same already holds for clients on a shared network and for the proxy.
- Containers created before the names networks existed join them when Space station starts; nothing restarts.

Why not move the names themselves: Docker can't change a container's aliases on a network in place, and taking it off
the network and back gives it a new address there and leaves its open connections hanging. A container's hostname
(its full private name) is a DNS name on every network it is on too, so the names networks hide a new container's
hostname the same way. The Docker test `apps/server/test/docker/private-dns.test.ts` checks this behaviour of Docker
Engine 29.10. The endpoint priority needs Docker Engine 28 or newer; with an older Engine, both containers answer the
private names during a start-first deploy.

## Limits and ulimits

A service's **Resources** settings hold its limits:

- **CPU, memory, memory reservation, swap and the process limit** apply live with `docker update`. Removing one
  needs a new container, as Docker cannot take a limit away from a running one.
- **`/dev/shm` size and ulimits** need a new container: the review marks them so, and the deploy starts one.

**Ulimits** are the limits the kernel sets per process (`docker run --ulimit`). Each row names one of Docker's
(`core`, `cpu`, `data`, `fsize`, `locks`, `memlock`, `msgqueue`, `nice`, `nofile`, `nproc`, `rss`, `rtprio`,
`rttime`, `sigpending`, `stack`) with a soft limit, which the program may raise up to the hard limit. The values are
the kernel's units: bytes for sizes (`memlock`, `stack`, `core`…), seconds for `cpu`, microseconds for `rttime`.
-1, or the **Unlimited** switch, means no limit, except for `nofile`: open files take 64 to 1048576, as the kernel
refuses more than `fs.nr_open` (1048576 unless raised on the host). Names without a row keep Docker's defaults.

- Docker Engine 29 starts containers with 1024 open files. Databases and search engines often need more, e.g.
  `nofile` 65536.
- `nproc` counts every process of the container's user ID on the host, not only those in the container, and a
  process running as root ignores it. For a container's own process count, use the process limit instead.
- The review lists each ulimit added, changed or removed (`Ulimit nproc: 1024 soft, 2048 hard → unlimited`), and
  warns about an open-files limit below 1024 or a `memlock` below 64 KB (it counts bytes). The Compose export writes
  them under `ulimits:`, and drift detection compares them with the container's.
- Services created before ulimits existed kept their open-files limit in a field of its own. It loads as the `nofile`
  ulimit with the same soft and hard limit, and their containers are not recreated for it after an upgrade.

## Drift detection

Every minute, and once after Space station starts, Space station compares each service's running container with its
active deployment. It only reads: it never pulls, changes, restarts or removes anything. It compares:

- whether the container runs or is stopped, as the service should be, its name (the proxy reaches it by name) and
  its image;
- the variables Space station set (the image's own are left out) and Space station's labels;
- the restart policy, CPU, memory and process limits, shared memory and the ulimits Space station set;
- published host ports, mounts, the networks with their DNS aliases (the names networks included) and the hostname.

A difference shows as **Drifted** on the service card. The service sheet lists what differs, with **Redeploy to fix**
(a normal redeploy: a new container from the service's settings) and **Check again**. When the container of a stopped
service was started by hand, it offers **Stop to fix** instead, as a redeploy would start the service. Typical causes
are changes by hand (`docker update`, `docker network connect` or `disconnect`, `docker rename`, `docker stop`) and a
new server LAN IP in Settings: published ports stay on the old address until a redeploy. The list names variables,
never their values. A service with a deploy, an action or a recovery in progress is checked once that is done.

## Restarts during a deploy

When Space station stops while a deploy runs (a crash, an upgrade), its next start fails that deployment as "Interrupted
by a Space station restart", stops the deployment's new container and starts the previous one again if the deploy had
stopped it. Space station is reachable at once: this recovery runs in the background, and the service shows as
**Recovering** until it is done. Deploys and actions of that service wait for it, so none starts before. A container
that ignores its stop signal takes its whole stop timeout to stop.

## Upgrades

```bash
cd /opt/space-station
sudo git pull
sudo docker compose -f deploy/docker-compose.yml up -d --build
```

Your services and the proxy keep running while Space station restarts: they are separate containers. Before a database
migration, Space station copies its database to `backups/pre-migrate-<time>.db` in the `space-station-data` volume (see
[Backups](#backups)).

## Backups

Everything Space station knows lives in the `space-station-data` volume:

| Path                                      | What                                                                                                                                       |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `space-station.db`                        | SQLite database: projects, services, settings, deployment history, encrypted variables and keys.                                           |
| `master.key`                              | The key that decrypts every stored secret: variables, DNS tokens, the GitHub token.                                                        |
| `backups/space-station-<date>.db`         | A consistent copy of the database every day, the newest 7 kept. A day's copy is never replaced.                                            |
| `backups/space-station-<date>T<time>Z.db` | A copy made with **Back up now** on the System page, e.g. before a risky change. The newest 7 are kept, counted apart from the daily ones. |
| `backups/pre-migrate-<time>.db`           | A copy made before each database migration (see [Upgrades](#upgrades)). Never removed by Space station.                                    |
| `deployments/`                            | Build and deploy logs.                                                                                                                     |

The System page lists the copies in `backups/`. It shows Space station's own path to them, `/data/backups`, which exists
only inside Space station's container. To copy them off the server, use the archive command below.

- **Store a copy of `master.key` apart from your backups**, for example in your password manager. The database
  copies contain the secrets encrypted with this key, so a stolen backup without the key reveals no secret values.
  But without the key, nobody (you included) can restore those secrets.

  ```bash
  sudo docker exec space-station cat /data/master.key
  ```

- To copy the volume, the database copies in `backups/` included, into a dated archive that only root can read. It
  leaves out `master.key`: an archive with the key in it would open every secret, so the key only goes in its own
  copy (above). Space station's live `space-station.db` keeps changing while it runs; the copies in `backups/` are consistent
  either way.

  ```bash
  sudo docker run --rm -v space-station-data:/data:ro -v "$PWD":/backup busybox \
    sh -c "umask 077 && tar czf /backup/space-station-data-$(date +%F).tgz --exclude=./master.key -C /data ."
  ```

- Your services' data lives in their own Docker volumes, named `<project>_<volume>`. Back these up with your usual
  tooling: Space station doesn't back up service data on its own. A rollback restores a service's image and settings,
  never its volume data.

- To take a copy by hand, use **Volumes → Download backup**: a `.tar.gz` of every file in the volume, with paths
  relative to its root. It is read while the services keep running, so for a consistent copy of a database, stop the
  services that use the volume first. Secrets stored in the volume end up in the file, and every download is
  recorded in the audit log. To restore one, stop those services, then empty the volume and unpack the backup into
  it. This replaces everything in the volume, files newer than the backup included, so download a fresh backup first
  if you may want the current state back. Unpacked over the current files instead, the backup would leave every newer
  file in place, such as a database's newer log or data files, and the mix can be corrupt. The command reads the
  whole archive before it empties the volume, so a wrong file name or a damaged download leaves the volume as it is.
  Restore only into a volume Space station created: on a new server, create and deploy the service first, then stop it
  and restore. The command checks that the volume exists, because `docker run -v` would otherwise create an
  unlabelled volume of that name, which Space station then refuses to use.

  ```bash
  sudo docker volume inspect <project>_<volume> >/dev/null &&
  sudo docker run --rm -v <project>_<volume>:/data -v "$PWD":/backup busybox sh -c \
    'tar tzf /backup/<file>.tar.gz >/dev/null && find /data -mindepth 1 -delete &&
     tar xzf /backup/<file>.tar.gz -C /data'
  ```

To restore Space station itself from one of the copies in `backups/`, stop it, put the copy in place of `space-station.db`, and
start it again. This works the same for a daily copy, one made with Back up now and one made before a migration:
`<file>.db` is the copy's name, as the System page lists it (e.g. `space-station-2026-12-06.db`).

```bash
cd /opt/space-station
sudo docker compose -f deploy/docker-compose.yml stop panel
sudo docker run --rm -v space-station-data:/data busybox sh -c 'cd /data && test -f backups/<file>.db &&
  d=before-restore-$(date +%F-%H%M%S) && mkdir "$d" && mv space-station.db* "$d"/ && cp -p backups/<file>.db space-station.db'
sudo docker compose -f deploy/docker-compose.yml start panel
```

This moves the current `space-station.db` aside into a new `before-restore-<time>/` folder, together with its `space-station.db-wal`
and `space-station.db-shm`; when the copy's name is wrong, it changes nothing. The WAL and SHM files belong only to the
database they were written with: left next to the restored copy, SQLite would apply them to it and corrupt it. The
copies all use the same `master.key`, so leave the key as it is. On a new `space-station-data` volume, put your copy of the
key back as well (see Troubleshooting).

A copy doesn't know the deployments made after it, nor the services added after it. When Space station starts, it leaves
their containers as they are, since one of them may be what serves its service now. Of a service the copy knows, it
names each one that runs in its log (`docker logs space-station`) and numbers new deployments past them, so a new container
never takes one's name. Stop or remove those containers by hand once you no longer need them. Remove those of a
service the copy doesn't know before you add that service again: a deploy of it could fail on an old container's name.

## Troubleshooting

- **The certificate stays "pending" or shows an error.** The Domains page shows Caddy's own error message. Common
  causes: the token lacks the domain scopes, the domain's public DNS isn't at that provider, or Let's Encrypt's rate
  limits (use staging). **Retry** on the proxy card applies the configuration again. A domain whose bare name is
  routed (`@`, e.g. Space station on `example.com`) needs a second certificate for that name, which the proxy requests
  only once a route uses it; the status stays pending until both are issued.
- **The proxy card says "The previous proxy was kept and is running again".** A new proxy container, for a new server
  LAN IP, ports or image, did not start, often because something else already listens on port 80 or 443 at that
  address. The old proxy keeps serving on its old address, with the current routes. Fix the cause and press
  **Retry**, or set the old address back. Space station does not stop the working proxy to try again by itself.
- **A service's hostname doesn't resolve on the LAN.** Check the wildcard record from section 2, and make sure your
  machine actually uses that DNS server. Browsers with DNS-over-HTTPS bypass it.
- **"Cannot reach Docker"** on the System page. Check that the socket is mounted (`/var/run/docker.sock`), and that
  Docker Engine is 29 or newer (API 1.44 is the minimum).
- **New networks fail with "could not find an available, non-overlapping IPv4 address pool".** Configure the address
  pools from section 1.
- **Space station doesn't start: "The master key … is missing" or "… does not belong to this database".** At every start
  Space station checks that `master.key` is the key its database was encrypted with. It refuses to start rather than
  create a new key, which would leave the stored secrets unreadable. Save your copy of the key (see Backups) as
  `master.key` in the current directory, put it back and restart Space station:

  ```bash
  sudo docker run --rm -i -v space-station-data:/data busybox sh -c 'umask 077 && cat > /data/master.key' < master.key
  sudo docker restart space-station
  ```

  If `SPACE_STATION_MASTER_KEY_FILE` points elsewhere, copy the key there. If the key is lost, the secrets stored with it are
  lost too: restore a database copy made with a key you still have, or start over with a new `space-station-data` volume.
- **Objects Space station doesn't know about.** Space station only touches Docker objects labelled with its own
  instance id (`space-station.managed=true`, `space-station.instance=…`). Everything else on the host is left alone, so you can run
  other containers next to it. Docker's build cache is shared by every build on the host, so Space station leaves it to
  Docker's own garbage collection (see [Build cache](#build-cache)).
