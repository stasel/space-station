import { describe, expect, it } from 'vitest'
import {
  guessIcon,
  ICON_CATALOG,
  ICON_GROUPS,
  ICON_GUESSES,
  iconEntry,
  resolveIcon,
  searchIcons,
} from '../../../web/src/lib/icon-catalog.ts'

// The service icon catalogue (apps/web/src/lib/icon-catalog.ts): ids services already store keep resolving, every
// id is unique and reachable from the picker, and the guess table only names ids that exist.

/** The ids the picker offered before the catalogue; a service may have any of them stored. */
const ORIGINAL_IDS = [
  'box',
  'database',
  'globe',
  'server',
  'chart',
  'storage',
  'shield',
  'workflow',
  'code',
  'mail',
  'bot',
  'network',
  'queue',
  'film',
  'music',
  'image',
  'house',
  'chat',
  'cloud',
  'terminal',
  'key',
  'zap',
  'cpu',
  'search',
  'rss',
  'book',
  'game',
  'webhook',
  'layers',
  'activity',
]

describe('icon catalogue', () => {
  it('keeps the 30 ids services stored before it, as line icons', () => {
    for (const id of ORIGINAL_IDS) {
      expect(resolveIcon(id), id).toBeDefined()
      expect(iconEntry(id)?.logo, id).toBe(false)
    }
  })

  it('has unique ids, each with a label and a known group', () => {
    const ids = ICON_CATALOG.map((e) => e.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const e of ICON_CATALOG) {
      expect(e.label.trim(), e.id).not.toBe('')
      expect(ICON_GROUPS, e.id).toContain(e.group)
      expect(e.id.startsWith('logo-'), e.id).toBe(e.logo)
    }
    const used = new Set(ICON_CATALOG.map((e) => e.group))
    expect(ICON_GROUPS.filter((g) => !used.has(g))).toEqual([])
  })

  it('holds about a hundred line icons and about eighty logos', () => {
    const logos = ICON_CATALOG.filter((e) => e.logo).length
    expect(logos).toBeGreaterThanOrEqual(70)
    expect(ICON_CATALOG.length - logos).toBeGreaterThanOrEqual(100)
  })

  it('resolves only its own ids, not what is on Object.prototype', () => {
    for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', '', 'logo-', 'nope']) {
      expect(resolveIcon(id), id).toBeUndefined()
      expect(iconEntry(id), id).toBeUndefined()
    }
  })

  it('guesses only ids that exist', () => {
    for (const [re, id] of ICON_GUESSES) expect(iconEntry(id), `${re} → ${id}`).toBeDefined()
  })

  it('guesses a logo first, then a line icon, else box', () => {
    expect(guessIcon('postgres:17')).toBe('logo-postgresql')
    expect(guessIcon('ghcr.io/x/grafana')).toBe('logo-grafana')
    expect(guessIcon('jc21/nginx-proxy-manager:latest')).toBe('logo-nginxproxymanager')
    expect(guessIcon('nginx:alpine')).toBe('logo-nginx')
    expect(guessIcon('vaultwarden/server')).toBe('logo-vaultwarden')
    expect(guessIcon('hashicorp/vault:1.18')).toBe('logo-vault')
    expect(guessIcon('nodered/node-red')).toBe('logo-nodered')
    expect(guessIcon('node:22-alpine')).toBe('logo-nodedotjs')
    expect(guessIcon('docker.elastic.co/kibana/kibana:8')).toBe('logo-kibana')
    expect(guessIcon('ghcr.io/element-hq/synapse:latest')).toBe('logo-matrix')
    expect(guessIcon('ghcr.io/element-hq/element-web')).toBe('logo-element')
    expect(guessIcon('prom/node-exporter')).toBe('logo-prometheus')
    expect(guessIcon('Louislam/Uptime-Kuma:1')).toBe('logo-uptimekuma')
    // no logo: the line icon from before
    expect(guessIcon('valkey/valkey:8')).toBe('database')
    expect(guessIcon('ghcr.io/navidrome/navidrome')).toBe('music')
    expect(guessIcon('someone/my-app')).toBe('box')
  })

  it('finds entries by label, keyword or group', () => {
    expect(searchIcons('postgres').map((e) => e.id)).toContain('logo-postgresql')
    expect(searchIcons('smart home').map((e) => e.id)).toContain('logo-homeassistant')
    expect(searchIcons('').length).toBe(ICON_CATALOG.length)
    expect(searchIcons('zzzz-nothing')).toEqual([])
  })
})
