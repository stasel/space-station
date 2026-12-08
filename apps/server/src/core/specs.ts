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

export type VariableView = { key: string; value: string | null; secret: boolean; buildArg: boolean }

/** What the API returns: secret values are never sent to the browser (revealing one is a separate, audited call). */
export function viewVariables(vars: Variables): VariableView[] {
  return Object.entries(vars)
    .map(([key, v]) => ({ key, value: v.secret ? null : v.value, secret: v.secret, buildArg: v.buildArg }))
    .sort((a, b) => a.key.localeCompare(b.key))
}

export type SpecView = Omit<ServiceSpec, 'variables'>

export function viewSpec(spec: ServiceSpec): SpecView {
  const { variables: _omit, ...rest } = spec
  return rest
}

export function secretValues(vars: Variables): string[] {
  return Object.values(vars)
    .filter((v) => v.secret)
    .map((v) => v.value)
}
