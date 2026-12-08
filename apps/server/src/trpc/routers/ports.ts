import { idSchema } from '@space-station/shared'
import type Docker from 'dockerode'
import { z } from 'zod'
import { getDeployment } from '#/core/records.ts'
import { isConflict, isNotFound } from '#/docker/client.ts'
import { isOurs } from '#/docker/labels.ts'
import { readListeningPorts } from '#/docker/probe.ts'
import { byPort } from '#/docker/proc-net.ts'
import { inspectImage } from '#/engine/images.ts'
import { fail, protectedProcedure, router } from '../init.ts'
import { requireService } from '../views.ts'

const NOT_RUNNING = 'The service has no running container'

/** Whether the container still runs; true when Docker cannot tell, so that the original error is the one shown. */
async function stillRunning(docker: Docker, id: string): Promise<boolean> {
  const info = await docker
    .getContainer(id)
    .inspect()
    .then(
      (i) => i,
      (err) => (isNotFound(err) ? null : undefined),
    )
  if (info === undefined) return true
  return !!info?.State.Running && !info.State.Restarting
}

export const portsRouter = router({
  /**
   * The ports the service's running container listens on, read from /proc/net by a helper that shares its network
   * namespace (so distroless images work too), and the ports its image EXPOSEs (inspected, never pulled). A mutation
   * because it creates and removes that helper.
   */
  detect: protectedProcedure.input(z.object({ serviceId: idSchema })).mutation(async ({ ctx, input }) => {
    const { app } = ctx
    const svc = requireService(app, input.serviceId)
    const { docker } = app.docker.get()
    const active = svc.activeDeploymentId ? getDeployment(app, svc.activeDeploymentId) : null
    const info = active?.container_id
      ? await docker
          .getContainer(active.container_id)
          .inspect()
          .catch((err) => {
            if (isNotFound(err)) return null
            throw err
          })
      : null
    if (!active || !info || !isOurs(info.Config.Labels, app.instanceId))
      fail(NOT_RUNNING, 'PRECONDITION_FAILED')
    if (info.HostConfig.NetworkMode === 'host')
      fail("The service uses the host network: its sockets are the host's, so its ports cannot be detected")
    if (!info.State.Running || info.State.Restarting) fail(NOT_RUNNING, 'PRECONDITION_FAILED')

    const ports = await readListeningPorts(app, docker, { containerId: info.Id, serviceId: svc.id }).catch(
      async (err) => {
        // it stopped or was removed meanwhile (a redeploy, a stop): Docker does not join the network namespace of a
        // container that is not running (409) or gone (500 "No such container")
        if (isConflict(err) || !(await stillRunning(docker, info.Id)))
          fail(NOT_RUNNING, 'PRECONDITION_FAILED')
        throw err
      },
    )
    const ref = active.image_id ?? active.image_ref
    const image = ref ? await inspectImage(docker, ref) : null
    return {
      containerName: info.Name.replace(/^\//, ''),
      ports,
      exposed: (image?.exposedPorts ?? []).sort(byPort),
    }
  }),
})
