import {
  Activity,
  BookOpen,
  Bot,
  Box,
  ChartLine,
  Cloud,
  Code,
  Cpu,
  Database,
  Film,
  Gamepad2,
  Globe,
  HardDrive,
  House,
  Image,
  Key,
  Layers,
  type LucideIcon,
  Mail,
  MessageSquare,
  Music,
  Network,
  Radio,
  Rss,
  Search,
  Server,
  Shield,
  Terminal,
  Webhook,
  Workflow,
  Zap,
} from 'lucide-react'
import { cn } from '@/lib/utils'

export const SERVICE_ICONS: Record<string, LucideIcon> = {
  box: Box,
  database: Database,
  globe: Globe,
  server: Server,
  chart: ChartLine,
  storage: HardDrive,
  shield: Shield,
  workflow: Workflow,
  code: Code,
  mail: Mail,
  bot: Bot,
  network: Network,
  queue: Radio,
  film: Film,
  music: Music,
  image: Image,
  house: House,
  chat: MessageSquare,
  cloud: Cloud,
  terminal: Terminal,
  key: Key,
  zap: Zap,
  cpu: Cpu,
  search: Search,
  rss: Rss,
  book: BookOpen,
  game: Gamepad2,
  webhook: Webhook,
  layers: Layers,
  activity: Activity,
}

const GUESSES: [RegExp, string][] = [
  [
    /postgres|mysql|mariadb|mongo|redis|valkey|clickhouse|couch|cassandra|timescale|cockroach|surreal|dragonfly|keydb/,
    'database',
  ],
  [/grafana|prometheus|loki|uptime|netdata|influx|victoria|glances|beszel/, 'chart'],
  [/nginx|caddy|traefik|httpd|apache|haproxy|wordpress|ghost/, 'globe'],
  [/minio|seaweed|nextcloud|syncthing|filebrowser|garage|samba|owncloud/, 'storage'],
  [
    /vaultwarden|bitwarden|authelia|authentik|keycloak|zitadel|crowdsec|wireguard|tailscale|headscale/,
    'shield',
  ],
  [/n8n|node-red|huginn|windmill|temporal|airflow|kestra/, 'workflow'],
  [/gitea|forgejo|gitlab|drone|woodpecker|code-server|jenkins/, 'code'],
  [/mail|postfix|stalwart|dovecot|roundcube/, 'mail'],
  [/ollama|open-webui|llama|vllm|localai|comfy/, 'bot'],
  [/pihole|adguard|unbound|bind9|coredns|technitium/, 'network'],
  [/rabbit|nats|kafka|mosquitto|emqx|redpanda/, 'queue'],
  [/plex|jellyfin|emby|sonarr|radarr|prowlarr|bazarr|tdarr/, 'film'],
  [/navidrome|lidarr|airsonic|funkwhale/, 'music'],
  [/immich|photoprism|piwigo|lychee/, 'image'],
  [/home-?assistant|zigbee|esphome|openhab/, 'house'],
  [/matrix|synapse|mattermost|rocket\.chat|zulip|element/, 'chat'],
  [/meilisearch|typesense|elastic|opensearch|searx/, 'search'],
  [/freshrss|miniflux|rss/, 'rss'],
  [/minecraft|valheim|terraria|factorio/, 'game'],
]

/** Picks an icon from the image or repository name. */
export function guessIcon(source: string): string {
  const s = source.toLowerCase()
  return GUESSES.find(([re]) => re.test(s))?.[1] ?? 'box'
}

const HUES = [
  'text-chart-1 bg-chart-1/12',
  'text-chart-2 bg-chart-2/12',
  'text-chart-3 bg-chart-3/12',
  'text-chart-4 bg-chart-4/12',
  'text-chart-5 bg-chart-5/12',
]

function hue(seed: string): string {
  let h = 0
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return HUES[h % HUES.length] as string
}

export function ServiceIcon({
  icon,
  seed,
  className,
  size = 'md',
}: {
  icon: string
  seed?: string
  className?: string
  size?: 'sm' | 'md' | 'lg'
}) {
  const Icon = SERVICE_ICONS[icon] ?? Box
  return (
    <span
      className={cn(
        'flex shrink-0 items-center justify-center rounded-lg',
        hue(seed ?? icon),
        size === 'sm' && 'size-6 rounded-md [&>svg]:size-3.5',
        size === 'md' && 'size-8 [&>svg]:size-4',
        size === 'lg' && 'size-10 [&>svg]:size-5',
        className,
      )}
    >
      <Icon />
    </span>
  )
}
