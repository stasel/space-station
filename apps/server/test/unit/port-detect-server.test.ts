import { describe, expect, it } from 'vitest'
import { mergeListening, PROC_NET_SCRIPT, parseProcNet, parseProcNetDump } from '#/docker/proc-net.ts'

// The /proc/net parser behind ports.detect, on samples in the kernel's format (little-endian hex addresses).

const HEADER4 =
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode'
const HEADER6 =
  '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode'
const tail = '00000000:00000000 00:00000000 00000000     0        0 1234 1 0000000000000000 100 0 0 10 0'

const TCP = [
  HEADER4,
  // 0.0.0.0:80 LISTEN
  `   0: 00000000:0050 00000000:0000 0A ${tail}`,
  // 127.0.0.1:8080 LISTEN
  `   1: 0100007F:1F90 00000000:0000 0A ${tail}`,
  // 172.18.0.5:80 <- 172.18.0.1:51234 ESTABLISHED: a connection, not a listener
  `   2: 050012AC:0050 010012AC:C822 01 ${tail}`,
  // 127.0.0.1:5000 TIME_WAIT
  `   3: 0100007F:1388 0100007F:9C40 06 ${tail}`,
].join('\n')

const TCP6 = [
  HEADER6,
  // [::]:80 LISTEN
  `   0: 00000000000000000000000000000000:0050 00000000000000000000000000000000:0000 0A ${tail}`,
  // [::1]:9000 LISTEN
  `   1: 00000000000000000000000001000000:2328 00000000000000000000000000000000:0000 0A ${tail}`,
  // [::ffff:127.0.0.1]:8080 LISTEN
  `   2: 0000000000000000FFFF00000100007F:1F90 00000000000000000000000000000000:0000 0A ${tail}`,
  // [fe80::1]:22 ESTABLISHED
  `   3: 000080FE000000000000000001000000:0016 000080FE000000000000000002000000:D431 01 ${tail}`,
].join('\n')

const UDP = [
  HEADER4,
  // 0.0.0.0:53 unconnected
  `  10: 00000000:0035 00000000:0000 07 ${tail}`,
  // 172.18.0.5:41000 connected to 8.8.8.8:53: a client socket, not a listener
  `  11: 050012AC:A028 08080808:0035 01 ${tail}`,
  // 127.0.0.1:41001 in state 07 but with a peer
  `  12: 0100007F:A029 0B00007F:0035 07 ${tail}`,
].join('\n')

const UDP6 = [
  HEADER6,
  // [::1]:53 unconnected
  `  20: 00000000000000000000000001000000:0035 00000000000000000000000000000000:0000 07 ${tail}`,
].join('\n')

describe('parseProcNet', () => {
  it('reads IPv4 TCP listeners and skips connections and other states', () => {
    expect(parseProcNet(TCP, 'tcp', 4)).toEqual([
      { protocol: 'tcp', address: '0.0.0.0', port: 80, loopback: false },
      { protocol: 'tcp', address: '127.0.0.1', port: 8080, loopback: true },
    ])
  })

  it('reads IPv6 TCP listeners, with loopback for ::1 and IPv4-mapped 127.x', () => {
    expect(parseProcNet(TCP6, 'tcp', 6)).toEqual([
      { protocol: 'tcp', address: '::', port: 80, loopback: false },
      { protocol: 'tcp', address: '::1', port: 9000, loopback: true },
      { protocol: 'tcp', address: '::ffff:127.0.0.1', port: 8080, loopback: true },
    ])
  })

  it('reads UDP sockets that are bound with no peer only', () => {
    expect(parseProcNet(UDP, 'udp', 4)).toEqual([
      { protocol: 'udp', address: '0.0.0.0', port: 53, loopback: false },
    ])
    expect(parseProcNet(UDP6, 'udp', 6)).toEqual([
      { protocol: 'udp', address: '::1', port: 53, loopback: true },
    ])
  })

  it('treats all of 127.0.0.0/8 as loopback, and nothing else', () => {
    const line = (addr: string) => `   0: ${addr}:0050 00000000:0000 0A ${tail}`
    // 127.0.0.2, 127.255.255.254, 128.0.0.1, 1.0.0.127 (big-endian 127.0.0.1 read the wrong way)
    expect(parseProcNet(line('0200007F'), 'tcp', 4)[0]).toMatchObject({
      address: '127.0.0.2',
      loopback: true,
    })
    expect(parseProcNet(line('FEFFFF7F'), 'tcp', 4)[0]).toMatchObject({
      address: '127.255.255.254',
      loopback: true,
    })
    expect(parseProcNet(line('01000080'), 'tcp', 4)[0]).toMatchObject({
      address: '128.0.0.1',
      loopback: false,
    })
    expect(parseProcNet(line('7F000001'), 'tcp', 4)[0]).toMatchObject({
      address: '1.0.0.127',
      loopback: false,
    })
    // ::2 and a global address are not loopback
    const line6 = (addr: string) => `   0: ${addr}:0050 00000000000000000000000000000000:0000 0A ${tail}`
    expect(parseProcNet(line6('00000000000000000000000002000000'), 'tcp', 6)[0]).toMatchObject({
      address: '::2',
      loopback: false,
    })
    expect(parseProcNet(line6('B80D0120000000000000000001000000'), 'tcp', 6)[0]).toMatchObject({
      address: '2001:db8::1',
      loopback: false,
    })
  })

  it("skips Docker's embedded DNS server on 127.0.0.11", () => {
    // as read in a busybox container on a user-defined network, next to nc -u -l -p 5353 on [::]
    const tcp = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0B00007F:860F 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1069738 1 000000001c571067 100 0 0 10 0',
    ].join('\n')
    const udp = [
      '   sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops',
      ' 6977: 0B00007F:C3EA 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 1069737 2 00000000a4ac7066 0',
    ].join('\n')
    const udp6 =
      ' 7137: 00000000000000000000000000000000:14E9 00000000000000000000000000000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 1070585 2 00000000f0d04641 0'
    expect(parseProcNet(tcp, 'tcp', 4)).toEqual([])
    expect(parseProcNet(udp, 'udp', 4)).toEqual([])
    expect(parseProcNet(udp6, 'udp', 6)).toEqual([
      { protocol: 'udp', address: '::', port: 5353, loopback: false },
    ])
  })

  it('skips the header, blank lines, other families and malformed lines', () => {
    expect(parseProcNet(`${HEADER4}\n\n`, 'tcp', 4)).toEqual([])
    // an IPv6 line read as IPv4 (and the other way round) is not mistaken for an address
    expect(parseProcNet(TCP6, 'tcp', 4)).toEqual([])
    expect(parseProcNet(TCP, 'tcp', 6)).toEqual([])
    expect(parseProcNet(`   0: 0000000Z:0050 00000000:0000 0A ${tail}`, 'tcp', 4)).toEqual([])
    expect(parseProcNet(`   0: 00000000:0000 00000000:0000 0A ${tail}`, 'tcp', 4)).toEqual([])
    expect(parseProcNet('garbage', 'tcp', 4)).toEqual([])
  })
})

describe('mergeListening', () => {
  it('dedupes across IPv4, IPv6 and addresses, loopback only when every bind is', () => {
    const sockets = [
      ...parseProcNet(TCP, 'tcp', 4),
      ...parseProcNet(TCP6, 'tcp', 6),
      ...parseProcNet(UDP, 'udp', 4),
      ...parseProcNet(UDP6, 'udp', 6),
    ]
    expect(mergeListening(sockets)).toEqual([
      // 0.0.0.0:53/udp and [::1]:53/udp: reachable from outside
      { port: 53, protocol: 'udp', loopbackOnly: false },
      // 0.0.0.0:80 and [::]:80
      { port: 80, protocol: 'tcp', loopbackOnly: false },
      // 127.0.0.1:8080 and [::ffff:127.0.0.1]:8080
      { port: 8080, protocol: 'tcp', loopbackOnly: true },
      { port: 9000, protocol: 'tcp', loopbackOnly: true },
    ])
  })

  it('sorts by port, TCP before UDP', () => {
    const s = (protocol: 'tcp' | 'udp', port: number) => ({
      protocol,
      port,
      address: '0.0.0.0',
      loopback: false,
    })
    expect(mergeListening([s('udp', 53), s('udp', 5353), s('tcp', 53), s('tcp', 22)])).toEqual([
      { port: 22, protocol: 'tcp', loopbackOnly: false },
      { port: 53, protocol: 'tcp', loopbackOnly: false },
      { port: 53, protocol: 'udp', loopbackOnly: false },
      { port: 5353, protocol: 'udp', loopbackOnly: false },
    ])
  })
})

describe('parseProcNetDump', () => {
  it('splits the script output by file, also when a file is missing', () => {
    // no udp6: IPv6 is turned off in the namespace and cat printed nothing
    const out = `== tcp\n${TCP}\n== tcp6\n${TCP6}\n== udp\n${UDP}\n== udp6\n`
    expect(parseProcNetDump(out)).toEqual([
      { port: 53, protocol: 'udp', loopbackOnly: false },
      { port: 80, protocol: 'tcp', loopbackOnly: false },
      { port: 8080, protocol: 'tcp', loopbackOnly: true },
      { port: 9000, protocol: 'tcp', loopbackOnly: true },
    ])
  })

  it('reads each file with its own protocol and family', () => {
    // the same IPv4 line under udp is a TCP state, so not a UDP listener; under tcp6 it is not an IPv6 address
    const out = `== udp\n${TCP}\n== tcp6\n${TCP}\n== tcp\n${TCP}\n`
    expect(parseProcNetDump(out)).toEqual([
      { port: 80, protocol: 'tcp', loopbackOnly: false },
      { port: 8080, protocol: 'tcp', loopbackOnly: true },
    ])
  })

  it('prints a marker before each of the four files', () => {
    expect(PROC_NET_SCRIPT).toContain('for f in tcp tcp6 udp udp6;')
    expect(PROC_NET_SCRIPT).toContain('echo "== $f"')
  })
})
