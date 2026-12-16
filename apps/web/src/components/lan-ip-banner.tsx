import { isUnspecifiedIp, unspecifiedIpMessage } from '@space-station/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { LocateFixed, Save, TriangleAlert } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'
import { InfoTip } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { plural } from '@/lib/format'
import { errorMessage, trpc } from '@/lib/trpc'
import { cn } from '@/lib/utils'

const DETAILS =
  "No server LAN IP is set, so the proxy's ports 80 and 443, and the host ports of services that name no address, are open on every network interface of the server, past ufw. Enter the address your LAN reaches the server on."

/** What settings.update accepts for the LAN IP, less the empty value and the unspecified addresses. */
const ipSchema = z.union([z.ipv4(), z.ipv6()])

/**
 * Asks for the server's LAN IP above every signed-in page while none is set: until then the proxy's ports and the
 * host ports that name no address are published on every interface of the server, which Docker opens past ufw.
 * Later hides it until the page is loaded again.
 */
export function LanIpBanner() {
  const settings = useQuery(trpc.settings.get.queryOptions())
  const [later, setLater] = useState(false)
  if (later || settings.data?.serverLanIp !== '') return null
  return <LanIpPrompt onLater={() => setLater(true)} />
}

/** `field`: the error is about the address in the input (not, say, a failed detection), which marks it invalid. */
type Note = { text: string; error: boolean; field?: boolean }

function LanIpPrompt({ onLater }: { onLater: () => void }) {
  const id = useId()
  const ref = useRef<HTMLElement>(null)
  const qc = useQueryClient()
  const navigate = useNavigate()
  const [ip, setIp] = useState('')
  // the detection result or what is wrong, in a live region so a screen reader hears it
  const [note, setNote] = useState<Note | null>(null)
  const detect = useMutation(
    trpc.settings.detectLanIp.mutationOptions({
      onMutate: () => setNote({ text: 'Detecting the address…', error: false }),
      onSuccess: (r) => {
        setIp(r.ip)
        setNote({
          text: `Detected ${r.ip}. Check that your LAN reaches the server on it, then save.`,
          error: false,
        })
      },
      onError: (e) => setNote({ text: errorMessage(e), error: true }),
    }),
  )
  const update = useMutation(
    trpc.settings.update.mutationOptions({
      onMutate: () => setNote(null),
      onSuccess: (r, vars) => {
        const saved = vars.serverLanIp ?? ''
        // Docker fixed their addresses when it created their containers: Settings lists them, with a redeploy
        const stale = r.rebind.length
        // usually every interface; an address set earlier and cleared again leaves some on that address
        const where = r.rebind.every((s) => s.boundTo.every((at) => at === ''))
          ? 'on every interface'
          : 'where they were'
        toast.success(`Server LAN IP set to ${saved}`, {
          description: stale
            ? `${plural(stale, 'service')} ${stale === 1 ? 'keeps its' : 'keep their'} host ports ${where} until redeployed.`
            : undefined,
          action: stale
            ? { label: 'Settings', onClick: () => void navigate({ to: '/settings' }) }
            : undefined,
        })
        keepFocus(ref.current)
        // the services still on their old address, for the Settings page (the live refetch follows)
        qc.setQueryData(trpc.settings.staleHostPorts.queryKey(), r.rebind)
        // at once: the prompt goes away with this
        qc.setQueryData(trpc.settings.get.queryKey(), (s) => s && { ...s, serverLanIp: saved })
      },
      onError: (e) => setNote({ text: errorMessage(e), error: true, field: true }),
    }),
  )
  const busy = detect.isPending || update.isPending
  const save = () => {
    const next = ip.trim()
    if (!ipSchema.safeParse(next).success)
      setNote({ text: 'Enter an IPv4 or IPv6 address, like 192.168.1.10.', error: true, field: true })
    // 0.0.0.0, :: or another spelling of them means every interface, which is what the prompt is there to change
    else if (isUnspecifiedIp(next)) setNote({ text: unspecifiedIpMessage(next), error: true, field: true })
    else update.mutate({ serverLanIp: next })
  }
  const later = () => {
    keepFocus(ref.current)
    onLater()
  }
  const invalid = note?.field === true && !busy
  return (
    <section
      ref={ref}
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-text`}
      className="shrink-0 border-warning/25 border-b bg-warning/8 px-4 py-3"
    >
      <div className="flex gap-2.5">
        <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          {/* the warning is the title, in one sentence; why and what to do are behind the info button, and stay the
              banner's description for screen readers */}
          <div className="flex items-center gap-1">
            <p id={`${id}-title`} className="font-medium text-sm text-warning leading-snug">
              Host ports and the proxy listen on every interface, past ufw
            </p>
            <InfoTip label="About this warning" text={DETAILS} />
          </div>
          <p id={`${id}-text`} className="sr-only">
            {DETAILS}
          </p>
          <form
            className="mt-2 flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              if (!busy) save()
            }}
          >
            <Label htmlFor={`${id}-ip`} className="text-warning">
              Server LAN IP
            </Label>
            <Input
              id={`${id}-ip`}
              className="h-8 w-44 font-mono"
              placeholder="192.168.1.10"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={invalid || undefined}
              aria-describedby={`${id}-note`}
              value={ip}
              onChange={(e) => {
                setIp(e.target.value)
                if (note?.error) setNote(null)
              }}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              // not `disabled` while it runs: that would drop the keyboard focus
              aria-disabled={busy || undefined}
              className={cn(busy && 'opacity-50')}
              onClick={() => !busy && detect.mutate()}
            >
              {detect.isPending ? <Spinner /> : <LocateFixed />}
              Detect
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={!ip.trim()}
              aria-disabled={busy || undefined}
              className={cn(busy && 'opacity-50')}
            >
              {update.isPending ? <Spinner /> : <Save />}
              Save
            </Button>
            <Button type="button" size="sm" variant="ghost" className="text-warning" onClick={later}>
              Later
            </Button>
          </form>
          <p
            id={`${id}-note`}
            aria-live="polite"
            className={cn(
              'whitespace-pre-line text-xs',
              note && 'mt-2',
              note?.error ? 'text-destructive' : 'text-warning/85',
            )}
          >
            {note?.text}
          </p>
        </div>
      </div>
    </section>
  )
}

/**
 * Before the prompt goes away: if the keyboard focus is in it (or fell to the page), hand it to the page's main
 * landmark instead of losing it.
 */
function keepFocus(prompt: HTMLElement | null): void {
  const main = prompt?.closest('main')
  const active = document.activeElement
  if (!prompt || !main || !(prompt.contains(active) || active === document.body)) return
  main.tabIndex = -1
  main.focus({ preventScroll: true })
  main.addEventListener('blur', () => main.removeAttribute('tabindex'), { once: true })
}
