import {
  isUnspecifiedIp,
  parseThemeColor,
  THEME_COLORS,
  THEME_LABELS,
  unspecifiedIpMessage,
} from '@space-station/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ExternalLink,
  KeyRound,
  Laptop,
  LocateFixed,
  Monitor,
  RotateCw,
  Save,
  TriangleAlert,
} from 'lucide-react'
import { useState } from 'react'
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
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { GlobalVariablesSection } from '@/features/global-variables'
import { AddressSummary } from '@/features/space-station-address'
import { dateTime, plural, timeAgo } from '@/lib/format'
import { GithubIcon } from '@/lib/icons'
import { applyTheme } from '@/lib/theme'
import { toastError } from '@/lib/toast-error'
import { toastLines } from '@/lib/toast-lines'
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
            <AppearanceSection />
            <ServerSection lanIp={settings.data.serverLanIp} />
            <AddressSection />
            <GlobalVariablesSection />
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
      onError: (e) => toastError(e),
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
          description: toastLines(failed),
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
              As with Pull and redeploy (Build and redeploy for a GitHub service) on a service's General tab:
              its applied settings, a fresh pull of its image (or a new build of its branch or pinned commit),
              and a short restart.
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

/**
 * Space station's own address, in short: it is set on the Domains page, next to the domains it can use, and this
 * links there.
 */
function AddressSection() {
  return (
    <Section
      title="Space station address"
      description="Space station's own name through the proxy, with HTTPS, e.g. station.example.com."
    >
      <Card>
        <CardContent>
          <AddressSummary />
        </CardContent>
      </Card>
    </Section>
  )
}

const NEW_TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new'

/**
 * The accent colour, for the whole server (the sign-in page included): one row of colour dots, named by their
 * tooltips and accessible names, no labels. Applied at once; a failed save puts the previous one back.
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
        toastError(e)
      },
    }),
  )
  return (
    <Section title="Accent colour" info="The same in every browser and on the sign-in page.">
      <RadioGroup
        aria-label="Accent colour"
        className="flex w-auto flex-wrap gap-2.5"
        value={state.data?.theme}
        onValueChange={(v) => setTheme.mutate({ color: parseThemeColor(v) })}
      >
        {THEME_COLORS.map((c) => (
          <Tooltip key={c}>
            <TooltipTrigger asChild>
              {/* data-theme on the dot: its own --primary paints it and its ring. The tooltip trigger sets its own
                  data-state on the dot, so the checked ring keys on aria-checked, which the radio keeps. after:inset-0
                  shrinks the generated radio's wider click area, which would reach into the next dot. */}
              <RadioGroupItem
                value={c}
                data-theme={c}
                aria-label={THEME_LABELS[c]}
                className="size-7 cursor-pointer border-0 bg-primary after:inset-0 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-foreground focus-visible:outline-offset-[5px] aria-checked:ring-2 aria-checked:ring-primary aria-checked:ring-offset-2 aria-checked:ring-offset-background dark:bg-primary"
              />
            </TooltipTrigger>
            <TooltipContent side="bottom">{THEME_LABELS[c]}</TooltipContent>
          </Tooltip>
        ))}
      </RadioGroup>
    </Section>
  )
}

/**
 * A fine-grained token (Contents: read, Metadata: read) for private repositories. Without one, public repositories
 * work and typing owner/ suggests that owner's repositories; a token adds its own repositories to the suggestions
 * (shown as soon as the Repository field is clicked) and GitHub's higher rate limit. It goes to the server once and
 * is stored encrypted; no API returns it.
 */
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
      onError: (e) => toastError(e),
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
      description="Build services from GitHub repositories. Public repositories work without a token, and typing owner/ suggests that owner's repositories. A token adds private repositories, lists yours as soon as you click the Repository field, and raises GitHub's rate limit."
    >
      <Card>
        <CardContent className="space-y-4">
          {status.isPending ? (
            <Loading />
          ) : connected ? (
            <>
              <div className="flex flex-wrap items-center gap-3 text-sm">
                <GithubIcon className="size-4 text-muted-foreground" />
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
