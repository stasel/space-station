/**
 * GPU access of a service (`advanced.gpus`, what `docker run --gpus` does): the ids it may name, how the review
 * writes it, and what to warn about when the server offers no such GPU. Docker hands these GPUs out through device
 * requests: NVIDIA's with the NVIDIA Container Toolkit, AMD's with its toolkit or a CDI spec (Docker 29.3), and any
 * device a CDI spec on the server describes. An Intel or AMD GPU also works without any of it, as the plain device
 * files of /dev/dri, which go under Devices.
 *
 * An id is one of two kinds, which Docker takes in requests of their own (gpuDeviceRequests on the server):
 * - a GPU of the driver Docker picks (NVIDIA's, else AMD's): its number (`0`), its UUID (`GPU-…`) or a MIG device (`MIG-…`, `0:1`);
 * - a CDI name, `vendor/class=name`: `nvidia.com/gpu=0`.
 */
import type { Gpus } from './spec.ts'

/**
 * A GPU's number, UUID (or its start, which NVIDIA takes too) or MIG device. Strict, so a word NVIDIA's runtime reads
 * as something else (`all`, or `none` for no GPU without a word) and a typing slip are refused before the deploy. A
 * device under any other name can be given by its CDI name.
 */
export const GPU_ID_RE = /^(?:\d{1,3}(?::\d{1,3})?|(?:GPU|MIG)-[A-Za-z0-9][A-Za-z0-9/-]{0,126})$/

/** A CDI device's full name, as the CDI specification has it: `vendor/class=name`. */
export const CDI_NAME_RE =
  /^[A-Za-z](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?\/[A-Za-z](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?=[A-Za-z0-9](?:[A-Za-z0-9_.:-]*[A-Za-z0-9])?$/

export const MAX_GPU_COUNT = 64
export const MAX_GPU_IDS = 32
export const GPU_ID_HINT = 'Use a GPU number or UUID (0, GPU-…), or a CDI name (nvidia.com/gpu=0)'

export const isCdiName = (id: string): boolean => id.length <= 256 && CDI_NAME_RE.test(id)

/** An id the spec takes, of either kind. */
export const isGpuId = (id: string): boolean => GPU_ID_RE.test(id) || isCdiName(id)

export const hasGpus = (gpus: Gpus): boolean => gpus.type !== 'off'

/** "none", "all GPUs", "2 GPUs", or the ids. */
export function describeGpus(gpus: Gpus): string {
  switch (gpus.type) {
    case 'off':
      return 'none'
    case 'all':
      return 'all GPUs'
    case 'count':
      return gpus.count === 1 ? '1 GPU' : `${gpus.count} GPUs`
    case 'ids':
      return gpus.ids.join(', ')
  }
}

export type GpuVendor = 'nvidia' | 'amd' | 'intel'

/** A graphics card of the server, as the server's own PCI devices show it (docker/gpu-cards.ts). */
export interface GpuCard {
  vendor: GpuVendor
  /** The Linux driver that runs it (`i915`, `amdgpu`, `nvidia`, `nouveau`…); null without one. */
  driver: string | null
  /** Its device file, `/dev/dri/renderD128`; null when the server has none for it. */
  node: string | null
  /** `/dev/dri` has no other device's render node, so the whole folder gives this card and nothing else. */
  only: boolean
  /** An AMD card with ROCm's device file, /dev/kfd, next to it. */
  kfd: boolean
  /** The groups that may use its device files, by number, when they belong to one a container can join. */
  groups: number[]
  /** `NVIDIA GeForce RTX 3090`: known for a card NVIDIA's driver runs. */
  model: string | null
  /**
   * `GPU-…`, for the same cards. What a setting should name: NVIDIA does not promise that a GPU keeps its number when
   * the server restarts.
   */
  uuid: string | null
}

/**
 * What the server has and what Docker says about GPUs. Docker does not list the ones its GPU drivers give, only CDI
 * devices.
 */
export interface HostGpus {
  /** The names of the OCI runtimes: NVIDIA's setup adds `nvidia`, AMD's `amd`. */
  runtimes: string[]
  /** The CDI devices Docker found, by full name; null when this Engine does not list them (API before 1.50). */
  cdiDevices: string[] | null
  /** The graphics cards found; empty when none is, null when Space station could not look. */
  cards: GpuCard[] | null
}

export const VENDOR_NAMES: Record<GpuVendor, string> = { nvidia: 'NVIDIA', amd: 'AMD', intel: 'Intel' }

/** The drivers that hold a card back for a virtual machine: `vfio-pci` and those like it, `pci-stub`, Xen's `pciback`. */
const keptForVm = (card: GpuCard) => /vfio|pci-stub|pciback/.test(card.driver ?? '')

/** NVIDIA cards that NVIDIA's own driver runs, the only ones its toolkit can give to a container. */
export const nvidiaReady = (cards: readonly GpuCard[]): GpuCard[] =>
  cards.filter((c) => c.vendor === 'nvidia' && c.driver === 'nvidia')

/**
 * Why no container can get the card as a device, and what to do about it; null when one can. `label` is for the
 * drop-down, which shows the card without offering it.
 */
export function cardProblem(card: GpuCard): { label: string; why: string; fix: string } | null {
  if (card.node) return null
  if (keptForVm(card))
    return {
      label: 'kept for a virtual machine',
      why: 'it is kept for a virtual machine',
      fix: 'Take it back from the virtual machine first',
    }
  if (card.driver)
    return {
      label: 'missing from /dev/dri',
      why: 'it is missing from /dev/dri',
      fix: 'Pass /dev/dri through to where Docker runs',
    }
  return {
    label: 'Linux has no driver for it',
    why: 'Linux has no driver for it',
    fix: "Update the server's kernel and firmware",
  }
}

/**
 * Why Docker has no GPU to give, as far as the cards tell, and what to do about it; the review, the Advanced tab and
 * the error of a failed deploy each add their own words around it. It names a card to choose only when the drop-down
 * offers it.
 */
export function noGpuReason(cards: readonly GpuCard[] | null): { why: string; fix: string } {
  const nvidia = (cards ?? []).filter((c) => c.vendor === 'nvidia')
  const others = (cards ?? []).filter((c) => c.vendor !== 'nvidia')
  if (nvidiaReady(nvidia).length)
    return {
      why: 'This server has an NVIDIA GPU, but Docker shows no sign of the NVIDIA Container Toolkit',
      fix: 'Install it and restart Docker',
    }
  if (nvidia.some((c) => !keptForVm(c)))
    return {
      why: "This server has an NVIDIA GPU, but NVIDIA's driver does not run it",
      fix: "Install NVIDIA's driver and the NVIDIA Container Toolkit",
    }
  const usable = others.find((c) => !cardProblem(c))
  if (usable) {
    const name = `${VENDOR_NAMES[usable.vendor]} GPU`
    return {
      why: `This server has an ${name}, which a container gets as a device`,
      fix: `Choose ${name} under GPUs on the Advanced tab instead`,
    }
  }
  const [card] = [...nvidia, ...others]
  // an NVIDIA card is only left here when it is kept for a virtual machine, whatever its device file
  const problem = card && cardProblem({ ...card, node: null })
  if (problem)
    return {
      why: `This server has an ${VENDOR_NAMES[card.vendor]} GPU, but ${problem.why}`,
      fix: problem.fix,
    }
  return {
    why: cards ? 'Space station finds no GPU on this server' : 'Docker shows no GPU on this server',
    fix: 'An NVIDIA GPU needs the NVIDIA Container Toolkit',
  }
}

/**
 * Whether Docker shows a sign of a GPU it gives without a CDI name: the runtime or a CDI device of one of the two
 * vendors it knows. Another vendor's CDI device does not count: Docker Desktop lists `docker.com/gpu=webgpu`, and
 * `--gpus all` fails there.
 */
export function offersGpus(host: HostGpus): boolean {
  return (
    host.runtimes.some((r) => /^(?:nvidia|amd)/.test(r)) ||
    (host.cdiDevices ?? []).some((d) => /^(?:nvidia|amd)\.com\/gpu=/.test(d))
  )
}

/**
 * What the review and the Advanced tab warn about: GPUs this server does not seem to have. Warnings, not errors:
 * Docker uses the toolkit whenever it finds it, so GPUs can work without a runtime listed. Nothing while Docker does
 * not answer (`host` null).
 */
export function gpuWarnings(gpus: Gpus, host: HostGpus | null): string[] {
  if (!host || gpus.type === 'off') return []
  const out: string[] = []
  const cdi = gpus.type === 'ids' ? gpus.ids.filter(isCdiName) : []
  const needsDriver = gpus.type !== 'ids' || cdi.length < gpus.ids.length
  if (needsDriver && !offersGpus(host)) {
    const { why, fix } = noGpuReason(host.cards)
    out.push(`${why}, so the deploy will probably fail. ${fix}`)
  }
  const missing = host.cdiDevices ? cdi.filter((id) => !host.cdiDevices?.includes(id)) : []
  if (missing.length) out.push(`Docker does not list ${missing.join(', ')} on this server`)
  return out
}
