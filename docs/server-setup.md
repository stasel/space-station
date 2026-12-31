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
container it creates, so you don't need to set log defaults here. To choose the addresses of one project or shared
network yourself instead, see [Network addresses](#network-addresses).

### Build cache

Services built from GitHub go through Docker's own builder, so their cache sits in Docker's build cache together with
that of every other build on the host. Space station can't tell its own cache apart, so its automatic cleanup never
prunes it. Docker cleans the cache up on its own (BuildKit's garbage collection, on by default). To cap its size, add a
`builder` entry to the same `/etc/docker/daemon.json` and restart Docker:

```json
{
  "default-address-pools": [{ "base": "10.201.0.0/16", "size": 24 }],
  "builder": { "gc": { "enabled": true, "defaultKeepStorage": "20GB" } }
}
```

The System page shows how much the build cache holds. To empty it, tick "Build cache" in **Clean up now** on the
System page and confirm, or run `sudo docker builder prune --all`. Either way it clears the unused cache of every build
on the host, not only Space station's, so the next build of each starts from scratch. The option is refused while a
build runs.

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
   before a certificate expires, so the old certificate keeps working meanwhile: the domain's badge on the Domains page
   turns to "renewal failing" with the expiry date and Caddy's error, and stays so until you paste a new token (DNS API
   keys → Rename or rotate). Let's Encrypt no longer emails before a certificate expires, but the bell at the top right
   tells you when a renewal fails, and so does a channel, on your phone for example ([Notifications](#notifications)).
   The badge also warns when fewer than 20 days remain without a renewal.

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
sudo install -d -m 700 /srv/space-station     # the data folder (SPACE_STATION_HOST_DATA_DIR)
sudo docker compose -f deploy/docker-compose.yml up -d --build
```

Space station keeps everything in one folder of the server, `/srv/space-station` unless `SPACE_STATION_HOST_DATA_DIR`
says otherwise: its database, the master key, logs and the files of your services' volumes (see
[The data folder and volumes](#the-data-folder-and-volumes)). Put it on a disk with room for your services' data.
Docker would create a missing folder itself, readable by every user of the server; made beforehand as above, only root
can read it.

The image builds on the server, so it matches the server's CPU architecture. The first build takes a few minutes. To
run a ready-made image instead, see [The published image](#the-published-image).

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
| `SPACE_STATION_HOST_DATA_DIR`                                     | The data folder on the server, default `/srv/space-station`. An absolute path. Compose mounts it at `/data`, and Space station creates the volumes' folders in it.          |
| `SPACE_STATION_LOG_LEVEL`                                         | How much Space station logs: `trace`, `debug`, `info` (default), `warn` or `error`.                                                                                         |

### The data folder and volumes

A volume is a folder in the data folder, `volumes/<name>`, that services mount, for example at a database's data
directory. Its files outlive deploys, rollbacks and the service itself, and you can read, copy or back them up like any
folder (as root: services write them as their own users). Volumes are the server's, not a project's: a service of any
project that mounts `pg-data` gets the same folder, and the review before a deploy warns when a service starts to
share a volume another service mounts.

For Docker, each volume is a Docker volume named `space-station_<name>` (`<SPACE_STATION_DOCKER_PREFIX>_<name>`)
bound to its folder. Space station creates it the first time a service mounts the volume. When the folder is new and
empty, Docker copies in what the image has at that path, with its owners, as it does for any volume. A folder that is
already there is used as it is: to bring data along, put it in `volumes/<name>` before the first deploy.

The **Volumes** page lists every volume with its folder on the server (with a copy button), its size, the services
that use it (staged ones and those on their way out marked), and its state: _ready_; _created on deploy_ (a service
mounts it, nothing exists yet); _folder only_ (a folder without a Docker volume: put there by hand, or left when its
Docker volume was removed; the next deploy that mounts it uses the folder with its files); _folder missing_ and _bound
elsewhere_, which deploys refuse (what to do is below, and on the page); _name taken_: a Docker volume of that name
exists that this Space station did not create, which deploys refuse to use (use another volume name, or remove that
Docker volume). Sizes are measured by Space station itself, as `du` counts them, within 10 seconds and kept for a
minute; a folder it cannot finish, or with parts it may not read, shows _at least_ that much, and the page shows a
total only when every size is exact. Above the list, "Stored in" names the volumes folder as Docker sees it; when the
storage check fails, it names the folder as Space station sees it instead, a banner says why and what to change, and
backups wait until it passes.

- **Deleting.** Deleting a service keeps its volumes unless you tick "also delete its volumes", and even then keeps any
  volume another service, of any project, still mounts: after the deploy, a message says which were kept and why (the
  audit log has it too). Deleting a project (its settings page, Danger zone) works the same way for the volumes its
  services were deployed with: two of its services that share a volume do not keep it for each other, a service of
  another project does, and the delete dialog lists beforehand which volumes go and which stay. The Volumes page
  deletes a volume nothing uses anymore, a folder without a Docker volume too.
  Either way the Docker volume and the folder are removed, with every file in it. A service that mounts the volume's
  folder, or a folder in it, as a host folder uses the volume too: the Volumes page lists it as a user (marked "host
  folder") and the delete waits until that mount is gone. So does a container that mounts the folder that way and is
  a service's current one (running or not), a deploy in progress, or a container Space station did not create for a
  service; a stopped container of an earlier deployment does not hold the delete back, as nothing starts it again.
  A file in the folder's place is left where it is: the delete removes the Docker volume and says the file was left.
  A deploy that mounts the volume while it is being deleted waits for the delete, then gets a new, empty folder. A
  delete and a backup download of one volume never run at once: the delete is refused while a backup of the volume
  downloads, and the download while the volume is being deleted. The folder is first renamed to
  `volumes/.deleting-<name>-…`, so a deploy that mounts the name again gets a new, empty folder; when Space station
  stops before the files are gone, it removes the rest the next time it starts. A folder that is a mount point of its
  own (a disk mounted at `volumes/<name>`) cannot be renamed: its files are deleted where they are, and a deploy that
  mounts the volume meanwhile waits until they are gone.
- **The storage check.** Before it creates the first volume, Space station writes a file in `volumes/` and reads it back
  through a short-lived helper container (busybox) that mounts the folder by its path on the server. This proves Docker
  finds the very folder Space station writes to. When it does not (`SPACE_STATION_HOST_DATA_DIR` names another
  folder), deploys that need a new volume fail with "Volumes cannot be created" and say what to change; nothing is
  created anywhere else.
- **A missing folder.** When the folder of a volume that exists is gone (a disk that is not mounted, a folder moved
  away), the deploy fails instead of starting the service on an empty folder: "The folder of volume pg
  (/srv/space-station/volumes/pg) is missing". Put its files back, or create it empty to start the volume over
  (`sudo install -d /srv/space-station/volumes/pg`): Docker copies the image's files into an empty folder. Starting a
  service whose folder is gone fails the same way ("Docker finds no folder for the volume at …").
- **Host folders.** A host folder mount names a path on the server itself, such as `/srv/media`, not one inside
  Space station's container. The field suggests the server's folders as you type: a short-lived busybox helper
  container mounts the folder read-only and lists its sub-folders (at most two at a time), so it needs the helper
  image as the storage check does, and on Docker Desktop it lists only what File sharing shares. A folder that is not
  there is created by Docker, owned by root, when the service starts; the field warns of that.
- **Moving the data folder.** The Docker volumes remember their folder's path, so keep the path: to move the data to
  another disk, stop Space station and the services with volumes, copy the folder to the disk and mount the disk (or
  the folder on it) at `/srv/space-station`. Under a new path, a deploy refuses each existing volume ("keeps its files
  in …, not in the volume's folder"): remove its Docker volume, `sudo docker volume rm space-station_<name>`, which
  keeps the files, and deploy again. Docker refuses that while containers use the volume, stopped ones included
  (`sudo docker ps -a --filter volume=space-station_<name>` lists them).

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
   subdomain, pick the domain and press **Use**. From then on you use Space station over HTTPS, so the password and
   the session no longer cross your network unencrypted. Settings and the Networks page link there too. See
   [Reaching Space station by name](#reaching-space-station-by-name) for the rules, closing port 3000 and what to do
   when the name does not load.
4. **Settings → GitHub** (optional). Add a fine-grained token with _Contents: Read-only_ to build private repositories.
   Public repositories work without one, and typing `owner/` in the Repository field suggests that owner's
   repositories. A token also lists your own repositories as soon as you click the field, and raises GitHub's rate
   limit.
5. **Settings → Notifications** (optional). Add a channel to hear on your phone, or through a webhook, when a deploy
   fails or a service goes down ([Notifications](#notifications)).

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
  removed: move the address to another domain, or remove it, first.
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
  the stop signal), one it accepted but had not answered when Docker kills it at the end of its stop timeout is
  reset, and one made just as Docker takes its address away goes unanswered until the client's connect timeout;
  clients that retry reach the new one. Taking a running container off a network first would avoid that,
  but it cuts the container's open connections without telling the other side, so they would hang instead.
- The names networks are internal (no route out), so they never change how a container reaches the outside.
- Services talk to each other over the names networks: a name leads to the service's address there, and its clients
  connect from their own address there. So a service must listen on all its addresses (`0.0.0.0`, the default of most
  images), not on one only, and an allow-list by address (a `pg_hba.conf` line, a MySQL user's host) must include the
  names networks. The same already holds for clients on a shared network and for the proxy.
- When Space station starts, it puts an active container that is missing from its names networks back on them (one
  whose activation a restart of Space station cut short, say); nothing restarts.

Why not move the names themselves: Docker can't change a container's aliases on a network in place, and taking it off
the network and back gives it a new address there and leaves its open connections hanging. A container's hostname
(its full private name) is a DNS name on every network it is on too, so the names networks hide a new container's
hostname the same way. The Docker test `apps/server/test/docker/private-dns.test.ts` checks this behaviour of Docker
Engine 29.10. The endpoint priority needs Docker Engine 28 or newer; with an older Engine, both containers answer the
private names during a start-first deploy.

## Network addresses

The Networks page lists every network: the shared ones, which you create, edit and delete there, and each project's
own, whose row links to the project's settings page (section Network). A row shows the addresses Docker's network has
once it exists, else the block its settings ask for, else "Automatic"; a block of your own is marked "custom", and the
row says when the network is not created yet, differs from Docker, has its name taken in Docker, or a recreate of it
did not finish. Each service's sheet shows its own addresses, on its project's network and its shared ones (tab
Networking, section Networks), with copy buttons.

By default (**Addresses: Automatic**) Docker picks a network's addresses from its pools (see
[Network address pools](#network-address-pools-recommended)). A project's settings page (section Network), a shared
network's Edit sheet and the New network dialog take a subnet of your own instead (**Custom**), such as
`10.20.0.0/24`. **Suggest a block** fills in a free one of the size the prefix select shows (/24 when none): it
starts at `10.20.0.0` and goes up, skipping Docker's networks and its address pools, the other networks' settings and
the /16 around the server's LAN IP.

- It is one IPv4 block, from /8 to /26, starting at its first address (a block typed from another of its addresses
  gets a button that puts the first one in). Space station splits it in two: the lower half (`10.20.0.0/25`) is the
  network's, where containers get their addresses; the upper half (`10.20.0.128/25`) is its private names network's,
  where the names lead (see [Private DNS names](#private-dns-names)). A /26 leaves 32 addresses for each, so about 30
  containers; the form says how many the containers' half has room for.
- Pick a private block (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) that your LAN, your VPNs and Docker's own
  address pools don't use: while a Docker network holds addresses, the server sends traffic for them to that network,
  not to your LAN. Space station refuses a block that overlaps another Docker network (its own or not), another
  network's settings, or the server's LAN IP, and warns about one outside the private ranges; once it has checked a
  block and found nothing, the form says so. It cannot know your VPNs' routes or the other networks on your LAN: check
  those yourself.
- The gateway (optional, under Advanced) is an address of the containers' half, by default its first one. A shared
  network also takes an IP range (under Advanced too), a block inside the containers' half that Docker gives
  containers addresses from, so the rest stays free for addresses you hand out yourself.
- **Internal**, for a shared network: Docker gives it no route out (its containers get no default route through it),
  so traffic on it stays between the containers on it. Docker still gives it its gateway address. It does not cut a
  service off the internet: every service is also on its project's network and goes out through that one.

Set the subnet before the first deploy: the first deploy that needs the network creates both with these settings.
Docker cannot change the addresses of a network it has, so a change saved afterwards is stored (the recreate dialog
opens at once; Cancel leaves the change pending), the section reads "Differs from Docker" with what differs, and the
networks keep the addresses they were created with until you recreate them (a private names network created later
gets Docker's addresses too, so the two never mix old and new).
That includes clearing the subnet or the gateway: the networks remember the addresses their settings gave them, so
"leave it to Docker" or "the first address" reads as a difference until a recreate applies it.
The section shows the addresses Docker's networks have now, the ones Docker picked included, so you can choose a
block that doesn't overlap them. "Name taken in Docker" means a Docker network of that name exists that Space station
did not create: deploys that need it fail until you remove or rename it. The section also lists the network's
members: each service that uses it (staged ones and ones leaving it marked), its status and its addresses on the
network and on its names network, with a link to its Networking tab, and any other container Docker has on it, which
Space station never touches.

### Recreating a network

While the section reads "Differs from Docker", **Recreate network** applies the saved settings (save or reset what
you typed first: the button is off while the form has unsaved changes): Space station removes the network and its
private names network, creates them again with the new halves, and puts every container that was on them back, in
place. Its dialog says in one line what it does to them and lists them; when a service needs a restart after all is
folded away under it. What it does to them:

- Nothing restarts: the same containers keep running (or stay stopped), with their data, their processes and their
  other networks. A stopped one gets its new addresses when it starts.
- Each container is off the two networks for a moment, while they are removed and created again, and comes back
  with a new address on each. Open connections over them drop: a database client, a WebSocket or a long download
  between two services has to reconnect. Connections from Caddy to a service's HTTP address go over Caddy's own
  network and stay up.
- Port mappings keep working: Docker maps each to the container's new address (open connections through one drop).
  On Docker Desktop, the Mac's own forward of a mapped port goes on to the old address, so the port stops answering
  from the Mac until the service restarts.
- The private names lead to the new addresses as soon as a container is back. A service that looked up another's
  address once and keeps it (some proxies, connection pools and caches do) goes on using the old one until it looks it
  up again: restart it if it doesn't recover by itself.

It is refused, and nothing changes, while a container Space station did not create is on either network (take it off
first: Space station never disconnects it), while a service on it is deploying or busy, or while a container on it is
paused or restarting; the dialog says which. Deploys and actions of the services on the network wait while it runs,
and the section says it is being recreated. If Docker refuses the new block (another network took it meanwhile), the
networks are put back with their old addresses and every container on them, and the section still reads "Differs from
Docker". If Space station stops halfway, it finishes the recreate, or puts the old networks back if that fails, at its
next start. If Docker goes away halfway, so that the networks can neither be recreated nor put back, the section says
the recreate did not finish: until then the containers are off the two networks. Space station tries it again at its
next start, and **Recreate network** tries it now; both apply the settings saved by then (a subnet you changed after
the recreate began included) and put the old networks back only if that fails again. Deleting the project meanwhile
waits for that to finish, then removes the networks. If the server or Docker restarts halfway, Docker cannot start the containers while their networks
are missing: once the networks are back, Space station starts again those that were running when the recreate began,
when the service should run (one you stopped since stays stopped); **Recreate network** says which it started, and
warns of one Docker would not start (a host port taken meanwhile, say), which stays stopped. Each run is in the audit
log (`network.recreate`), with the containers started again and those that would not start.

## Limits and ulimits

A service's **Resources** settings hold its limits:

- **CPU, memory, memory reservation, swap and the process limit** apply live with `docker update`. Removing one
  needs a new container, as Docker cannot take a limit away from a running one.
- **CPU, memory and memory reservation** each have a slider that ends at the server's own CPUs and memory (as
  `docker info` reports them; on Docker Desktop, its VM's), a number field for any other value, and **No limit**.
  Memory moves from 64 MB up in steps (1 GB, 1.5 GB, 2 GB, 3 GB, 4 GB, 6 GB…), CPUs by tenths. Docker refuses more
  CPUs than the server has, so the field and the review do too, and it refuses less than 6 MB of memory or of a
  memory reservation, so those fields do too. A memory limit above the server's memory is only a warning: Docker takes
  it, but it holds nothing back. So is a memory, swap or process limit the server's kernel does not support: Docker
  creates the container without it. While Docker does not answer, the sliders go up to 8 CPUs and 16 GB and nothing is
  checked against the server.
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

## GPUs

**GPUs** on a service's Advanced tab lists the graphics cards Space station finds on the server. To look, it starts a
small helper container for a moment that reads the server's PCI devices and `/dev`, and changes nothing. A change of the
setting needs a new container, and the old one stops first, so that the two never share a GPU's memory.

Space station sets up the service, not the server: installing a driver or a toolkit takes root there. How the feature
works inside is in [gpus.md](gpus.md).

| Card   | On the server, once                              | On the Advanced tab                         |
| ------ | ------------------------------------------------ | ------------------------------------------- |
| Intel  | nothing: Linux has the driver                    | **Intel GPU**                               |
| AMD    | nothing: Linux has the driver                    | **AMD GPU**                                 |
| NVIDIA | NVIDIA's driver and the NVIDIA Container Toolkit | **All GPUs**, a number, or **Choose GPUs…** |

### Intel and AMD

Choosing the card fills in **Devices** with `/dev/dri`, or with the card's own file (`/dev/dri/renderD129`) when
`/dev/dri` has another device's too, and **Supplementary groups** with the number of the group that owns it, for images
that do not run as root. An AMD card also gets `/dev/kfd`, which ROCm needs. To set it by hand,
`stat -c %g /dev/dri/renderD128` prints the group. A service that has the same already, from an import say, shows the
card as chosen; one that has only a part of it shows **Set under Devices**, and choosing the card adds the rest.

- **"Linux has no driver for it"**: the card is there, but no driver runs it. Update the kernel, or install the
  distribution's firmware package for the card.
- **"missing from /dev/dri"**: Docker runs in an LXC container (on Proxmox, say) that was not given the card.
  Pass `/dev/dri` through to that container.
- **Access denied in the container.** The group's number can change with an upgrade of the server: choose the card again,
  which adds the new one. An image that starts as root and then switches to a user by itself can drop the group; look
  for a setting of its own. With Docker's user namespaces (`userns-remap`, or rootless Docker) the card's group means
  nothing in a container, so none is filled in.
- With several cards, Linux can number the device files another way after a restart of the server or a change of cards.
  A service keeps the file it has, so check that the drop-down still shows the card you chose.

### NVIDIA

The server needs NVIDIA's driver and the
[NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html).
Once the toolkit is installed, tell Docker about it:

```bash
sudo nvidia-ctk runtime configure --runtime=docker
sudo systemctl restart docker
```

The restart stops every container on the server for a moment. Then check that a container sees the GPU:

```bash
sudo docker run --rm --gpus all ubuntu nvidia-smi
```

- **Choose GPUs…** lists the server's NVIDIA cards by model and stores the UUID of the one you pick, as NVIDIA does not
  promise that a GPU keeps its number when the server restarts. Anything else can be typed: a number or a UUID
  (`nvidia-smi -L` shows them), or a name from a CDI file, such as `nvidia.com/gpu=0:1` for a part of a GPU (MIG).
- **CDI names.** `docker info` lists the ones the server has. Docker 28.1 and older take them only with
  `"features": {"cdi": true}` in `/etc/docker/daemon.json`. Toolkit 1.18 and newer keep the CDI file up to date by
  themselves (the `nvidia-cdi-refresh` service); with an older one, run
  `sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml` after each driver update.
- **A number of GPUs** is always the first ones: two services with 1 GPU each share GPU 0. To give each its own, use
  **Choose GPUs…**.
- **Video encoding and other extras.** A container gets computing and `nvidia-smi`. For more, set the variable
  `NVIDIA_DRIVER_CAPABILITIES`, e.g. to `compute,utility,video`.
- **NVIDIA Jetson.** Leave GPUs at None: its toolkit refuses what `--gpus` asks for. NVIDIA's guide makes its runtime
  Docker's default there, which gives the GPU to a container that has the variable `NVIDIA_VISIBLE_DEVICES`.

### When it doesn't work

The review and the Advanced tab warn when Docker shows no GPU it could give, and say what the server lacks for the card
it has. It is only a warning: Docker doesn't say which GPUs it can give, and Space station only finds PCI cards, so not
most NVIDIA Jetson boards, a Raspberry Pi's graphics or a GPU under WSL. A deploy that fails for it says so in its
error, with Docker's own message ("could not select device driver", "failed to discover GPU vendor" or "CDI device
injection failed"), and the service goes back to its previous container.

"AMD CDI spec not found" is about an NVIDIA GPU, whatever it says: Docker was started before the NVIDIA Container
Toolkit was installed. Restart Docker.

## Drift detection

Every minute, and once after Space station starts, Space station compares each service's running container with its
active deployment. It only reads: it never pulls, changes, restarts or removes anything. It compares:

- whether the container runs or is stopped, as the service should be, its name (the proxy reaches it by name) and
  its image;
- the variables Space station set (the image's own are left out) and Space station's labels;
- the restart policy, CPU, memory and process limits, shared memory and the ulimits Space station set;
- published host ports, mounts, the networks with their DNS aliases (the names networks included) and the hostname.

It does not compare devices, GPUs, supplementary groups or extra hosts: Docker cannot change those on a container that
exists.

A difference shows as **Drifted** on the service card. The service sheet lists what differs, with **Redeploy to fix**
(a normal redeploy: a new container from the service's settings) and **Check again**. When the container of a stopped
service was started by hand, it offers **Stop to fix** instead, as a redeploy would start the service. A limit the
server's kernel does not support is listed with that reason, and no redeploy is offered for it, as a new container
would miss it too. Typical causes are changes by hand (`docker update`, `docker network connect` or `disconnect`,
`docker rename`, `docker stop`) and a new server LAN IP in Settings: published ports stay on the old address until a
redeploy. The list names variables, never their values. A service with a deploy, an action or a recovery in progress
is checked once that is done.

A service that crashed, ran out of memory or that Docker refused to start is not listed as drifted for that: its card
says that it is down, and its General tab why. One whose container ended with exit code 0 or is paused reads Stopped, so
there **Drifted** is what says that it should run. Docker looks up host folders before it starts a container: when it
refuses for one, a dead network mount say, only Space station remembers that, and after a restart of it the service
reads as its last run ended, until you start it again.

## Image updates

Every 6 hours, and when you press **Check now** (Settings → Updates, or under a service's Source), Space station asks
each service's registry what its tag names now, and compares that with the image the service runs. Docker Hub, GHCR,
lscr.io, Quay and other registries that follow the standard registry API work alike. It needs outbound HTTPS to them,
nothing else to configure.

- **An update within the tag**: the tag names a newer image than the one that runs. Publishers move a tag such as
  `postgres:17` or `nginx:1.27-alpine` to each new release of it, so this is how a patch release arrives. The service
  card and the service's sheet show an arrow in the accent colour, and the Source section names the version when a
  more specific tag names it (`17.7` for `17`). **Update** pulls the tag and deploys it like **Pull and redeploy**,
  health-checked and rolled back when it fails; the deployment history says "Update". When the pull fails, so does the
  update, and the service keeps running as it is: unlike a redeploy, it does not fall back on the older image the
  server has.
- **A newer version beyond the tag**: `18` for `17`, `1.29-alpine` for `1.27-alpine`. Only tags of the same kind
  count: as many numbers, the same `v` prefix and the same variant, so release candidates and betas never do. A tag
  last pushed more than 90 days before yours doesn't either, whatever its number: an image that changed its
  numbering keeps old tags such as `20.04.1` beside `5.3.1`. The card shows a violet arrow (amber when the accent
  colour is violet or periwinkle) and Source lists them; to move, change the tag there and deploy. A major version
  can change the data format, which a rollback does not undo, so this is always your call.
- **A service built from GitHub** has an update when its branch (or tag) has another commit than the one it runs.
  Update builds it.
- An image pinned to a digest (`nginx@sha256:…`) and a pinned commit never change and are not checked. A tag that
  names no version (`latest`, `stable`) has updates within it, never beyond it.
- When the tag comes from a secret variable, Space station shows that an update within the tag is there, but not its
  version, and no newer versions beyond the tag: they would give the tag away.

**Update automatically**, a switch under each service's Source on its General tab, installs its updates within the tag
once a day at the hour set in Settings → Updates (04:00 by default, in the time zone of the browser that set it). The
services go one at a time, each health-checked. Each new version is tried once: one that fails its health check, or
that you rolled back, is not tried again; the next new version is. When its image could not be pulled (the registry is
down, or its pull limit is used up) or Space station stopped before the image was there, the next days try again,
three times in all. The arrow and **Update** stay, so you can still install it yourself. A stopped service is not
updated. Services with volumes or host ports restart, with a few seconds of downtime; that is why the hour is yours to
pick.

The checks never pull: they read the tag's digest with a request Docker Hub does not count against its anonymous pull
limit, and the tag list. When a higher version is listed, they also read when it and your tag were pushed: on Docker
Hub from its own API, on other registries from the image's small config file, never its layers. They send registries no
credentials, so a private image says it can't be checked. An image built or tagged on the server itself, with no
registry behind it, says the same. How the feature works inside is in [image-updates.md](image-updates.md).

## Notifications

Space station tells you when something needs you. The bell at the top right counts what you have not seen yet: its badge
is red when there is a problem among it, and blue when it is only news. It opens the Notifications page, where you
remove one or **Clear all**; the rest goes by itself after 90 days, or once there are more than 1000.

To hear of it without opening Space station, add a channel to your phone or a webhook: Settings → Notifications, **Add
channel**. Each channel has a name, a switch and its own choice of events, and **Send test** shows what its server
answers. It is sent what happens from then on. Space station tells you of:

- **a deploy that failed**, with its error and whether the previous version runs. That includes one cut short by a
  restart of Space station; one you cancelled is left out. Secrets are masked in the error, and so is the password in
  an address such as `postgres://app:password@db`. It can quote a line that the build or the health check printed, or
  the value of a variable that is not secret;
- **a service that went down** (crashed, keeps crashing, out of memory, unhealthy, or its container is missing) for 30
  seconds, with the reason, and **that it is back online** once it has been for a minute. A service you stopped is not
  down. A service that goes from one problem to another sends at most one message every 10 minutes;
- **an automatic update that went live**, with its version when known;
- **the updates a check found**, in one message. Services that update automatically are left out;
- **a database copy that failed**, and the next one that works;
- **a certificate that failed**, and when it is issued again;
- **a disk that is nearly full**, and when it has room again ([When a disk is nearly full](#when-a-disk-is-nearly-full)).

Each is sent once, also across restarts of Space station: a service that did not come back after a reboot is reported,
and one you were told of before is not repeated. A message its server does not take is tried again after 10 seconds, 1
minute and 5 minutes, then dropped, and the channel shows the error. A channel gets at most 20 messages in 10 minutes;
after that, one message says how many were held back.

A message links to the service in Space station: at its own hostname when it has one
([Reaching Space station by name](#reaching-space-station-by-name)), else at `http://<server LAN IP>:<port>`. Your
phone has to be on your LAN (or its VPN) to open it.

The address of a channel is reached from Space station's container, where `localhost` is the container itself. For
ntfy, Gotify or a webhook on the same server, use the server's LAN IP and port, or its hostname on your domain.

### ntfy

1. Install the ntfy app on your phone and subscribe to a topic, on `ntfy.sh` or your own server.
2. Add a channel of the type **ntfy** with the server (`https://ntfy.sh`) and the topic.
3. If the topic needs a sign-in, add an **access token**: create one in the Account section of ntfy's web app, or with
   `ntfy token add <user>`. The user needs write access to the topic.

On `ntfy.sh` anyone who knows a topic's name can read it, and the messages pass through that server: they name your
projects and services, and quote the errors of failed deploys. Pick a name that is hard to guess, or run your own server.

### Gotify

1. In Gotify, open **Apps**, create an application and copy its token.
2. Add a channel of the type **Gotify** with the server's address and that **app token**. A client token does not work:
   it can only read.

### Webhook

Space station sends a `POST` request with JSON to the **URL**, for a script or an automation tool of yours. Any answer
from 200 to 299 counts as taken; redirects are not followed. With a **header** and its value (for example
`X-Webhook-Secret`) the receiver can tell that a request comes from Space station.

```json
{
  "event": "service.down",
  "severity": "error",
  "title": "Crashed: shop/api",
  "message": "Its container stopped with exit code 1.",
  "project": "shop",
  "service": "api",
  "url": "http://10.0.1.5:3000/projects/shop?service=api",
  "at": "2026-01-31T04:12:09.000Z",
  "instance": "3f9a1c07b2de"
}
```

- `event`: `deploy.failed`, `service.down`, `service.recovered`, `update.installed`, `update.available`,
  `backup.failed`, `backup.recovered`, `certificate.failed`, `certificate.issued`, `disk.low`, `disk.recovered`,
  `held-back` (more than 20 messages in 10 minutes) or `test`.
- `severity`: `error`, `warning`, `success` or `info`.
- `project` and `service`: their slugs, or `null` when the message is about none, or about several.
- `url`: the page in Space station, or `null` when Space station has no hostname and no server LAN IP.
- `at`: when it happened, or when Space station first saw it, in UTC. A message that was tried again keeps its time.
- `instance`: the id of this Space station, the same as in its Docker labels.

## Files

The **Files** page of a volume shows the volume's folder and opens its text files in an editor, so a config file can be
changed without a shell on the server. Open it with a click on the volume's row on the Volumes page (or the row's
folder button), or with the folder button of a volume mount on a service's Volumes tab.

- **What opens.** Text files (UTF-8) of up to 512 KB. Larger files, binary files, devices and sockets are listed with
  their size and not opened, and a folder lists its first 2000 entries. A symbolic link opens what it leads to inside
  the volume; one that leads out of the volume, or nowhere, says so and is not followed. A file is written in place,
  so it keeps its owner, its permissions and its hard links; a byte order mark is kept, and so are Windows line
  endings when every line of the file has them. A new file or folder gets the owner of the folder it is made in.
- **Saving.** Save (Ctrl+S, Cmd+S on a Mac) writes the file, and nothing else: no service is restarted. Most apps
  read their config when they start, so restart the services that read the files once all of them are saved, from
  the service's own controls. Discard takes the edits out of the editor again (undo brings them back).
- **Several files.** A file with unsaved edits keeps them while you open another: the tree marks it with a dot, and
  a closed folder that holds one is marked too. Each file is saved on its own. Leaving the page, or closing the tab,
  asks first while any file has edits that are not saved.
- **Warnings.** A YAML or JSON file that does not read as one says where, under the editor; the save is still yours
  to make, as some apps use a dialect of their own. When the file changed on the server since you opened it (the app
  wrote it, or someone else saved it), the page says so, shows that change and offers to load it; a save then
  replaces that change, as the notice says.
- **History.** Every save keeps what the file held before it and what it wrote, with who saved it and when. What a
  save found in the file that Space station had not written (the app itself, an edit over SSH) is marked "Written
  outside Space station". The History button lists a file's versions, compares any of them with the file as it is
  now, and opens one in the editor to save again: the way back from a change that did not work. A file keeps its
  last 20 versions, and all files together at most 64 MB of them, the oldest going first. The history follows a
  rename made on the Files page, and goes with a file deleted there and with its volume. It is kept in the database,
  encrypted with the master key.
- **New file, new folder, rename, delete.** The buttons above the tree, a right-click on a row, or F2 and Delete. A
  delete asks first and says how much a folder holds; it cannot be undone, and the history of what went goes too.
- **How it reaches the files.** Through a helper container (busybox, the image the storage check uses) that mounts
  that volume's folder and nothing else, with no network, so files of any owner can be read and saved, also when
  Space station runs in a container. It is kept for five minutes after its last use, so the first click on a volume
  takes a moment longer than the next ones; `docker ps` shows it meanwhile, with the label
  `space-station.role=probe`. It removes itself after eight minutes at most, and a new one takes over before that.
  On a server where Docker is slow to start containers, a call that gets no answer in time says "did not answer in
  time": try again.

Each save, new file, rename and delete is in the audit log with the path and the sizes, never the content. Opening a
file is not recorded. Host folder mounts and a container's own files are not on the Files page: the Terminal tab
reaches those. How the page works inside, and how it was built, is in [files.md](files.md).

## Restarts during a deploy

When Space station stops while a deploy runs (a crash, an upgrade), its next start fails that deployment as "Interrupted
by a Space station restart", stops the deployment's new container and starts the previous one again if the deploy had
stopped it. Space station is reachable at once: this recovery runs in the background, and the service shows as
**Recovering** until it is done. Deploys and actions of that service wait for it, so none starts before. A container
that ignores its stop signal takes its whole stop timeout to stop.

## Cleanup

Space station cleans up after itself once a day, on its own:

- images it pulled itself, once no container has used them for 7 days. An image you already had before Space station
  pulled it (the pull found it up to date) is not one of them. The version a service would roll back to, and any
  image a deployment still needs, stay. An image is removed by the tag Space station pulled; if you tagged it again
  yourself, it stays. Nothing is forced: an image Docker says is in use stays;
- images it built that no deployment uses, and stopped helper containers it left behind;
- networks of projects and shared networks that no longer exist, once nothing is connected to them.

It never removes volumes, and never anything of another Space station. When another Space station uses the same
Docker, it leaves pulled and untagged images alone, as the other one's rollback images would look unused; the System
page says so.

**Clean up now** on the System page shows what the cleanup would remove, with sizes, and removes it when you confirm.
It doesn't wait the 7 days: it removes every image Space station pulled that no container uses and no deployment would
roll back to now, plus images deployed before the upgrade that added the cleanup (it can't tell whether Space station
pulled those). Two options there reach the whole Docker host, and are off until you tick them: the build cache (see
[Build cache](#build-cache)), and untagged images from other Docker work, which includes images pulled by digest that
no container uses. The sizes are upper bounds: images share layers. Switch the daily run off with the **Automatic**
switch beside it; the page shows when the last automatic run was. Each run of the button, and each automatic run that
removed something, is in the audit log.

### When a disk is nearly full

A full disk stops databases, deploys and Space station itself, so it warns before: the System page shows an alert, and
you get a notification, once less than 10 GB or 10% of a disk is free, whichever is less. It is over once one and a half
times that is free. Space station watches two disks, or one when they are the same:

- **Data disk**: the one its data folder is on, with your volumes, the database and its backups. The Volumes page shows
  what each volume takes. To move the data to another disk, see
  [The data folder and volumes](#the-data-folder-and-volumes).
- **Docker disk**: the one Docker keeps its images and containers on. **Clean up now** on the System page removes the
  images Space station no longer uses, and offers the build cache and other untagged images. Tagged images of other
  Docker work are yours to remove.

Other disks, such as one that a service mounts a folder of, are not watched, and on ZFS the warning can come much later
([why](server-metrics.md#limits)). The same page has the server's CPU, memory
and temperature over the last 7 days; a server without a sensor, as most virtual machines are, shows no temperature.

## Upgrades

```bash
cd /opt/space-station
sudo git pull
sudo docker compose -f deploy/docker-compose.yml up -d --build
```

Your services and the proxy keep running while Space station restarts: they are separate containers. Before a database
migration, Space station copies its database to `backups/pre-migrate-<time>.db` in the data folder (see
[Backups](#backups)).

The upgrade that adds the automatic cleanup turns it on (see [Cleanup](#cleanup)); its first run is 10 minutes after
the start. It removes no pulled image for the first 7 days, as it starts counting at the upgrade, and never removes
images deployed before the upgrade on its own. Built images no deployment uses, leftover helper containers and
networks of deleted projects can go on that first run. To switch it off, use the **Automatic** switch under **Clean
up** on the System page.

### The published image

Every push to `main` also builds the image, for x86-64 and arm64, and publishes it to GitHub's container registry as
`ghcr.io/<owner>/space-station` (`.github/workflows/publish-image.yml`). Its tags: `1.<n>` for each build, where `<n>`
is the workflow's run number and only goes up; `1` for the newest `1.<n>`; and `latest`.

To run it instead of building on the server, use `deploy/docker-compose.image.yml`. It needs no clone of the
repository: copy it and `deploy/.env.example` (as `.env`, set up as in [4. Install](#4-install-space-station)) into one
folder of the server, and from that folder, to install and for every upgrade:

```bash
sudo docker compose -f docker-compose.image.yml pull
sudo docker compose -f docker-compose.image.yml up -d
```

It runs `ghcr.io/stasel/space-station:1`, the newest 1.x; set `SPACE_STATION_IMAGE` in `.env` to a fixed `1.<n>` to
upgrade only when you change it. Don't run both compose files: they create the same container.

A package on GitHub starts out private. Either make it public in its settings on GitHub, or sign the server in once
with `sudo docker login ghcr.io`, as a GitHub user who can read the repository and with a personal access token that
has `read:packages`.

## Backups

Everything Space station knows lives in its data folder, `/srv/space-station` (`SPACE_STATION_HOST_DATA_DIR`):

| Path                                      | What                                                                                                                                       |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `space-station.db`                        | SQLite database: projects, services, settings, deployment history, encrypted variables and keys.                                           |
| `master.key`                              | The key that decrypts every stored secret: variables, DNS tokens, the GitHub token, the notification channels' tokens.                     |
| `space-station.lock`                      | Empty. Held while Space station runs, so that a second one cannot use the same folder.                                                     |
| `backups/space-station-<date>.db`         | A consistent copy of the database every day, the newest 7 kept. A day's copy is never replaced.                                            |
| `backups/space-station-<date>T<time>Z.db` | A copy made with **Back up now** on the System page, e.g. before a risky change. The newest 7 are kept, counted apart from the daily ones. |
| `backups/pre-migrate-<time>.db`           | A copy made before each database migration (see [Upgrades](#upgrades)). Never removed by Space station.                                    |
| `deployments/`                            | Build and deploy logs.                                                                                                                     |
| `volumes/<name>`                          | The files of each service volume (see [The data folder and volumes](#the-data-folder-and-volumes)).                                        |

The System page lists the copies in `backups/`. It shows Space station's own path to them, `/data/backups`, which is
`/srv/space-station/backups` on the server (the Backups section's info button says so too). To copy them off the server,
use the archive command below. Space station keeps the database and its copies readable by root only, so a backup job
that reads them runs as root.

- **Store a copy of `master.key` apart from your backups**, for example in your password manager. The database
  copies contain the secrets encrypted with this key, so a stolen backup without the key reveals no secret values.
  But without the key, nobody (you included) can restore those secrets.

  ```bash
  sudo cat /srv/space-station/master.key
  ```

- To copy the data folder, the database copies in `backups/` included, into a dated archive that only root can read.
  It leaves out `master.key`: an archive with the key in it would open every secret, so the key only goes in its own
  copy (above). It also leaves out `volumes/`, your services' data (next point). Space station's live
  `space-station.db` keeps changing while it runs; the copies in `backups/` are consistent either way.

  ```bash
  sudo sh -c 'umask 077 && tar czf space-station-data-$(date +%F).tgz --exclude=./master.key --exclude=./volumes \
    -C /srv/space-station .'
  ```

- Your services' data lives in `volumes/<name>` in the same folder. Back it up with your usual tooling, like any
  folder, but stop a database first or use its own dump tool: files copied while it writes can be inconsistent. Space
  station doesn't back up service data on its own. A rollback restores a service's image and settings, never its
  volume data.

- To take a copy by hand, use the download button of the volume's row on the **Volumes** page: a `.tar.gz` of every
  file in the volume's folder, whoever owns it, with paths relative to the folder, named after the volume
  (`<name>-<date>-<time>.tar.gz`, UTC). It is read while the services keep running, so for a consistent copy of a
  database, stop the services that use the volume first (the confirmation names them). Secrets stored in the volume end
  up in the file, and every download is recorded in the audit log. To restore one, stop those services, then empty the
  volume and unpack the backup into it. This replaces everything in the volume, files newer than the backup included, so
  download a fresh backup first if you may want the current state back. Unpacked over the current files instead, the
  backup would leave every newer file in place, such as a database's newer log or data files, and the mix can be
  corrupt. The command reads the whole archive before it empties the folder, so a wrong file name or a damaged download
  leaves the volume as it is. On a new server, unpack it into `volumes/<name>` before the first deploy of the service
  that mounts it: a deploy uses a folder that is already there as it is. The command creates the folder when there is
  none yet.

  ```bash
  sudo sh -c 'mkdir -p /srv/space-station/volumes/<name> && cd /srv/space-station/volumes/<name> &&
    tar tzf "$OLDPWD/<file>.tar.gz" >/dev/null && find . -mindepth 1 -delete && tar xzf "$OLDPWD/<file>.tar.gz"'
  ```

To restore Space station itself from one of the copies in `backups/`, stop it, put the copy in place of `space-station.db`, and
start it again. This works the same for a daily copy, one made with Back up now and one made before a migration:
`<file>.db` is the copy's name, as the System page lists it (e.g. `space-station-2026-12-06.db`).

```bash
sudo docker stop space-station
sudo sh -c 'cd /srv/space-station && test -f backups/<file>.db &&
  d=before-restore-$(date +%F-%H%M%S) && mkdir "$d" && mv space-station.db* "$d"/ && cp -p backups/<file>.db space-station.db'
sudo docker start space-station
```

This moves the current `space-station.db` aside into a new `before-restore-<time>/` folder, together with its `space-station.db-wal`
and `space-station.db-shm`; when the copy's name is wrong, it changes nothing. The WAL and SHM files belong only to the
database they were written with: left next to the restored copy, SQLite would apply them to it and corrupt it. The
copies all use the same `master.key`, so leave the key as it is. In a new data folder, put your copy of the key back as
well (see Troubleshooting).

A copy doesn't know the deployments made after it, nor the services added after it. When Space station starts, it leaves
their containers as they are, since one of them may be what serves its service now. Of a service the copy knows, it
names each one that runs in its log (`docker logs space-station`) and numbers new deployments past them, so a new container
never takes one's name. Stop or remove those containers by hand once you no longer need them. Remove those of a
service the copy doesn't know before you add that service again: a deploy of it could fail on an old container's name.

## Troubleshooting

- **The certificate stays "pending" or shows an error.** The Domains page shows Caddy's own error message. Common
  causes: the token lacks the domain scopes, the domain's public DNS isn't at that provider, or Let's Encrypt's rate
  limits (use staging). **Re-apply** on the proxy card (**Retry** while it shows an error) makes the proxy request at
  once a certificate it does not have yet. For a renewal that fails, use **Restart** there: every hostname is down for
  a few seconds. A domain whose bare name is routed (`@`, e.g. Space station on `example.com`) needs a second
  certificate for that name, which the proxy requests only once a route uses it; the status stays pending until both
  are issued.
- **The proxy card says "The previous proxy was kept and is running again".** A new proxy container, for a new server
  LAN IP, ports or image, did not start, often because something else already listens on port 80 or 443 at that
  address. The old proxy keeps serving on its old address, with the current routes. Fix the cause and press
  **Retry**, or set the old address back. Space station does not stop the working proxy to try again by itself.
- **The proxy card says "The proxy's container is not running" or "… keeps restarting".** Space station looks at the
  container every minute, but does not start one that was stopped, as that may be on purpose: press **Retry**. One that
  keeps restarting crashes right after each start; the Caddy log on the card says why. **Retry** starts it afresh with
  the current configuration, which mends a configuration file a power cut left empty, for example. When it still does
  not start, the card shows Caddy's own error: fix the cause and press **Retry** again.
- **A service's hostname doesn't resolve on the LAN.** Check the wildcard record from section 2, and make sure your
  machine actually uses that DNS server. Browsers with DNS-over-HTTPS bypass it.
- **"Docker is not reachable"** on the System page. Check that Docker is running, that the socket is mounted
  (`/var/run/docker.sock`), and that Docker Engine is 29 or newer (API 1.44 is the minimum).
- **New networks fail with "could not find an available, non-overlapping IPv4 address pool".** Configure the address
  pools from section 1.
- **A deploy fails with "Cannot create the network … with the addresses …".** Another network took that block after
  the subnet was saved, or Docker refuses it: pick another one in the project's settings or on the Networks page
  ([Network addresses](#network-addresses)). A private names network is created later, when a container is
  activated: when that fails, the deploy goes on and the service reads Drifted. When the network was to get the upper
  half of the subnet, the message names those addresses and where the subnet is set: change it there, then recreate
  the network.
- **Space station doesn't start: "The master key … is missing", "… is damaged" or "… does not belong to this
  database".** At every start Space station checks that `master.key` is the key its database was encrypted with. It
  refuses to start rather than create a new key, which would leave the stored secrets unreadable. Save your copy of
  the key (see Backups) as `master.key` in the current directory, put it back and restart Space station:

  ```bash
  sudo sh -c 'umask 077 && cat > /srv/space-station/master.key' < master.key
  sudo docker restart space-station
  ```

  If `SPACE_STATION_MASTER_KEY_FILE` points elsewhere, copy the key there. If the key is lost, the secrets stored with it are
  lost too: restore a database copy made with a key you still have, or start over with a new data folder.

  A damaged key file is empty or cut short, after a power cut or a bad copy. When the message says that nothing is
  encrypted with it yet (a first start that was cut short), move the file away: the next start creates a new key.
- **Space station doesn't start: "Another Space station is running on the data folder …".** Only one can use a data
  folder: a second one would stop the first one's running deployments. Stop the other one, or give this one a folder of
  its own: `SPACE_STATION_HOST_DATA_DIR` in the `.env` of a Docker install (the message names the path inside the
  container), else `SPACE_STATION_DATA_DIR`.
- **"Volumes cannot be created: Docker finds no check file in …"** (or "another check file"). Docker does not find
  Space station's data folder at the path Space station gives it for volumes. Set `SPACE_STATION_HOST_DATA_DIR` in
  `deploy/.env` to the folder Compose mounts at `/data` (they are the same variable in `deploy/docker-compose.yml`,
  unless you changed the mount), then `up -d` again. See [The data folder and volumes](#the-data-folder-and-volumes).
- **"Volumes cannot be created: /data is the Docker volume …, not a folder of the server".** The compose file mounts a
  named Docker volume at `/data`. Mount the data folder of the server there instead, as `deploy/docker-compose.yml`
  does, and set `SPACE_STATION_HOST_DATA_DIR` to it. See [The data folder and volumes](#the-data-folder-and-volumes).
- **"The Docker volume … keeps its files in …, not in the volume's folder".** The volume was created for another path
  of the data folder (it was moved), or by hand. See "Moving the data folder" in
  [The data folder and volumes](#the-data-folder-and-volumes).
- **Objects Space station doesn't know about.** Space station only touches Docker objects labelled with its own
  instance id (`space-station.managed=true`, `space-station.instance=…`), and the images it pulled itself. Everything
  else on the host is left alone, so you can run other containers next to it, unless you tick one of the two options of
  **Clean up now** that reach the whole host (see [Cleanup](#cleanup)). Docker's build cache is shared by every build
  on the host, so the automatic cleanup leaves it to Docker's own garbage collection (see [Build cache](#build-cache)).
