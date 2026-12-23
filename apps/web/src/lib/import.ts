/**
 * What the Import dialog (features/import-dialog.tsx) says about a planned import (`imports.preview`,
 * apps/server/src/import/plan.ts): a service's source, ports, variables and limits in a few words, the placeholder
 * count, and why "Stage" cannot run yet. Pure, so the unit tests import it (no imports from the web app).
 */
import {
  type PortMapping,
  type Resources,
  SLUG_HINT,
  type Source,
  type Variables,
} from '@space-station/shared'
import { formatCpus, formatMemory } from './limits.ts'

/** The parts of a planned service these helpers read; the preview's own type has them all. */
export interface PlanServiceLike {
  key: string
  slug: string
  included: boolean
  spec: { source: Source; variables: Variables } | null
  errors: string[]
  placeholders: string[]
}

export interface PlanLike {
  error: { message: string; line: number | null } | null
  project: { problem: string | null }
  services: PlanServiceLike[]
  shared: { placeholder: boolean }[]
}

/** `nginx:1.27`, or `acme/site@release` (`/web`) for a GitHub source. */
export function sourceText(source: Source): string {
  if (source.type === 'image') return source.image
  const at = source.commit ? source.commit.slice(0, 7) : source.branch
  return `${source.repo}@${at}${source.rootDir ? ` /${source.rootDir}` : ''}`
}

/** `8080 → 80`, `53/udp`, `127.0.0.1:5432`: the host side, and the container's port when it differs. */
export function portText(m: PortMapping): string {
  const host = `${m.hostIp ? (m.hostIp.includes(':') ? `[${m.hostIp}]:` : `${m.hostIp}:`) : ''}${m.hostPort}`
  return `${host}${m.containerPort !== m.hostPort ? ` → ${m.containerPort}` : ''}${m.protocol === 'udp' ? '/udp' : ''}`
}

/** `4 variables, 1 secret`; '' for none. */
export function variablesText(variables: Variables): string {
  const all = Object.values(variables)
  if (all.length === 0) return ''
  const secrets = all.filter((v) => v.secret).length
  return `${all.length} variable${all.length === 1 ? '' : 's'}${secrets ? `, ${secrets} secret${secrets === 1 ? '' : 's'}` : ''}`
}

/** `512 MB, 0.5 CPU`: the memory and CPU limits a service gets; '' for none. */
export function limitsText(r: Pick<Resources, 'memoryMb' | 'cpus'>): string {
  return [r.memoryMb !== null && formatMemory(r.memoryMb), r.cpus !== null && formatCpus(r.cpus)]
    .filter(Boolean)
    .join(', ')
}

/** The secrets of the services staged and the shared variables whose placeholder the import would replace. */
export function placeholderCount(plan: PlanLike): number {
  return (
    plan.services.filter((s) => s.included).reduce((n, s) => n + s.placeholders.length, 0) +
    plan.shared.filter((s) => s.placeholder).length
  )
}

/** "Stage 3 services", or "Stage" while there is nothing to count. */
export function stageLabel(plan: PlanLike | null): string {
  const n = plan?.services.filter((s) => s.included).length ?? 0
  return n ? `Stage ${n} service${n === 1 ? '' : 's'}` : 'Stage'
}

/** Why Stage cannot run (a BlockedButton's reason); null when it can. */
export function stageBlocked(text: string, plan: PlanLike | null): string | null {
  if (!text.trim()) return 'Paste a Compose file or a docker run command'
  if (!plan) return 'Reading the file…'
  if (plan.error) return 'Fix the file first'
  if (plan.project.problem) return plan.project.problem
  const chosen = plan.services.filter((s) => s.included)
  if (chosen.length === 0) return 'Choose at least one service'
  const broken = chosen.find((s) => s.errors.length)
  if (broken) return `${broken.slug} has settings that can’t be staged: untick it or fix the file`
  return null
}

/**
 * Why a new project cannot have the name or slug typed; null when it can. Null for either: not typed, so the server
 * suggests one from the file. The server cannot tell that from a field that was emptied, and would stage the
 * suggestion with an empty field on screen.
 */
export function emptiedProjectProblem(name: string | null, slug: string | null): string | null {
  if (name !== null && !name.trim()) return 'Name the project'
  if (slug !== null && !slug.trim()) return `${SLUG_HINT}.`
  return null
}

/** Whether a dropped or opened file is a .env rather than the Compose file. */
export const isEnvFile = (name: string): boolean => /(^|\/)\.env(\.[\w-]+)?$|\.env$/i.test(name)
