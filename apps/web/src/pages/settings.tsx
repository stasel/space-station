import {
  APEX,
  hostnameFor,
  isUnspecifiedIp,
  LABEL_RE,
  parseThemeColor,
  THEME_COLORS,
  THEME_LABELS,
  unspecifiedIpMessage,
} from '@space-station/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  ExternalLink,
  FolderGit2,
  KeyRound,
  Laptop,
  LocateFixed,
  Monitor,
  RotateCw,
  Save,
  TriangleAlert,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog, Loading } from '@/components/common'
import { PageBody, PageHeader, PageTitle, Section } from '@/components/page'
import { TonePill } from '@/components/status'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { dateTime, plural, timeAgo } from '@/lib/format'
import { publicUrl } from '@/lib/public-url'
import { applyTheme } from '@/lib/theme'
import { errorMessage, trpc, trpcClient } from '@/lib/trpc'

export function SettingsPage() {
  const settings = useQuery(trpc.settings.get.queryOptions())
  return (
    <>
      <PageHeader crumbs={[{ label: 'Settings' }]} />
      <PageBody>
        <PageTitle title="Settings" />
        {settings.isPending ? (
          <Loading />
        ) : settings.error ? (
          <p className="text-destructive text-sm">{errorMessage(settings.error)}</p>
        ) : (
          <>
            <ServerSection lanIp={settings.data.serverLanIp} />
            <PanelAddressSection
              current={settings.data.panelRoute}
              port={settings.data.panelPort}
              lanIp={settings.data.serverLanIp}
            />
            <AppearanceSection />
            <GithubSection />
            <PasswordSection />
            <SessionsSection />
          </>
        )}
      </PageBody>
    </>
  )
}

function ServerSection({ lanIp }: { lanIp: string }) {
  // What is typed, null while it is untouched (or back at the stored value): an untouched field follows the stored
  // value, which the LAN IP banner or another tab can change while this form is open.
  const [ipEdit, setIpEdit] = useState<string | null>(null)
  const [ipError, setIpError] = useState<string | null>(null)
  const ip = ipEdit ?? lanIp
  const editIp = (v: string) => {
    setIpEdit(v === lanIp ? null : v)
    setIpError(null)
  }
  const qc = useQueryClient()
  const update = useMutation(
    trpc.settings.update.mutationOptions({
      onSuccess: (r, vars) => {
        toast.success('Saved')
        // at once, so the field shows what was saved (the live refetch follows)
        qc.setQueryData(trpc.settings.get.queryKey(), (s) => s && { ...s, ...vars })
        // the edit that was saved, unless typed on since
        setIpEdit((e) => (e?.trim() === vars.serverLanIp ? null : e))
        // the services still on the old address, at once (the live refetch follows)
        if (vars.serverLanIp !== undefined) qc.setQueryData(trpc.settings.staleHostPorts.queryKey(), r.rebind)
      },
    }),
  )
  const detect = useMutation(
    trpc.settings.detectLanIp.mutationOptions({
      onSuccess: (r) => editIp(r.ip),
      onError: (e) => toast.error(errorMessage(e)),
    }),
  )
  const changes = ip.trim() !== lanIp ? { serverLanIp: ip.trim() } : {}
  const dirty = changes.serverLanIp !== undefined
  return (
    <Section title="Server" description="Used for host ports and DNS checks.">
      <Card>
        <CardContent>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              // empty already means every interface: 0.0.0.0 or :: would only hide the warnings about it
              if (changes.serverLanIp && isUnspecifiedIp(changes.serverLanIp))
                setIpError(unspecifiedIpMessage(changes.serverLanIp))
              else update.mutate(changes)
            }}
          >
            <FieldGroup>
              <Field data-invalid={!!ipError}>
                <FieldLabel htmlFor="lan-ip">Server LAN IP</FieldLabel>
                <div className="flex gap-2">
                  <Input
                    id="lan-ip"
                    className="max-w-xs font-mono"
                    placeholder="192.168.1.10"
                    aria-invalid={!!ipError || undefined}
                    value={ip}
                    onChange={(e) => editIp(e.target.value)}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    disabled={detect.isPending}
                    onClick={() => detect.mutate()}
                  >
                    {detect.isPending ? <Spinner /> : <LocateFixed />}
                    Detect
                  </Button>
                </div>
                <FieldDescription>
                  The proxy's ports 80 and 443 bind to this address, and your LAN DNS should point your
                  domains here. Ports a service exposes on the host bind to it too, unless the service names
                  another address; Docker sets that when it creates the container, so running services move to
                  a new address when they are next deployed. Empty means every interface, past ufw. On Docker
                  Desktop, Detect finds the VM's address, not your Mac's.
                </FieldDescription>
                {ipError && <FieldError>{ipError}</FieldError>}
              </Field>
              {update.error && (
                <FieldError className="whitespace-pre-line">{errorMessage(update.error)}</FieldError>
              )}
              <div>
                <Button type="submit" disabled={!dirty || update.isPending}>
                  {update.isPending ? <Spinner /> : <Save />}
                  Save
                </Button>
              </div>
            </FieldGroup>
          </form>
          <StaleHostPortsNotice lanIp={lanIp} />
        </CardContent>
      </Card>
    </Section>
  )
}

/**
 * Services whose containers still publish host ports on an earlier LAN IP: Docker set the address when it created
 * them. A redeploy gives each a new container on the current address.
 */
function StaleHostPortsNotice({ lanIp }: { lanIp: string }) {
  const stale = useQuery(trpc.settings.staleHostPorts.queryOptions())
  const [confirm, setConfirm] = useState(false)
  const services = stale.data ?? []
  const running = services.filter((s) => s.running)
  const redeploy = useMutation({
    mutationFn: async (ids: string[]) => {
      const failed: string[] = []
      for (const id of ids) {
        try {
          await trpcClient.services.redeploy.mutate({ id })
        } catch (e) {
          const s = services.find((x) => x.id === id)
          failed.push(`${s ? `${s.projectSlug}/${s.slug}` : id}: ${errorMessage(e)}`)
        }
      }
      return failed
    },
    onSuccess: (failed, ids) => {
      setConfirm(false)
      if (failed.length)
        toast.error(`${failed.length} of ${ids.length} redeploys did not start`, {
          description: failed.join('\n'),
        })
      else toast.success(`Redeploying ${plural(ids.length, 'service')}`)
    },
  })
  if (services.length === 0) return null
  const where = (ips: string[]) => ips.map((a) => a || 'every interface').join(', ')
  const target = lanIp || 'every interface'
  return (
    <Alert variant="warning" className="mt-6">
      <TriangleAlert />
      <AlertTitle>
        {plural(services.length, 'service')} still {services.length === 1 ? 'publishes' : 'publish'} host
        ports on an earlier address
      </AlertTitle>
      <AlertDescription>
        <p>
          Docker set the address when it created their containers, so they keep it until they are redeployed.
        </p>
        <ul className="my-1 space-y-0.5">
          {services.map((s) => (
            <li key={s.id}>
              <span className="font-mono">
                {s.projectSlug}/{s.slug}
              </span>{' '}
              on {where(s.boundTo)}
              {!s.running && ' (stopped: redeploy it when you start it again)'}
            </li>
          ))}
        </ul>
        {running.length > 0 && (
          <Button
            size="sm"
            variant="outline"
            className="mt-1"
            disabled={redeploy.isPending}
            onClick={() => setConfirm(true)}
          >
            {redeploy.isPending ? <Spinner /> : <RotateCw />}
            Redeploy {plural(running.length, 'service')}
          </Button>
        )}
      </AlertDescription>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Redeploy ${plural(running.length, 'service')}?`}
        description={
          <>
            <p>
              Each gets a new container with its host ports on {target}:{' '}
              {running.map((s) => `${s.projectSlug}/${s.slug}`).join(', ')}.
            </p>
            <p>
              As with Redeploy on a service: its applied settings, a fresh pull of its image (or the newest
              commit of its branch), and a short restart.
            </p>
          </>
        }
        confirmLabel="Redeploy"
        destructive={false}
        pending={redeploy.isPending}
        onConfirm={() => redeploy.mutate(running.map((s) => s.id))}
      />
    </Alert>
  )
}

/** The panel's own hostname through the proxy. The Domains page shows it too. */
export function PanelAddressSection({
  current,
  port,
  lanIp,
}: {
  current: { domainId: string; subdomain: string } | null
  port: number
  lanIp: string
}) {
  const domains = useQuery(trpc.domains.list.queryOptions())
  // the proxy's ports, for its addresses when they are not 443 and 80
  const caddy = useQuery(trpc.domains.caddy.queryOptions())
  const [domainId, setDomainId] = useState(current?.domainId ?? '')
  const [sub, setSub] = useState(current?.subdomain ?? 'station')
  const [confirm, setConfirm] = useState<'use' | 'remove' | null>(null)
  useEffect(() => {
    if (!domainId && domains.data?.[0]) setDomainId(domains.data[0].id)
  }, [domains.data, domainId])
  const set = useMutation(
    trpc.domains.setPanelRoute.mutationOptions({ onError: (e) => toast.error(errorMessage(e)) }),
  )
  const domain = domains.data?.find((d) => d.id === domainId)
  const currentDomain = domains.data?.find((d) => d.id === current?.domainId)
  const subOk = sub === APEX || LABEL_RE.test(sub)
  const currentHost = current && currentDomain ? hostnameFor(current.subdomain, currentDomain.name) : null
  const nextHost = domain && subOk ? hostnameFor(sub, domain.name) : null
  // The panel and the proxy stop answering on the old hostname at once, so a tab that uses it is cut off.
  const viaPanelHost = currentHost !== null && window.location.hostname === currentHost
  const direct = `http://${lanIp || '<server-ip>'}:${port}`

  const apply = (route: { domainId: string; subdomain: string } | null) => {
    const scheme = route ? (domains.data?.find((d) => d.id === route.domainId)?.scheme ?? 'https') : null
    // decided now: once the route changes, the settings refetch (if it still gets through) says otherwise
    const moveTab = viaPanelHost
    set.mutate(
      { route },
      {
        onSuccess: (r) => {
          setConfirm(null)
          if (!r.hostname) {
            toast.success('Space station hostname removed', {
              description: moveTab ? `Space station is on ${direct}.` : undefined,
            })
            return
          }
          if (moveTab && r.hostname !== window.location.hostname) {
            toast.success(`Space station answers on ${r.hostname}`, {
              description: 'Opening it in this tab…',
            })
            // the proxy takes its new config in the background: give it a moment. The same page, on the new host.
            const page = window.location.pathname
            const to = `${publicUrl(scheme ?? 'https', r.hostname, caddy.data)}${page}`
            window.setTimeout(() => window.location.assign(to), 2000)
            return
          }
          toast.success(`Space station answers on ${r.hostname}`)
        },
      },
    )
  }
  const onUse = () =>
    viaPanelHost && nextHost !== currentHost ? setConfirm('use') : apply({ domainId, subdomain: sub })
  const onRemove = () => (viaPanelHost ? setConfirm('remove') : apply(null))

  const fallback = (
    <p>
      If it does not load, Space station is still on <span className="font-mono">{direct}</span>. When
      SPACE_STATION_BIND_IP keeps that port to the server itself, use an SSH tunnel:{' '}
      <span className="font-mono">
        ssh -L {port}:127.0.0.1:{port} {'<server>'}
      </span>
      , then <span className="font-mono">http://localhost:{port}</span>.
    </p>
  )
  const notReady: string[] = []
  if (domain && domain.certMode !== 'http' && domain.certStatus !== 'issued')
    notReady.push(
      `The certificate for ${domain.name} is not issued yet${domain.certError ? ` (${domain.certError})` : ''}, so the new address may not load.`,
    )
  // the bare domain is not covered by *.domain: the proxy requests its own certificate once a route uses it
  if (
    domain &&
    domain.certMode !== 'http' &&
    nextHost === domain.name &&
    currentHost !== domain.name &&
    !domain.routes.some((r) => r.hostname === domain.name && r.live)
  )
    notReady.push(
      `${domain.name} needs a certificate of its own, separate from *.${domain.name}. The proxy requests it only after the move, so the new address may not load for a minute or so. Your LAN DNS must also answer for ${domain.name} itself, not only for its subdomains.`,
    )
  if (domain?.dnsCheckOk === false)
    notReady.push(`The last DNS check of ${domain.name} failed: ${domain.dnsCheckMessage ?? 'no answer'}`)

  return (
    <Section
      title="Space station address"
      description="Give Space station its own hostname through the proxy, with HTTPS. Until then it is reachable on its port only."
    >
      <Card>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground">Now:</span>
            {currentHost && currentDomain ? (
              <a
                className="font-mono text-primary hover:underline"
                href={publicUrl(currentDomain.scheme, currentHost, caddy.data)}
              >
                {publicUrl(currentDomain.scheme, currentHost, caddy.data)}
              </a>
            ) : (
              <span className="font-mono">
                http://{'<server-ip>'}:{port}
              </span>
            )}
          </div>
          {domains.data?.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              <Link to="/domains" className="text-primary hover:underline">
                Add a domain
              </Link>{' '}
              first.
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Input
                className="h-8 w-36 font-mono"
                aria-label="Space station subdomain"
                value={sub}
                aria-invalid={!subOk}
                onChange={(e) => setSub(e.target.value.trim().toLowerCase())}
              />
              <span className="text-muted-foreground">.</span>
              <Select value={domainId} onValueChange={setDomainId}>
                <SelectTrigger size="sm" className="min-w-44 font-mono" aria-label="Space station domain">
                  <SelectValue placeholder="domain" />
                </SelectTrigger>
                <SelectContent>
                  {domains.data?.map((d) => (
                    <SelectItem key={d.id} value={d.id} className="font-mono">
                      {d.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button size="sm" disabled={!domain || !subOk || set.isPending} onClick={onUse}>
                {set.isPending && <Spinner />}
                Use {domain ? hostnameFor(sub || '…', domain.name) : ''}
              </Button>
              {current && (
                <Button
                  size="sm"
                  variant="ghost"
                  // until the domains are known, it cannot tell whether this tab uses the hostname
                  disabled={set.isPending || !domains.data}
                  onClick={onRemove}
                >
                  Remove
                </Button>
              )}
            </div>
          )}
          {!lanIp && (
            <p className="flex items-start gap-1.5 text-warning text-xs">
              <TriangleAlert className="mt-px size-3.5 shrink-0" />
              No server LAN IP is set in Settings, so the proxy, and Space station's hostname with it, answers
              on every interface of the server, past ufw.
            </p>
          )}
          <p className="text-muted-foreground text-xs">
            Browsers share cookies between ports of one address, so on http://ip:{port} other services on the
            same IP could read Space station's session. Space station's own HTTPS hostname keeps its session
            cookie to itself.
          </p>
        </CardContent>
      </Card>
      <ConfirmDialog
        open={confirm === 'use'}
        onOpenChange={(open) => !open && setConfirm(null)}
        title={`Move Space station to ${nextHost ?? 'the new hostname'}?`}
        description={
          <>
            <p>
              This tab uses <span className="font-mono">{currentHost}</span>. Once you confirm, Space station
              stops answering there, and this tab moves to{' '}
              <span className="font-mono">
                {domain && nextHost && publicUrl(domain.scheme, nextHost, caddy.data)}
              </span>
              , where you sign in again.
            </p>
            {notReady.map((n) => (
              <p key={n} className="text-warning">
                {n}
              </p>
            ))}
            {fallback}
          </>
        }
        confirmLabel="Move"
        destructive={false}
        pending={set.isPending}
        onConfirm={() => apply({ domainId, subdomain: sub })}
      />
      <ConfirmDialog
        open={confirm === 'remove'}
        onOpenChange={(open) => !open && setConfirm(null)}
        title="Remove Space station's hostname?"
        description={
          <>
            <p>
              This tab uses <span className="font-mono">{currentHost}</span>, which stops working once you
              confirm: the proxy drops it and Space station refuses it.
            </p>
            {fallback}
          </>
        }
        confirmLabel="Remove"
        pending={set.isPending}
        onConfirm={() => apply(null)}
      />
    </Section>
  )
}

const NEW_TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new'

/**
 * A fine-grained token (Contents: read, Metadata: read) for private repositories and the repository picker.
 * It goes to the server once and is stored encrypted; no API returns it.
 */
/**
 * The accent colour, for the whole server (the sign-in page included). Applied at once; a failed save puts the
 * previous one back.
 */
function AppearanceSection() {
  const qc = useQueryClient()
  const key = trpc.auth.state.queryKey()
  const state = useQuery({ ...trpc.auth.state.queryOptions(), staleTime: 5_000 })
  const setTheme = useMutation(
    trpc.settings.setTheme.mutationOptions({
      onMutate: ({ color }) => {
        const prev = qc.getQueryData(key)
        qc.setQueryData(key, (s) => s && { ...s, theme: color })
        applyTheme(color)
        return { prev }
      },
      onError: (e, _vars, context) => {
        if (context?.prev) {
          qc.setQueryData(key, context.prev)
          applyTheme(context.prev.theme)
        }
        toast.error(errorMessage(e))
      },
    }),
  )
  return (
    <Section
      title="Appearance"
      description="The accent colour of Space station, the same in every browser and on the sign-in page."
    >
      <Card>
        <CardContent>
          <RadioGroup
            aria-label="Accent colour"
            className="grid grid-cols-2 gap-2 sm:grid-cols-4"
            value={state.data?.theme}
            onValueChange={(v) => setTheme.mutate({ color: parseThemeColor(v) })}
          >
            {THEME_COLORS.map((c) => (
              // data-theme on the card: its own --primary paints the dot and the checked border
              <label
                key={c}
                data-theme={c}
                className="flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2.5 has-[[data-state=checked]]:border-primary has-[[data-state=checked]]:bg-primary/10"
              >
                <RadioGroupItem value={c} />
                <span aria-hidden="true" className="size-3.5 shrink-0 rounded-full bg-primary" />
                <span className="text-sm">{THEME_LABELS[c]}</span>
              </label>
            ))}
          </RadioGroup>
        </CardContent>
      </Card>
    </Section>
  )
}

function GithubSection() {
  const status = useQuery(trpc.github.status.queryOptions())
  const [token, setToken] = useState('')
  const [replacing, setReplacing] = useState(false)
  const [confirmDisconnect, setConfirmDisconnect] = useState(false)
  const connect = useMutation(
    trpc.github.connect.mutationOptions({
      onSuccess: (r) => {
        toast.success(`Connected to GitHub as ${r.login}`)
        setToken('')
        setReplacing(false)
      },
    }),
  )
  const disconnect = useMutation(
    trpc.github.disconnect.mutationOptions({
      onSuccess: () => {
        toast.success('GitHub disconnected')
        setConfirmDisconnect(false)
      },
      onError: (e) => toast.error(errorMessage(e)),
    }),
  )
  const connected = status.data?.connected ?? false
  const form = (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault()
        if (token.trim()) connect.mutate({ token: token.trim() })
      }}
    >
      <ol className="list-decimal space-y-1 pl-5 text-muted-foreground text-sm">
        <li>
          On GitHub, create a{' '}
          <a
            href={NEW_TOKEN_URL}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-0.5 text-primary hover:underline"
          >
            fine-grained personal access token
            <ExternalLink className="size-3" />
          </a>
          .
        </li>
        <li>Repository access: all repositories, or only the ones Space station should build.</li>
        <li>
          Repository permissions: <span className="text-foreground">Contents: Read-only</span>. GitHub adds
          Metadata: Read-only by itself. Nothing else is needed.
        </li>
        <li>
          Pick an expiry date. When the token expires, builds of private repositories fail until you paste a
          new one.
        </li>
      </ol>
      <Field data-invalid={!!connect.error}>
        <FieldLabel htmlFor="gh-token">Token</FieldLabel>
        <div className="flex max-w-xl gap-2">
          <Input
            id="gh-token"
            type="password"
            autoComplete="off"
            spellCheck={false}
            className="font-mono"
            placeholder="github_pat_…"
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
          <Button type="submit" disabled={token.trim().length < 20 || connect.isPending}>
            {connect.isPending ? <Spinner /> : <KeyRound />}
            Connect
          </Button>
          {replacing && (
            <Button type="button" variant="ghost" onClick={() => setReplacing(false)}>
              Cancel
            </Button>
          )}
        </div>
        {connect.error ? (
          <FieldError>{errorMessage(connect.error)}</FieldError>
        ) : (
          <FieldDescription>
            Space station checks the token with GitHub, then stores it encrypted. It is never shown again.
          </FieldDescription>
        )}
      </Field>
    </form>
  )
  return (
    <Section
      title="GitHub"
      description="Build services from GitHub repositories. Public ones work without a token; a token adds private repositories and the repository picker."
    >
      <Card>
        <CardContent className="space-y-4">
          {status.isPending ? (
            <Loading />
          ) : connected ? (
            <>
              <div className="flex flex-wrap items-center gap-3 text-sm">
                <FolderGit2 className="size-4 text-muted-foreground" />
                <span>
                  Connected as <span className="font-mono">{status.data?.login ?? 'unknown'}</span>
                </span>
                <TonePill tone="success">token stored</TonePill>
                <div className="ml-auto flex gap-2">
                  {!replacing && (
                    <Button size="sm" variant="outline" onClick={() => setReplacing(true)}>
                      Replace token
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" onClick={() => setConfirmDisconnect(true)}>
                    Disconnect
                  </Button>
                </div>
              </div>
              {replacing && form}
            </>
          ) : (
            form
          )}
        </CardContent>
      </Card>
      <ConfirmDialog
        open={confirmDisconnect}
        onOpenChange={setConfirmDisconnect}
        title="Disconnect GitHub?"
        description="Space station forgets the token. Builds of private repositories fail until you connect again; public repositories keep working. Revoke the token on GitHub too if you no longer need it."
        confirmLabel="Disconnect"
        pending={disconnect.isPending}
        onConfirm={() => disconnect.mutate()}
      />
    </Section>
  )
}

function PasswordSection() {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const qc = useQueryClient()
  const change = useMutation(
    trpc.auth.changePassword.mutationOptions({
      onSuccess: (r) => {
        toast.success('Password changed', {
          description: r.revoked ? `${r.revoked} other sessions signed out` : undefined,
        })
        // the sessions it signed out leave the list below (no live event says so)
        void qc.invalidateQueries({ queryKey: trpc.auth.sessions.queryKey() })
        setCurrent('')
        setNext('')
        setConfirm('')
      },
    }),
  )
  const mismatch = confirm !== '' && next !== confirm
  return (
    <Section title="Password">
      <Card>
        <CardContent>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              if (next.length >= 10 && next === confirm) change.mutate({ current, next })
            }}
          >
            <FieldGroup className="max-w-sm">
              <Field>
                <FieldLabel htmlFor="pw-current">Current password</FieldLabel>
                <Input
                  id="pw-current"
                  type="password"
                  autoComplete="current-password"
                  value={current}
                  onChange={(e) => setCurrent(e.target.value)}
                />
              </Field>
              <Field data-invalid={next !== '' && next.length < 10}>
                <FieldLabel htmlFor="pw-next">New password</FieldLabel>
                <Input
                  id="pw-next"
                  type="password"
                  autoComplete="new-password"
                  value={next}
                  onChange={(e) => setNext(e.target.value)}
                />
                <FieldDescription>At least 10 characters. Other sessions are signed out.</FieldDescription>
              </Field>
              <Field data-invalid={mismatch}>
                <FieldLabel htmlFor="pw-confirm">Repeat new password</FieldLabel>
                <Input
                  id="pw-confirm"
                  type="password"
                  autoComplete="new-password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                />
                {mismatch && <FieldError>The passwords differ</FieldError>}
              </Field>
              {change.error && <FieldError>{errorMessage(change.error)}</FieldError>}
              <div>
                <Button
                  type="submit"
                  disabled={!current || next.length < 10 || next !== confirm || change.isPending}
                >
                  {change.isPending && <Spinner />}
                  Change password
                </Button>
              </div>
            </FieldGroup>
          </form>
        </CardContent>
      </Card>
    </Section>
  )
}

function SessionsSection() {
  const sessions = useQuery(trpc.auth.sessions.queryOptions())
  const revoke = useMutation(
    trpc.auth.revokeOtherSessions.mutationOptions({
      onSuccess: (r) => {
        toast.success(`${r.revoked} session${r.revoked === 1 ? '' : 's'} signed out`)
        void sessions.refetch()
      },
    }),
  )
  const others = (sessions.data ?? []).filter((s) => !s.current).length
  return (
    <Section
      title="Sessions"
      description="Browsers signed in to Space station."
      actions={
        <Button
          size="sm"
          variant="outline"
          disabled={others === 0 || revoke.isPending}
          onClick={() => revoke.mutate()}
        >
          Sign out other sessions
        </Button>
      }
    >
      <Card className="py-0">
        <ul className="divide-y">
          {sessions.data?.map((s, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: sessions carry no public id
            <li key={i} className="flex items-center gap-3 px-4 py-3 text-sm">
              {/mobile|iphone|android/i.test(s.userAgent ?? '') ? (
                <Laptop className="size-4 text-muted-foreground" />
              ) : (
                <Monitor className="size-4 text-muted-foreground" />
              )}
              <div className="min-w-0 flex-1">
                <div className="truncate">{browserName(s.userAgent)}</div>
                <div className="text-muted-foreground text-xs">
                  {s.ip} · signed in {dateTime(s.createdAt)}
                </div>
              </div>
              {s.current ? (
                <TonePill tone="success">this browser</TonePill>
              ) : (
                <span className="text-muted-foreground text-xs">active {timeAgo(s.lastSeenAt)}</span>
              )}
            </li>
          ))}
        </ul>
      </Card>
    </Section>
  )
}

function browserName(ua: string | null): string {
  if (!ua) return 'Unknown browser'
  // on iOS every browser is WebKit and says Safari: Chrome, Firefox and Edge add CriOS, FxiOS and EdgiOS
  const browser = /Edg\/|EdgA\/|EdgiOS\//.test(ua)
    ? 'Edge'
    : /Firefox\/|FxiOS\//.test(ua)
      ? 'Firefox'
      : /Chrome\/|CriOS\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser'
  // iOS says "like Mac OS X", so before macOS. iPadOS sends the Mac's user agent by default: it reads as macOS.
  const os = /iPhone|iPad|iPod/.test(ua)
    ? 'iOS'
    : /Mac OS X/.test(ua)
      ? 'macOS'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Android/.test(ua)
          ? 'Android'
          : /Linux/.test(ua)
            ? 'Linux'
            : ''
  return os ? `${browser} on ${os}` : browser
}
