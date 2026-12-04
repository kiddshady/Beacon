import { app, BrowserWindow, ipcMain, shell, clipboard, Notification, dialog } from 'electron'
import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { listScopes } from './net/interfaces.js'
import { Scanner } from './net/scanner.js'
import { nmapInfo, buildCommand } from './net/nmap.js'
import { PRESETS } from './net/presets.js'
import { wake } from './net/wol.js'
import { parseRange } from './net/range.js'
import { getSettings, patchSettings } from './settings.js'
import { createPinger } from './net/ping.js'
import * as updater from './updater.js'
import * as memory from './memory.js'
import { createWatcher } from './watch.js'
import { keepAlive } from './recover.js'
import { flushAll, listAsides } from './store.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DEV_URL = process.env.VITE_DEV_SERVER_URL || 'http://localhost:5273'
const isDev = !app.isPackaged

/** La base oscura. Electron 40 la usa para teñir el frame que pinta el compositor de
 *  Windows al restaurar; sin esto vuelve el destello blanco. */
const BASE = '#070b0a'

let win = null
/** @type {Scanner|null} */
let scanner = null
/** Lo que está corriendo ahora, si algo corre. Se limpia al terminar. */
let activeScan = null

/**
 * Con la vigilancia activa, cerrar la ventana la esconde en la bandeja en vez
 * de cerrar la app. Salir de verdad (menú de la bandeja) marca esto antes.
 */
app.quitting = false

// Una sola instancia: con la ventana escondida en la bandeja, abrir Beacon de
// nuevo tiene que traer la que ya está, no sumar otra con otro ícono.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => showWindow())
}

function createWindow ({ hidden = false } = {}) {
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 940,
    minHeight: 620,
    show: false,
    frame: false,
    backgroundColor: BASE,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  // Arrancó con Windows para vigilar: se queda en la bandeja hasta que la busques.
  win.once('ready-to-show', () => { if (!hidden) win.show() })

  if (isDev) win.loadURL(DEV_URL)
  else win.loadFile(join(__dirname, '..', 'dist', 'index.html'))
  // Si se cae el proceso de la interfaz, la ventana se recarga sola (recover.js).
  // El ping lo vuelve a pedir la interfaz nueva cuando abra un detalle.
  keepAlive(win, { onGone: () => pinger.stop() })

  // Los links externos no secuestran la ventana.
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  win.on('close', (e) => {
    if (app.quitting || !watcher.enabled) return
    e.preventDefault()
    win.hide()
  })
  // Escondida no hay quien mire el ping; el renderer lo vuelve a pedir al volver.
  win.on('hide', () => pinger.stop())
  win.on('minimize', () => pinger.stop())
  win.on('closed', () => { win = null; pinger.stop() })
  // Maximizar también se hace con doble click en la barra o Win+↑: el botón
  // se entera por acá, no por su propio click.
  win.on('maximize', () => send('win:maximized', true))
  win.on('unmaximize', () => send('win:maximized', false))
  /* Apagar, reiniciar o cerrar la sesión de Windows no pasa por la cruz:
     Windows avisa y después puede cortar en cualquier momento. Lo que la
     memoria de la red tenga a mitad de camino va al disco acá, sin soltar el
     hilo (store.js). */
  win.on('query-session-end', flushAll)
  win.on('session-end', flushAll)

  if (process.env.BEACON_CAPTURE) captureAndExit(win)
}

/**
 * Modo captura: arranca, corre un escaneo real, guarda un PNG y se va.
 * Sirve para revisar cómo quedó la app sin tener que estar mirándola.
 */
async function captureAndExit (win) {
  const { writeFile } = await import('node:fs/promises')
  const wait = (ms) => new Promise(r => setTimeout(r, ms))

  win.webContents.once('did-finish-load', async () => {
    try {
      await wait(1200)

      const preset = process.env.BEACON_CAPTURE_PRESET
      if (preset) {
        await win.webContents.executeJavaScript(
          `[...document.querySelectorAll('.preset')].find(b => b.textContent.includes(${JSON.stringify(preset)}))?.click()`
        )
        await wait(400)
      }

      await win.webContents.executeJavaScript('document.querySelector("#run").click()')
      await wait(parseInt(process.env.BEACON_CAPTURE_WAIT || '9000', 10))

      const shots = (process.env.BEACON_CAPTURE_STEPS || '').split(',').filter(Boolean)
      for (const step of shots) {
        await win.webContents.executeJavaScript(step)
        await wait(900)
      }

      const image = await win.webContents.capturePage()
      await writeFile(process.env.BEACON_CAPTURE, image.toPNG())
      console.log(`captura guardada en ${process.env.BEACON_CAPTURE}`)

      // Volcar lo que el renderer tiene de verdad: la captura muestra cómo se ve,
      // esto muestra con qué datos se dibujó.
      const dump = await win.webContents.executeJavaScript(
        `JSON.stringify([...document.querySelectorAll('.host-card')].map(c => c.textContent))`
      )
      console.log('tarjetas:', dump)
    } catch (err) {
      console.error('captura falló:', err.message)
    }
    app.exit(0)
  })
}

/** Trae la ventana al frente; si se cerró del todo, la vuelve a crear. */
function showWindow () {
  if (!win || win.isDestroyed()) { createWindow(); return }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

/** Un toast del sistema. Click: abrir Beacon. */
function notify ({ title, body }) {
  if (!Notification.isSupported()) return
  try {
    const n = new Notification({ title: String(title).slice(0, 120), body: String(body).slice(0, 256) })
    n.on('click', () => showWindow())
    n.show()
  } catch { /* los avisos son lo mejor que se puede, no obligatorios */ }
}

const send = (channel, payload) => { if (win && !win.isDestroyed()) win.webContents.send(channel, payload) }

const pinger = createPinger((sample) => send('ping:sample', sample))

const watcher = createWatcher({
  startScan,
  isScanning: () => !!activeScan,
  showWindow,
  notify,
  listScopes: allScopes
})

app.whenReady().then(async () => {
  // Windows atribuye los toasts a un AppUserModelID; empaquetada tiene que ser el
  // appId del instalador o el aviso se descarta en silencio. En dev queda el default.
  if (app.isPackaged) { try { app.setAppUserModelId('com.kiddshady.beacon') } catch { /* sin soporte */ } }

  updater.registerIPC()
  // `--hidden` lo pone el arranque con Windows; solo vale si la vigilancia sigue activa.
  // Si los ajustes están tomados (store.js, trampa 1), se muestra: mejor visible que perdida.
  const hidden = process.argv.includes('--hidden') && !!(await getSettings().catch(() => null))?.watch?.enabled
  createWindow({ hidden })
  // En dev no busca nada; empaquetada, consulta GitHub unos segundos después de abrir.
  updater.start(() => win)
  await watcher.init((state) => send('watch:state', state))
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', () => { app.quitting = true })
// Al salir, la app se va antes de que llegue una escritura asíncrona.
app.on('will-quit', flushAll)

app.on('window-all-closed', () => {
  scanner?.stop()
  watcher.dispose()
  if (process.platform !== 'darwin') app.quit()
})

/* ── Escaneo ────────────────────────────────────────────────────────────── */

/**
 * Corre un escaneo y lo cuenta al renderer evento por evento. Lo usan el botón
 * (por IPC), la vigilancia (desde acá) y "profundizar" desde el detalle.
 * Devuelve los hosts y el diff contra la memoria, que es lo que la vigilancia
 * necesita para saber si avisar.
 *
 * `single`: { ip, cidr } — un solo aparato. El alcance es esa IP (con la
 * interfaz de su red, para que "esta máquina" y el router se reconozcan), los
 * hosts salen anotados con la memoria de la red madre (alias, historial) pero
 * no se guarda nada: no es una foto de la red. Todos los eventos van marcados.
 */
async function startScan ({ presetId, target, watch = false, single = null }) {
  scanner?.stop()
  const preset = PRESETS.find(p => p.id === presetId)
  if (!preset) throw new Error(`preset desconocido: ${presetId}`)

  if (single) target = { scope: parseRange(single.ip, await listScopes()) }

  // La memoria compara contra la foto anterior de esta red. Un escaneo de "esta
  // máquina" sola no es una foto de la red: no se compara ni se guarda.
  const session = preset.scope === 'self'
    ? null
    : await memory.openSession(single ? single.cidr : target.scope.cidr)
  // El scanner emite `done` y devuelve sin esperar a nadie; el commit de la
  // memoria es asíncrono. Se guarda su promesa para esperarla antes de contestar,
  // si no el diff llega después de que ya se contestó (y la vigilancia no lo ve).
  let finishing = Promise.resolve(null)

  const current = new Scanner({
    preset,
    target,
    onEvent: (evt) => {
      if (evt.type === 'start' && watch) evt.watch = true
      if (single) evt.single = single.ip
      if (!session) return send('scan:event', evt)

      if (evt.type === 'host' || evt.type === 'host:update') {
        evt.host = session.annotate(evt.host)
      }
      if (evt.type === 'done') {
        session.present(evt.hosts)
        evt.hosts = evt.hosts.map(h => session.annotate(h))
        // Uno solo: anotado sí, guardado no.
        if (single) return send('scan:event', evt)
        // Uno que no pudo mirar la red (sin conexión) no es una foto: no se compara.
        finishing = session.commit(evt.hosts, { preset: preset.id, complete: !evt.stopped && !evt.blind, probed: evt.probed })
          .then(diff => { send('scan:event', { type: 'diff', ...diff }); return diff })
          .catch(err => { send('scan:event', { type: 'notice', message: `No se pudo guardar la memoria de la red: ${err.message}` }); return null })
          .finally(() => send('scan:event', evt))
        return
      }
      send('scan:event', evt)
    }
  })

  scanner = current
  activeScan = current.run().finally(() => { if (scanner === current) { scanner = null; activeScan = null } })
  const hosts = await activeScan
  const diff = await finishing
  return { hosts, diff }
}

/* ── IPC ────────────────────────────────────────────────────────────────── */

/** Las redes detectadas más, si lo hay, el último rango escrito a mano. */
async function allScopes () {
  const scopes = await listScopes()
  const remembered = (await getSettings()).scopes?.custom
  if (remembered) {
    try { scopes.push(parseRange(remembered, scopes)) } catch { /* un rango viejo que ya no parsea: se olvida */ }
  }
  return scopes
}

ipcMain.handle('app:bootstrap', async () => (await memory.warm(), {
  version: app.getVersion(),
  versions: { electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node },
  scopes: await allScopes(),
  nmap: await nmapInfo(),
  presets: PRESETS.map(({ id, label, blurb, needsNmap, needsAdmin }) => ({
    id, label, blurb, needsNmap, needsAdmin
  }))
}))

ipcMain.handle('scan:preview', (_e, { presetId, target }) =>
  buildCommand(PRESETS.find(p => p.id === presetId), target)
)

ipcMain.handle('scan:start', async (_e, { presetId, target }) => (await startScan({ presetId, target })).hosts)
ipcMain.handle('scan:deepen', async (_e, { ip, cidr }) => (await startScan({ presetId: 'deep', single: { ip, cidr } })).hosts)

ipcMain.handle('device:alias', (_e, { key, alias, host }) => memory.setAlias(key, alias, host))

/** Un rango a mano: se valida, se recuerda (uno solo, el último) y vuelve como scope. */
ipcMain.handle('scope:custom', async (_e, text) => {
  const scope = parseRange(text, await listScopes())
  await patchSettings('scopes', { custom: scope.text })
  return scope
})

/* ── Exportar ───────────────────────────────────────────────────────────── */

const EXPORT_KINDS = {
  json: { name: 'JSON', ext: 'json' },
  csv: { name: 'CSV', ext: 'csv' },
  png: { name: 'Imagen PNG', ext: 'png' }
}

/**
 * Guarda el escaneo (o una foto del radar) donde la persona elija. El diálogo es
 * del sistema: es la única forma decente de elegir un archivo. `rect` es la zona
 * de la ventana a capturar para el PNG, en píxeles de la vista.
 */
ipcMain.handle('export:save', async (_e, { kind, suggestedName, data, rect }) => {
  const meta = EXPORT_KINDS[kind]
  if (!meta || !win) throw new Error(`no sé exportar «${kind}»`)

  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: `Guardar ${meta.name}`,
    defaultPath: join(app.getPath('downloads'), suggestedName || `beacon.${meta.ext}`),
    filters: [{ name: meta.name, extensions: [meta.ext] }]
  })
  if (canceled || !filePath) return { canceled: true }

  if (kind === 'png') {
    const image = await win.webContents.capturePage(rect ? {
      x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height)
    } : undefined)
    await writeFile(filePath, image.toPNG())
  } else {
    await writeFile(filePath, String(data), 'utf8')
  }
  return { path: filePath }
})

ipcMain.handle('shell:show-item', (_e, path) => { shell.showItemInFolder(String(path)); return true })

/** Solo http(s) y solo a donde el renderer ya vio un puerto web: nada de file:// ni rarezas. */
ipcMain.handle('shell:open', (_e, url) => {
  let u
  try { u = new URL(String(url)) } catch { throw new Error(`URL inválida: ${url}`) }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`Solo se abren direcciones http(s), no ${u.protocol}`)
  return shell.openExternal(u.toString())
})

ipcMain.handle('device:wake', (_e, { mac, scope }) => wake(mac, { network: scope?.network, prefix: scope?.prefix }))

ipcMain.handle('ping:start', (_e, { ip, port }) => { pinger.start(ip, port); return true })
ipcMain.handle('ping:stop', () => { pinger.stop(); return true })

ipcMain.handle('memory:history', (_e, cidr) => memory.getHistory(cidr))

ipcMain.handle('watch:state', () => watcher.state())
ipcMain.handle('watch:configure', (_e, patch) => watcher.configure(patch))
ipcMain.handle('watch:now', () => watcher.scanNow())

ipcMain.handle('scan:stop', () => { scanner?.stop(); return true })

/* Desde Electron 44 el portapapeles del proceso principal es asíncrono, como
   el de la web. Leer es para el «Pegar» del menú de los campos: desde la
   página pide un permiso. Con tope: un portapapeles gigante no tiene por qué
   cruzar entero. */
ipcMain.handle('clipboard:write', async (_e, text) => { await clipboard.writeText(String(text)); return true })
ipcMain.handle('clipboard:read', async () => String((await clipboard.readText()) ?? '').slice(0, 100000))

/** Los archivos de datos que se apartaron por ilegibles en esta corrida: la interfaz lo avisa. */
ipcMain.handle('store:asides', () => listAsides())

ipcMain.handle('win:minimize', () => win?.minimize())
ipcMain.handle('win:maximize', () => {
  if (!win) return false
  if (win.isMaximized()) win.unmaximize(); else win.maximize()
  return win.isMaximized()
})
ipcMain.handle('win:close', () => win?.close())
ipcMain.handle('win:state', () => ({ maximized: !!win?.isMaximized() }))
