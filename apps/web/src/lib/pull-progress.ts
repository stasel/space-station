/**
 * What the New service dialog shows of an image pull in progress, from the layers `images.pull` reports (Docker's
 * words per layer, with byte counts while a layer downloads or extracts). Pure, so unit tests import it.
 */

/** A layer as `images.pull` reports it (PullLayer in apps/server/src/engine/images.ts). */
export interface PullLayerState {
  id: string
  status: string
  current: number | null
  total: number | null
}

export interface PullProgress {
  /** Layers Docker has named so far. */
  layers: number
  /** Layers that are in place: pulled, or already on the server. */
  complete: number
  /**
   * Of the bytes to download, how many arrived, 0-100. Null until every layer still to come has a known size (Docker
   * says a layer's size only when its download starts): the bar is indeterminate until then.
   */
  percent: number | null
  /** Everything is downloaded and Docker is unpacking the last layers. */
  extracting: boolean
}

/** A layer whose bytes are all here, though maybe not unpacked yet. */
const DOWNLOADED = new Set(['Verifying Checksum', 'Download complete', 'Extracting', 'Pull complete'])
/** A layer that is in place. */
const COMPLETE = new Set(['Pull complete', 'Already exists'])

export function pullProgress(layers: readonly PullLayerState[]): PullProgress {
  let done = 0
  let size = 0
  let unknown = false
  let complete = 0
  let downloaded = 0
  for (const l of layers) {
    if (COMPLETE.has(l.status)) complete++
    // a layer the server already had is no part of this download
    if (l.status === 'Already exists') {
      downloaded++
      continue
    }
    const here = DOWNLOADED.has(l.status)
    if (here) downloaded++
    if (l.total === null || l.total <= 0) {
      // a tiny layer can skip the Downloading step: it is here, and its few bytes do not move the bar
      if (!here) unknown = true
      continue
    }
    size += l.total
    if (here) done += l.total
    else if (l.status === 'Downloading') done += Math.min(Math.max(l.current ?? 0, 0), l.total)
  }
  return {
    layers: layers.length,
    complete,
    percent: unknown || size === 0 ? null : Math.floor((done / size) * 100),
    extracting: layers.length > 0 && downloaded === layers.length && complete < layers.length,
  }
}

/** What the pull is doing, in words: "Pulling postgres:17 · 3 of 7 layers". */
export function pullStatusText(ref: string, p: PullProgress): string {
  const verb = p.extracting ? 'Extracting' : 'Pulling'
  if (p.layers === 0) return `${verb} ${ref}`
  return `${verb} ${ref} · ${p.complete} of ${p.layers} ${p.layers === 1 ? 'layer' : 'layers'}`
}

/**
 * What a screen reader is told, politely: the image, then each quarter of the download. The words change only at
 * those steps, so a live region that shows them speaks four or five times per pull, not on every tick.
 */
export function pullAnnouncement(ref: string, p: PullProgress): string {
  const quarter = p.percent === null ? 0 : Math.floor(p.percent / 25) * 25
  if (p.extracting) return `Extracting ${ref}`
  return quarter > 0 ? `Pulling ${ref}, ${quarter}% downloaded` : `Pulling ${ref}`
}
