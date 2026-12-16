import { BlockList, isIP } from 'node:net'

/**
 * 非公网地址：私网、回环、链路本地、运营商 NAT、基准测试、组播与保留地址；内嵌 IPv4 地址的
 * IPv6（映射、兼容、NAT64、6to4、Teredo）一律视为非公网，避免借它绕到内网。
 * IPv4 与 IPv6 分两张表：同一张表里 `::ffff:0:0/96` 会把所有 IPv4 地址都判为命中。
 */
const nonPublicV4 = new BlockList()
const nonPublicV6 = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) nonPublicV4.addSubnet(network, prefix, 'ipv4')
for (const [network, prefix] of [
  ['::', 96], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001:db8::', 32],
  ['2001::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) nonPublicV6.addSubnet(network, prefix, 'ipv6')

const loopback = new BlockList()
loopback.addSubnet('127.0.0.0', 8, 'ipv4')
loopback.addAddress('::1', 'ipv6')

/** 企业内网可能使用的地址：私网、运营商 NAT（部分组网工具使用）与 IPv6 唯一本地地址。 */
const internalV4 = new BlockList()
for (const [network, prefix] of [
  ['10.0.0.0', 8], ['100.64.0.0', 10], ['172.16.0.0', 12], ['192.168.0.0', 16],
] as const) internalV4.addSubnet(network, prefix, 'ipv4')
const internalV6 = new BlockList()
internalV6.addSubnet('fc00::', 7, 'ipv6')

export function isPublicAddress(address: string): boolean {
  return isIP(address) === 6 ? !nonPublicV6.check(address, 'ipv6') : !nonPublicV4.check(address, 'ipv4')
}

/** `reserved`：链路本地（含云主机元数据地址）、组播、保留地址与 IPv4 映射的 IPv6，任何情况下都不应访问。 */
export type AddressScope = 'public' | 'internal' | 'loopback' | 'reserved'

export function addressScope(address: string): AddressScope {
  const family = isIP(address)
  if (!family) return 'reserved'
  if (isPublicAddress(address)) return 'public'
  if (family === 6) {
    if (loopback.check(address, 'ipv6')) return address.toLowerCase().startsWith('::ffff:') ? 'reserved' : 'loopback'
    return internalV6.check(address, 'ipv6') ? 'internal' : 'reserved'
  }
  if (loopback.check(address, 'ipv4')) return 'loopback'
  return internalV4.check(address, 'ipv4') ? 'internal' : 'reserved'
}
