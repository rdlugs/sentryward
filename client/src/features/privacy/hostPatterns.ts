// Client copies of the host pattern matching in
// server/src/services/privacyPolicy.ts, so the workspace form can flag hosts
// the instance does not cover before a round trip. Keep the semantics in step
// with the server (hostPatterns.test.ts reuses its cases); the server's check
// on save stays authoritative.

// Lowercase, no scheme or path, no trailing dot: the form patterns are stored
// and compared in.
export function normalizeHostPattern(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/\.$/, "")
}

function splitPattern(pattern: string): { name: string; port?: string } {
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(pattern)
  if (bracketed) return { name: bracketed[1]!, port: bracketed[2] }
  const [name, port] = pattern.split(":")
  return { name: name!, port }
}

// `example.com` matches that host only, `*.example.com` any host below it
// (not the apex), and a `:port` must match too when one is given.
export function hostMatches(pattern: string, target: { hostname: string; port: string }): boolean {
  const { name, port } = splitPattern(normalizeHostPattern(pattern))
  if (port && port !== target.port) return false
  const hostname = target.hostname.toLowerCase()
  if (name.startsWith("*.")) return hostname.endsWith(name.slice(1))
  return hostname === name
}

// Whether every host `inner` matches is also matched by `outer`.
export function patternCovers(outer: string, inner: string): boolean {
  const o = splitPattern(normalizeHostPattern(outer))
  const i = splitPattern(normalizeHostPattern(inner))
  if (o.port && o.port !== i.port) return false
  if (!i.name.startsWith("*.")) return hostMatches(outer, { hostname: i.name, port: i.port ?? o.port ?? "" })
  return o.name.startsWith("*.") && i.name.slice(1).endsWith(o.name.slice(1))
}

// The hosts no instance pattern covers; none when the instance does not
// restrict hosts.
export function hostsOutsideInstance(instanceHosts: string[], hosts: string[]): string[] {
  if (!instanceHosts.length) return []
  return hosts.filter((host) => !instanceHosts.some((outer) => patternCovers(outer, host)))
}
