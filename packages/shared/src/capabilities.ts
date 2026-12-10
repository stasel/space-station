/**
 * The Linux capabilities a service can add or drop (Advanced → Add capabilities, Drop capabilities), for the pickers
 * and the risky-settings warnings. The catalog is every capability Docker accepts: those of capabilities(7) up to
 * CHECKPOINT_RESTORE (Linux 5.9, the last one added), which is the list Docker checks names against (moby/sys
 * capability's `ListKnown`). Names are as Docker's API takes them, without the `CAP_` prefix; Docker accepts either.
 *
 * The spec takes any well-formed name (`CAP_NAME_RE`), not only these: a name typed for a newer kernel and Docker, or
 * stored before, keeps loading and is never rewritten. The pickers show such a name as unknown to Space station.
 */

/**
 * A capability name as the spec stores it: upper case, with or without `CAP_`. The same rule spec.ts checks. Not
 * `CAP_ALL`: Docker takes every capability only as the bare `ALL`, and refuses `CAP_ALL` as a capability it does not
 * know, so the name would read as ALL here (normalizeCap) and fail at the deploy.
 */
export const CAP_NAME_RE = /^(?!CAP_ALL$)(?:CAP_)?[A-Z_]{2,40}$/

/** Docker's word for every capability at once: `cap_add: ALL` grants them all, `cap_drop: ALL` starts from none. */
export const ALL_CAPABILITIES = 'ALL'

export interface CapabilityInfo {
  /** As Docker's API takes it: no `CAP_` prefix. */
  name: string
  /** What it allows, in one plain line. */
  summary: string
  /** Docker grants it to every container unless it is dropped. */
  default: boolean
  /**
   * Why adding it weakens what keeps the container apart from the server, for the ones that do. One clause without a
   * colon and without words that point back to the summary, as it reads in two places: after "Adds NET_ADMIN: " in
   * the warnings, and with its first letter in upper case as the sentence after the summary in the pickers.
   */
  risk?: string
}

const cap = (name: string, summary: string, risk?: string): CapabilityInfo =>
  risk ? { name, summary, default: false, risk } : { name, summary, default: false }
const granted = (name: string, summary: string): CapabilityInfo => ({ name, summary, default: true })

/**
 * Every capability Docker accepts, by name. `default` is Docker's default set as Docker Engine 29 has it (moby
 * `oci/caps/defaults.go`): the 14 a container gets without any cap_add or cap_drop.
 */
export const CAPABILITIES: readonly CapabilityInfo[] = [
  granted('AUDIT_WRITE', "Write records to the kernel's audit log"),
  // the kernel takes audit rules, and turns auditing on or off, only for processes in the server's own PID namespace
  // (kernel/audit.c, audit_netlink_ok), and a container here always has its own: Space station has no option to share
  // the server's
  cap(
    'AUDIT_CONTROL',
    "Change the kernel's audit rules or turn auditing off (the kernel refuses this in a container)",
  ),
  // the kernel sends its audit records only into the server's own network namespace (kauditd_send_multicast_skb): a
  // container in host network mode gets every one of them, a container on a bridge none
  cap(
    'AUDIT_READ',
    "Read the kernel's audit log",
    'in host network mode it reads what the whole server writes to the audit log, logins included',
  ),
  cap('BLOCK_SUSPEND', 'Keep the server from going to sleep'),
  cap(
    'BPF',
    'Load small programs (BPF) into the kernel that watch or filter what the system does',
    "BPF programs run in the server's kernel and can watch the whole server",
  ),
  cap('CHECKPOINT_RESTORE', 'Save running processes and restore them later (checkpoint tools such as CRIU)'),
  granted('CHOWN', 'Change who owns a file'),
  granted('DAC_OVERRIDE', 'Read, write and run any file, whatever its permissions say'),
  cap(
    'DAC_READ_SEARCH',
    'Read any file and list any folder, whatever their permissions say',
    "it has been used to read the server's own files from inside a container",
  ),
  granted('FOWNER', 'Change the permissions of files it does not own'),
  granted('FSETID', 'Keep the "run as its owner" mark of a program file when changing the file'),
  cap('IPC_LOCK', 'Lock memory so it is never moved to swap (some databases and VPNs use it)'),
  cap('IPC_OWNER', "Use other users' shared memory and message queues, whatever their permissions say"),
  granted('KILL', "Stop or signal other users' processes"),
  cap('LEASE', 'Take leases on files, to hear before another process opens one'),
  cap('LINUX_IMMUTABLE', 'Mark files as unchangeable or append-only'),
  cap(
    'MAC_ADMIN',
    'Change the AppArmor or SELinux security policy',
    'it can loosen the security policy that keeps containers apart',
  ),
  cap(
    'MAC_OVERRIDE',
    'Get past the AppArmor or SELinux security policy',
    'it can ignore the security policy that keeps containers apart',
  ),
  granted('MKNOD', 'Create device files'),
  cap(
    'NET_ADMIN',
    'Change network settings: interfaces, routes, firewall rules, VPN tunnels',
    "in host network mode it can change the server's own network and firewall",
  ),
  granted('NET_BIND_SERVICE', 'Listen on ports below 1024'),
  cap('NET_BROADCAST', 'Send broadcasts and listen to multicast (current kernels do not check it)'),
  granted('NET_RAW', 'Send raw network packets, as ping and network tools do'),
  cap(
    'PERFMON',
    'Watch the performance of the system and its processes (perf)',
    'it sees performance data of the whole server, which can reveal what other programs do',
  ),
  granted('SETFCAP', 'Give program files capabilities of their own'),
  granted('SETGID', 'Run as another group'),
  granted('SETPCAP', 'Change the capabilities of its own processes'),
  granted('SETUID', 'Run as another user, as su and sudo do'),
  cap(
    'SYS_ADMIN',
    'Many admin tasks: mount file systems, create namespaces and more',
    'it comes close to full root on the server and is the usual way out of a container',
  ),
  // reboot in a container's own PID namespace ends only that namespace, and Docker's seccomp profile refuses kexec
  cap(
    'SYS_BOOT',
    'Reboot, which in a container only stops the container (Docker blocks loading a new kernel)',
  ),
  granted('SYS_CHROOT', 'Change the root folder of a process (chroot)'),
  cap(
    'SYS_MODULE',
    'Load and remove kernel modules',
    "a module runs inside the server's kernel, with full control of the server",
  ),
  cap('SYS_NICE', 'Raise the priority of processes and choose the CPUs they run on'),
  cap('SYS_PACCT', 'Turn process accounting on or off'),
  cap(
    'SYS_PTRACE',
    'Inspect and control other processes, as debuggers (gdb, strace) do',
    'it can read the memory, and so the secrets, of every process in the container',
  ),
  cap(
    'SYS_RAWIO',
    'Raw access to devices and I/O ports',
    "it can read and write the server's memory and disks directly",
  ),
  cap('SYS_RESOURCE', 'Go past resource limits: open files, disk quotas, locked memory'),
  cap('SYS_TIME', 'Set the system clock', 'it changes the clock of the server and of every container'),
  cap('SYS_TTY_CONFIG', 'Configure and hang up terminals'),
  cap(
    'SYSLOG',
    "Read and clear the kernel's log",
    "the kernel log is the whole server's and shows kernel addresses that help attacks",
  ),
  cap('WAKE_ALARM', 'Set alarms that wake the system from sleep'),
]

/** `ALL` as the pickers show it. Not a capability: Docker's word for all of them (see ALL_CAPABILITIES). */
export const ALL_CAPABILITIES_INFO: CapabilityInfo = {
  name: ALL_CAPABILITIES,
  summary: 'Every capability at once',
  default: false,
  risk: 'nearly as much power over the server as privileged mode',
}

/** The capabilities Docker grants every container unless dropped, by name. */
export const DEFAULT_CAPABILITIES: readonly string[] = CAPABILITIES.filter((c) => c.default).map(
  (c) => c.name,
)

const BY_NAME = new Map(CAPABILITIES.map((c) => [c.name, c]))

/**
 * A capability name as Docker's API takes it and the catalog lists it: trimmed, upper case, without `CAP_`. A stored
 * name is compared through this, never rewritten with it.
 */
export function normalizeCap(name: string): string {
  const upper = name.trim().toUpperCase()
  return upper.startsWith('CAP_') ? upper.slice(4) : upper
}

/** A name the spec takes (CAP_NAME_RE), once normalized: what a typed name must be to be added. */
export function isCapName(name: string): boolean {
  return CAP_NAME_RE.test(normalizeCap(name))
}

/** What the catalog knows of a name (with or without `CAP_`, any case; `ALL` too), or null for one it lacks. */
export function capInfo(name: string): CapabilityInfo | null {
  const n = normalizeCap(name)
  return n === ALL_CAPABILITIES ? ALL_CAPABILITIES_INFO : (BY_NAME.get(n) ?? null)
}

export interface CapabilitySettings {
  privileged: boolean
  capAdd: readonly string[]
  capDrop: readonly string[]
}

/**
 * The capabilities a container ends up with, by name, as Docker works them out (moby `oci/caps` TweakCapabilities):
 * privileged mode gets every one and ignores both lists; Add ALL gets every one but those dropped; Drop ALL gets only
 * those added; otherwise the dropped ones come off Docker's defaults first and the added ones go on after, so a
 * capability both added and dropped is kept. Names the catalog lacks are kept as they are added (Docker refuses them).
 */
export function effectiveCapabilities(s: CapabilitySettings): Set<string> {
  const all = CAPABILITIES.map((c) => c.name)
  if (s.privileged) return new Set(all)
  const add = s.capAdd.map(normalizeCap)
  const drop = new Set(s.capDrop.map(normalizeCap))
  if (add.includes(ALL_CAPABILITIES)) return new Set(all.filter((c) => !drop.has(c)))
  if (drop.has(ALL_CAPABILITIES)) return new Set(add)
  return new Set([...DEFAULT_CAPABILITIES.filter((c) => !drop.has(c)), ...add])
}

export interface CapabilityWarning {
  /** The list it is about; `both` for what comes of the two together (or of privileged mode). */
  list: 'add' | 'drop' | 'both'
  message: string
}

/**
 * What to say about a service's capabilities: each risky one added (with why), each name the catalog lacks, one both
 * added and dropped (with what Docker does about it), and lists privileged mode makes pointless. Warnings, never
 * errors: Docker takes all of these but the unknown names, which a newer Docker may know. Each message is said once
 * (the pages key their lines by it): a name under several spellings, or in both lists, is said under the first.
 */
export function capabilityWarnings(s: CapabilitySettings): CapabilityWarning[] {
  const out: CapabilityWarning[] = []
  const seen = new Set<string>()
  for (const [list, names] of [
    ['add', s.capAdd],
    ['drop', s.capDrop],
  ] as const) {
    for (const name of names) {
      const key = normalizeCap(name)
      if (seen.has(key)) continue
      seen.add(key)
      const info = capInfo(name)
      if (!info)
        out.push({
          list,
          message: `${name} is not a capability Space station knows: check the name, as Docker refuses one it does not know`,
        })
      else if (list === 'add' && info.risk) out.push({ list, message: `Adds ${name}: ${info.risk}` })
    }
  }
  if (s.privileged) {
    if (s.capAdd.length || s.capDrop.length)
      out.push({
        list: 'both',
        message:
          'Privileged mode gives the container every capability: the added and dropped ones make no difference',
      })
    return out
  }
  const has = effectiveCapabilities(s)
  const dropped = new Set(s.capDrop.map(normalizeCap))
  // not a name the catalog lacks: Docker refuses it in either list, so no container has it or not, and the line
  // above about the name says so
  const both = [...new Set(s.capAdd.map(normalizeCap))].filter((n) => dropped.has(n) && capInfo(n))
  for (const n of both)
    out.push({
      list: 'both',
      message:
        n === ALL_CAPABILITIES
          ? 'ALL is both added and dropped: Docker gives the container every capability'
          : has.has(n)
            ? `${n} is both added and dropped: Docker drops first and then adds, so the container has it`
            : `${n} is both added and dropped: with ALL added, Docker leaves out the dropped ones, so the container does not have it`,
    })
  return out
}
