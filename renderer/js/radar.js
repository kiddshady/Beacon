/**
 * El radar.
 *
 * Tres decisiones que hacen que se sienta un radar y no un gráfico de dispersión:
 *
 * 1. La posición de cada host es DETERMINISTA — el ángulo sale de su IP y el radio
 *    de su latencia. Entre escaneo y escaneo los puntos no bailan: el mismo aparato
 *    vuelve siempre al mismo lugar, y eso te deja memorizar tu propia red de vista.
 *
 * 2. Un host descubierto no aparece cuando lo encontramos, sino cuando el barrido
 *    le pasa por encima. Es una pequeña mentira piadosa de milisegundos que convierte
 *    una lista que se llena en algo que se siente como detectar.
 *
 * 3. El haz y los ecos salen del mismo reloj: cada vez que el filo cruza un aparato,
 *    su columna destella y se va apagando hasta la vuelta siguiente.
 *
 * El dibujo es una mesa en perspectiva que pinta scene.js. Las fichas y los nombres
 * son HTML, y cada cuadro se los proyecta con la misma cámara. Todo lo que cambia
 * (la cámara, la altura de una columna, un puerto que se suma) viaja acá, en el
 * bucle; y cuando ya no se mueve nada, el bucle se apaga y no gasta.
 */

import { hostName } from './ui.js'
import { icon } from './icons.js'
import { Scene, makeCamera, RIM, TAU } from './scene.js'

/** El look, elegido por Fran en docs/maqueta-radar-3d.html (la «Sobria»). */
const LOOK = { tilt: 58, glow: 0.55, lift: 0.60 }
const TILT_MIN = 18
const TILT_MAX = 88

const SWEEP_MS = 4200
/** El anillo más chico y cuánto queda hasta el borde (la pantalla tiene radio 1). */
const R_MIN = 0.227
const R_SPAN = 0.755
/** Los anillos rotulados, en ms. Su radio sale de la misma cuenta que el de los hosts. */
const RANGE_RINGS = [1, 5, 20, 100]
/** Pasado este tiempo sin que nadie toque nada, lo que se mueve de adorno se aquieta. */
const REST_MS = 12000

/** Las fichas, en píxeles (coincide con radar.css). */
const TOKEN = 17
const TAG_PX = 11.5
const TAG_FONT = `500 ${TAG_PX}px Inter, "Segoe UI", sans-serif`
const PORTS_MAX = 12

const el = (cls, tag = 'div') => Object.assign(document.createElement(tag), { className: cls })
const svgEl = (tag) => document.createElementNS('http://www.w3.org/2000/svg', tag)

const lastOctet = (ip) => parseInt(ip.split('.')[3], 10) || 0
const ipOrder = (ip) => ip.split('.').reduce((n, o) => n * 256 + (parseInt(o, 10) || 0), 0)
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n))
const turnOf = (a) => (a % TAU + TAU) % TAU
/** De un ángulo a otro por el camino corto: de 350° a 10° son veinte grados. */
const shortWay = (from, to) => turnOf(to - from + Math.PI) - Math.PI
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches

/** Ángulo áureo sobre el último octeto, desde el norte: reparte parejo y siempre igual para la misma IP. */
function angleFor (ip) {
  return turnOf(lastOctet(ip) * 137.508 * Math.PI / 180)
}

/** En el radar el espacio es escaso: el nombre largo completo vive en el panel. */
function shortLabel (host) {
  const name = hostName(host)
  return name.length > 24 ? `${name.slice(0, 23)}…` : name
}

/** La versión corta, para cuando el entero no entra: hasta donde termina una palabra. */
function clipLabel (name) {
  if (name.length <= 13) return name
  const head = name.slice(0, 12)
  const cut = Math.max(head.lastIndexOf(' '), head.lastIndexOf('-'), head.lastIndexOf('.'))
  return `${(cut > 4 ? head.slice(0, cut) : head).replace(/[\s·(.-]+$/, '')}…`
}

/** Escala logarítmica: los pocos ms que separan a los aparatos de la LAN se distinguen. */
function radiusForMs (ms) {
  return R_MIN + R_SPAN * clamp(Math.log10(ms + 1) / Math.log10(220), 0, 1)
}
const RINGS = RANGE_RINGS.map(radiusForMs)

/**
 * El centro es ESTA máquina: en un radar, el centro es siempre el observador.
 * Todo lo demás se aleja según su latencia.
 */
function radiusFor (host) {
  return host.isSelf ? 0 : radiusForMs(host.latency ?? 60)
}

/** El ancho de un nombre en píxeles, sin tocar el DOM. */
const ruler = document.createElement('canvas').getContext('2d')
function textWidth (text) {
  ruler.font = TAG_FONT
  return ruler.measureText(text).width
}

const hits = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1

/**
 * Algo que ya se ve cambia con un parpadeo corto (se resolvió su nombre, le
 * pusieron un alias, se supo qué es), no de un cuadro al otro. Si llegan varios
 * seguidos, queda el último.
 */
function relay (node, apply) {
  node.__next = apply
  if (node.__blink) return
  const out = node.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 110, easing: 'cubic-bezier(.65, 0, .35, 1)', fill: 'forwards' })
  node.__blink = out
  let done = false
  const back = () => {
    if (done) return
    done = true
    node.__next()
    node.__next = null
    node.__blink = null
    out.cancel()
    node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: 'cubic-bezier(.33, 1, .68, 1)' })
  }
  out.finished.then(back, () => {})
  setTimeout(back, 260)
}

export class Radar {
  constructor ({ wrap, canvas, svg, scale, hosts, empty, onSelect, onHover }) {
    this.wrap = wrap
    this.canvas = canvas
    this.leaderG = svg.querySelector('#radar-leader')
    this.flat = svg.querySelector('#radar-flat')
    this.hostsEl = hosts
    this.emptyEl = empty
    this.onSelect = onSelect
    this.onHover = onHover

    this.nodes = new Map()
    /** Los que ya se fueron, mientras su columna termina de bajar. */
    this.fading = new Set()
    this.pending = []
    this.sweeping = false
    this.sweepStart = 0
    this.selected = null
    this.hot = null
    this.leader = null

    /** La cámara: dónde está y a dónde va. `home` es la vista que dejó la persona. */
    this.at = { yaw: 0, tilt: LOOK.tilt, mx: 0, my: 0 }
    this.to = { yaw: 0, tilt: LOOK.tilt, mx: 0, my: 0 }
    this.home = 0
    this.power = 0
    this.aim = { a: 0, r: 0, on: 0 }
    this.pulseAt = -Infinity
    this.drift = 0
    this.ambient = 0
    this.touched = 0
    this.crowd = 1

    this.labels = RANGE_RINGS.map(ms => {
      const node = scale.appendChild(el('range mono', 'span'))
      node.textContent = `${ms} ms`
      return node
    })

    this.#handle()
    new ResizeObserver(() => { this.#fit(); this.tagsDirty = true; this.#wake() }).observe(wrap)
    document.fonts?.ready.then(() => { this.tagsDirty = true; this.#wake() })
    // La escena se arma con la ventana ya pintada: compilar los shaders no demora
    // el arranque, y el radar se enciende en vez de aparecer.
    requestAnimationFrame(() => setTimeout(() => this.#light(), 0))
  }

  #light () {
    try {
      this.scene = new Scene(this.canvas)
    } catch (err) {
      console.warn('Beacon: radar sin 3D,', err.message)
      this.scene = null
    }
    this.canvas.classList.toggle('on', !!this.scene)
    this.flat.classList.toggle('on', !this.scene)
    this.#wake()
  }

  /* ── La mano ───────────────────────────────────────────────────────── */

  /** Arrastrar gira la mesa; doble click la devuelve a su lugar. */
  #handle () {
    const { wrap } = this
    let grab = null
    let dragged = false

    wrap.addEventListener('pointerdown', e => {
      dragged = false
      if (e.button || e.target.closest('.host-node')) return
      grab = { x: e.clientX, y: e.clientY, yaw: this.to.yaw, tilt: this.to.tilt }
    })
    addEventListener('pointermove', e => {
      this.to.mx = e.clientX / innerWidth - 0.5
      this.to.my = e.clientY / innerHeight - 0.5
      this.#wake()
      if (!grab) return
      const [dx, dy] = [e.clientX - grab.x, e.clientY - grab.y]
      if (!dragged) {
        if (Math.hypot(dx, dy) < 5) return
        dragged = true
        wrap.setPointerCapture(e.pointerId)
        wrap.classList.add('dragging')
      }
      this.to.yaw = this.home = grab.yaw + dx * 0.006
      this.to.tilt = clamp(grab.tilt + dy * 0.2, TILT_MIN, TILT_MAX)
    })
    const drop = () => { grab = null; wrap.classList.remove('dragging') }
    addEventListener('pointerup', drop)
    addEventListener('pointercancel', drop)
    // El click que cierra un arrastre no es un click: no tiene que cerrar el detalle.
    wrap.addEventListener('click', e => {
      if (!dragged) return
      dragged = false
      e.stopImmediatePropagation()
    }, true)
    wrap.addEventListener('dblclick', e => {
      if (e.target.closest('.host-node')) return
      this.home = 0
      this.to.tilt = LOOK.tilt
      this.#turn(0)
    })
    addEventListener('focus', () => this.#wake())
    this.canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); this.scene = null })
    this.canvas.addEventListener('webglcontextrestored', () => this.#light())
  }

  #turn (yaw) {
    this.to.yaw += shortWay(this.to.yaw, yaw)
    this.#wake()
  }

  /* ── La cámara ─────────────────────────────────────────────────────── */

  #camera ({ yaw, tilt, mx = 0, my = 0 }) {
    return makeCamera({ yaw: yaw + mx * 0.16, tilt: tilt - my * 5, fit: tilt, box: this.box, width: this.width, height: this.height })
  }

  /** El hueco cambió: cuánto mide la mesa, y de qué tamaño van las fichas. */
  #fit () {
    const app = this.canvas.getBoundingClientRect()
    const r = this.wrap.getBoundingClientRect()
    if (!r.width || !r.height) return false
    this.box = { x: r.left - app.left, y: r.top - app.top, width: r.width, height: r.height }
    this.width = app.width
    this.height = app.height
    const cam = this.#camera({ yaw: 0, tilt: LOOK.tilt })
    const unit = cam.scale / cam.dist
    const n = this.nodes.size
    const crowd = n > 40 ? 0.62 : n > 24 ? 0.74 : n > 14 ? 0.88 : 1
    if (unit === this.unit && crowd === this.crowd) return true
    /** Píxeles por unidad de la mesa, en el centro. */
    this.unit = unit
    this.crowd = crowd
    this.size = clamp(unit * RIM * 2 / 640, 0.78, 1.2) * crowd
    this.#arrange()
    return true
  }

  /* ── El bucle ──────────────────────────────────────────────────────── */

  #wake () {
    this.touched = performance.now()
    if (this.raf) return
    this.last = 0
    this.raf = requestAnimationFrame(this.#frame)
  }

  #frame = (now) => {
    this.raf = 0
    // El reloj de rAF puede venir apenas atrás del de performance.now(): nunca negativo.
    const gap = this.last ? Math.max(0, now - this.last) : 0
    this.last = now
    const dt = Math.min(0.05, gap / 1000)
    const still = reduced()
    let moving = false
    /** Acerca `o[k]` a su destino; `speed` alto llega antes. */
    const ease = (o, k, target, speed, near = 0.0005) => {
      const left = target - o[k]
      if (!left) return
      if (still || Math.abs(left) < near) { o[k] = target; return }
      o[k] += left * (1 - Math.exp(-dt * speed))
      moving = true
    }

    if (!this.box && !this.#fit()) return
    ease(this.at, 'yaw', this.to.yaw, 5)
    ease(this.at, 'tilt', this.to.tilt, 5, 0.02)
    ease(this.at, 'mx', still ? 0 : this.to.mx, 3, 0.002)
    ease(this.at, 'my', still ? 0 : this.to.my, 3, 0.002)
    ease(this, 'power', this.sweeping && !still ? 1 : 0, this.sweeping ? 6 : 1.8, 0.004)
    ease(this, 'ambient', !still && document.hasFocus() && now - this.touched < REST_MS ? 1 : 0, 1.5, 0.01)
    this.drift += dt * this.ambient

    const head = this.#head(now)
    const hosts = []
    for (const node of [...this.nodes.values(), ...this.fading]) {
      const gone = this.fading.has(node)
      if (this.sweeping && !still && !gone) {
        // Cuándo lo cruzó el filo por última vez; si fue antes de aparecer, no cuenta.
        const crossed = now - turnOf(head - node.a) / TAU * SWEEP_MS
        if (crossed > node.ping && crossed > node.born) node.ping = crossed
      }
      ease(node, 'up', gone ? 0 : 1, gone ? 9 : 5, 0.004)
      ease(node, 'a', node.a + shortWay(node.a, node.ta), 6)
      ease(node, 'r', node.tr, 6)
      ease(node, 'amber', node.warns && !node.host.isSelf ? 1 : 0, 6, 0.004)
      ease(node, 'n', node.ports, 6, 0.004)
      ease(node, 'w', node.warns, 6, 0.004)
      ease(node, 'hotness', this.hot === node.host.ip || this.selected === node.host.ip ? 1 : 0, 9, 0.004)
      if (gone && !node.up) { this.fading.delete(node); continue }
      this.#raise(node)
      const age = still ? 9 : (now - node.ping) / 1000
      if (age < 4) moving = true
      hosts.push({
        x: node.x, z: node.z, top: node.top, step: node.step, up: node.up, amber: node.amber, self: node.host.isSelf,
        lit: Math.exp(-age * 1.5), hot: node.hotness, age, ports: node.n, warns: node.w
      })
    }

    const target = this.nodes.get(this.hot) || this.nodes.get(this.selected)
    const aimed = !!target && !target.host.isSelf
    if (aimed) {
      // La que vuelve a prenderse ya nace apuntando; no viaja desde la anterior.
      if (this.aim.on < 0.01) { this.aim.a = target.a; this.aim.r = target.r }
      ease(this.aim, 'a', this.aim.a + shortWay(this.aim.a, target.a), 9)
      ease(this.aim, 'r', target.r, 9)
    }
    ease(this.aim, 'on', aimed ? 1 : 0, 10, 0.004)

    const wave = still ? 1 : clamp((now - this.pulseAt) / 1300, 0, 1)
    if (wave < 1) moving = true

    const cam = this.#camera(this.at)
    if (this.scene) {
      if (gap) this.scene.adapt(gap)
      this.scene.draw({
        cam, width: this.width, height: this.height, head, power: this.power, lift: LOOK.lift, glow: LOOK.glow, rings: RINGS,
        aim: [this.aim.a, this.aim.r, this.aim.on], pulse: [1 - (1 - wave) ** 3, (1 - wave) ** 2], drift: this.drift, size: this.crowd, hosts
      })
    } else if (this.flat.classList.contains('on')) this.#drawFlat(cam)

    this.#project(cam)
    // Los nombres buscan lugar unas diez veces por segundo, no en cada cuadro.
    if (this.tagsDirty || (moving && now - (this.tagsAt || 0) > 100)) {
      this.tagsDirty = false
      this.tagsAt = now
      this.#layoutTags()
    }
    this.#drawLeader()

    if (moving || this.sweeping || this.ambient) this.raf = requestAnimationFrame(this.#frame)
    // Un último cuadro con los nombres ya acomodados para donde quedó todo.
    else if (this.tagsAt !== this.settled) { this.settled = this.tagsAt = now; this.#layoutTags() }
  }

  /** Dónde está y qué tan alta es la columna de un aparato. */
  #raise (node, { a, r, n, up } = node) {
    const step = Math.min(0.05, 0.4 / Math.max(1, n))
    const top = (0.10 + n * step + (node.host.isGateway ? 0.05 : 0)) * LOOK.lift * up
    const p = { x: Math.sin(a) * r, z: -Math.cos(a) * r, top, step }
    return n === node.n && up === node.up && a === node.a && r === node.r ? Object.assign(node, p) : p
  }

  #place (cam, { x, z, top }) {
    const p = cam.project(x, top + 0.045 * LOOK.lift, z)
    return { x: p.x - this.box.x, y: p.y - this.box.y, k: clamp(cam.dist / p.w, 0.75, 1.25) * this.size, w: p.w }
  }

  /** Lleva las fichas y la escala a la pantalla. */
  #project (cam) {
    for (const node of this.nodes.values()) {
      const p = this.#place(cam, node)
      node.sx = p.x
      node.sy = p.y
      node.k = p.k
      node.g.style.transform = `translate(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px)`
      node.body.style.transform = `scale(${p.k.toFixed(3)})`
      // Los de adelante tapan a los de atrás; el apuntado, a todos.
      node.g.style.zIndex = Math.round(2000 - p.w * 200) + (node.hotness > 0.5 ? 2000 : 0)
    }
    // La escala va siempre al fondo, gire como gire la mesa: los anillos son redondos.
    this.marks = RINGS.map((r, i) => {
      const p = cam.project(Math.sin(cam.yaw) * r, 0, -Math.cos(cam.yaw) * r)
      const [x, y] = [p.x - this.box.x, p.y - this.box.y]
      this.labels[i].style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -50%)`
      return { x, y }
    })
  }

  /** Sin WebGL la carta igual se lee: los mismos anillos, en líneas. */
  #drawFlat (cam) {
    let d = ''
    for (const r of [...RINGS, 1, RIM]) {
      for (let i = 0; i < 72; i++) {
        const a = i / 72 * TAU
        const p = cam.project(Math.sin(a) * r, 0, -Math.cos(a) * r)
        d += `${i ? 'L' : 'M'}${(p.x - this.box.x).toFixed(1)} ${(p.y - this.box.y).toFixed(1)}`
      }
      d += 'Z'
    }
    this.flat.setAttribute('d', d)
  }

  /* ── Barrido ───────────────────────────────────────────────────────── */

  startSweep () {
    this.sweeping = true
    this.emptyEl.classList.add('gone')
    // Si el anterior todavía se está apagando, el haz sigue desde donde iba.
    if (this.power < 0.01) this.sweepStart = performance.now()

    // Con la ventana minimizada Chromium congela requestAnimationFrame, y los hosts
    // encontrados quedarían esperando un frame que no llega. El intervalo sigue
    // latiendo igual (más lento, pero late), así que la cola siempre se vacía.
    clearInterval(this.timer)
    this.timer = setInterval(this.#tick, 40)
    this.#tick()
    this.#wake()
  }

  stopSweep () {
    const was = this.sweeping
    this.sweeping = false
    clearInterval(this.timer)
    this.timer = null
    // Lo que quedó en la cola se muestra igual: nadie se pierde por cortar el barrido.
    for (const host of this.pending.splice(0)) this.#reveal(host)
    // Terminó: una onda sale del centro y se pierde contra el bisel.
    if (was && this.nodes.size) this.pulseAt = performance.now()
    this.#wake()
  }

  /** Por dónde va el filo, desde el norte. */
  #head (now) {
    return turnOf((now - this.sweepStart) / SWEEP_MS * TAU)
  }

  #tick = () => {
    if (!this.sweeping || !this.pending.length) return
    const now = performance.now()
    const head = this.#head(now)

    for (let i = this.pending.length - 1; i >= 0; i--) {
      const host = this.pending[i]
      // Lo revelamos cuando el barrido le pasa por encima. El plazo máximo es la red
      // de contención: si el navegador ralentiza los timers (ventana oculta), nadie
      // se queda esperando para siempre.
      const crossed = turnOf(head - angleFor(host.ip)) < 0.4
      const waitedTooLong = now - host.queuedAt > SWEEP_MS * 1.5

      if (crossed || waitedTooLong) {
        this.pending.splice(i, 1)
        this.#reveal(host)
      }
    }
  }

  /* ── Hosts ─────────────────────────────────────────────────────────── */

  add (host) {
    if (this.nodes.has(host.ip)) return this.update(host)
    this.emptyEl.classList.add('gone')

    if (this.sweeping) this.pending.push({ ...host, queuedAt: performance.now() })
    else this.#reveal(host)
  }

  update (host) {
    const node = this.nodes.get(host.ip)
    if (!node) {
      const queued = this.pending.find(p => p.ip === host.ip)
      if (queued) Object.assign(queued, host)
      else this.add(host)
      return
    }

    node.host = host
    this.#style(node)
    this.#arrange()
  }

  #reveal (host) {
    const g = el('host-node')
    const body = g.appendChild(el('body'))
    const disc = el('disc', 'button')
    disc.type = 'button'
    disc.tabIndex = -1
    body.append(el('mark', 'i'), disc)
    const tag = g.appendChild(el('tag', 'span'))
    const now = performance.now()

    const node = { g, body, disc, tag, host, born: now, ping: now, up: 0, amber: 0, n: 0, w: 0, hotness: 0 }
    this.nodes.set(host.ip, node)
    this.#style(node)
    // Nace con lo suyo puesto y en su lugar: lo que viaja es la columna, que sube.
    node.amber = node.warns && !host.isSelf ? 1 : 0
    node.n = node.ports
    node.w = node.warns
    // Uno más puede achicar las fichas de todos; #fit() ubica solo si algo cambió.
    this.#fit()
    this.#arrange()
    node.a = node.ta
    node.r = node.tr
    this.hostsEl.appendChild(g)
    if (this.box) { this.#raise(node); this.#project(this.#camera(this.at)); this.#layoutTags() }

    disc.addEventListener('click', () => this.onSelect?.(node.host))
    disc.addEventListener('mouseenter', () => {
      const h = node.host
      const n = h.ports?.length || 0
      const facts = [h.ip]
      if (h.latency != null && !h.isSelf) facts.push(`${h.latency} ms`)
      if (n) facts.push(`${n} puerto${n > 1 ? 's' : ''}`)
      window.beaconTip?.show(disc, `${hostName(h)} — ${facts.join(' · ')}`)
      this.highlight(h.ip)
      this.onHover?.(h)
    })
    disc.addEventListener('mouseleave', () => {
      window.beaconTip?.hide()
      this.highlight(null)
      this.onHover?.(null)
    })

    // Un tick de reloj, no de frame: así también funciona con la ventana en segundo plano.
    setTimeout(() => g.classList.add('shown'), 16)
    this.#wake()
  }

  /**
   * Decide el lugar de cada uno. El radio no se toca nunca, que es un dato; el
   * ángulo sí se puede correr un poco cuando dos fichas caerían una encima de la
   * otra. Se reparte por orden de IP: con los mismos aparatos, siempre queda igual.
   */
  #arrange () {
    if (!this.unit) return
    // La mesa se ve de costado: para atrás todo queda más junto, y las de adelante son más grandes.
    const need = (TOKEN * 2 * this.size + 5) * 1.12 / this.unit
    const placed = []
    for (const node of [...this.nodes.values()].sort((a, b) => ipOrder(a.host.ip) - ipOrder(b.host.ip))) {
      const base = angleFor(node.host.ip)
      const r = radiusFor(node.host)
      const free = (a) => placed.every(p => Math.hypot(p.x - Math.sin(a) * r, p.z + Math.cos(a) * r) >= need)
      let angle = base
      if (r) {
        for (let step = 1; step <= 36 && !free(angle); step++) {
          angle = base + Math.ceil(step / 2) * (step % 2 ? 1 : -1) * 0.05
        }
        if (!free(angle)) angle = base
      }
      node.ta = angle
      node.tr = r
      placed.push({ x: Math.sin(angle) * r, z: -Math.cos(angle) * r })
    }
    this.tagsDirty = true
    this.#wake()
  }

  #label (node, text) {
    const { tag, g } = node
    if (node.shown === text) return
    node.shown = text
    if (!g.isConnected || !g.classList.contains('shown')) tag.textContent = text
    else relay(tag, () => { tag.textContent = text })
  }

  /**
   * Cada nombre busca un lugar libre alrededor de su ficha: arriba, abajo, a un
   * costado, en diagonal; si el nombre entero no entra en ninguno, prueba acortado.
   * El que ya tiene lugar no se muda mientras le sirva: con la mesa girando, los
   * nombres no saltan. Primero eligen esta máquina, el router y los nuevos. El que
   * no encuentra espera callado hasta que lo apunten: mejor eso que dos encimados.
   */
  #layoutTags () {
    if (!this.marks) return
    const all = [...this.nodes.values()].filter(n => n.sx !== undefined)
    const box = (x, y, w, h) => ({ x0: x - w / 2, x1: x + w / 2, y0: y - h / 2, y1: y + h / 2 })
    const reach = (n) => TOKEN * n.k + (n.host.memory?.isNew ? 6 : 0)
    const taken = all.map(n => ({ owner: n, ...box(n.sx, n.sy, reach(n) * 2, reach(n) * 2) }))
    // La escala también ocupa lugar: un nombre encima de «20 ms» no deja leer ninguno.
    for (const m of this.marks) taken.push(box(m.x, m.y, 42, 13))

    const rank = (n) => n.host.isSelf ? 0 : n.host.isGateway ? 1 : n.host.memory?.isNew ? 2 : 3
    for (const node of all.sort((a, b) => rank(a) - rank(b) || ipOrder(a.host.ip) - ipOrder(b.host.ip))) {
      const out = reach(node)
      const find = (text, only) => {
        const w = textWidth(text) + 6
        const [side, lean, tall] = [out + 4 + w / 2, out * 0.75 + w / 2, out + 10]
        const spots = [
          [0, -tall], [0, tall], [side, 0], [-side, 0],
          [lean, -out * 0.8], [-lean, -out * 0.8], [lean, out * 0.8], [-lean, out * 0.8]
        ]
        for (const [i, [dx, dy]] of spots.entries()) {
          if (only !== undefined && only !== i) continue
          // Al que se queda se le perdonan un par de píxeles: sin eso titila en el límite.
          const slack = only === undefined ? 0 : 4
          const b = box(node.sx + dx, node.sy + dy, w - slack, 14 - slack)
          const inside = b.x0 > -8 && b.x1 < this.box.width + 8 && b.y0 > -16 && b.y1 < this.box.height + 8
          if (inside && !taken.some(t => t.owner !== node && hits(t, b))) return { text, i, dx, dy, b }
        }
        return null
      }
      const short = clipLabel(node.name)
      const spot = (node.spot !== undefined && node.shown === node.name && find(node.name, node.spot)) ||
        find(node.name) || find(short)
      const { dx, dy } = spot || { dx: 0, dy: -out - 10 }
      node.spot = spot?.i
      node.tag.style.transform = `translate(-50%, -50%) translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`
      node.g.classList.toggle('crowded', !spot)
      this.#label(node, spot?.text ?? node.name)
      if (spot) taken.push(spot.b)
    }
  }

  #style (node) {
    const { g, host, disc } = node
    const ports = host.ports || []
    node.ports = Math.min(PORTS_MAX, ports.length)
    // Los riesgosos van abajo de la pila: si hay más puertos que anillos, no se pierden.
    node.warns = Math.min(PORTS_MAX, ports.filter(p => p.risk === 'warn').length)
    g.classList.toggle('is-self', !!host.isSelf)
    g.classList.toggle('risk-warn', node.warns > 0)
    g.classList.toggle('is-new', !!host.memory?.isNew)
    g.classList.toggle('selected', this.selected === host.ip)

    const kind = host.kind || 'unknown'
    if (node.kind !== kind) {
      const draw = () => { disc.innerHTML = icon(kind) }
      if (node.kind && g.isConnected) relay(disc.firstElementChild, draw)
      else draw()
      node.kind = kind
    }
    node.name = shortLabel(host)
    disc.setAttribute('aria-label', node.name)
  }

  /** Resalta el punto de un host cuando el mouse pasa por su tarjeta, y al revés. */
  highlight (ip) {
    this.hot = ip
    for (const [hostIp, node] of this.nodes) node.g.classList.toggle('hot', hostIp === ip)
    this.#wake()
  }

  /** Elegir uno gira la mesa hasta traerlo adelante; soltarlo la devuelve. */
  select (ip) {
    this.selected = ip
    for (const [hostIp, node] of this.nodes) node.g.classList.toggle('selected', hostIp === ip)
    const node = this.nodes.get(ip)
    // Adelante y corrido hacia la izquierda: a la derecha va la hoja del detalle.
    this.#turn(node?.tr ? node.ta - Math.PI - 0.6 : this.home)
  }

  /**
   * Dónde VA A QUEDAR el punto de un host en la pantalla, o null si no se ve: la
   * mesa puede estar girando, y el que pregunta (el inspector) quiere el final.
   */
  pointOf (ip) {
    const node = this.nodes.get(ip)
    if (!node || !this.box) return null
    const end = this.#raise(node, { a: node.ta, r: node.tr, n: node.ports, up: 1 })
    const p = this.#place(this.#camera({ yaw: this.to.yaw, tilt: this.to.tilt }), end)
    const r = this.wrap.getBoundingClientRect()
    return { x: r.left + p.x, y: r.top + p.y }
  }

  /**
   * La línea que une un punto con la hoja del inspector: sale del punto en
   * horizontal y en el último tramo dobla hacia el canto, como la llamada de
   * un plano. `edge` viene en píxeles de pantalla: la x del canto y el alto
   * útil de la hoja. Sin ip, la línea se va.
   */
  setLeader (ip, edge) {
    const node = ip && this.nodes.get(ip)
    this.leader = node && edge ? { ip, edge } : null
    if (!this.leader) {
      for (const g of this.leaderG.children) {
        if (g.classList.contains('closing')) continue
        g.classList.add('closing')
        setTimeout(() => g.remove(), 260)
      }
      return
    }
    this.#drawLeader()
    this.#wake()
  }

  /** El punto se mueve con la mesa, y la línea con él. */
  #drawLeader () {
    const node = this.leader && this.nodes.get(this.leader.ip)
    if (!node || node.sx === undefined) return
    const { edge } = this.leader
    const r = this.wrap.getBoundingClientRect()
    const [x, y] = [node.sx, node.sy]
    const ex = edge.x - r.left
    const dir = ex > x ? 1 : -1
    const ey = clamp(y, edge.top - r.top, edge.bottom - r.top)
    const start = x + dir * (TOKEN * node.k + 5)
    // El codo, a una distancia fija del canto; si el punto está más cerca que
    // eso, la línea va derecho.
    const elbow = ex - dir * 24
    const pts = Math.abs(ey - y) < 1 || (elbow - start) * dir < 0
      ? [[start, y], [ex, ey]]
      : [[start, y], [elbow, y], [ex, ey]]
    const d = pts.map(([px, py], i) => `${i ? 'L' : 'M'}${px.toFixed(1)} ${py.toFixed(1)}`).join(' ')

    let g = [...this.leaderG.children].find(c => !c.classList.contains('closing'))
    if (!g) {
      g = svgEl('g')
      g.setAttribute('class', 'leader')
      const path = g.appendChild(svgEl('path'))
      path.setAttribute('pathLength', 1)
      g.appendChild(svgEl('circle')).setAttribute('r', 2.4)
      this.leaderG.appendChild(g)
    }
    g.firstChild.setAttribute('d', d)
    g.lastChild.setAttribute('cx', ex.toFixed(1))
    g.lastChild.setAttribute('cy', ey.toFixed(1))
  }

  /** La ficha se apaga en su lugar, y su columna baja. */
  #leave (node) {
    node.g.classList.add('leaving')
    setTimeout(() => node.g.remove(), 280)
    this.fading.add(node)
  }

  /** Uno que resultó no estar (una entrada vieja de la tabla ARP): se apaga en su lugar. */
  remove (ip) {
    const i = this.pending.findIndex(p => p.ip === ip)
    if (i > -1) this.pending.splice(i, 1)
    const node = this.nodes.get(ip)
    if (!node) return
    if (this.selected === ip) { this.setLeader(null); this.select(null) }
    if (this.hot === ip) this.hot = null
    this.nodes.delete(ip)
    this.#leave(node)
    this.#fit()
    this.#arrange()
  }

  /** Para otro escaneo: los puntos del anterior se apagan en su lugar. */
  clear () {
    this.setLeader(null)
    const nodes = [...this.nodes.values()]
    this.nodes.clear()
    for (const node of nodes) this.#leave(node)
    this.pending.length = 0
    this.hot = null
    this.select(null)
    this.emptyEl.classList.remove('gone')
  }
}
