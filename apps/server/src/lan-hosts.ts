import os from 'node:os';

export function lanHosts(): string[] {
  let ifaces: ReturnType<typeof os.networkInterfaces>;
  try {
    ifaces = os.networkInterfaces();
  } catch {
    // Network discovery can be temporarily denied or unavailable. Keep the
    // pairing session intact and retry on the next info request.
    return [];
  }
  const hosts: string[] = [];
  for (const entries of Object.values(ifaces)) {
    for (const item of entries ?? []) {
      if (item.family === 'IPv4' && !item.internal && item.address) {
        hosts.push(item.address);
      }
    }
  }
  return [...new Set(hosts)];
}
