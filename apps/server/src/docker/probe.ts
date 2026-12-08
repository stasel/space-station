import type Docker from 'dockerode'
import type { App } from '#/app.ts'
import { PROBE_IMAGE } from '#/core/naming.ts'
import { ensureImage } from '#/engine/images.ts'
import { execCollect } from './exec.ts'
import { baseLabels, LABEL } from './labels.ts'
import { type DetectedPort, PROC_NET_SCRIPT, parseProcNetDump } from './proc-net.ts'

/** How long a script in a helper may run. */
const SCRIPT_TIMEOUT_MS = 10_000

export interface NetnsTarget {
  containerId: string
  /** The service the target belongs to, for the helper's labels. */
  serviceId: string
}

/**
 * Runs a shell script in a throwaway busybox helper that shares the target container's network namespace, so it
 * sees the target's sockets (/proc/net shows the namespace of the process reading it) and 127.0.0.1 is the target.
 * Works against any image, distroless included. The helper runs as nobody without capabilities and is removed
 * when the script ends; it sleeps only a little longer than the script may take and removes itself when it exits,
 * so a panel that stops halfway does not leave it behind for long.
 */
export async function runInNetns(
  app: App,
  docker: Docker,
  target: NetnsTarget,
  script: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  await ensureImage(docker, PROBE_IMAGE)
  const helper = await docker.createContainer({
    Image: PROBE_IMAGE,
    Cmd: ['sleep', String(SCRIPT_TIMEOUT_MS / 1000 + 20)],
    User: '65534:65534',
    Labels: { ...baseLabels(app.instanceId, 'probe'), [LABEL.serviceId]: target.serviceId },
    StopTimeout: 1,
    HostConfig: {
      NetworkMode: `container:${target.containerId}`,
      CapDrop: ['ALL'],
      AutoRemove: true,
      LogConfig: { Type: 'none', Config: {} },
    },
  })
  try {
    await helper.start()
    return await execCollect(docker, helper, ['sh', '-c', script], { timeoutMs: SCRIPT_TIMEOUT_MS })
  } finally {
    await helper.remove({ force: true }).catch(() => {})
  }
}

/** The TCP and UDP ports the target container listens on, from /proc/net in its network namespace. */
export async function readListeningPorts(
  app: App,
  docker: Docker,
  target: NetnsTarget,
): Promise<DetectedPort[]> {
  const r = await runInNetns(app, docker, target, PROC_NET_SCRIPT)
  // /proc/net/tcp always exists; without its header line nothing was read, which is not "no ports"
  if (!r.stdout.includes('local_address'))
    throw new Error(`Could not read /proc/net: ${r.stderr.trim() || `exit code ${r.code}`}`)
  return parseProcNetDump(r.stdout)
}
