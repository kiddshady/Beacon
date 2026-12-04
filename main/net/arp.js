import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** IP seguida de MAC en cualquier separador. Parsea así sin importar el idioma de Windows. */
const ROW = /(\d{1,3}(?:\.\d{1,3}){3})\s+([0-9a-f]{2}(?:[-:][0-9a-f]{2}){5})\s+(\S+)/gi

const MULTICAST_OR_BROADCAST = /^(?:224\.|239\.|255\.|0\.)/

/**
 * La tabla ARP del sistema: quién le contestó a esta máquina a nivel de enlace.
 *
 * Es la mitad silenciosa del descubrimiento. Un host puede rechazar todos los puertos
 * y aun así responder ARP — con lo cual sigue apareciendo acá.
 */
export async function readArpTable () {
  let stdout = ''
  try {
    ({ stdout } = await run('arp', ['-a'], { windowsHide: true, timeout: 5000, maxBuffer: 4 << 20 }))
  } catch {
    return new Map()
  }

  const table = new Map()
  for (const m of stdout.matchAll(ROW)) {
    const ip = m[1]
    const mac = m[2].replace(/-/g, ':').toUpperCase()
    const type = /din|dyn/i.test(m[3]) ? 'dynamic' : 'static'

    if (MULTICAST_OR_BROADCAST.test(ip)) continue
    if (mac === 'FF:FF:FF:FF:FF:FF') continue
    // Las MAC multicast de IPv4 (01:00:5E:...) no son dispositivos.
    if (mac.startsWith('01:00:5E')) continue

    table.set(ip, { ip, mac, type })
  }
  return table
}

/**
 * Los que solo figuran en la tabla ARP, ¿siguen estando? Windows guarda a un
 * vecino que se fue durante mucho tiempo (como Stale), y `arp -a` lo sigue
 * mostrando: un celular que se fue hace una hora aparecía en cada escaneo.
 *
 * El barrido ya les mandó algo a todos, y eso obliga a Windows a revalidarlos
 * (Stale → Probe → Reachable si contestan, o Unreachable si no). Acá se espera
 * a que esa revalidación termine, mirando el estado de cada uno, con un tope:
 * un celular dormido tardó 5 s en contestar. Devuelve ip → estado; el que no
 * figura ya no está en la tabla. `null` si no se puede saber (no es Windows, o
 * PowerShell no contestó): entonces no se descarta a nadie.
 */
export async function confirmNeighbours (ips, { maxWait = 10000 } = {}) {
  if (process.platform !== 'win32' || !ips.length) return null
  const list = ips.filter(ip => /^\d+\.\d+\.\d+\.\d+$/.test(ip)).map(ip => `'${ip}'`).join(',')
  const script = `
$ips = @(${list})
$deadline = (Get-Date).AddMilliseconds(${maxWait})
do {
  $n = @(Get-NetNeighbor -AddressFamily IPv4 -IPAddress $ips -ErrorAction SilentlyContinue)
  $pending = @($n | Where-Object { $_.State -in 'Delay','Probe','Incomplete' })
  if ($pending.Count -eq 0) { break }
  Start-Sleep -Milliseconds 400
} while ((Get-Date) -lt $deadline)
$n | ForEach-Object { "$($_.IPAddress) $($_.State)" }`
  try {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: maxWait + 6000, maxBuffer: 1 << 20
    })
    const states = new Map()
    for (const line of stdout.split(/\r?\n/)) {
      const [ip, st] = line.trim().split(/\s+/)
      if (ip && st) states.set(ip, st)
    }
    return states
  } catch {
    return null
  }
}

/** Sigue estando, según su estado. Lo dudoso (Probe al vencer el plazo, Stale) se queda. */
export const neighbourGone = (state) => state === undefined || state === 'Unreachable' || state === 'Incomplete'
