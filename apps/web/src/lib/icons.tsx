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

/**
 * GitHub's mark (the octocat silhouette), for a GitHub source or account. lucide-react's brand icons are deprecated, so
 * it is drawn here: filled with the text colour, 24 by 24 unless a class sizes it, as a lucide icon is. The view box
 * leaves a margin, so the filled mark looks as big as the line icons next to it.
 */
export function GithubIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="24"
      height="24"
      viewBox="-1.5 -1.5 19 19"
      fill="currentColor"
      aria-hidden="true"
      className={className}
    >
      <path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z" />
    </svg>
  )
}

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
