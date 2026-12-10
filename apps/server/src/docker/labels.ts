/** Every Docker object the panel creates carries these labels; nothing without them is ever modified or removed. */
export const LABEL = {
  managed: 'space-station.managed',
  instance: 'space-station.instance',
  role: 'space-station.role',
  project: 'space-station.project',
  service: 'space-station.service',
  serviceId: 'space-station.service-id',
  deployment: 'space-station.deployment',
  seq: 'space-station.seq',
  volume: 'space-station.volume',
  network: 'space-station.network',
  /**
   * On a network created with addresses from its settings: the subnet and the gateway given to Docker (none when
   * Docker picked them), so a change that leaves them to Docker again still reads as differing from Docker
   * (engine/networks.ts networkState).
   */
  subnet: 'space-station.subnet',
  gateway: 'space-station.gateway',
} as const

export type Role = 'service' | 'probe' | 'caddy' | 'network' | 'volume' | 'image'

export function baseLabels(instanceId: string, role: Role): Record<string, string> {
  return { [LABEL.managed]: 'true', [LABEL.instance]: instanceId, [LABEL.role]: role }
}

export function instanceFilter(instanceId: string): { label: string[] } {
  return { label: [`${LABEL.instance}=${instanceId}`] }
}

export function isOurs(labels: Record<string, string> | undefined | null, instanceId: string): boolean {
  return !!labels && labels[LABEL.managed] === 'true' && labels[LABEL.instance] === instanceId
}
