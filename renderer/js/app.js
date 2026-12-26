import { paintIcons, icon } from './icons.js'
import { installTooltips, watchScrollFade, formatMs, tweenNumber, afterExit, hostName } from './ui.js'
import { Radar } from './radar.js'
import { renderList, renderDetail, renderNotice, renderUpdateNotice, renderDiffNotice, dismissNotice, hotCard, markCard, matchesFilter, updatePing } from './panel.js'
import { renderCommand } from './command.js'
import { installAbout } from './about.js'
import { installWatch } from './watch.js'
import { installExport } from './export.js'
import { installHistory } from './history.js'
import { Inspector } from './inspector.js'
import { swapText, reconcile, celda, celdaHTML } from './motion.js'
import { installFieldMenu } from './fieldmenu.js'

const $ = (sel) => document.querySelector(sel)

const state = {
  scopes: [],
  presets: [],
  nmap: null,
  version: '',
  versions: {},
  scope: null,
  preset: 'who',
  hosts: new Map(),
  /** Los que estaban la última vez y ahora no contestaron (viene del diff). */
  missing: [],
  diff: null,
  /** El aparato abierto en el inspector, o null. */
  selected: null,
  /** Cómo se ve la lista: 'list' o 'grid'. Se recuerda entre sesiones. */
  layout: 'list',
  filter: '',
  /** Ping en vivo del host abierto en el detalle. */
  ping: { ip: null, samples: [] },
  /** IP que se está profundizando (escaneo de uno solo), o null. */
  single: null,
  running: false,
  startedAt: 0,
  durationMs: null
}

let radar
let about
let watch
let inspector

/* ── Arranque ──────────────────────────────────────────────────────────── */

async function boot () {
  // Abierto en un navegador común (sin preload de Electron): puente simulado para
  // poder trabajar la interfaz sola. En la app real esto nunca se carga.
  if (!window.beacon) await import('./mock.js')

  // El botón principal lleva sus dos rótulos en la misma celda: Escanear y
  // Detener miden lo mismo y se cruzan en su lugar, sin mover al resto del toolbar.
  $('#run').innerHTML = celdaHTML([`${icon('play')}Escanear`, `${icon('stop')}Detener`])
  paintIcons()
  installTooltips()
  installFieldMenu()   // el click derecho en un campo: cortar, copiar, pegar
  watchScrollFade($('#side-body'))
  watchScrollFade($('#scope-picker'), { axis: 'x' })

  try { if (localStorage.getItem('beacon.layout') === 'grid') state.layout = 'grid' } catch { /* sin storage, da igual */ }
  paintLayoutToggle()

  radar = new Radar({
    wrap: $('#radar-wrap'),
    canvas: $('#radar-scene'),
    svg: $('#radar'),
    scale: $('#radar-scale'),
    hosts: $('#radar-hosts'),
    empty: $('#radar-empty'),
    onSelect: (host) => selectHost(host.ip),
    onHover: (host) => hotCard($('#side-body'), host?.ip || null)
  })

  inspector = new Inspector({
    el: $('#inspector'),
    body: $('#inspector-body'),
    closeBtn: $('#inspector-close'),
    radar,
    wrap: $('#radar-wrap'),
    onClose: leaveDetail
  })
  watchScrollFade($('#inspector-body'))
  // Un click en el radar vacío cierra el detalle: es ponerse a mirar otra cosa.
  $('#radar-wrap').addEventListener('click', e => {
    if (!e.target.closest('.host-node')) leaveDetail()
  })

  const data = await window.beacon.bootstrap()
  state.scopes = data.scopes
  state.presets = data.presets
  state.nmap = data.nmap
  state.version = data.version || ''
  state.versions = data.versions || {}
  state.scope = data.scopes.find(s => s.kind === 'lan') || data.scopes[0] || null

  renderScopes()
  renderPresets()
  updateBrand()
  await refreshCommand()

  if (state.nmap?.outdated) {
    renderNotice($('#notices'),
      `Tenés nmap ${state.nmap.version}, que ya tiene sus años. Beacon anda igual, ` +
      `pero una versión 7.9x identifica bastante mejor los servicios.`)
  }

  tellAsides()
  wireControls()
  watchUpdates()
  watch = installWatch({
    button: $('#watch'),
    bridge: window.beacon.watch,
    getScope: () => state.scope,
    getScopes: () => state.scopes
  })
  installHistory({
    button: $('#history'),
    bridge: window.beacon,
    getScope: () => state.scope
  })
  installExport({
    button: $('#export'),
    bridge: window.beacon,
    notices: $('#notices'),
    radarPane: document.querySelector('.radar-pane'),
    getData: () => ({
      version: state.version,
      scope: state.scope,
      preset: state.preset,
      startedAt: state.startedAt,
      durationMs: state.durationMs,
      hosts: [...state.hosts.values()],
      missing: state.missing
    })
  })
  renderSide()
}

/**
 * Un archivo de datos ilegible (la memoria de la red, los ajustes) se aparta
 * con «.corrupto-» en el nombre y Beacon arranca sin él (store.js). Sin este
 * aviso, para la persona los alias y el historial simplemente desaparecían.
 */
async function tellAsides () {
  const list = await window.beacon.asides?.().catch(() => []) || []
  const files = [...new Set(list.map(a => a.file))]
  if (!files.length) return
  const one = files.length === 1
  renderNotice($('#notices'),
    `${files.join(', ')} ${one ? 'estaba dañado' : 'estaban dañados'}: ${one ? 'quedó' : 'quedaron'} aparte ` +
    `en la carpeta de datos, con «.corrupto-» en el nombre, y Beacon arrancó sin ${one ? 'él' : 'ellos'}.`)
}

/* ── Actualizaciones ───────────────────────────────────────────────────── */

/**
 * El proceso principal baja la versión nueva solo. Acá se avisa recién cuando ya
 * está lista: buscar y descargar no le importan a nadie, y un error tampoco
 * (la próxima apertura vuelve a intentar).
 */
function watchUpdates () {
  about = installAbout({
    button: $('#about'),
    bridge: window.beacon.update,
    getInfo: () => ({ version: state.version, versions: state.versions, nmap: state.nmap })
  })

  const onState = (u) => {
    about.setUpdate(u)
    if (u.phase !== 'ready') return
    renderUpdateNotice($('#notices'), { next: u.next, onInstall: () => window.beacon.update.install() })
  }
  window.beacon.update.onState(onState)
  window.beacon.update.state().then(onState)
}

function updateBrand () {
  const bits = []
  if (state.version) bits.push(`v${state.version}`)
  if (state.scope) bits.push(state.scope.cidr)
  if (state.nmap?.available) bits.push(`nmap ${state.nmap.version}${state.nmap.elevated ? ' · admin' : ''}`)
  else bits.push('sin nmap')
  swapText($('#brand-sub'), bits.join('  ·  '))
}

/* ── Selector de red ───────────────────────────────────────────────────── */

/**
 * Los chips se ponen al día, no se rehacen: elegir una red cambia cuál está
 * apretado y el resaltado viaja con su transición (rehechos, el elegido
 * cambiaba de un cuadro al otro). Un rango a mano nuevo entra; el anterior sale.
 */
function renderScopes () {
  const wrap = $('#scope-picker')
  const chip = (s) => {
    const b = document.createElement('button')
    b.className = 'scope'
    if (s.custom) b.classList.add('custom')
    if (!s.sweepable && s.kind !== 'mesh') b.disabled = true
    b.innerHTML = `<b>${s.label}</b><span>${s.cidr}</span>`
    b.addEventListener('click', () => chooseScope(b.__scope))
    return b
  }
  const items = state.scopes.map(s => ({
    key: `s:${s.id}:${s.cidr}`,
    get node () { const b = chip(s); paintChip(b, s); return b },
    scope: s
  }))

  // El último chip abre un campo para escribir una subred o un rango.
  items.push({
    key: 'add',
    get node () {
      const add = document.createElement('button')
      add.className = 'scope scope-add'
      add.dataset.tip = 'Escaneá otra red: una subred (10.0.0.0/24), un rango (192.168.1.1-50) o una IP'
      add.innerHTML = `<b>${icon('edit')}Otro rango</b><span>a mano</span>`
      add.addEventListener('click', () => editScope(add))
      return add
    }
  })

  reconcile(wrap, items, { update: (b, it) => { if (it.scope) paintChip(b, it.scope) } })
  // Con muchas interfaces la fila scrollea: la elegida siempre queda a la vista.
  wrap.querySelector('[aria-pressed="true"]:not([data-state="closing"])')?.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: 'smooth' })
}

function paintChip (b, s) {
  b.__scope = s
  b.setAttribute('aria-pressed', String(s.id === state.scope?.id))
  b.dataset.tip = s.custom
    ? `Rango a mano — ${s.hostCount} direcciones${s.iface !== 'A mano' ? ` · dentro de ${s.iface}` : ''}`
    : s.sweepable
      ? `${s.iface} — ${s.hostCount} direcciones posibles`
      : `${s.iface} — demasiado grande para barrer entera; se muestran los vecinos conocidos`
}

function chooseScope (s) {
  state.scope = s
  renderScopes()
  updateBrand()
  refreshCommand()
}

/**
 * El chip "Otro rango" se vuelve un campo. Enter valida en el principal y, si
 * está bien, el rango entra como una red más (reemplaza al anterior a mano) y
 * queda elegido. Esc o salir del campo lo cancelan.
 */
function editScope (chip) {
  const current = state.scopes.find(s => s.custom)
  const wrap = document.createElement('div')
  wrap.className = 'scope scope-input'
  wrap.innerHTML = `<input type="text" spellcheck="false" autocomplete="off" placeholder="10.0.0.0/24 · 192.168.1.1-50" maxlength="40">`
  const input = wrap.querySelector('input')
  input.value = current?.text || ''

  let done = false
  const finish = () => {
    if (done) return
    done = true
    window.beaconTip?.hide()
    wrap.classList.add('closing')
    // El campo se apaga y recién ahí vuelve el chip, encendiéndose en su lugar.
    afterExit(wrap, () => {
      if (!wrap.isConnected) return
      wrap.replaceWith(chip)
      chip.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: 'cubic-bezier(.33, 1, .68, 1)' })
    }, { event: 'transitionend', property: 'opacity', ms: 300 })
  }

  input.addEventListener('keydown', async e => {
    if (e.key === 'Escape') { e.stopPropagation(); finish(); return }
    if (e.key !== 'Enter') return
    e.preventDefault()
    const text = input.value.trim()
    if (!text) { finish(); return }
    try {
      const scope = await window.beacon.customScope(text)
      state.scopes = [...state.scopes.filter(s => !s.custom), scope]
      done = true
      chooseScope(scope)
    } catch (err) {
      input.classList.add('invalid')
      input.dataset.tip = err.message
      window.beaconTip?.show(input, err.message)
      setTimeout(() => input.classList.remove('invalid'), 700)
    }
  })
  input.addEventListener('input', () => { input.classList.remove('invalid'); delete input.dataset.tip; window.beaconTip?.hide() })
  input.addEventListener('blur', () => setTimeout(finish, 120))

  // Relevo en orden: el chip se apaga del todo y en su lugar se enciende el
  // campo. Cambiarlos en el mismo cuadro era un corte (y miden distinto).
  window.beaconTip?.hideNow()
  const out = chip.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 110, easing: 'cubic-bezier(.65, 0, .35, 1)', fill: 'forwards' })
  let shown = false
  const show = () => {
    if (shown || done) { out.cancel(); return }
    shown = true
    chip.replaceWith(wrap)
    out.cancel()
    void wrap.offsetHeight
    wrap.classList.add('on')
    wrap.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: 'smooth' })
    input.focus()
    input.select()
  }
  out.finished.then(show, () => {})
  setTimeout(show, 260)
}

/* ── Presets ───────────────────────────────────────────────────────────── */

function renderPresets () {
  const wrap = $('#presets')
  // Ya están: solo cambia cuál está apretado, y el resaltado pasa con su transición.
  const ready = wrap.querySelectorAll('.preset')
  if (ready.length === state.presets.length) {
    ready.forEach((b, i) => b.setAttribute('aria-pressed', String(state.presets[i].id === state.preset)))
    return
  }
  wrap.replaceChildren(...state.presets.map(p => {
    const b = document.createElement('button')
    b.className = 'preset'
    b.setAttribute('aria-pressed', String(p.id === state.preset))
    b.textContent = p.label

    let tip = p.blurb
    if (p.needsNmap && !state.nmap?.available) tip += ' · requiere nmap instalado'
    else if (p.needsAdmin && !state.nmap?.elevated) tip += ' · sin admin se hace la versión reducida'
    b.dataset.tip = tip

    b.addEventListener('click', () => choosePreset(p.id))
    return b
  }))
}

function choosePreset (id) {
  if (!state.presets.some(p => p.id === id) || state.preset === id) return
  state.preset = id
  renderPresets()
  refreshCommand()
}

async function refreshCommand () {
  if (!state.scope) return
  const target = state.presets.find(p => p.id === state.preset)?.id === 'exposed'
    ? state.scope.address
    : state.scope.cidr

  const cmd = await window.beacon.previewCommand(state.preset, target)
  renderCommand({ lineEl: $('#command-line'), notesEl: $('#command-notes') }, cmd)
}

/* ── Escaneo ───────────────────────────────────────────────────────────── */

async function run () {
  if (state.running) {
    await window.beacon.stopScan()
    return
  }
  if (!state.scope) return

  beginScan()
  try {
    await window.beacon.startScan(state.preset, { scope: state.scope })
  } catch (err) {
    renderNotice($('#notices'), `No se pudo escanear: ${err.message}`)
    finish()
  }
}

/**
 * Deja la interfaz en "escaneando": radar barriendo, lista vacía, botón en rojo.
 * Lo hace el botón antes de pedir el escaneo, y también un barrido que arrancó
 * solo (la vigilancia) cuando llega su evento de inicio.
 */
function beginScan () {
  if (state.running) return
  state.running = true
  state.startedAt = Date.now()
  state.hosts.clear()
  state.missing = []
  state.diff = null
  state.selected = null
  inspector.close()
  state.single = null
  stopPing()
  radar.clear()
  radar.startSweep()
  for (const n of $('#notices').querySelectorAll('[data-kind="diff"]')) dismissNotice(n)

  $('#run').classList.add('running')
  runLabel(true)

  // La barra arranca de cero sin viajar hacia atrás desde el 100 % del escaneo anterior.
  const bar = $('#progress i')
  bar.style.transition = 'none'
  bar.style.transform = 'scaleX(0)'
  void bar.offsetWidth
  bar.style.transition = ''
  $('#progress').classList.add('on')
  $('#phase').classList.add('on')
  $('#phase').classList.remove('done')
  // Las cifras y la leyenda del escaneo anterior vuelven a cero corriendo, no
  // se quedan hasta el primer hallazgo para después saltar hacia abajo.
  updateStats()
  swapText($('#stat-time b'), '—')
  renderLegend()
  // La lista vacía se pone al día: lo del escaneo anterior sale, no desaparece.
  renderSide()
}

/** La barra de progreso, por transform (la transición la lleva el CSS). */
function setProgress (evt) {
  const k = evt.total ? Math.min(1, evt.done / evt.total) : 0
  $('#progress i').style.transform = `scaleX(${k})`
}

/** La línea de fase cambia en su lugar: la vieja se va y la nueva entra. */
function setPhase (text) {
  swapText($('#phase .phase-text'), text)
}

/** El rótulo del botón principal: los dos viven en su celda y se cruzan. */
function runLabel (running) {
  celda($('#run'), running ? 1 : 0)
}

function finish () {
  state.running = false
  radar.stopSweep()

  $('#run').classList.remove('running')
  runLabel(false)

  // Al terminar la barra se completa mientras se apaga, no se queda a medias.
  $('#progress i').style.transform = 'scaleX(1)'
  $('#progress').classList.remove('on')
  $('#phase').classList.add('done')
}

/* ── Eventos del motor ─────────────────────────────────────────────────── */

function handleEvent (evt) {
  if (evt.single) return handleSingleEvent(evt)

  switch (evt.type) {
    case 'start':
      // Un barrido de la vigilancia arranca sin que nadie toque el botón.
      if (evt.watch && !state.running) beginScan()
      renderCommand({ lineEl: $('#command-line'), notesEl: $('#command-notes') }, evt.command)
      break

    case 'command':
      renderCommand({ lineEl: $('#command-line'), notesEl: $('#command-notes') }, evt.command)
      break

    case 'phase':
      setPhase(evt.label)
      break

    case 'progress': {
      setProgress(evt)
      break
    }

    case 'host':
    case 'host:update': {
      const known = state.hosts.get(evt.host.ip)
      state.hosts.set(evt.host.ip, evt.host)

      if (known) radar.update(evt.host)
      else radar.add(evt.host)

      updateStats()
      renderLegend()
      renderSide()
      if (state.selected === evt.host.ip) renderInspector()
      break
    }

    case 'host:gone': {
      // Estaba solo en la tabla ARP vieja de Windows y no contestó: se fue.
      if (!state.hosts.delete(evt.ip)) break
      radar.remove(evt.ip)
      if (state.selected === evt.ip) { state.selected = null; inspector.close() }
      updateStats()
      renderLegend()
      renderSide()
      break
    }

    case 'notice':
      renderNotice($('#notices'), evt.message)
      break

    case 'error':
      renderNotice($('#notices'), evt.message)
      break

    case 'diff':
      state.diff = evt
      state.missing = evt.missing || []
      renderDiffNotice($('#notices'), evt)
      renderSide()
      break

    case 'done': {
      const d = state.diff
      const quiet = d && !d.first && d.complete && !d.added.length && !d.missing.length && !d.moved.length
      const n = state.hosts.size
      const count = `${n} dispositivo${n === 1 ? '' : 's'}`
      setPhase(evt.stopped
        ? `Detenido — ${count}`
        : `Listo — ${count} en ${formatMs(evt.ms)}${quiet ? ' · sin novedades' : ''}`)
      swapText($('#stat-time b'), formatMs(evt.ms))
      state.durationMs = evt.ms
      finish()
      break
    }
  }
}

/** La leyenda aparece con el primer aparato, y solo dice lo que hay en pantalla. */
function renderLegend () {
  const hosts = [...state.hosts.values()]
  // Sin aparatos (un escaneo que arranca), la leyenda se apaga en su lugar.
  if (!hosts.length) { reconcile($('#radar-legend'), []); return }
  const items = [['', 'contesta']]
  if (hosts.some(h => (h.ports || []).length)) items.push(['ring', 'un anillo por puerto abierto'])
  if (hosts.some(h => (h.ports || []).some(p => p.risk === 'warn'))) items.push(['warn', 'puerto riesgoso'])
  if (hosts.some(h => h.memory?.isNew)) items.push(['new', 'nuevo en la red'])
  if (hosts.some(h => h.isSelf)) items.push(['self', 'esta máquina'])

  // Lo que ya estaba se queda quieto: entra solo lo nuevo (antes se rehacía
  // entera y todos los ítems volvían a entrar cada vez que se sumaba uno).
  reconcile($('#radar-legend'), items.map(([cls, text]) => ({
    key: cls || 'echo',
    html: `<span class="legend-item ${cls}"><i></i>${text}</span>`
  })))
}

/* ── Profundizar en uno solo ───────────────────────────────────────────── */

/**
 * Escaneo profundo de un solo aparato, desde su detalle. No borra nada: los
 * hallazgos se funden en el host que ya está y el detalle se va actualizando.
 */
async function deepen (host) {
  if (state.running || state.single) return
  state.single = host.ip
  renderInspector()
  try {
    await window.beacon.deepen(host.ip, state.scope?.cidr)
  } catch (err) {
    renderNotice($('#notices'), `No se pudo profundizar: ${err.message}`)
    state.single = null
    renderInspector()
  }
}

/** Los eventos de un escaneo de uno solo: mismo host, misma tarjeta, sin tocar el resto. */
function handleSingleEvent (evt) {
  switch (evt.type) {
    case 'start':
      state.single = evt.single
      $('#progress').classList.add('on')
      $('#phase').classList.add('on')
      $('#phase').classList.remove('done')
      renderCommand({ lineEl: $('#command-line'), notesEl: $('#command-notes') }, evt.command)
      break

    case 'command':
      renderCommand({ lineEl: $('#command-line'), notesEl: $('#command-notes') }, evt.command)
      break

    case 'phase':
      setPhase(evt.label)
      break

    case 'progress': {
      setProgress(evt)
      break
    }

    case 'host':
    case 'host:update': {
      // Solo se funde lo del aparato que ya estaba: un escaneo de uno no suma otros.
      if (!state.hosts.has(evt.host.ip)) break
      state.hosts.set(evt.host.ip, evt.host)
      radar.update(evt.host)
      updateStats()
      renderLegend()
      renderSide()
      renderInspector()
      break
    }

    case 'notice':
    case 'error':
      renderNotice($('#notices'), evt.message)
      break

    case 'done': {
      const host = state.hosts.get(evt.single)
      const n = host?.ports?.length || 0
      setPhase(evt.stopped
        ? `Profundización detenida — ${hostName(host || { ip: evt.single })}`
        : `Listo — ${hostName(host || { ip: evt.single })}: ${n} puerto${n === 1 ? '' : 's'} en ${formatMs(evt.ms)}`)
      $('#phase').classList.add('done')
      $('#progress').classList.remove('on')
      state.single = null
      renderSide()
      renderInspector()
      break
    }
  }
}

function updateStats () {
  const hosts = [...state.hosts.values()]
  const ports = hosts.reduce((n, h) => n + (h.ports?.length || 0), 0)
  tweenNumber($('#stat-found b'), hosts.length)
  tweenNumber($('#stat-ports b'), ports)
}

/* ── Panel lateral ─────────────────────────────────────────────────────── */

function renderSide () {
  const body = $('#side-body')
  const all = [...state.hosts.values()]
  const hosts = all.filter(h => matchesFilter(h, state.filter))
  const missing = state.missing.filter(m => matchesFilter(m, state.filter))

  renderList(body, hosts, {
    selected: state.selected,
    missing,
    layout: state.layout,
    filter: state.filter,
    onSelect: (h) => selectHost(h.ip),
    onHover: (ip) => radar.highlight(ip)
  })
  paintIcons(body)
  renderFilterBar(all.length + state.missing.length, hosts.length + missing.length)
}

/* ── Inspector ─────────────────────────────────────────────────────────── */

/** Cómo se dibuja el detalle de un aparato adentro de la hoja del inspector. */
function detailOf (host) {
  return (body) => {
    renderDetail(body, host, {
      onAlias: host.key ? renameHost : null,
      onWake: (h) => window.beacon.wake(h.mac, state.scope),
      onOpen: (url) => window.beacon.openExternal(url),
      onCopy: (text) => window.beacon.copy(text),
      onDeepen: window.beacon.deepen && !state.running ? deepen : null,
      deepening: state.single === host.ip
    })
    paintIcons(body)
    if (state.ping.ip === host.ip) updatePing(body, state.ping.samples)
  }
}

/** Datos nuevos del aparato abierto: la hoja se redibuja en su lugar. */
function renderInspector () {
  const host = state.selected && state.hosts.get(state.selected)
  if (host) inspector.refresh(detailOf(host))
}

/* ── Filtro y vista ────────────────────────────────────────────────────── */

/** La barra aparece recién cuando hay algo que filtrar. */
function renderFilterBar (total, shown) {
  $('#filter-wrap').classList.toggle('on', total > 0 || !!state.filter)
  $('#filter').classList.toggle('active', !!state.filter)
  // El contador sube o baja según cambie lo que se muestra.
  const count = $('#filter-count')
  const before = count.__shown ?? shown
  count.__shown = shown
  swapText(count, state.filter ? `${shown}/${total}` : '', { dir: Math.sign(shown - before) })
}

function setFilter (value) {
  const next = value.trim()
  if (next === state.filter && $('#filter-input').value === value) return
  state.filter = next
  if ($('#filter-input').value !== value) $('#filter-input').value = value
  renderSide()
}

function clearFilter () {
  setFilter('')
}

function toggleLayout () {
  state.layout = state.layout === 'grid' ? 'list' : 'grid'
  try { localStorage.setItem('beacon.layout', state.layout) } catch { /* sin storage, da igual */ }
  paintLayoutToggle()
  renderSide()
}

/** El botón muestra a qué vista se pasaría, no en cuál se está. */
function paintLayoutToggle () {
  const btn = $('#view-toggle')
  const grid = state.layout === 'grid'
  btn.classList.toggle('is-b', grid)   // los dos íconos se cruzan (.iconswap)
  btn.dataset.tip = grid ? 'Ver como lista (G)' : 'Ver como grilla (G)'
}

/** Guarda el alias y lo refleja en todos lados: tarjeta, detalle y etiqueta del radar. */
async function renameHost (host, alias) {
  try {
    const saved = await window.beacon.setAlias(host.key, alias, host)
    const current = state.hosts.get(host.ip)
    if (current) {
      current.alias = saved
      radar.update(current)
    }
  } catch (err) {
    renderNotice($('#notices'), `No se pudo guardar el nombre: ${err.message}`)
  }
  renderSide()
  renderInspector()
}

/**
 * Abre el inspector de un aparato, o lo cambia si ya había otro abierto.
 * Tocar el que ya está abierto lo cierra: tarjeta y punto son interruptores.
 */
function selectHost (ip) {
  if (state.selected === ip) { leaveDetail(); return }
  const host = state.hosts.get(ip)
  if (!host) return
  state.selected = ip
  radar.select(ip)
  markCard($('#side-body'), ip)
  inspector.open(ip, detailOf(host))
  startPing(host)
}

/** Cierra el inspector: por su botón, Esc, o un click en el radar vacío. */
function leaveDetail () {
  if (!state.selected) return
  state.selected = null
  radar.select(null)
  markCard($('#side-body'), null)
  stopPing()
  inspector.close()
}

/* ── Ping en vivo ──────────────────────────────────────────────────────── */

function startPing (host) {
  if (!host || !window.beacon.ping) return
  state.ping = { ip: host.ip, samples: [] }
  window.beacon.ping.start(host.ip, host.ports?.[0]?.port)
}

function stopPing () {
  if (!state.ping.ip) return
  state.ping = { ip: null, samples: [] }
  window.beacon.ping?.stop()
}

function onPingSample (s) {
  if (s.ip !== state.ping.ip) return
  state.ping.samples.push(s)
  if (state.ping.samples.length > 40) state.ping.samples.shift()
  if (state.selected === s.ip) updatePing($('#inspector-body'), state.ping.samples)
}

/* ── Controles ─────────────────────────────────────────────────────────── */

function wireControls () {
  $('#run').addEventListener('click', run)

  $('#view-toggle').addEventListener('click', toggleLayout)

  $('#filter-input').addEventListener('input', e => setFilter(e.target.value))
  $('#filter-clear').addEventListener('click', () => { clearFilter(); $('#filter-input').focus() })

  $('#copy-cmd').addEventListener('click', async () => {
    await window.beacon.copy($('#command-line').textContent)
    const btn = $('#copy-cmd')
    btn.classList.add('is-b')   // copiar → copiado, cruzándose (.iconswap)
    clearTimeout(btn.__back)
    btn.__back = setTimeout(() => btn.classList.remove('is-b'), 1300)
  })

  $('#win-min').addEventListener('click', () => window.beacon.win.minimize())
  $('#win-max').addEventListener('click', () => window.beacon.win.maximize())
  // Maximizar también llega por doble click en la barra o Win+flecha: el botón lo escucha.
  const onMax = (max) => {
    const btn = $('#win-max')
    btn.classList.toggle('is-b', !!max)   // maximizar ↔ restaurar, cruzándose
    btn.dataset.tip = max ? 'Restaurar' : 'Maximizar'
  }
  window.beacon.win.onMaximized?.(onMax)
  window.beacon.win.state?.().then(st => onMax(st?.maximized)).catch(() => {})
  $('#win-close').addEventListener('click', () => window.beacon.win.close())

  window.beacon.onScanEvent(handleEvent)
  window.beacon.ping?.onSample(onPingSample)
  // El principal corta el ping cuando la ventana se esconde; al volver se pide de nuevo.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.selected) startPing(state.hosts.get(state.selected))
  })

  document.addEventListener('keydown', onKey)
}

/**
 * Atajos. Esc hace lo más cercano a lo que estás haciendo: sale del campo de
 * filtro, vuelve del detalle, detiene el escaneo, o limpia el filtro — en ese
 * orden. Las teclas sueltas no actúan mientras se escribe en un campo.
 */
function onKey (e) {
  const mod = e.ctrlKey || e.metaKey
  const typing = e.target.matches?.('input, textarea')

  if (mod && e.key === 'Enter') { e.preventDefault(); run(); return }
  if (mod && e.key === ',') { e.preventDefault(); about?.open(); return }

  if (e.key === 'Escape') {
    if (typing) { e.target.blur(); return }
    if (state.selected) { leaveDetail(); return }
    if (state.running) { window.beacon.stopScan(); return }
    if (state.filter) clearFilter()
    return
  }

  if (typing || mod || e.altKey) return

  if (e.key === '/') {
    e.preventDefault()
    $('#filter-wrap').classList.add('on')
    $('#filter-input').focus()
    $('#filter-input').select()
    return
  }
  if (e.key === 'g' || e.key === 'G') { toggleLayout(); return }
  if (/^[1-9]$/.test(e.key)) {
    const p = state.presets[Number(e.key) - 1]
    if (p) choosePreset(p.id)
  }
}

boot()
