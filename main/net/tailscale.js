import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Tailscale no se barre: se le pregunta.
 *
 * En Windows la interfaz de Tailscale tiene una sola dirección (/32): no es un
 * barrio con vecinos sino túneles privados hacia cada aparato de la tailnet, sin
 * ARP que leer ni subred que recorrer. Y los celulares, del otro lado del túnel,
 * no contestan en ningún puerto. El único que sabe quién está es Tailscale, así
 * que la lista sale de `tailscale status --json` y la latencia de `tailscale ping`
 * (que además dice si el túnel va directo, y por dónde).
 *
 * La CLI de Tailscale no se traduce: su salida es la misma en cualquier Windows.
 */

const CANDIDATES = [
  process.env.ProgramFiles && join(process.env.ProgramFiles, 'Tailscale', 'tailscale.exe'),
  process.env['ProgramFiles(x86)'] && join(process.env['ProgramFiles(x86)'], 'Tailscale', 'tailscale.exe')
].filter(Boolean)

let bin = null

function run (args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { windowsHide: true, timeout, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      if (err) { err.stdout = stdout; err.stderr = stderr; reject(err) } else resolve(stdout)
    })
  })
}

async function findBin () {
  if (bin) return bin
  for (const c of CANDIDATES) if (existsSync(c)) return (bin = c)
  // En PATH (Linux, macOS, o una instalación a mano).
  bin = 'tailscale'
  try { await run(['version'], 3000); return bin } catch { bin = null; return null }
}

/**
 * La tailnet como la ve esta máquina. `null` si Tailscale no está instalado;
 * `{ error }` si está pero no contesta (apagado, sin sesión).
 */
export async function tailnetStatus () {
  if (!(await findBin())) return null
  let json
  try {
    json = JSON.parse(await run(['status', '--json'], 5000))
  } catch (err) {
    const text = String(err.stderr || err.stdout || err.message).trim().split('\n')[0]
    return { error: text || 'Tailscale no contestó' }
  }
  if (json.BackendState && json.BackendState !== 'Running') {
    return { error: json.BackendState === 'Stopped' ? 'Tailscale está apagado' : `Tailscale: ${json.BackendState}` }
  }

  const v4 = (ips) => (ips || []).find(ip => /^\d+\.\d+\.\d+\.\d+$/.test(ip)) || null
  const peers = Object.values(json.Peer || {})
    .map(p => ({
      ip: v4(p.TailscaleIPs),
      name: p.HostName || (p.DNSName || '').split('.')[0] || null,
      dnsName: (p.DNSName || '').replace(/\.$/, '') || null,
      os: p.OS || null,
      online: !!p.Online,
      lastSeen: p.LastSeen && !p.LastSeen.startsWith('0001') ? Date.parse(p.LastSeen) : null,
      shared: !!p.ShareeNode
    }))
    // Los nodos de Funnel (y otros de infraestructura) no tienen IPv4 ni nombre propio.
    .filter(p => p.ip && p.name)

  return {
    self: { ip: v4(json.Self?.TailscaleIPs), name: json.Self?.HostName || null },
    peers
  }
}

/**
 * Un ping por el túnel. Devuelve la latencia y por dónde fue: `direct` con la
 * dirección del otro lado (si es de la LAN, el aparato también está en tu red),
 * o `relay` con el DERP que lo llevó. `null` si no contestó.
 */
export async function tailnetPing (ip, timeoutMs = 2500) {
  if (!(await findBin())) return null
  let out
  try {
    out = await run(['ping', '-c', '1', '--timeout', `${Math.ceil(timeoutMs / 1000)}s`, ip], timeoutMs + 1500)
  } catch (err) {
    out = err.stdout || ''
  }
  const m = /pong from \S+ \([^)]+\) via (\S+) in (\d+(?:\.\d+)?)ms/.exec(out)
  if (!m) return null
  const via = m[1]
  const relay = /^DERP\(([^)]+)\)/.exec(via)
  return relay
    ? { ms: Math.round(+m[2]), relay: relay[1], endpoint: null }
    : { ms: Math.round(+m[2]), relay: null, endpoint: via.replace(/:\d+$/, '').replace(/^\[|\]$/g, '') }
}

