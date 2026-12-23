import { type ServiceSpec, serviceSpecObject, type Variables } from '@space-station/shared'
import type { SecretBox } from '#/security/secretbox.ts'

/** In memory, specs hold plain values; in SQLite every variable value is sealed (AES-GCM). */

export function sealVariables(box: SecretBox, vars: Variables): Variables {
  const out: Variables = {}
  for (const [k, v] of Object.entries(vars)) out[k] = { ...v, value: box.seal(v.value) }
  return out
}

export function openVariables(box: SecretBox, vars: Variables): Variables {
  const out: Variables = {}
  for (const [k, v] of Object.entries(vars))
    out[k] = { ...v, value: box.isSealed(v.value) ? box.open(v.value) : v.value }
  return out
}

export function storeSpec(box: SecretBox, spec: ServiceSpec): string {
  return JSON.stringify({ ...spec, variables: sealVariables(box, spec.variables) })
}

export function loadSpec(box: SecretBox, json: string | null): ServiceSpec | null {
  if (json === null) return null
  const stored = JSON.parse(json) as Partial<ServiceSpec>
  // open the values before validating: the length limits are for the plain text, a sealed value is longer.
  // parse() also fills defaults for fields added in later versions
  return serviceSpecObject.parse({ ...stored, variables: openVariables(box, stored.variables ?? {}) })
}

export function storeVars(box: SecretBox, vars: Variables): string {
  return JSON.stringify(sealVariables(box, vars))
}

export function loadVars(box: SecretBox, json: string | null): Variables | null {
  if (json === null) return null
  return openVariables(box, JSON.parse(json) as Variables)
}

/** A variable of a map by name: a name like constructor must not find an Object.prototype member. */
export function ownVariable(vars: Variables | null | undefined, key: string): Variables[string] | undefined {
  return vars && Object.hasOwn(vars, key) ? vars[key] : undefined
}

/** The plain values of a variable map by name, for the resolver (packages/shared/src/variables.ts). */
export function plainValues(vars: Variables): Record<string, string> {
  // no prototype: a variable name is never mistaken for an Object.prototype member
  const out: Record<string, string> = Object.create(null)
  for (const [k, v] of Object.entries(vars)) out[k] = v.value
  return out
}

export type SpecView = Omit<ServiceSpec, 'variables'>

/** What the API returns of a spec. Its variables are a call of their own (variables.list), which masks the secrets. */
export function viewSpec(spec: ServiceSpec): SpecView {
  const { variables: _omit, ...rest } = spec
  return rest
}

export function secretValues(vars: Variables): string[] {
  return Object.values(vars)
    .filter((v) => v.secret)
    .map((v) => v.value)
}
