import { hostsOf } from './interfaces.js'
import { readArpTable, confirmNeighbours, neighbourGone } from './arp.js'
import { knock, pool } from './probe.js'
import { resolveName, isJunkName } from './names.js'
import { vendorInfo, topPorts, serviceName } from './data.js'
import { describePort, PROBE_PORTS } from './ports.js'
import { fingerprint, displayName } from './fingerprint.js'
import { PRESETS, RISKY_PORTS } from './presets.js'
import { nmapInfo, runNmap, buildCommand } from './nmap.js'
import { discoverUPnP } from './ssdp.js'
import { tailnetStatus, tailnetPing } from './tailscale.js'

const SWEEP_CONCURRENCY = 128
const PORTSCAN_CONCURRENCY = 64
const SWEEP_TIMEOUT = 500

/**
 * Orquesta un escaneo completo y va contando lo que encuentra mientras lo encuentra.
 *
 * La idea central del descubrimiento sin privilegios: no hace falta ICMP crudo.
 * Basta con intentar una conexión TCP a cada IP de la subred — el sistema operativo
 * emite un ARP request antes de cada intento, y el que conteste queda registrado en
 * la tabla ARP. Después leemos esa tabla y ahí están todos, incluso los que tienen
 * absolutamente todos los puertos cerrados.
 */
export class Scanner {
  constructor ({ preset, target, onEvent }) {
    this.preset = preset
    this.target = target
    this.emit = onEvent
    this.stopped = false
    this.hosts = new Map()
    this.controller = new AbortController()
    /** Los que salieron de la tabla ARP de antes de empezar: pueden ser viejos. */
    this.fromCache = new Set()
    /** Los puertos que se miraron: la memoria solo llama "nuevo" a uno que ya se había mirado. */
    this.probed = new Set()
    /** No se pudo mirar la red (sin conexión, o Tailscale sin contestar): no es una foto. */
    this.blind = false
  }

  stop () {
    this.stopped = true
    this.controller.abort()
  }

  #shouldStop = () => this.stopped

  #upsert (ip, patch) {
    const prev = this.hosts.get(ip) || { ip, ports: [], firstSeen: Date.now() }
    const host = { ...prev, ...patch, ports: patch.ports ?? prev.ports }

    // La latencia hacia uno mismo es 0 por definición: es el punto desde donde se
    // mide todo lo demás. El barrido le mide un número real y hay que descartarlo.
    if (host.isSelf) host.latency = 0

    host.kind = fingerprint(host)
    host.display = displayName(host)
    this.hosts.set(ip, host)
    return host
  }

  async run () {
    const started = Date.now()
    const { preset, target } = this
    const scope = target.scope

    // Un rango a mano trae sus IPs ya listadas; una red detectada se expande acá.
    const ips = preset.scope === 'self'
      ? [scope.address].filter(Boolean)
      : scope.ips
        ? scope.ips
        : scope.sweepable
          ? hostsOf(scope.network, scope.prefix)
          : []

    const nmapTarget = preset.scope === 'self' ? scope.address : (scope.nmapTarget || scope.cidr)
    this.emit({
      type: 'start',
      total: ips.length,
      cidr: preset.scope === 'self' ? scope.address : scope.cidr,
      preset: preset.id,
      command: buildCommand(preset, nmapTarget)
    })

    try {
      await this.#phaseKnownNeighbours(scope)
      if (scope.kind === 'mesh' && preset.scope !== 'self') {
        // Tailscale no se barre: se le pregunta (tailscale.js).
        await this.#phaseTailnet(scope)
      } else {
        if (ips.length) await this.#phaseSweep(ips, scope)
        await this.#phaseArpHarvest(scope)
        // La confirmación de los que solo estaban en la tabla vieja tarda unos
        // segundos (Windows los revalida): corre a la par de la identificación.
        let confirmed = false
        const confirming = this.#confirmCached().finally(() => { confirmed = true })
        await this.#phaseEnrich()
        await this.#phaseLatency()
        if (!confirmed && !this.stopped) {
          this.emit({ type: 'phase', phase: 'confirm', label: 'Confirmando a los que estaban en la tabla ARP vieja' })
        }
        await confirming
        this.#checkReachable(scope)
      }

      if (preset.topPorts > 0) await this.#phasePortScan(preset)
      if (preset.engine === 'nmap') await this.#phaseNmap(preset, scope)
    } catch (err) {
      if (!this.stopped) this.emit({ type: 'error', message: err.message })
    }

    const hosts = [...this.hosts.values()]
    this.emit({
      type: 'done',
      hosts,
      ms: Date.now() - started,
      stopped: this.stopped,
      blind: this.blind,
      probed: [...this.probed].sort((a, b) => a - b)
    })
    return hosts
  }

  /* ── 1. Lo que el sistema ya sabe, gratis y al instante ───────────────── */

  async #phaseKnownNeighbours (scope) {
    this.emit({ type: 'phase', phase: 'arp', label: 'Leyendo vecinos conocidos' })
    const table = await readArpTable()

    for (const [ip, entry] of table) {
      if (!this.#inScope(ip, scope)) continue
      if (ip !== scope.address) this.fromCache.add(ip)
      const host = this.#upsert(ip, {
        mac: entry.mac,
        alive: true,
        via: 'arp',
        isGateway: ip === scope.gateway,
        isSelf: ip === scope.address
      })
      this.emit({ type: 'host', host })
    }

    // Esta máquina siempre está, aunque no figure en su propia tabla ARP. Salvo
    // que el rango a mano sea de otra red: ahí no hay "esta máquina" que mostrar.
    if (!scope.address || !this.#inScope(scope.address, scope)) return
    const known = this.hosts.has(scope.address)
    const self = this.#upsert(scope.address, {
      mac: scope.mac, alive: true, via: 'self', isSelf: true
    })
    this.emit({ type: known ? 'host:update' : 'host', host: self })
  }

  /* ── 1b. Tailscale: la lista la tiene Tailscale ──────────────────────── */

  async #phaseTailnet (scope) {
    if (this.stopped) return
    this.emit({ type: 'phase', phase: 'tailnet', label: 'Preguntándole a Tailscale quién está' })
    const status = await tailnetStatus()
    if (!status) {
      this.blind = true
      this.emit({ type: 'notice', message: 'No encuentro Tailscale en esta máquina: sin su programa no hay a quién preguntarle por la tailnet.' })
      return
    }
    if (status.error) {
      this.blind = true
      this.emit({ type: 'notice', message: `Tailscale no contestó: ${status.error}.` })
      return
    }

    const online = status.peers.filter(p => p.online)
    const offline = status.peers.filter(p => !p.online)
    this.emit({ type: 'progress', done: 0, total: online.length || 1 })

    // Los conectados entran en el acto, con su nombre y su sistema; la latencia
    // llega después, con el ping por el túnel.
    for (const p of online) {
      const host = this.#upsert(p.ip, {
        alive: true,
        via: 'tailscale',
        name: p.name,
        nameSource: 'Tailscale',
        tailscale: { os: p.os, dnsName: p.dnsName, shared: p.shared }
      })
      this.emit({ type: 'host', host })
    }

    if (online.length) this.emit({ type: 'phase', phase: 'latency', label: `Midiendo el túnel hacia ${online.length} aparato${online.length === 1 ? '' : 's'}` })
    let done = 0
    await pool(online.map(p => async () => {
      if (this.stopped) return
      // El primero despierta el túnel (y a veces va por un relevo): se mide de
      // nuevo y vale el mejor, como en el resto de las latencias.
      const first = await tailnetPing(p.ip)
      const again = first && !this.stopped ? await tailnetPing(p.ip) : null
      const pong = again && again.ms < first.ms ? again : first
      done++
      this.emit({ type: 'progress', done, total: online.length })
      if (!pong) return
      const prev = this.hosts.get(p.ip)
      const host = this.#upsert(p.ip, {
        latency: pong.ms,
        tailscale: { ...prev.tailscale, relay: pong.relay, endpoint: pong.endpoint }
      })
      this.emit({ type: 'host:update', host })
    }), 6, () => {}, this.#shouldStop)

    if (offline.length && !this.stopped) {
      const names = offline.map(p => p.name)
      this.emit({
        type: 'notice',
        message: `Desconectado${offline.length === 1 ? '' : 's'} de la tailnet: ${names.join(', ')}.`
      })
    }
  }

  /* ── 2. El barrido: tocar la puerta de cada IP ────────────────────────── */

  async #phaseSweep (ips, scope) {
    this.emit({ type: 'phase', phase: 'sweep', label: 'Barriendo la subred' })

    const ports = PROBE_PORTS.slice(0, 6)
    for (const p of ports) this.probed.add(p)
    const jobs = []
    let done = 0

    for (const ip of ips) {
      jobs.push(async () => {
        if (this.stopped) return
        const results = await Promise.all(ports.map(p => knock(ip, p, SWEEP_TIMEOUT)))
        done++

        const open = results.filter(r => r.state === 'open')
        const refused = results.filter(r => r.state === 'refused')
        const alive = open.length > 0 || refused.length > 0

        this.emit({ type: 'progress', done, total: ips.length, current: ip, alive })

        if (!alive) return

        // El RTT más corto que hayamos visto es la mejor estimación de latencia.
        const latency = Math.min(...[...open, ...refused].map(r => r.ms))
        const host = this.#upsert(ip, {
          alive: true,
          via: 'tcp',
          latency,
          isGateway: ip === scope.gateway,
          isSelf: ip === scope.address,
          ports: open.map(r => describePort(r.port))
        })
        this.emit({ type: 'host', host })
      })
    }

    await pool(jobs, SWEEP_CONCURRENCY, () => {}, this.#shouldStop)
  }

  /* ── 3. Recoger lo que el barrido dejó en la tabla ARP ────────────────── */

  async #phaseArpHarvest (scope) {
    if (this.stopped) return
    this.emit({ type: 'phase', phase: 'harvest', label: 'Recogiendo respuestas de capa 2' })

    const table = await readArpTable()
    for (const [ip, entry] of table) {
      if (!this.#inScope(ip, scope)) continue

      const known = this.hosts.get(ip)
      if (known?.mac) continue

      // Contestó ARP pero rechazó todo por TCP: está vivo y bien cerrado.
      const host = this.#upsert(ip, {
        mac: entry.mac,
        alive: true,
        via: known ? known.via : 'arp',
        isGateway: ip === scope.gateway,
        isSelf: ip === scope.address
      })
      this.emit({ type: known ? 'host:update' : 'host', host })
    }
  }

  /* ── 3b. Los de la tabla vieja: ¿siguen estando? ──────────────────────── */

  /**
   * Lo que se leyó de la tabla ARP antes de barrer puede ser viejo: Windows
   * recuerda por mucho tiempo a un vecino que se fue. Si además no contestó
   * por TCP, lo único que lo sostiene es esa entrada, así que se espera a que
   * Windows termine de revalidarla (arp.js). El que resulta ido, se va.
   */
  async #confirmCached () {
    const doubtful = [...this.fromCache].filter(ip => this.hosts.get(ip)?.via === 'arp')
    if (!doubtful.length || this.stopped) return
    const states = await confirmNeighbours(doubtful)
    if (!states || this.stopped) return
    for (const ip of doubtful) {
      if (!neighbourGone(states.get(ip))) continue
      // Contestó por otro lado mientras tanto (UPnP, un nombre por NetBIOS)? Se queda.
      const h = this.hosts.get(ip)
      if (!h || h.via !== 'arp' || h.ports?.length) continue
      this.hosts.delete(ip)
      this.emit({ type: 'host:gone', ip })
    }
  }

  /**
   * Una red donde no contestó nadie, ni el router, es una red que no se pudo
   * mirar (el Wi-Fi caído, o la compu recién despierta). Ese barrido no es una
   * foto de la red: guardado, diría que faltan todos.
   */
  #checkReachable (scope) {
    if (this.stopped || scope.custom) return
    const others = [...this.hosts.values()].filter(h => !h.isSelf)
    if (others.length) return
    this.blind = true
    this.emit({ type: 'notice', message: `No contestó nadie en ${scope.cidr}, ni el router. ¿Está conectada la red? Este barrido no se guarda en el historial.` })
  }

  /* ── 4. Ponerle nombre y cara a cada uno ──────────────────────────────── */

  async #phaseEnrich () {
    if (this.stopped) return
    const targets = [...this.hosts.values()]
    this.emit({ type: 'phase', phase: 'enrich', label: `Identificando ${targets.length} dispositivos` })

    // UPnP corre a la par de los nombres: un M-SEARCH por multicast y otro
    // directo a cada vivo, y se escucha mientras los demás resuelven.
    const upnpP = discoverUPnP({ timeout: 2500, targets: targets.map(h => h.ip) }).catch(() => new Map())

    const jobs = targets.map(h => async () => {
      if (this.stopped) return
      const [vendorData, named] = await Promise.all([
        vendorInfo(h.mac),
        resolveName(h.ip)
      ])
      const host = this.#upsert(h.ip, { ...vendorData, ...named })
      this.emit({ type: 'host:update', host })
    })

    await pool(jobs, 24, () => {}, this.#shouldStop)
    if (this.stopped) return

    for (const [ip, info] of await upnpP) {
      const h = this.hosts.get(ip)
      if (!h) continue
      const patch = { upnp: info }
      // El nombre que la persona le puso al aparato le gana al de NetBIOS y al
      // DNS inverso, pero no al mDNS, que suele ser el mismo y ya lo tenemos.
      if (info.friendlyName && (!h.name || h.nameSource === 'NetBIOS' || h.nameSource === 'DNS')) {
        patch.name = info.friendlyName
        patch.nameSource = 'UPnP'
      }
      if (info.modelName) patch.model = [info.modelName, info.modelNumber].filter(Boolean).join(' ')
      if (!h.vendor && info.manufacturer) patch.vendor = info.manufacturer
      this.emit({ type: 'host:update', host: this.#upsert(ip, patch) })
    }
  }

  /* ── 4b. Medir la latencia de verdad ──────────────────────────────────── */

  /**
   * La latencia del barrido no sirve para mostrar: se midió con 128 conexiones
   * simultáneas peleándose, así que sale inflada (el router de la LAN daba 90ms).
   * Acá se remide tranquilo, de a pocos y quedándose con el mejor de tres intentos,
   * que es lo que hace cualquier herramienta de ping seria.
   */
  async #phaseLatency () {
    if (this.stopped) return

    const targets = [...this.hosts.values()].filter(h => !h.isSelf && h.ports?.length)
    if (!targets.length) return

    this.emit({ type: 'phase', phase: 'latency', label: 'Midiendo tiempos de respuesta' })

    const jobs = targets.map(h => async () => {
      if (this.stopped) return
      const port = h.ports[0].port
      const tries = []
      for (let i = 0; i < 3; i++) {
        const r = await knock(h.ip, port, 1000)
        if (r.state === 'open' || r.state === 'refused') tries.push(r.ms)
      }
      if (!tries.length) return

      const host = this.#upsert(h.ip, { latency: Math.min(...tries) })
      this.emit({ type: 'host:update', host })
    })

    await pool(jobs, 6, () => {}, this.#shouldStop)
  }

  /* ── 5. Puertos, ahora en serio, solo sobre los que están vivos ───────── */

  async #phasePortScan (preset) {
    if (this.stopped) return

    const list = preset.probePorts === 'risky'
      ? [...new Set([...RISKY_PORTS, ...(await topPorts(preset.topPorts))])]
      : await topPorts(preset.topPorts)

    for (const p of list) this.probed.add(p)
    const targets = [...this.hosts.values()].filter(h => h.alive)
    this.emit({
      type: 'phase',
      phase: 'ports',
      label: `Revisando ${list.length} puertos en ${targets.length} dispositivos`
    })

    for (const h of targets) {
      if (this.stopped) return
      const found = new Map(h.ports.map(p => [p.port, p]))

      const jobs = list.map(port => () => knock(h.ip, port, 900))
      // El nombre del servicio se busca de forma asíncrona: se espera a todos
      // antes de seguir, o el último puerto abierto llegaba después del `done`.
      const naming = []
      await pool(jobs, PORTSCAN_CONCURRENCY, (res) => {
        if (res.state !== 'open' || found.has(res.port)) return
        found.set(res.port, null)
        naming.push(serviceName(res.port).then(name => {
          found.set(res.port, describePort(res.port, name))
          const host = this.#upsert(h.ip, {
            ports: [...found.values()].filter(Boolean).sort((a, b) => a.port - b.port)
          })
          this.emit({ type: 'host:update', host })
        }))
      }, this.#shouldStop)
      await Promise.all(naming)
    }
  }

  /* ── 6. nmap, para lo que nosotros no podemos ─────────────────────────── */

  async #phaseNmap (preset, scope) {
    if (this.stopped) return

    const info = await nmapInfo()
    if (!info.available) {
      this.emit({ type: 'notice', message: 'nmap no está instalado: se omite el análisis profundo.' })
      return
    }

    // Apuntar nmap solo a lo que ya sabemos que existe. Sobre el CIDR entero, un
    // -sV contra 254 direcciones muertas tarda horas; sobre 12 vivas, minutos.
    const alive = [...this.hosts.values()].filter(h => h.alive).map(h => h.ip)
    const targets = preset.scope === 'self'
      ? [scope.address]
      : preset.nmapTargets === 'alive' ? alive : (scope.nmapTarget || scope.cidr).split(' ')

    if (!targets.length) return

    const command = buildCommand(preset, targets.join(' '))
    // --stats-every: sin eso nmap no informa su avance y la barra se queda quieta
    // durante minutos. No va en el comando que se muestra: es cosa de la barra.
    const args = [...command.parts.map(p => p.flag.split(' ')).flat(), '--stats-every', '2s', '-oX', '-', ...targets]

    // El panel tiene que mostrar el comando que se corre de verdad, no el que
    // habíamos previsto antes de saber quién estaba vivo.
    this.emit({ type: 'command', command })

    this.emit({
      type: 'phase',
      phase: 'nmap',
      label: `nmap: analizando ${targets.length} dispositivo${targets.length > 1 ? 's' : ''} en profundidad` +
        (info.elevated ? '' : ' (sin admin no se puede detectar el sistema operativo)')
    })

    try {
      await runNmap({
        bin: info.bin,
        args,
        signal: this.controller.signal,
        onProgress: pct => this.emit({ type: 'progress', done: pct, total: 100, phase: 'nmap' }),
        onHost: (h) => {
          if (!h.ports.length && !this.hosts.has(h.ip)) return
          const prev = this.hosts.get(h.ip)
          const merged = new Map((prev?.ports || []).map(p => [p.port, p]))

          for (const p of h.ports) {
            const base = describePort(p.port, p.service)
            merged.set(p.port, {
              ...base,
              service: p.service,
              product: [p.product, p.version].filter(Boolean).join(' ') || null
            })
          }

          // nmap resuelve el DNS inverso por su cuenta, y acá el router contesta el
          // PTR con la IP misma. Ese nombre trucho entra por una puerta distinta a
          // resolveName(), así que hay que filtrarlo también acá: si no, le gana al
          // nombre lindo que ya teníamos ("Teléfono Samsung" volvía a ser "192.168.1.4").
          const nmapName = isJunkName(h.name, h.ip) ? null : h.name

          const host = this.#upsert(h.ip, {
            alive: true,
            mac: prev?.mac || h.mac,
            vendor: prev?.vendor || h.vendor,
            name: prev?.name || nmapName,
            os: h.os,
            latency: prev?.latency ?? h.latency,
            ports: [...merged.values()].sort((a, b) => a.port - b.port)
          })
          this.emit({ type: 'host:update', host })
        }
      })
    } catch (err) {
      if (!this.stopped) this.emit({ type: 'notice', message: `nmap: ${err.message}` })
    }
  }

  #inScope (ip, scope) {
    if (this.preset.scope === 'self') return ip === scope.address
    if (scope.range) {
      const n = ip.split('.').reduce((a, o) => ((a << 8) + (+o)) >>> 0, 0) >>> 0
      return n >= scope.range.start && n <= scope.range.end
    }
    const mask = scope.prefix === 0 ? 0 : (0xffffffff << (32 - scope.prefix)) >>> 0
    const toInt = s => s.split('.').reduce((a, o) => ((a << 8) + (+o)) >>> 0, 0) >>> 0
    return (toInt(ip) & mask) === (toInt(scope.network) & mask)
  }
}
