import { lookup } from 'node:dns/promises'
import type { LookupAddress } from 'node:dns'
import { Agent } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { Problem } from './problem'

const blocked = new BlockList()
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]] as const) blocked.addSubnet(address, prefix, 'ipv4')
for (const [address, prefix] of [['2001:db8::', 32], ['2001::', 32], ['2001:2::', 48], ['2001:10::', 28], ['2001:20::', 28], ['2002::', 16]] as const) blocked.addSubnet(address, prefix, 'ipv6')
const globalV6 = new BlockList(); globalV6.addSubnet('2000::', 3, 'ipv6')
export const defaultPushHosts = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com', '*.notify.windows.com']

export function publicPushAddress(address: string) {
  const family = isIP(address)
  return family === 4 ? !blocked.check(address, 'ipv4') : family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6')
}

export async function approvePushDestination(endpoint: string, allowed = defaultPushHosts) {
  let url: URL
  try { url = new URL(endpoint) } catch { throw new Problem(422, 'INVALID_PUSH_ENDPOINT', 'The push endpoint is invalid.') }
  const host = url.hostname.toLowerCase()
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || (url.port && url.port !== '443')
    || !allowed.some((rule) => rule.startsWith('*.') ? host.endsWith(rule.slice(1)) && host.length > rule.length - 1 : host === rule)) {
    throw new Problem(422, 'INVALID_PUSH_ENDPOINT', 'The push destination is not allowed by this server.')
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let addresses: LookupAddress[]
  try {
    addresses = await Promise.race([lookup(host, { all: true, verbatim: true }), new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Problem(503, 'PUSH_DNS_UNAVAILABLE', 'The push destination could not be resolved.')), 5000)
    })])
  } catch (error) {
    if (error instanceof Problem) throw error
    throw new Problem(503, 'PUSH_DNS_UNAVAILABLE', 'The push destination could not be resolved.')
  } finally { clearTimeout(timer) }
  if (!addresses.length || addresses.length > 64 || addresses.some((item) => !publicPushAddress(item.address))) {
    throw new Problem(422, 'INVALID_PUSH_ENDPOINT', 'The push destination must resolve to public addresses.')
  }
  return { host, addresses }
}

export function pinnedPushAgent(destination: { host: string; addresses: LookupAddress[] }) {
  return new Agent({ keepAlive: false, lookup: (hostname, options, callback) => {
    if (hostname.toLowerCase() !== destination.host) { callback(new Error('Unexpected push host'), '', 4); return }
    const family = typeof options === 'object' ? options.family : options
    const addresses = destination.addresses.filter((item) => !family || item.family === family)
    if (!addresses.length) { callback(new Error('No approved push address'), '', 4); return }
    if (typeof options === 'object' && options.all) callback(null, addresses)
    else callback(null, addresses[0]!.address, addresses[0]!.family)
  } })
}
