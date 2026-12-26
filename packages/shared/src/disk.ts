/**
 * The disks Space station depends on (apps/server/src/metrics/host.ts): the one its data folder is on, with the volumes
 * and the database, and the one Docker keeps images and containers on. Often one and the same: `both`.
 */
export type DiskHolds = 'data' | 'docker' | 'both'

/** What the System page and the notifications call each. */
export const DISK_NAMES: Record<DiskHolds, string> = {
  data: 'Data disk',
  docker: 'Docker disk',
  both: 'Server disk',
}
