// delta-gerber-gl.js — WebGL2 renderer for delta-gerber scenes (see WebGLSceneExporter.java).
//
// Pipeline, per frame:
//   A. Each layer is rasterised into its own single-channel mask texture through a 4x MSAA
//      framebuffer, run by run (a run = consecutive objects of one polarity; dark writes 1, clear 0):
//        - capsules: instanced quads; MSAA on the straight sides, exact signed-distance round
//          ends with alpha-to-coverage AA
//        - fans: stencil-then-cover, non-zero winding (INCR on front faces, DECR on back faces)
//      Masks are cached and only redrawn when the view or canvas size changes.
//   B. Masks are composited to the screen: tinted and stacked ("layers" mode), or combined by
//      one shader into a realistic board ("top" / "bottom").
//
// No dependencies. Requires WebGL2.

const MAGIC = 0x534c4744; // "DGLS" little-endian

/** Parse a scene produced by WebGLSceneExporter. */
export function parseScene(buffer) {
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== MAGIC) throw new Error('Not a delta-gerber WebGL scene');
  const version = view.getUint32(4, true);
  if (version !== 1) throw new Error('Unsupported scene version ' + version);
  const jsonLen = view.getUint32(8, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 12, jsonLen)));
  const dataStart = 12 + jsonLen;
  const layers = header.layers.map((meta) => {
    let p = dataStart + meta.offset;
    const runCount = view.getUint32(p, true); p += 4;
    const runs = [];
    let capStart = 0, fanStart = 0;
    for (let i = 0; i < runCount; i++) {
      const clear = (view.getUint32(p, true) & 1) === 1;
      const caps = view.getUint32(p + 4, true);
      const fans = view.getUint32(p + 8, true);
      p += 12;
      runs.push({ clear, capStart, capCount: caps, fanStart, fanCount: fans });
      capStart += caps; fanStart += fans;
    }
    const capsules = new Float32Array(buffer, p, capStart * 5); p += capStart * 20;
    const fan = new Float32Array(buffer, p, fanStart * 2);
    return { ...meta, runs, capsules, fan };
  });
  return { origin: header.origin, bounds: header.bounds, layers };
}

/** Fetch a scene from a URL (GET) or POST a body to it. */
export async function loadScene(url, init) {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`Scene request failed: ${res.status}`);
  return parseScene(await res.arrayBuffer());
}

// ---------------------------------------------------------------------------------------------
// Shaders
// ---------------------------------------------------------------------------------------------

// view: clip = pos * u_view.xy + u_view.zw
const CAPSULE_VS = `#version 300 es
layout(location=0) in vec2 a_corner;   // per vertex, in [-1,1]^2
layout(location=1) in vec4 a_seg;      // per instance: x1 y1 x2 y2
layout(location=2) in float a_r;       // per instance: radius
uniform vec4 u_view;
uniform float u_pxPerMm;
out vec2 v_pos;
flat out vec4 v_seg;
flat out float v_r;
void main() {
  vec2 p1 = a_seg.xy, p2 = a_seg.zw;
  vec2 d = p2 - p1;
  float len = length(d);
  vec2 u = len > 1e-7 ? d / len : vec2(1.0, 0.0);
  vec2 v = vec2(-u.y, u.x);
  // The round ends are cut by the fragment shader and get room for their soft edge. The straight
  // sides are the quad's own edges, so MSAA samples them by position: strokes painted side by
  // side (EAGLE fills copper with a 0.1 mm brush) then add up to solid copper. Alpha-to-coverage
  // only knows how much of a pixel is covered, not where, and would leave such fills patchy.
  float pad = a_r + 1.5 / u_pxPerMm;
  float side = len > 1e-7 ? a_r : pad;
  vec2 pos = (p1 + p2) * 0.5 + u * a_corner.x * (len * 0.5 + pad) + v * a_corner.y * side;
  v_pos = pos; v_seg = a_seg; v_r = a_r;
  gl_Position = vec4(pos * u_view.xy + u_view.zw, 0.0, 1.0);
}`;

const CAPSULE_FS = `#version 300 es
precision highp float;
in vec2 v_pos;
flat in vec4 v_seg;
flat in float v_r;
uniform float u_pxPerMm;
uniform float u_value;
out vec4 o;
void main() {
  vec2 pa = v_pos - v_seg.xy, ba = v_seg.zw - v_seg.xy;
  float len2 = dot(ba, ba);
  float t = len2 > 1e-14 ? dot(pa, ba) / len2 : -1.0;
  float cov = 1.0;                                       // between the ends the quad is the shape
  if (t < 0.0 || t > 1.0) {
    float dist = length(pa - ba * clamp(t, 0.0, 1.0)) - v_r;   // signed distance, mm
    cov = clamp(0.5 - dist * u_pxPerMm, 0.0, 1.0);             // pixel coverage
    if (len2 <= 1e-14) {
      float r = v_r * u_pxPerMm;
      cov = min(cov, 3.14159265 * r * r);                // a disc smaller than a pixel
    }
  }
  if (cov <= 0.0) discard;
  o = vec4(u_value, 0.0, 0.0, cov);                   // alpha drives MSAA coverage
}`;

const FAN_VS = `#version 300 es
layout(location=0) in vec2 a_pos;
uniform vec4 u_view;
void main() { gl_Position = vec4(a_pos * u_view.xy + u_view.zw, 0.0, 1.0); }`;

const FAN_FS = `#version 300 es
precision mediump float;
uniform float u_value;
out vec4 o;
void main() { o = vec4(u_value, 0.0, 0.0, 1.0); }`;

// Full-screen triangle; v_world is the mm position under the pixel.
const SCREEN_VS = `#version 300 es
uniform vec4 u_view;
out vec2 v_uv;
out vec2 v_world;
void main() {
  vec2 p = vec2((gl_VertexID & 1) * 4 - 1, (gl_VertexID >> 1) * 4 - 1);
  v_uv = p * 0.5 + 0.5;
  v_world = (p - u_view.zw) / u_view.xy;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const LAYER_FS = `#version 300 es
precision mediump float;
in vec2 v_uv;
uniform sampler2D u_mask;
uniform vec3 u_color;
uniform float u_opacity;
out vec4 o;
void main() {
  float a = texture(u_mask, v_uv).r * u_opacity;
  o = vec4(u_color * a, a);   // premultiplied
}`;

const REALISTIC_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
in vec2 v_world;
uniform sampler2D u_board, u_copper, u_mask, u_silk, u_paste, u_drill;
uniform bool u_hasMask;
uniform int u_pasteMode;               // 0 = none, 1 = paste, 2 = stencil foil
uniform vec3 u_fr4, u_copperCol, u_finishCol, u_maskCol, u_silkCol, u_pasteCol, u_foilCol;
uniform float u_maskOpacity, u_pasteOpacity;
uniform vec4 u_foil;                   // stencil sheet: minX minY maxX maxY
out vec4 o;
void main() {
  float board = texture(u_board, v_uv).r;
  float copper = texture(u_copper, v_uv).r;
  float opening = texture(u_mask, v_uv).r;   // soldermask artwork draws the openings

  // The legend is printed on the mask: without a mask there is neither finish nor legend.
  vec3 c = mix(u_fr4, u_hasMask ? mix(u_copperCol, u_finishCol, opening) : u_copperCol, copper);
  if (u_hasMask) {
    float cover = 1.0 - opening;
    c = mix(c, u_maskCol, cover * u_maskOpacity);
    c = mix(c, u_silkCol, cover * texture(u_silk, v_uv).r);
  }
  float a = board * (1.0 - texture(u_drill, v_uv).r);
  o = vec4(c * a, a);

  // Paste or stencil lies over the finished board, holes and surroundings included.
  if (u_pasteMode != 0) {
    float p = texture(u_paste, v_uv).r;
    if (u_pasteMode == 2) {
      bool foil = all(greaterThanEqual(v_world, u_foil.xy)) && all(lessThanEqual(v_world, u_foil.zw));
      p = foil ? 1.0 - p : 0.0;
    }
    p *= u_pasteOpacity;
    o = vec4(u_pasteMode == 2 ? u_foilCol : u_pasteCol, 1.0) * p + o * (1.0 - p);
  }
}`;

// Keeps the larger of what is there and one mask (used with blendEquation MAX).
const COPY_FS = `#version 300 es
precision mediump float;
in vec2 v_uv;
uniform sampler2D u_mask;
out vec4 o;
void main() { o = vec4(texture(u_mask, v_uv).r, 0.0, 0.0, 1.0); }`;

function compile(gl, vs, fs) {
  const prog = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
    gl.attachShader(prog, sh);
  }
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  const uniforms = {};
  const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const name = gl.getActiveUniform(prog, i).name;
    uniforms[name] = gl.getUniformLocation(prog, name);
  }
  return { prog, u: uniforms };
}

function hexToRgb(hex) {
  const h = (hex || '#ffffff').replace('#', '');
  const v = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
}

const SIDE_TYPES = {
  top: { copper: ['COPPER_TOP'], mask: ['SOLDERMASK_TOP'], silk: ['SILKSCREEN_TOP'], paste: ['PASTE_TOP'] },
  bottom: { copper: ['COPPER_BOTTOM'], mask: ['SOLDERMASK_BOTTOM'], silk: ['SILKSCREEN_BOTTOM'], paste: ['PASTE_BOTTOM'] },
};
/** The stencil sheet reaches this far past the board (MultiLayerSVGRenderer.STENCIL_MARGIN_MM). */
const STENCIL_MARGIN_MM = 300;
const DRILL_TYPES = ['DRILL', 'DRILL_PLATED', 'DRILL_NON_PLATED'];

// ---------------------------------------------------------------------------------------------
// Viewer
// ---------------------------------------------------------------------------------------------

export class GerberGLViewer {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} [options] background (css color or null), interactive (default true),
   *   maskColor, silkColor, maskOpacity, paste ('none' | 'paste' | 'stencil'), pasteOpacity.
   *   With interactive: false the host drives the view through setView().
   */
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.options = {
      background: '#1b1b1f', interactive: true,
      maskColor: '#004200', silkColor: '#ffffff', maskOpacity: 0.75,
      paste: 'none', pasteOpacity: 0.85, ...options,
    };
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: true, premultipliedAlpha: true,
      preserveDrawingBuffer: false });
    if (!gl) throw new Error('WebGL2 is not available');
    this.gl = gl;
    this._initGl();

    this.layers = [];
    this.mode = 'layers';
    // mirror: null follows the mode (bottom is seen from below); setView() can force it.
    this.view = { cx: 0, cy: 0, pxPerMm: 1, mirror: null };
    this.width = 0; this.height = 0;
    this._frame = 0;
    this._sceneVersion = 0;
    this.stats = { lastFrameMs: 0, drawCalls: 0 };

    // A GPU reset drops every buffer; the scene is still in memory, so upload it again.
    this._onLost = (e) => { e.preventDefault(); this._lost = true; };
    this._onRestored = () => {
      this._lost = false;
      const { layers, scene } = this;
      this._initGl();
      this.layers = [];
      if (!scene) return;
      this.setScene(scene, { fit: false });
      this.layers.forEach((l, i) => {
        ({ color: l.color, opacity: l.opacity, visible: l.visible } = layers[i]);
      });
    };
    canvas.addEventListener('webglcontextlost', this._onLost);
    canvas.addEventListener('webglcontextrestored', this._onRestored);

    this._resizeObserver = new ResizeObserver(() => this.requestRender());
    this._resizeObserver.observe(canvas);
    if (this.options.interactive) this._bindInteraction();
  }

  /** Programs and shared buffers; run again when a lost context comes back. */
  _initGl() {
    const gl = this.gl;
    this.samples = Math.min(4, gl.getParameter(gl.MAX_SAMPLES));
    this.capsuleProg = compile(gl, CAPSULE_VS, CAPSULE_FS);
    this.fanProg = compile(gl, FAN_VS, FAN_FS);
    this.layerProg = compile(gl, SCREEN_VS, LAYER_FS);
    this.realProg = compile(gl, SCREEN_VS, REALISTIC_FS);
    this.copyProg = compile(gl, SCREEN_VS, COPY_FS);
    this.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    this.emptyVao = gl.createVertexArray();
    this.blank = this._texture(1, 1);
    this.msaa = null;
    this._derived = new Map();   // merged role masks and the fallback board
  }

  /**
   * Replace the scene. Layers take their header colour/opacity; all start visible.
   * fit: false keeps the current view.
   */
  setScene(scene, { fit = true } = {}) {
    const gl = this.gl;
    for (const l of this.layers) this._freeLayer(l);
    this._freeDerived();
    this._sceneVersion++;
    this.scene = scene;
    this.layers = scene.layers.map((l) => {
      const layer = {
        meta: l, id: l.id, name: l.name, kind: l.kind, layerType: l.layerType, runs: l.runs,
        color: l.color, opacity: l.opacity, visible: true,
        tex: null, texVersion: null,
      };
      layer.vao = gl.createVertexArray();
      gl.bindVertexArray(layer.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      layer.capBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, layer.capBuf);
      gl.bufferData(gl.ARRAY_BUFFER, l.capsules.length ? l.capsules : new Float32Array(5), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 20, 0);
      gl.vertexAttribDivisor(1, 1);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 20, 16);
      gl.vertexAttribDivisor(2, 1);

      layer.fanVao = gl.createVertexArray();
      gl.bindVertexArray(layer.fanVao);
      layer.fanBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, layer.fanBuf);
      gl.bufferData(gl.ARRAY_BUFFER, l.fan.length ? l.fan : new Float32Array(2), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindVertexArray(null);
      return layer;
    });
    if (fit) this.fit(); else this.requestRender();
  }

  getLayers() { return this.layers; }

  setLayerVisible(id, visible) { this._layer(id).visible = visible; this.requestRender(); }
  setLayerStyle(id, { color, opacity } = {}) {
    const l = this._layer(id);
    if (color !== undefined) l.color = color;
    if (opacity !== undefined) l.opacity = opacity;
    this.requestRender();
  }
  /** 'layers' | 'top' | 'bottom' */
  setMode(mode) {
    this.mode = mode;
    this.requestRender();
  }
  /**
   * Set the view directly: scene mm at the canvas centre, CSS pixels per mm, and whether the board
   * is seen mirrored (null = only in 'bottom' mode).
   */
  setView({ cx, cy, pxPerMm, mirror = null }) {
    this.view = { cx, cy, pxPerMm, mirror };
    this.requestRender();
  }
  _mirror() { return (this.view.mirror ?? this.mode === 'bottom') ? -1 : 1; }

  setOptions(opts) { Object.assign(this.options, opts); this.requestRender(); }

  /** Fit the scene's bounds into the canvas with a margin. */
  fit(marginPx = 24) {
    if (!this.scene) return;
    const [x0, y0, x1, y1] = this.scene.bounds;
    const { w, h } = this._cssSize();
    const sx = (w - 2 * marginPx) / Math.max(x1 - x0, 1e-3);
    const sy = (h - 2 * marginPx) / Math.max(y1 - y0, 1e-3);
    this.view = { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, pxPerMm: Math.max(1e-3, Math.min(sx, sy)),
      mirror: this.view.mirror };
    this.requestRender();
  }

  /** Zoom by factor about a point given in CSS pixels relative to the canvas. */
  zoomAt(px, py, factor) {
    const before = this.screenToWorld(px, py);
    this.view.pxPerMm = Math.min(1e6, Math.max(1e-3, this.view.pxPerMm * factor));
    const after = this.screenToWorld(px, py);
    this.view.cx += before[0] - after[0];
    this.view.cy += before[1] - after[1];
    this.requestRender();
  }

  panBy(dxPx, dyPx) {
    const mirror = this._mirror();
    this.view.cx -= mirror * dxPx / this.view.pxPerMm;
    this.view.cy += dyPx / this.view.pxPerMm;
    this.requestRender();
  }

  /** CSS pixel → scene mm (relative to scene origin). Add scene.origin for file coordinates. */
  screenToWorld(px, py) {
    const { w, h } = this._cssSize();
    const mirror = this._mirror();
    return [this.view.cx + mirror * (px - w / 2) / this.view.pxPerMm,
            this.view.cy - (py - h / 2) / this.view.pxPerMm];
  }

  requestRender() {
    if (this._frame) return;
    this._frame = requestAnimationFrame(() => { this._frame = 0; this.render(); });
  }

  destroy() {
    cancelAnimationFrame(this._frame);
    this._resizeObserver.disconnect();
    this.canvas.removeEventListener('webglcontextlost', this._onLost);
    this.canvas.removeEventListener('webglcontextrestored', this._onRestored);
    this._unbind?.();
    for (const l of this.layers) this._freeLayer(l);
    this._freeDerived();
    this._freeMsaa();
  }

  // ----- rendering -----

  render() {
    const gl = this.gl;
    const t0 = performance.now();
    this.stats.drawCalls = 0;
    // Nothing to draw into while the canvas is hidden; the resize observer calls back when it shows.
    if (this._lost || !this.canvas.clientWidth || !this.canvas.clientHeight) return;
    this._resize();

    const mode = this.mode;
    // Pass A: every mask this frame needs, before any compositing state is set up.
    for (const l of this._neededLayers(mode)) this._rasterize(l);
    const realistic = !this.scene || mode === 'layers' ? null : this._realisticTextures(mode);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);
    const bg = this.options.background;
    if (bg) { const [r, g, b] = hexToRgb(bg); gl.clearColor(r, g, b, 1); } else gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (!this.scene) return;
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindVertexArray(this.emptyVao);
    gl.activeTexture(gl.TEXTURE0);

    if (mode === 'layers') {
      const p = this.layerProg;
      gl.useProgram(p.prog);
      gl.uniform4fv(p.u.u_view, this._viewUniform());
      gl.uniform1i(p.u.u_mask, 0);
      for (const l of this.layers) {
        if (!l.visible || l.kind === 'board') continue;
        gl.bindTexture(gl.TEXTURE_2D, l.tex);
        gl.uniform3fv(p.u.u_color, hexToRgb(l.color));
        gl.uniform1f(p.u.u_opacity, l.opacity);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        this.stats.drawCalls++;
      }
    } else {
      this._compositeRealistic(realistic);
    }
    gl.disable(gl.BLEND);
    this.stats.lastFrameMs = performance.now() - t0;
  }

  _neededLayers(mode) {
    if (!this.scene) return [];
    if (mode === 'layers') return this.layers.filter((l) => l.visible && l.kind !== 'board');
    const r = this._realisticRoles(mode);
    return [r.board, ...r.copper, ...r.mask, ...r.silk, ...r.paste, ...r.drill].filter(Boolean);
  }

  _realisticRoles(mode) {
    const types = SIDE_TYPES[mode];
    const pick = (list) => this.layers.filter((l) => list.includes(l.layerType) && l.visible);
    return {
      board: this.layers.find((l) => l.kind === 'board') || null,
      copper: pick(types.copper), mask: pick(types.mask), silk: pick(types.silk),
      paste: this.options.paste !== 'none' ? pick(types.paste) : [],
      drill: this.layers.filter((l) => DRILL_TYPES.includes(l.layerType) && l.visible),
    };
  }

  /** The six role masks of the realistic view; rasterises merged roles, so call before compositing. */
  _realisticTextures(mode) {
    const r = this._realisticRoles(mode);
    // Several files of one role (e.g. plated + non-plated drill) are merged into one mask.
    const role = (list) => (list.length ? this._merged(list) : this.blank);
    return {
      hasMask: r.mask.length > 0,
      pasteMode: !r.paste.length ? 0 : this.options.paste === 'stencil' ? 2 : 1,
      foil: this._foil(r.board),
      tex: [
        ['u_board', r.board ? r.board.tex : this._fullBoard()],
        ['u_copper', role(r.copper)], ['u_mask', role(r.mask)], ['u_silk', role(r.silk)],
        ['u_paste', role(r.paste)], ['u_drill', role(r.drill)],
      ],
    };
  }

  _compositeRealistic(r) {
    const gl = this.gl;
    const p = this.realProg;
    gl.useProgram(p.prog);
    gl.uniform4fv(p.u.u_view, this._viewUniform());
    r.tex.forEach(([name, t], i) => {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.uniform1i(p.u[name], i);
    });
    gl.uniform1i(p.u.u_hasMask, r.hasMask ? 1 : 0);
    gl.uniform1i(p.u.u_pasteMode, r.pasteMode);
    gl.uniform4fv(p.u.u_foil, r.foil);
    gl.uniform3fv(p.u.u_foilCol, hexToRgb('#b7bcc1'));
    gl.uniform3fv(p.u.u_fr4, hexToRgb('#666666'));
    gl.uniform3fv(p.u.u_copperCol, hexToRgb('#cccccc'));
    gl.uniform3fv(p.u.u_finishCol, hexToRgb('#cc9933'));
    gl.uniform3fv(p.u.u_maskCol, hexToRgb(this.options.maskColor));
    gl.uniform3fv(p.u.u_silkCol, hexToRgb(this.options.silkColor));
    gl.uniform3fv(p.u.u_pasteCol, hexToRgb('#8d9499'));
    gl.uniform1f(p.u.u_maskOpacity, this.options.maskOpacity);
    gl.uniform1f(p.u.u_pasteOpacity, this.options.pasteOpacity);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.stats.drawCalls++;
    gl.activeTexture(gl.TEXTURE0);
  }

  /** The square stencil sheet around the board, as minX minY maxX maxY. */
  _foil(board) {
    let [x0, y0, x1, y1] = this.scene.bounds;
    if (board) {
      if (!board.bounds) {
        const f = board.meta.fan, b = [Infinity, Infinity, -Infinity, -Infinity];
        for (let i = 0; i < f.length; i += 2) {
          b[0] = Math.min(b[0], f[i]); b[1] = Math.min(b[1], f[i + 1]);
          b[2] = Math.max(b[2], f[i]); b[3] = Math.max(b[3], f[i + 1]);
        }
        board.bounds = b;
      }
      [x0, y0, x1, y1] = board.bounds;
    }
    const half = Math.max(x1 - x0, y1 - y0) / 2 + STENCIL_MARGIN_MM;
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    return [cx - half, cy - half, cx + half, cy + half];
  }

  /** A mask computed from others, cached until the view changes. */
  _derivedMask(key, draw) {
    const version = this._rasterVersion();
    let entry = this._derived.get(key);
    if (!entry || entry.version !== version) {
      if (entry) this.gl.deleteTexture(entry.tex);
      entry = { tex: draw(), version };
      this._derived.set(key, entry);
    }
    return entry.tex;
  }

  _freeDerived() {
    for (const e of this._derived.values()) this.gl.deleteTexture(e.tex);
    this._derived.clear();
  }

  /**
   * One mask for the files of a role: their union. Taken from the finished masks rather than by
   * drawing the files into one buffer, where a clear object of one would erase another's image.
   */
  _merged(list) {
    if (list.length === 1) return list[0].tex;
    return this._derivedMask(list.map((l) => this.layers.indexOf(l)).join('|'), () => {
      const gl = this.gl;
      this._ensureMsaa();
      const tex = this._texture(this.width, this.height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.msaa.resolveFb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.viewport(0, 0, this.width, this.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendEquation(gl.MAX);
      gl.useProgram(this.copyProg.prog);
      gl.uniform4fv(this.copyProg.u.u_view, this._viewUniform());
      gl.uniform1i(this.copyProg.u.u_mask, 0);
      gl.bindVertexArray(this.emptyVao);
      gl.activeTexture(gl.TEXTURE0);
      for (const l of list) {
        gl.bindTexture(gl.TEXTURE_2D, l.tex);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        this.stats.drawCalls++;
      }
      gl.blendEquation(gl.FUNC_ADD);
      gl.disable(gl.BLEND);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return tex;
    });
  }

  /** Without a resolved outline the realistic view uses the scene's bounding box as the board. */
  _fullBoard() {
    return this._derivedMask('board', () => {
      const gl = this.gl;
      const [x0, y0, x1, y1] = this.scene.bounds;
      const vao = gl.createVertexArray(), buf = gl.createBuffer();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([x0, y0, x1, y0, x1, y1, x0, y0, x1, y1, x0, y1]),
        gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      const tex = this._rasterizeInto({ fanVao: vao,
        runs: [{ clear: false, capStart: 0, capCount: 0, fanStart: 0, fanCount: 6 }] });
      gl.deleteBuffer(buf);
      gl.deleteVertexArray(vao);
      return tex;
    });
  }

  /** Everything a cached mask depends on. */
  _rasterVersion() {
    const { w, h } = this._cssSize(), v = this.view;
    return [this._sceneVersion, v.cx, v.cy, v.pxPerMm, this._mirror(), w, h, this.width, this.height].join();
  }

  _rasterize(layer) {
    const v = this._rasterVersion();
    if (layer.tex && layer.texVersion === v) return;
    if (layer.tex) this.gl.deleteTexture(layer.tex);
    layer.tex = this._rasterizeInto(layer);
    layer.texVersion = v;
  }

  /** Draw a layer's runs, in order, into the MSAA buffer and resolve into a new R8 texture. */
  _rasterizeInto(layer) {
    const gl = this.gl;
    this._ensureMsaa();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.msaa.fb);
    gl.viewport(0, 0, this.width, this.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clearStencil(0);
    gl.stencilMask(0xff);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    const view = this._viewUniform();
    const pxPerMm = this.view.pxPerMm * (this.width / this._cssSize().w);

    for (const run of layer.runs) {
      const value = run.clear ? 0 : 1;
      if (run.fanCount > 0) {
        const p = this.fanProg;
        gl.useProgram(p.prog);
        gl.uniform4fv(p.u.u_view, view);
        gl.uniform1f(p.u.u_value, value);
        gl.bindVertexArray(layer.fanVao);
        // 1. winding number into the stencil
        gl.enable(gl.STENCIL_TEST);
        gl.colorMask(false, false, false, false);
        gl.stencilFunc(gl.ALWAYS, 0, 0xff);
        gl.stencilOpSeparate(gl.FRONT, gl.KEEP, gl.KEEP, gl.INCR_WRAP);
        gl.stencilOpSeparate(gl.BACK, gl.KEEP, gl.KEEP, gl.DECR_WRAP);
        gl.drawArrays(gl.TRIANGLES, run.fanStart, run.fanCount);
        // 2. cover where winding != 0, resetting the stencil as we go
        gl.colorMask(true, true, true, true);
        gl.stencilFunc(gl.NOTEQUAL, 0, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.ZERO);
        gl.drawArrays(gl.TRIANGLES, run.fanStart, run.fanCount);
        gl.disable(gl.STENCIL_TEST);
        this.stats.drawCalls += 2;
      }
      if (run.capCount > 0) {
        const p = this.capsuleProg;
        gl.useProgram(p.prog);
        gl.uniform4fv(p.u.u_view, view);
        gl.uniform1f(p.u.u_pxPerMm, pxPerMm);
        gl.uniform1f(p.u.u_value, value);
        gl.bindVertexArray(layer.vao);
        // Point the instance attributes at this run's slice of the buffer.
        gl.bindBuffer(gl.ARRAY_BUFFER, layer.capBuf);
        gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 20, run.capStart * 20);
        gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 20, run.capStart * 20 + 16);
        gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, run.capCount);
        gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
        this.stats.drawCalls++;
      }
    }
    gl.bindVertexArray(null);

    const tex = this._texture(this.width, this.height);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.msaa.fb);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.msaa.resolveFb);
    gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.blitFramebuffer(0, 0, this.width, this.height, 0, 0, this.width, this.height,
      gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return tex;
  }

  _texture(w, h) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  _ensureMsaa() {
    const gl = this.gl;
    if (this.msaa && this.msaa.w === this.width && this.msaa.h === this.height) return;
    this._freeMsaa();
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    const color = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, color);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, this.samples, gl.R8, this.width, this.height);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, color);
    const ds = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, ds);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, this.samples, gl.DEPTH24_STENCIL8, this.width, this.height);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, ds);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) throw new Error('MSAA framebuffer incomplete: ' + status);
    this.msaa = { fb, color, ds, resolveFb: gl.createFramebuffer(), w: this.width, h: this.height };
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  _freeMsaa() {
    if (!this.msaa) return;
    const gl = this.gl;
    gl.deleteFramebuffer(this.msaa.fb);
    gl.deleteFramebuffer(this.msaa.resolveFb);
    gl.deleteRenderbuffer(this.msaa.color);
    gl.deleteRenderbuffer(this.msaa.ds);
    this.msaa = null;
  }

  _freeLayer(l) {
    const gl = this.gl;
    for (const b of [l.capBuf, l.fanBuf]) if (b) gl.deleteBuffer(b);
    for (const v of [l.vao, l.fanVao]) if (v) gl.deleteVertexArray(v);
    if (l.tex) gl.deleteTexture(l.tex);
  }

  _layer(id) {
    // An index is unambiguous: two files of a set may share a name.
    const l = typeof id === 'number' ? this.layers[id] : this.layers.find((x) => x.id === id || x.name === id);
    if (!l) throw new Error('No layer ' + id);
    return l;
  }

  _cssSize() {
    const r = this.canvas.getBoundingClientRect();
    return { w: Math.max(1, r.width), h: Math.max(1, r.height) };
  }

  _resize() {
    const { w, h } = this._cssSize();
    const dpr = window.devicePixelRatio || 1;
    const max = this.gl.getParameter(this.gl.MAX_RENDERBUFFER_SIZE);
    const W = Math.min(max, Math.round(w * dpr)), H = Math.min(max, Math.round(h * dpr));
    if (W !== this.width || H !== this.height) {
      this.canvas.width = W; this.canvas.height = H;
      this.width = W; this.height = H;
    }
  }

  _viewUniform() {
    const { w, h } = this._cssSize();
    const mirror = this._mirror();
    const sx = mirror * 2 * this.view.pxPerMm / w;
    const sy = 2 * this.view.pxPerMm / h;
    return new Float32Array([sx, sy, -this.view.cx * sx, -this.view.cy * sy]);
  }

  // ----- interaction -----

  _bindInteraction() {
    const c = this.canvas;
    c.style.touchAction = 'none';
    const pointers = new Map();
    let pinch = null;
    const local = (e) => { const r = c.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    const onWheel = (e) => {
      e.preventDefault();
      const [x, y] = local(e);
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      this.zoomAt(x, y, Math.exp(-dy * 0.0015));
    };
    const onDown = (e) => { c.setPointerCapture(e.pointerId); pointers.set(e.pointerId, local(e)); pinch = null; };
    const onMove = (e) => {
      if (!pointers.has(e.pointerId)) return;
      const prev = pointers.get(e.pointerId);
      const cur = local(e);
      pointers.set(e.pointerId, cur);
      if (pointers.size === 1) {
        this.panBy(cur[0] - prev[0], cur[1] - prev[1]);
      } else if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        if (pinch) {
          this.panBy(mid[0] - pinch.mid[0], mid[1] - pinch.mid[1]);
          this.zoomAt(mid[0], mid[1], d / pinch.d);
        }
        pinch = { d, mid };
      }
    };
    const onUp = (e) => { pointers.delete(e.pointerId); pinch = null; };
    const onDbl = () => this.fit();
    c.addEventListener('wheel', onWheel, { passive: false });
    c.addEventListener('pointerdown', onDown);
    c.addEventListener('pointermove', onMove);
    c.addEventListener('pointerup', onUp);
    c.addEventListener('pointercancel', onUp);
    c.addEventListener('dblclick', onDbl);
    this._unbind = () => {
      c.removeEventListener('wheel', onWheel);
      c.removeEventListener('pointerdown', onDown);
      c.removeEventListener('pointermove', onMove);
      c.removeEventListener('pointerup', onUp);
      c.removeEventListener('pointercancel', onUp);
      c.removeEventListener('dblclick', onDbl);
    };
  }
}
