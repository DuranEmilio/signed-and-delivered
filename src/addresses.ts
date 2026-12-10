import { BlockList, isIP } from "node:net";

// IPv4 ranges that are not public unicast addresses, from the IANA special-purpose registry
const special4 = new BlockList();
for (const [network, bits] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, where cloud providers put their metadata service
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relays
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and broadcast
] as const) {
  special4.addSubnet(network, bits, "ipv4");
}

// In IPv6 only 2000::/3 is public unicast, and these parts of it are not.
// ponytail: an address that carries an IPv4 one inside (::ffff:0:0/96, 64:ff9b::/96,
// 2002::/16) is refused whatever it carries. Unwrap them if a receiver ever needs one.
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
const special6 = new BlockList();
for (const [network, bits] of [
  ["2001::", 23], // protocol assignments, Teredo among them
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4
  ["3fff::", 20], // documentation
] as const) {
  special6.addSubnet(network, bits, "ipv6");
}

/** Whether a request may go to this address. Anything that is not an address is refused. */
export function isPublic(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !special4.check(address, "ipv4");
  if (family === 6) {
    return global6.check(address, "ipv6") && !special6.check(address, "ipv6");
  }
  return false;
}
