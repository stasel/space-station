/**
 * The server-wide variables (variables.* with the `global` target, core/global-vars.ts): values every service can
 * reference as `${{global.KEY}}`, such as TZ, PUID and PGID. Their section is on the Settings page, under the id in
 * `GLOBAL_VARIABLES_SECTION_ID`, which the ⌘K palette opens. They are saved at once, not staged; each service that
 * references a changed one shows as a pending redeploy in its project.
 */
import { useQuery } from '@tanstack/react-query'
import { Link, useLocation } from '@tanstack/react-router'
import { useEffect } from 'react'
import { Section, sectionTitleId } from '@/components/page'
import { Card } from '@/components/ui/card'
import { VariablesEditor } from '@/features/variables'
import { trpc } from '@/lib/trpc'

export const GLOBAL_VARIABLES_SECTION_ID = 'variables'

/** Scrolls the section into view and moves the focus to its heading, as following a link to an anchor does. */
export function showGlobalVariables(): void {
  document.getElementById(GLOBAL_VARIABLES_SECTION_ID)?.scrollIntoView({ block: 'start' })
  document.getElementById(sectionTitleId(GLOBAL_VARIABLES_SECTION_ID))?.focus({ preventScroll: true })
}

/** Whether this tab is at the section's URL already, where the router would ignore a link to it. */
export function atGlobalVariables(): boolean {
  return (
    window.location.pathname === '/settings' && window.location.hash === `#${GLOBAL_VARIABLES_SECTION_ID}`
  )
}

export function GlobalVariablesSection() {
  const location = useLocation()
  const navigation = location.state.__TSR_key ?? location.href
  // the section renders once the settings load, after the router's own scroll to the anchor: show it then
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per navigation, which the history key names
  useEffect(() => {
    if (location.hash === GLOBAL_VARIABLES_SECTION_ID) showGlobalVariables()
  }, [navigation])
  return (
    <Section
      id={GLOBAL_VARIABLES_SECTION_ID}
      title="Server-wide variables"
      description="Values that are the same for every project, such as TZ, PUID and PGID. A service uses one as ${{global.TZ}}."
    >
      <VariablesEditor target={{ kind: 'global' }} />
      <GlobalUses />
    </Section>
  )
}

/** Which services and projects reference each server-wide variable. */
function GlobalUses() {
  const uses = useQuery(trpc.variables.globalUses.queryOptions())
  const entries = Object.entries(uses.data ?? {}).sort(([a], [b]) => a.localeCompare(b))
  if (!entries.length) return null
  return (
    <Card className="mt-4 gap-0 py-0">
      <p className="border-b px-4 py-2.5 font-medium text-sm">Used by</p>
      <ul className="divide-y">
        {entries.map(([name, list]) => (
          <li key={name} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-2.5 text-sm">
            <code className="w-40 shrink-0 truncate text-primary">{name}</code>
            <span className="flex flex-wrap gap-x-3 gap-y-1">
              {list.map((u) => (
                <Link
                  key={`${u.projectId}/${u.serviceId ?? ''}`}
                  to="/projects/$projectSlug"
                  params={{ projectSlug: u.projectSlug }}
                  search={u.serviceSlug ? { service: u.serviceSlug, tab: 'environment' } : { shared: true }}
                  className="font-mono text-muted-foreground text-xs hover:text-foreground hover:underline"
                  title={`${u.keys.join(', ')} ${u.keys.length === 1 ? 'references' : 'reference'} it`}
                >
                  {u.projectSlug}/{u.serviceSlug ?? 'shared'}
                </Link>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </Card>
  )
}
