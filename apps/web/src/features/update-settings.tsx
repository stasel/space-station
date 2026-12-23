/**
 * Settings → Updates: how often Space station checks the services for updates (engine/updates.ts on the server), the
 * hour at which services that update automatically are updated, and the last check with Check now. The hour is saved
 * with the browser's time zone, so 04:00 is 04:00 where the admin is, not in the server's zone (UTC in a container).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Loading } from '@/components/common'
import { Section } from '@/components/page'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { timeAgo } from '@/lib/format'
import { toastError } from '@/lib/toast-error'
import { errorMessage, trpc } from '@/lib/trpc'
import { CHECK_INTERVALS, hourLabel, lastCheckText } from '@/lib/updates'

const HOURS = Array.from({ length: 24 }, (_, h) => h)

export function UpdateSettingsSection() {
  const qc = useQueryClient()
  const settings = useQuery(trpc.updates.settings.queryOptions())
  const save = useMutation(
    trpc.updates.setSettings.mutationOptions({
      onSuccess: (_r, vars) => {
        // at once, so the selects show what was saved rather than the old value until the live refetch comes (later,
        // or not at all while the live connection is down)
        qc.setQueryData(
          trpc.updates.settings.queryKey(),
          (s) => s && { ...s, ...vars, savedTimeZone: vars.timeZone ?? s.savedTimeZone },
        )
        toast.success('Saved')
      },
      onError: (e) => toastError(e),
    }),
  )
  const checkAll = useMutation(
    trpc.updates.checkAll.mutationOptions({
      onSuccess: (r) => toast.success(`Checked ${lastCheckText(r)}`),
      onError: (e) => toastError(e),
    }),
  )
  const s = settings.data
  return (
    <Section
      title="Updates"
      info="Space station asks the registries whether the tags of the services name a newer image, and GitHub whether their branches have a newer commit, without pulling anything. A service's General tab has its Update button and its Update automatically switch. Private images are not checked."
    >
      <Card>
        <CardContent>
          {settings.isPending ? (
            <Loading />
          ) : !s ? (
            <p className="text-destructive text-sm">{errorMessage(settings.error)}</p>
          ) : (
            <FieldGroup>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field>
                  <FieldLabel htmlFor="update-check-hours">Check for updates</FieldLabel>
                  <Select
                    value={String(s.checkHours)}
                    onValueChange={(v) => save.mutate({ checkHours: Number(v) })}
                  >
                    <SelectTrigger id="update-check-hours" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {CHECK_INTERVALS.map((i) => (
                        <SelectItem key={i.hours} value={String(i.hours)}>
                          {i.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field>
                  <FieldLabel htmlFor="auto-update-hour">Automatic updates at</FieldLabel>
                  <Select
                    value={String(s.autoHour)}
                    onValueChange={(v) =>
                      save.mutate({
                        autoHour: Number(v),
                        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                      })
                    }
                  >
                    <SelectTrigger
                      id="auto-update-hour"
                      className="w-full"
                      aria-describedby="auto-update-zone"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {HOURS.map((h) => (
                        <SelectItem key={h} value={String(h)}>
                          {hourLabel(h)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p id="auto-update-zone" className="text-muted-foreground text-xs">
                    {s.timeZone}
                    {s.savedTimeZone === null && ", the server's time zone"}
                  </p>
                </Field>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-muted-foreground text-sm">
                  {s.lastCheck
                    ? `Last checked ${timeAgo(s.lastCheck.at)}: ${lastCheckText(s.lastCheck)}`
                    : 'Not checked yet'}
                  {!s.scheduled && '. This start checks only when asked.'}
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={checkAll.isPending}
                  onClick={() => checkAll.mutate()}
                >
                  {checkAll.isPending ? <Spinner /> : <RefreshCw />}
                  Check now
                </Button>
              </div>
            </FieldGroup>
          )}
        </CardContent>
      </Card>
    </Section>
  )
}
