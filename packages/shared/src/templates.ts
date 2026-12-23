/**
 * `${{…}}` references outside the variables: in an image source's name (`nginx:${{global.NGINX_VERSION}}`) and in a
 * mount's volume name, host folder and container path (`${{global.STORAGE_ROOT}}/media`). The settings keep what was
 * written (the template); a deploy resolves it as a value of the service would resolve (variables.ts resolveText),
 * checks what it resolves to with the rules a written name or path has, and records it with the deployment, so a
 * rollback, the drift check and the compose export use what was deployed, never what the references say today.
 */
import { SLUG_HINT, SLUG_RE } from './ids.ts'
import { absPathProblem, cleanAbsPath } from './paths.ts'
import { imageRefSchema, type Mount, ROOT_TARGET_MESSAGE, type ServiceSpec } from './spec.ts'
import {
  hasReferences,
  type ResolvedEnv,
  type ResolveError,
  type ResolveInput,
  resolveText,
} from './variables.ts'

/** A text with references outside the variables, with what it is in words: `Image`, `Volume at /data`… */
export interface TemplateText {
  label: string
  text: string
}

/** How a mount is named in a message: by its container path as written. */
export function mountLabel(m: Pick<Mount, 'type' | 'target'>): string {
  return `${m.type === 'volume' ? 'Volume' : 'Host folder'} at ${m.target}`
}

/** Every text of a spec outside its variables that has references, labelled. */
export function specTemplateTexts(spec: Pick<ServiceSpec, 'source' | 'mounts'>): TemplateText[] {
  const out: TemplateText[] = []
  if (spec.source.type === 'image' && hasReferences(spec.source.image))
    out.push({ label: 'Image', text: spec.source.image })
  for (const m of spec.mounts) {
    const label = mountLabel(m)
    for (const text of m.type === 'volume' ? [m.volume, m.target] : [m.source, m.target])
      if (hasReferences(text)) out.push({ label, text })
  }
  return out
}

/** Whether a spec has references outside its variables. */
export function specHasTemplates(spec: Pick<ServiceSpec, 'source' | 'mounts'>): boolean {
  return specTemplateTexts(spec).length > 0
}

/** Whether a mount has references, in its volume name or one of its paths. */
export function mountHasTemplates(m: Mount): boolean {
  return m.type === 'volume'
    ? hasReferences(m.volume) || hasReferences(m.target)
    : hasReferences(m.source) || hasReferences(m.target)
}

export interface ResolvedTemplates {
  /** The image name resolved; null for a GitHub source. */
  image: string | null
  /** The mounts resolved, in the spec's order. */
  mounts: Mount[]
  /** What does not resolve, or resolves to a name or path a mount or an image cannot have. */
  errors: ResolveError[]
  dependsOn: ResolvedEnv['dependsOn']
}

/**
 * The spec's image name and mounts with their references resolved as values of the service `slug` would resolve
 * (`input` as for resolveServiceEnv), and checked: an image reference Docker can pull, a volume name that is a slug,
 * absolute paths, no container path mounted twice. A text without references is the spec's own. The errors go to the
 * browser and are stored with a deployment: what a text that reached a secret (`input.isSecret`) resolves to is never
 * in them.
 */
export function resolveSpecTemplates(
  spec: Pick<ServiceSpec, 'source' | 'mounts' | 'advanced'>,
  slug: string,
  input: ResolveInput,
): ResolvedTemplates {
  const errors: ResolveError[] = []
  const dependsOn = { shared: new Set<string>(), global: new Set<string>(), services: new Set<string>() }
  /** The texts that reached a secret. */
  const secret = new Set<string>()
  /** What a text resolved to, as an error names it. */
  const shown = (text: string, resolved: string) =>
    secret.has(text) ? 'a secret value' : JSON.stringify(resolved)
  /** The text resolved, or null when a reference in it does not resolve (its errors are said). */
  const resolve = (text: string, label: string): string | null => {
    if (!hasReferences(text)) return text
    const r = resolveText(text, { kind: 'service', slug }, input, label)
    if (input.isSecret && r.reached.some(input.isSecret)) secret.add(text)
    for (const k of ['shared', 'global', 'services'] as const)
      for (const v of r.dependsOn[k]) dependsOn[k].add(v)
    errors.push(...r.errors)
    return r.errors.length ? null : r.value
  }
  const path = (text: string, label: string): string => {
    const p = resolve(text, label)
    if (p === null) return text
    const problem = p === text ? null : absPathProblem(p)
    if (problem) errors.push({ key: label, message: `${text} resolves to ${shown(text, p)}: ${problem}` })
    return p
  }

  let image: string | null = null
  if (spec.source.type === 'image') {
    const written = spec.source.image
    const resolved = resolve(written, 'Image')
    image = resolved ?? written
    if (resolved !== null && resolved !== written && !imageRefSchema.safeParse(resolved).success)
      errors.push({
        key: 'Image',
        message: `${written} resolves to ${shown(written, resolved)}, which is not an image Docker can pull`,
      })
  }

  const mounts = spec.mounts.map((m): Mount => {
    const label = mountLabel(m)
    const target = path(m.target, label)
    // of a written path serviceSpecSchema has said it already
    if (target !== m.target && cleanAbsPath(target) === '/')
      errors.push({
        key: label,
        message: `${m.target} resolves to ${shown(m.target, target)}: ${ROOT_TARGET_MESSAGE}`,
      })
    if (m.type === 'bind') return { ...m, source: path(m.source, label), target }
    const volume = resolve(m.volume, label)
    if (volume !== null && volume !== m.volume && !SLUG_RE.test(volume))
      errors.push({
        key: label,
        message: `${m.volume} resolves to ${shown(m.volume, volume)}, which is not a volume name: ${SLUG_HINT}`,
      })
    return { ...m, volume: volume ?? m.volume, target }
  })

  // as serviceSpecSchema checks the written paths: Docker refuses a path mounted twice, and a tmpfs on a mount's path
  // silently takes its place. Of two written paths it has said so already: here one of the two has references
  if (spec.mounts.some((m) => hasReferences(m.target))) {
    /** The paths so far, and whether one of the mounts there was written with references. */
    const seen = new Map(spec.advanced.tmpfs.map((t) => [cleanAbsPath(t.target), false]))
    for (const [i, m] of mounts.entries()) {
      const t = cleanAbsPath(m.target)
      const written = spec.mounts[i]?.target ?? m.target
      const templated = hasReferences(written)
      const other = seen.get(t)
      if (other !== undefined && (templated || other))
        errors.push({
          key: mountLabel({ type: m.type, target: written }),
          message: secret.has(written)
            ? `${written} resolves to a path that is mounted already`
            : `${t} is mounted twice`,
        })
      seen.set(t, templated || !!other)
    }
  }
  return { image, mounts, errors, dependsOn }
}
