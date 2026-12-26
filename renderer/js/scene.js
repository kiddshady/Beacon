/**
 * La escena del radar: una mesa de luz en perspectiva, dibujada con WebGL 2.
 *
 * Acá no hay lógica de red ni de tiempo: radar.js le dice en cada cuadro dónde
 * está la cámara, por dónde va el haz y qué aparatos hay, y esto lo pinta. Las
 * fichas y los textos no están acá, son HTML proyectado con la misma cámara: así
 * quedan nítidos y se les puede hacer click.
 *
 * El mundo: la pantalla del radar es un disco de radio 1 en el piso (y = 0), el
 * norte es -z y los ángulos van en el sentido del reloj desde ahí. Todo suma luz
 * sobre negro; al final se comprime a lo que muestra un monitor y sale con alfa,
 * así el fondo de la ventana sigue siendo el de la app.
 */

export const TAU = Math.PI * 2
/** El canto de afuera del bisel, y cuánto baja el zócalo. */
export const RIM = 1.15
const DEPTH = 0.12
/** Lo alto de la cúpula, a altura 100 %. */
const DOME = 0.62
/** Hasta dónde llega el piso, que se pierde en la niebla. */
const FLOOR = 2.6

const SIG = [0.10, 0.92, 0.34]
const AMB = [1, 0.62, 0.16]
const LUZ = [0.80, 0.95, 0.88]

/* ── La cámara ─────────────────────────────────────────────────────────── */

/**
 * Mira la mesa desde `tilt` (90° = desde arriba) y girada `yaw`, y la encuadra
 * en `box` (píxeles CSS). El encuadre se mide con la inclinación de `fit`, sin el
 * vaivén del mouse: si no, la mesa respiraría al moverlo.
 */
export function makeCamera ({ tilt, yaw, box, width, height, fit = tilt }) {
  const view = (deg, turn) => {
    const e = deg * Math.PI / 180
    const [ce, se, cy, sy] = [Math.cos(e), Math.sin(e), Math.cos(turn), Math.sin(turn)]
    return { cy, sy, ce, se, dist: 3.35 + 1.25 * se }
  }
  const eye = (v, x, y, z) => [
    v.cy * x + v.sy * z,
    v.sy * v.se * x + v.ce * y - v.cy * v.se * z,
    v.dist + v.sy * v.ce * x - v.se * y - v.cy * v.ce * z
  ]

  // La caja que ocupa la mesa a escala 1: el bisel, el zócalo y las fichas del fondo.
  const f = view(fit, 0)
  let [x0, x1, y0, y1] = [Infinity, -Infinity, Infinity, -Infinity]
  for (const [r, y] of [[RIM, 0], [RIM, -DEPTH * 0.9], [1, 0.22]]) {
    for (let i = 0; i < 24; i++) {
      const a = i / 24 * TAU
      const [ex, ey, w] = eye(f, Math.sin(a) * r, y, -Math.cos(a) * r)
      x0 = Math.min(x0, ex / w); x1 = Math.max(x1, ex / w)
      y0 = Math.min(y0, ey / w); y1 = Math.max(y1, ey / w)
    }
  }
  const s = Math.min(box.width / (x1 - x0), box.height / (y1 - y0)) * 0.975
  const cx = box.x + box.width / 2 - s * (x0 + x1) / 2
  const cy = box.y + box.height / 2 + s * (y0 + y1) / 2

  const v = view(tilt, yaw)
  const [sx, sy, ox, oy] = [2 * s / width, 2 * s / height, 1 - 2 * cx / width, 2 * cy / height - 1]
  // Proyección por vista, ya multiplicadas, por columnas. La fila w es la distancia.
  const col = (a, b, c, d = 0) => [sx * a + ox * c, sy * b + oy * c, 1.02 * -c - 0.2 * d, -c]
  return {
    vp: new Float32Array([
      ...col(v.cy, v.sy * v.se, -v.sy * v.ce),
      ...col(0, v.ce, v.se),
      ...col(v.sy, -v.cy * v.se, v.cy * v.ce),
      ...col(0, 0, -v.dist, 1)
    ]),
    scale: s,
    dist: v.dist,
    yaw,
    right: [v.cy, v.sy],
    /** Un punto del mundo en píxeles de la ventana, y a qué distancia queda. */
    project (x, y, z) {
      const [ex, ey, w] = eye(v, x, y, z)
      return { x: cx + s * ex / w, y: cy - s * ey / w, w }
    }
  }
}

/* ── Los shaders ───────────────────────────────────────────────────────── */

const COMMON = `
const vec3 SIG = vec3(${SIG.map(n => n.toFixed(3))});
const vec3 HOT = vec3(.72, 1., .84);
const vec3 LUZ = vec3(${LUZ.map(n => n.toFixed(3))});
const float TAU = 6.2831853;
/* De 1 a 0 entre a y b. (smoothstep con los bordes al revés no está definido: en
   esta placa daba 1 en todos lados y el piso salía blanco.) */
float fall(float a, float b, float x) { return 1. - smoothstep(a, b, x); }
/* Cuánto hace que el haz pasó por este ángulo, en vueltas (0 = recién). */
float since(float ang, float head) { return fract((head - ang) / TAU); }
float halo(float d, float k) { return exp(-abs(d) * k); }
`
const LINE = `
float line(float d, float w) { return fall(w, w + fwidth(d), abs(d)); }
`

const FLOOR_VS = `
layout(location=0) in vec2 a; uniform mat4 vp; uniform float y; out vec2 p;
void main() { p = a; gl_Position = vp * vec4(a.x, y, a.y, 1.); }`

/* El zócalo: el canto del bisel repetido hacia abajo, que es lo que le da espesor. */
const BASE_FS = COMMON + LINE + `
in vec2 p; out vec4 o;
void main() { float d = length(p) - 1.15; o = vec4(SIG * (line(d, .003) + halo(d, 40.) * .35) * .5, 1.); }`

/* El piso: trama, anillos, bisel graduado, estela, filo, mira y la onda del final. */
const FLOOR_FS = COMMON + LINE + `
in vec2 p; out vec4 o;
uniform float head, power, rings[4]; uniform vec3 aim; uniform vec2 pulse;
void main() {
  float r = length(p), ang = atan(p.x, -p.y), s = since(ang, head);
  float inside = fall(.998, 1.004, r);
  float tail = exp(-s * 5.5) * power, wide = exp(-s * 2.2) * power;
  vec3 c = SIG * (.055 * exp(-r * 2.4) + .012) * inside;

  /* la trama se enciende con la estela, como el fósforo de un tubo */
  vec2 g = p * 26.; vec2 q = abs(fract(g) - .5); float fw = fwidth(g.x) + fwidth(g.y);
  float grid = smoothstep(.47 - fw, .5, max(q.x, q.y)) * exp(-fw * 1.2);
  float dots = fall(.10, .16 + fw * .5, length(fract(g + .5) - .5));
  c += SIG * inside * (grid * (.035 + .20 * tail) + dots * (.10 + 1.1 * wide) + tail * .30);

  for (int i = 0; i < 4; i++)
    c += SIG * inside * (line(r - rings[i], .0016) * (.42 + 1.3 * tail) + halo(r - rings[i], 70.) * (.05 + .25 * tail));
  c += SIG * line(min(abs(p.x), abs(p.y)), .0009) * .22 * inside * smoothstep(.1, .5, r);

  /* el filo */
  float edge = min(s, 1. - s) * TAU * r;
  c += (HOT * line(edge, .0025) * 1.6 + SIG * halo(edge, 34.) * .9) * inside * power * smoothstep(0., .25, r);

  /* el bisel: una marca cada 2 grados, más larga cada 10 y cada 30 */
  c += SIG * smoothstep(1.02, 1.024, r) * fall(1.146, 1.15, r) * (.025 + .55 * exp(-s * 26.) * power);
  float deg = ang / TAU * 180., t = abs(fract(deg + .5) - .5) / 180. * TAU * r;
  float major = step(abs(fract(deg / 15. + .5) - .5) * 15., .5), mid = step(abs(fract(deg / 5. + .5) - .5) * 5., .5);
  float len = mix(mix(.018, .035, mid), .065, major);
  c += mix(SIG, HOT, major) * line(t, .0011 + .0012 * major) * step(1.03, r) * step(r, 1.03 + len) * (.35 + .5 * major + 2. * tail);
  c += SIG * (line(r - 1., .0022) * 1.1 + halo(r - 1., 34.) * .30 + line(r - 1.15, .0018) * .7 + halo(r - 1.15, 26.) * .16);

  /* afuera, el piso se pierde en la niebla */
  float fog = exp(-(r - 1.15) * 2.6) * step(1.15, r);
  c += SIG * (grid * .10 + .02) * fog;

  /* la mira: rumbo y distancia del aparato apuntado, para leerlo contra la escala */
  float turn = abs(fract((ang - aim.x) / TAU + .5) - .5) * TAU * r;
  c += LUZ * aim.z * inside * (line(turn, .0012) * .45 * smoothstep(.05, .2, r)
    + line(r - aim.y, .0016) * .6 * step(.5, fract(ang / TAU * 72.)));

  c += SIG * pulse.y * inside * (line(r - pulse.x, .004) * 1.6 + halo(r - pulse.x, 22.) * .5);
  o = vec4(c, 1.);
}`

/* Lo que cada aparato deja en el piso: su aro, su luz y la onda del último eco. */
const SPOT_VS = `
layout(location=0) in vec2 a; layout(location=1) in vec3 at; layout(location=2) in vec3 tint; layout(location=3) in vec2 st;
uniform mat4 vp; out vec2 p; flat out vec3 k; flat out vec2 s;
void main() { p = a * at.z; k = tint; s = st; gl_Position = vp * vec4(at.x + p.x, 0., at.y + p.y, 1.); }`
const SPOT_FS = COMMON + LINE + `
in vec2 p; flat in vec3 k; flat in vec2 s; out vec4 o; uniform float size;
void main() {
  float d = length(p), rip = d - s.y * .22;
  vec3 c = k * (line(d - .045 * size, .0022) * 1.2 + exp(-d * 24.) * .5);
  c += k * (line(rip, .003) + halo(rip, 60.) * .4) * exp(-s.y * 2.4) * 1.3 * step(d, .6);
  o = vec4(c * s.x, 1.);
}`

/* La cortina del haz: una malla fija que gira. */
const VEIL_VS = `
layout(location=0) in vec4 a; uniform mat4 vp; uniform float head, power, lift; out float k;
void main() {
  float t = head - a.z; k = a.w * power;
  gl_Position = vp * vec4(sin(t) * a.x, a.y * lift, -cos(t) * a.x, 1.);
}`
const VEIL_FS = COMMON + `in float k; out vec4 o; void main() { o = vec4(SIG * k, 1.); }`

/* Las columnas: dos hojas por aparato, siempre de frente a la cámara. */
const BEAM_VS = `
layout(location=0) in vec3 a; layout(location=1) in vec4 at; layout(location=2) in vec4 tint;
uniform mat4 vp; uniform vec2 right; out vec3 c;
void main() {
  c = tint.rgb * tint.a * a.z;
  gl_Position = vp * vec4(at.x + right.x * a.x * at.w, a.y * at.z, at.y + right.y * a.x * at.w, 1.);
}`
const BEAM_FS = `in vec3 c; out vec4 o; void main() { o = vec4(c, 1.); }`

/* Puntos: la cúpula (que se enciende donde pasa el haz), los anillos de puertos y el polvo. */
const DOME_VS = COMMON + `
layout(location=0) in vec4 a; layout(location=1) in vec2 b; uniform mat4 vp; uniform float head, power, lift, px; out vec3 c;
void main() {
  c = SIG * (b.x + b.y * exp(-since(a.w, head) * TAU * 1.4) * power);
  gl_Position = vp * vec4(a.x, a.y * lift, a.z, 1.); gl_PointSize = max(1.5, px * .013 / gl_Position.w);
}`
const RING_VS = `
layout(location=0) in float a; layout(location=1) in vec4 at; layout(location=2) in vec4 tint; uniform mat4 vp; uniform float px, size; out vec3 c;
void main() {
  c = tint.rgb * tint.a; float t = a + at.w, r = .036 * size;
  gl_Position = vp * vec4(at.x + cos(t) * r, at.z, at.y + sin(t) * r, 1.); gl_PointSize = max(1.5, px * .013 / gl_Position.w);
}`
const DUST_VS = COMMON + `
layout(location=0) in float i; uniform mat4 vp; uniform float drift, lift, px; out vec3 c;
void main() {
  float r = sqrt(i / 90.) * 1.5, t = i * 2.39996 + drift * .01, y = fract(i * .377 + drift * .02 * (1. + mod(i, 3.)));
  c = SIG * .28 * sin(y * 3.14159);
  gl_Position = vp * vec4(sin(t) * r, y * .9 * lift, cos(t) * r, 1.); gl_PointSize = max(1.5, px * .013 / gl_Position.w);
}`
const DOT_FS = COMMON + `in vec3 c; out vec4 o; void main() { o = vec4(c * fall(.15, .5, length(gl_PointCoord - .5)), 1.); }`

const FULL_VS = `out vec2 uv; void main() { uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); gl_Position = vec4(uv * 2. - 1., 0., 1.); }`
const BLUR_FS = `in vec2 uv; out vec4 o; uniform sampler2D t; uniform vec2 d;
void main() {
  vec3 c = texture(t, uv).rgb * .227; float w[4] = float[](.1945, .1216, .0541, .0162);
  for (int i = 0; i < 4; i++) { vec2 k = d * (float(i) + 1.) * 1.35; c += (texture(t, uv + k).rgb + texture(t, uv - k).rgb) * w[i]; }
  o = vec4(c, 1.);
}`
/* Suma el glow, comprime y sale con alfa. El ruido evita las franjas en lo oscuro. */
const END_FS = `in vec2 uv; out vec4 o; uniform sampler2D t, b1, b2, b3; uniform float glow;
float n(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void main() {
  vec3 c = texture(t, uv).rgb + (texture(b1, uv).rgb * .42 + texture(b2, uv).rgb * .5 + texture(b3, uv).rgb * .62) * glow;
  c = 1. - exp(-c * 1.12);
  c = max(c + (n(uv * 917.) - .5) / 200. * smoothstep(0., .01, c.g), 0.);
  o = vec4(c, max(c.r, max(c.g, c.b)));
}`

/* ── La escena ─────────────────────────────────────────────────────────── */

export class Scene {
  /** Tira si no hay WebGL 2: el que llama dibuja la carta plana. */
  constructor (canvas) {
    const gl = canvas.getContext('webgl2', { alpha: true, antialias: false, depth: false, powerPreference: 'high-performance' })
    if (!gl) throw new Error('sin WebGL 2')
    this.canvas = canvas
    this.gl = gl
    this.hdr = !!gl.getExtension('EXT_color_buffer_float')
    this.w = this.h = 0
    /** Baja si la placa no llega: se dibuja con menos píxeles (el texto es HTML y no cambia). */
    this.fine = 1
    this.slow = { sum: 0, n: 0 }

    this.base = this.#program(FLOOR_VS, BASE_FS)
    this.floor = this.#program(FLOOR_VS, FLOOR_FS)
    this.spot = this.#program(SPOT_VS, SPOT_FS)
    this.veil = this.#program(VEIL_VS, VEIL_FS)
    this.beam = this.#program(BEAM_VS, BEAM_FS)
    this.dome = this.#program(DOME_VS, DOT_FS)
    this.ring = this.#program(RING_VS, DOT_FS)
    this.dust = this.#program(DUST_VS, DOT_FS)
    this.blur = this.#program(FULL_VS, BLUR_FS)
    this.end = this.#program(FULL_VS, END_FS)
    this.#meshes()
  }

  #program (vs, fs) {
    const { gl } = this
    const p = gl.createProgram()
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(type)
      gl.shaderSource(s, `#version 300 es\nprecision highp float;\n${src}`)
      gl.compileShader(s)
      gl.attachShader(p, s)
    }
    gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(p) || gl.getAttachedShaders(p).map(s => gl.getShaderInfoLog(s)).join('\n'))
    }
    const u = {}
    for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
      const name = gl.getActiveUniform(p, i).name.replace('[0]', '')
      u[name] = gl.getUniformLocation(p, name)
    }
    return { p, u }
  }

  /** `sizes`: atributos de la malla. `each`: los de cada instancia, que se suben por cuadro. */
  #mesh (data, sizes, each) {
    const { gl } = this
    const vao = gl.createVertexArray()
    gl.bindVertexArray(vao)
    let slot = 0
    const attach = (list, divisor) => {
      const buf = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      const stride = list.reduce((a, b) => a + b)
      let off = 0
      for (const n of list) {
        gl.enableVertexAttribArray(slot)
        gl.vertexAttribPointer(slot, n, gl.FLOAT, false, stride * 4, off * 4)
        gl.vertexAttribDivisor(slot, divisor)
        off += n
        slot++
      }
      return { buf, stride }
    }
    const { stride } = attach(sizes, 0)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW)
    const inst = each && attach(each, 1)
    return { vao, n: data.length / stride, buf: inst?.buf, stride: inst?.stride }
  }

  #meshes () {
    this.floorM = this.#mesh([-FLOOR, -FLOOR, FLOOR, -FLOOR, -FLOOR, FLOOR, FLOOR, FLOOR], [2])
    this.spotM = this.#mesh([-1, -1, 1, -1, -1, 1, 1, 1], [2], [3, 3, 2])

    // La cortina: cuartos de círculo que se apagan hacia atrás. (radio, alto, atraso, luz)
    const veil = []
    for (let i = 0; i < 30; i++) {
      const k = i ? 0.030 * Math.exp(-i * 0.10) : 0.16
      const back = i * 0.022
      const at = (q) => [Math.cos(q), Math.sin(q) * DOME, back, k * (0.35 + 0.65 * Math.cos(q)) * 0.5]
      for (let j = 0; j < 14; j++) veil.push(0, 0, back, k * 0.9, ...at(j / 14 * TAU / 4), ...at((j + 1) / 14 * TAU / 4))
    }
    this.veilM = this.#mesh(veil, [4])

    // Una columna: viva en el medio, nada en los bordes, y más floja arriba. (lado, alto, luz)
    const [l0, m0, r0, l1, m1, r1] = [[-1, 0, 0], [0, 0, 1], [1, 0, 0], [-1, 1, 0], [0, 1, 0.35], [1, 1, 0]]
    this.beamM = this.#mesh([l0, m0, m1, l0, m1, l1, m0, r0, r1, m0, r1, m1].flat(), [3], [4, 4])

    const dome = []
    const dot = (a, q, base, gain) => dome.push(Math.sin(a) * Math.cos(q), Math.sin(q) * DOME, -Math.cos(a) * Math.cos(q), a, base, gain)
    for (let m = 0; m < 12; m++) for (let j = 1; j < 42; j++) dot(m / 12 * TAU, j / 42 * TAU / 4, 0.10, 0.9)
    for (const q of [0.42, 0.85]) {
      const n = Math.round(190 * Math.cos(q))
      for (let j = 0; j < n; j++) dot(j / n * TAU, q, 0.09, 0.8)
    }
    this.domeM = this.#mesh(dome, [4, 2])
    this.ringM = this.#mesh(Array.from({ length: 26 }, (_, i) => i / 26 * TAU), [1], [4, 4])
    this.dustM = this.#mesh(Array.from({ length: 90 }, (_, i) => i), [1])
  }

  /* ── Lienzos: la escena y tres desenfoques cada vez más grandes ──────── */

  #target (w, h) {
    const { gl, hdr } = this
    const tex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texImage2D(gl.TEXTURE_2D, 0, hdr ? gl.RGBA16F : gl.RGBA8, w, h, 0, gl.RGBA, hdr ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, null)
    for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.LINEAR)
    for (const k of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, k, gl.CLAMP_TO_EDGE)
    const fb = gl.createFramebuffer()
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    return { tex, fb, w, h }
  }

  #resize (width, height) {
    const { gl, canvas } = this
    const d = Math.min(devicePixelRatio || 1, 2) * this.fine
    const w = Math.max(2, Math.round(width * d))
    const h = Math.max(2, Math.round(height * d))
    this.density = d
    if (w === this.w && h === this.h) return
    for (const t of [this.view, ...(this.blooms || []).flat()]) {
      if (t) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb) }
    }
    this.w = canvas.width = w
    this.h = canvas.height = h
    this.view = this.#target(w, h)
    // En píxeles de pantalla el glow mide lo mismo con cualquier densidad.
    this.blooms = [2, 6, 16].map(k => [0, 1].map(() =>
      this.#target(Math.max(2, Math.round(w / k / d)), Math.max(2, Math.round(h / k / d)))))
  }

  /** Cuánto tardó el último cuadro. Si no llega a unos 45 por segundo, afloja la resolución. */
  adapt (ms) {
    const s = this.slow
    if (ms > 200) return
    s.sum += ms
    if (++s.n < 45) return
    if (s.sum / s.n > 22 && this.fine > 0.55) this.fine *= 0.82
    s.sum = s.n = 0
  }

  #use ({ p, u }, mesh, values) {
    const { gl } = this
    gl.useProgram(p)
    gl.bindVertexArray(mesh.vao)
    for (const [k, v] of Object.entries(values)) {
      if (!u[k]) continue
      if (k === 'vp') gl.uniformMatrix4fv(u[k], false, v)
      else if (k === 'rings') gl.uniform1fv(u[k], v)
      else if (Array.isArray(v)) gl[`uniform${v.length}fv`](u[k], v)
      else gl.uniform1f(u[k], v)
    }
  }

  #instances (mesh, data, mode) {
    if (!data.length) return
    const { gl } = this
    gl.bindBuffer(gl.ARRAY_BUFFER, mesh.buf)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.DYNAMIC_DRAW)
    gl.drawArraysInstanced(mode, 0, mesh.n, data.length / mesh.stride)
  }

  /**
   * Un cuadro. `hosts`: { x, z, top, step, up, amber, self, lit, hot, age, ports,
   * warns }, todo ya suavizado por radar.js. `size` achica sus anillos junto con las
   * fichas cuando hay muchos.
   */
  draw ({ cam, width, height, head, power, lift, glow, rings, aim, pulse, drift, size, hosts }) {
    this.#resize(width, height)
    const { gl } = this
    const all = { vp: cam.vp, right: cam.right, head, power, lift, rings, aim, pulse, drift, size, px: cam.scale * this.density }

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.view.fb)
    gl.viewport(0, 0, this.w, this.h)
    gl.clearColor(0, 0, 0, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE)

    for (const y of [-DEPTH, -DEPTH * 2 / 3, -DEPTH / 3]) {
      this.#use(this.base, this.floorM, { vp: cam.vp, y: y * Math.min(1, lift + 0.3) })
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    }
    this.#use(this.floor, this.floorM, { ...all, y: 0 })
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

    const spots = []
    const beams = []
    const stacks = []
    for (const h of hosts) {
      if (h.up < 0.01) continue
      const tint = h.self ? LUZ : SIG.map((c, i) => c + (AMB[i] - c) * h.amber)
      // El cuadrado mide lo que mide su onda: con una red llena, no se pagan los que ya se apagaron.
      const reach = h.age < 2.6 ? Math.min(0.62, h.age * 0.22 + 0.1) : 0
      spots.push(h.x, h.z, Math.max(0.2, reach), ...tint, h.up, h.age)
      const k = (0.30 + 0.9 * h.lit + 0.5 * h.hot) * h.up
      beams.push(h.x, h.z, h.top, 0.034, ...tint, k * 0.55, h.x, h.z, h.top, 0.006, ...tint, k * 1.6)
      for (let i = 0; i < h.ports; i++) {
        const warn = Math.min(1, Math.max(0, h.warns - i))
        const base = h.self ? LUZ : SIG
        const spin = drift * (0.5 + (i % 4) * 0.2) * (i % 2 ? 1 : -1)
        stacks.push(h.x, h.z, (0.05 + i * h.step) * lift * h.up, spin, ...base.map((c, j) => c + (AMB[j] - c) * warn),
          h.up * Math.min(1, h.ports - i) * (0.55 + h.lit))
      }
    }
    this.#use(this.spot, this.spotM, all)
    this.#instances(this.spotM, spots, gl.TRIANGLE_STRIP)
    if (power > 0.003) {
      this.#use(this.veil, this.veilM, all)
      gl.drawArrays(gl.TRIANGLES, 0, this.veilM.n)
    }
    this.#use(this.beam, this.beamM, all)
    this.#instances(this.beamM, beams, gl.TRIANGLES)
    this.#use(this.dome, this.domeM, all)
    gl.drawArrays(gl.POINTS, 0, this.domeM.n)
    this.#use(this.ring, this.ringM, all)
    this.#instances(this.ringM, stacks, gl.POINTS)
    this.#use(this.dust, this.dustM, all)
    gl.drawArrays(gl.POINTS, 0, this.dustM.n)

    // El glow: cada desenfoque parte del anterior.
    gl.disable(gl.BLEND)
    gl.useProgram(this.blur.p)
    gl.activeTexture(gl.TEXTURE0)
    gl.uniform1i(this.blur.u.t, 0)
    let src = this.view
    for (const [a, b] of this.blooms) {
      for (const [from, to, dx, dy] of [[src, a, 1, 0], [a, b, 0, 1]]) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, to.fb)
        gl.viewport(0, 0, to.w, to.h)
        gl.bindTexture(gl.TEXTURE_2D, from.tex)
        gl.uniform2f(this.blur.u.d, dx / to.w, dy / to.h)
        gl.drawArrays(gl.TRIANGLES, 0, 3)
      }
      src = b
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, this.w, this.h)
    gl.useProgram(this.end.p)
    ;[['t', this.view], ...this.blooms.map((b, i) => [`b${i + 1}`, b[1]])].forEach(([name, target], i) => {
      gl.activeTexture(gl.TEXTURE0 + i)
      gl.bindTexture(gl.TEXTURE_2D, target.tex)
      gl.uniform1i(this.end.u[name], i)
    })
    gl.uniform1f(this.end.u.glow, glow)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }
}
