import {
  groupExposedPorts,
  hasReferences,
  type ImageExposedPorts,
  idSchema,
  normalizeImageRef,
  type ServiceSpec,
  type Source,
  sourceSchema,
} from '@space-station/shared'
import type Docker from 'dockerode'
import { z } from 'zod'
import type { App } from '#/app.ts'
import { resolveEnv, secretTexts } from '#/core/env.ts'
import { type DeploymentRow, getDeployment, getProject, listServices, type Service } from '#/core/records.ts'
import { isConflict, isNotFound } from '#/docker/client.ts'
import { isOurs } from '#/docker/labels.ts'
import { readListeningPorts } from '#/docker/probe.ts'
import { type ImageInfo, inspectImage } from '#/engine/images.ts'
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

/**
 * The source a deployment was made from, read without opening its variables, with the image name its references
 * resolved to (image_ref); null when it cannot be read.
 */
function deployedSource(d: DeploymentRow): Source | null {
  try {
    const parsed = sourceSchema.safeParse((JSON.parse(d.spec) as { source?: unknown }).source)
    if (!parsed.success) return null
    const s = parsed.data
    return s.type === 'image' && d.image_ref && hasReferences(s.image) ? { ...s, image: d.image_ref } : s
  } catch {
    return null
  }
}

/**
 * The settings the Networking tab edits (the staged ones when there are any), with the references in an image name
 * resolved as the next deploy would; null when there are none, or the name does not resolve.
 */
function stagedImageSpec(app: App, svc: Service): ServiceSpec | null {
  const spec = svc.draft ?? svc.spec
  if (spec?.source.type !== 'image' || !hasReferences(spec.source.image)) return spec
  const project = getProject(app, svc.projectId)
  if (!project) return null
  try {
    const r = resolveEnv(app, project, listServices(app, project.id), svc.slug, { staged: true })
    const image = r.templates.image
    if (image === null || r.templates.errors.some((e) => e.key === 'Image')) return null
    return { ...spec, source: { ...spec.source, image } }
  } catch {
    return null
  }
}

/**
 * Whether a deployment of source `ran` stands for `wanted`: the same image reference, or a build of the same
 * repository, root directory, Dockerfile and target. Another branch or commit of that build counts: its EXPOSE lines
 * come from the same Dockerfile, and nothing short of a build could tell them otherwise. Another image reference does
 * not: its own image can be read when Docker has it.
 */
function sameImageSource(ran: Source, wanted: Source): boolean {
  if (ran.type === 'image' || wanted.type === 'image')
    return (
      ran.type === 'image' &&
      wanted.type === 'image' &&
      normalizeImageRef(ran.image) === normalizeImageRef(wanted.image)
    )
  return (
    ran.repo.toLowerCase() === wanted.repo.toLowerCase() &&
    ran.rootDir === wanted.rootDir &&
    ran.dockerfile === wanted.dockerfile &&
    ran.target === wanted.target
  )
}

type ImageToRead =
  | { info: ImageInfo; image: NonNullable<ImageExposedPorts['image']> }
  | { info: null; reason: NonNullable<ImageExposedPorts['reason']> }

/**
 * The image whose EXPOSE list the Networking tab shows: the image of the settings that tab edits, the staged ones when
 * there are any (so a staged change of source shows the new image's ports), as far as Docker has it. Only inspects:
 * never pulls, builds or starts anything.
 * - An image source: the image the active deployment runs when it was deployed from the same reference (an apply
 *   keeps that image, engine.ts #resolveImage, even after a later pull moved the tag), else Docker's copy of the
 *   reference ('local'), else 'not-pulled'.
 * - A GitHub source: the active deployment's build, by image id and then by its tag, when it was built from the same
 *   repository and Dockerfile (`sameImageSource`), else 'not-built'.
 */
async function imageToRead(app: App, docker: Docker, svc: Service): Promise<ImageToRead> {
  const spec = stagedImageSpec(app, svc)
  if (!spec) return { info: null, reason: (svc.draft ?? svc.spec) ? 'not-pulled' : 'no-image' }
  const active = svc.activeDeploymentId ? getDeployment(app, svc.activeDeploymentId) : null
  const ran = active ? deployedSource(active) : null
  const deployed = active && ran && sameImageSource(ran, spec.source) ? active : null
  /** The deployment's image, by these references in turn. */
  const fromDeployment = async (refs: (string | null)[]): Promise<ImageToRead | null> => {
    if (!deployed) return null
    for (const ref of refs) {
      const info = ref ? await inspectImage(docker, ref) : null
      if (info)
        return {
          info,
          image: {
            origin: 'deployment',
            ref: spec.source.type === 'image' ? spec.source.image : deployed.image_ref,
            id: info.id,
            commit: deployed.git_sha,
          },
        }
    }
    return null
  }
  if (spec.source.type === 'github')
    return (
      (await fromDeployment([deployed?.image_id ?? null, deployed?.image_ref ?? null])) ?? {
        info: null,
        reason: 'not-built',
      }
    )
  // an image deployment's image_ref is the reference itself, which the local copy below reads already
  const kept = await fromDeployment([deployed?.image_id ?? null])
  if (kept) return kept
  const local = await inspectImage(docker, normalizeImageRef(spec.source.image))
  if (local)
    return { info: local, image: { origin: 'local', ref: spec.source.image, id: local.id, commit: null } }
  return { info: null, reason: 'not-pulled' }
}

export const portsRouter = router({
  /**
   * The ports the image of the service EXPOSEs, for the Networking tab's exposed ports list without a scan: read from
   * an image already on the server (`imageToRead`), never pulled; single ports and ranges apart (`groupExposedPorts`:
   * EXPOSE 49152-65535/udp is one range, not 16384 ports). An image name that reaches a secret comes as written. Docker
   * being unavailable is the usual PRECONDITION_FAILED.
   */
  exposed: protectedProcedure
    .input(z.object({ serviceId: idSchema }))
    .query(async ({ ctx, input }): Promise<ImageExposedPorts> => {
      const { app } = ctx
      const svc = requireService(app, input.serviceId)
      const { docker } = app.docker.get()
      const found = await imageToRead(app, docker, svc)
      if (!found.info) return { ports: [], ranges: [], image: null, reason: found.reason }
      const source = (svc.draft ?? svc.spec)?.source
      const project = getProject(app, svc.projectId)
      const hidden =
        source?.type === 'image' && !!project && secretTexts(app, project, svc.slug)(source.image)
      return {
        ...groupExposedPorts(found.info.exposedPorts),
        image: hidden ? { ...found.image, ref: source.image } : found.image,
        reason: null,
      }
    }),

  /**
   * The ports the service's running container listens on, read from /proc/net by a helper that shares its network
   * namespace (so distroless images work too): what the container really opens, which its image may not EXPOSE (the
   * image's own list is `exposed`). A mutation because it creates and removes that helper.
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
    return { containerName: info.Name.replace(/^\//, ''), ports }
  }),
})
