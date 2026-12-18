import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { MediaError } from '@media-ingest/sdk';
import { sourceNetworkError } from './source-errors.js';
import { BlockList, type LookupFunction, isIP } from 'node:net';

/**
 * Destinations a server-side fetch must not reach: the IANA IPv4 and IPv6 special-purpose
 * registries (entries that are not globally reachable, plus documentation, benchmarking and
 * deprecated relay ranges), multicast and the IPv4 reserved block. IPv6 must also be global
 * unicast (2000::/3), which excludes mapped/translated IPv4, loopback, link-local and ULA.
 */
const blockedV4: ReadonlyArray<[string, number]> = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // shared address space (CGN)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // deprecated 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, including limited broadcast
];
const blockedV6: ReadonlyArray<[string, number]> = [
  ['2001::', 23], // IETF protocol assignments, including Teredo
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4
  ['3fff::', 20], // documentation
];

const blocked = new BlockList();
for (const [network, prefix] of blockedV4) blocked.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of blockedV6) blocked.addSubnet(network, prefix, 'ipv6');
const globalUnicast = new BlockList();
globalUnicast.addSubnet('2000::', 3, 'ipv6');

/** True only for a literal IPv4 or IPv6 address that is publicly routable. */
export function isPublicAddress(address: string): boolean {
  const normalized = address.toLowerCase().replace(/^\[|\]$/g, '');
  const family = isIP(normalized);
  if (family === 4) return !blocked.check(normalized, 'ipv4');
  if (family === 6)
    return globalUnicast.check(normalized, 'ipv6') && !blocked.check(normalized, 'ipv6');
  return false;
}

export async function resolvePublicAddresses(
  host: string,
  resolve: (name: string) => Promise<readonly LookupAddress[]> = (name) =>
    lookup(name, { all: true }),
) {
  const hostname = host.replace(/^\[|\]$/g, '');
  const family = isIP(hostname);
  const addresses = family
    ? [{ address: hostname, family }]
    : await resolve(hostname).catch((error) => {
        throw sourceNetworkError(error);
      });
  if (!addresses.length || addresses.some((entry) => !isPublicAddress(entry.address)))
    throw new MediaError(
      'invalid_input',
      'Private and reserved network destinations are forbidden',
    );
  return addresses;
}

/** Node can request an array even for a single pinned destination. */
export function pinnedLookup({ address, family }: LookupAddress): LookupFunction {
  return (_host, options, callback) =>
    options?.all ? callback(null, [{ address, family }]) : callback(null, address, family);
}
