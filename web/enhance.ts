// SPDX-License-Identifier: AGPL-3.0-only AND MIT
//
// Picture enhancement, a test switch: the console's picture can be scaled up to the screen by the graphics card in a
// few different ways, to see (and feel) what each one gives. None of it is DLSS: NVIDIA's DLSS needs the game's own
// depth and motion vectors and runs inside the game, so a page that only has the finished picture cannot call it
// (docs/stream-research.md, "Upscaling the picture"). What a page can do:
//
// - 'bilinear': the graphics card's plain scaling, drawn with WebGL. The yardstick for the others.
// - 'sharpen':  plain scaling, then AMD's contrast-adaptive sharpening (RCAS, from FidelityFX Super Resolution 1).
// - 'fsr':      FidelityFX Super Resolution 1: edge-adaptive upscaling (EASU) to the screen's pixels, then RCAS.
// - 'video':    the frames go to a <video> element instead of a canvas. Chrome and Edge on Windows run their own video
//               upscaler on a <video> and not on a canvas: NVIDIA's RTX Video Super Resolution (an AI upscaler from the
//               DLSS family; NVIDIA Control Panel / NVIDIA App, "RTX Video Enhancement") or Edge's own. Whether they
//               take a picture made in the page (a MediaStream) is what this is for finding out.
//
// The EASU and RCAS shaders below are a port of AMD FidelityFX Super Resolution 1.0 (ffx_fsr1.h), which carries this
// notice:
//   Copyright (c) 2021 Advanced Micro Devices, Inc. All rights reserved.
//   Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
//   documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
//   rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
//   permit persons to whom the Software is furnished to do so, subject to the following conditions:
//   The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
//   Software.
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
//   WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
//   COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
//   OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

import { N_ } from '../src/i18n/index.ts';

export const ENHANCE_MODES = ['off', 'bilinear', 'sharpen', 'fsr', 'video', 'dlss5'] as const;
export type EnhanceMode = (typeof ENHANCE_MODES)[number];

/** What the switch says for each mode (translated where it is shown). */
export const ENHANCE_NAMES: Record<EnhanceMode, string> = {
  off: N_('Off (the browser scales)'),
  bilinear: N_('GPU scaling (to compare)'),
  sharpen: N_('Sharpen (AMD CAS)'),
  fsr: N_('FSR 1 upscale (AMD)'),
  video: N_('Video element (RTX Video / Edge upscaling)'),
  dlss5: N_('DLSS 5 (Windows, RTX 40/50)'), // the page draws plainly and starts a program beside it: dlss5.ts
};

export function parseEnhance(value: string | null | undefined): EnhanceMode {
  return (ENHANCE_MODES as readonly string[]).includes(value ?? '') ? (value as EnhanceMode) : 'off';
}

/** The largest picture the upscalers draw, in pixels: a 4K screen. Past it the cost grows for nothing anybody sees. */
export const MAX_OUT = { width: 3840, height: 2160 };

/**
 * The size, in the screen's own pixels, of a picture of srcW x srcH shown whole ("contain") in a box of boxW x boxH CSS
 * pixels. The upscalers draw at exactly this size, so the browser does not scale their work once more.
 */
export function outputSize(boxW: number, boxH: number, dpr: number, srcW: number, srcH: number, max = MAX_OUT): { width: number; height: number } {
  if (!(srcW > 0 && srcH > 0)) return { width: 0, height: 0 };
  let fit = Math.min(boxW / srcW, boxH / srcH) * (dpr > 0 ? dpr : 1);
  if (!(fit > 0)) fit = 1;
  fit = Math.min(fit, max.width / srcW, max.height / srcH);
  return { width: Math.max(1, Math.round(srcW * fit)), height: Math.max(1, Math.round(srcH * fit)) };
}

/**
 * RCAS's strength in stops: 0 is the most, every 1 halves it. AMD's own examples use 0.2; plain scaling gets more,
 * because it starts softer.
 */
export const SHARPNESS: Record<'sharpen' | 'fsr', number> = { sharpen: 0.1, fsr: 0.25 };

/** Where the player puts a frame instead of its own canvas. It owns the frame and closes it. */
export interface FrameOutput {
  readonly mode: EnhanceMode;
  /** The element that shows the picture. */
  readonly element: HTMLCanvasElement | HTMLVideoElement;
  draw(frame: VideoFrame | ImageBitmap): void;
  close(): void;
  /** What it did with the last frame, for the page: sizes and the time the drawing took on this thread. */
  readonly note: { inW: number; inH: number; outW: number; outH: number; ms: number } | null;
}

// ---------------------------------------------------------------- the WebGL upscalers

const VERT = `#version 300 es
in vec2 p;
void main() { gl_Position = vec4(p, 0.0, 1.0); }`;

/** Plain scaling: the texture is sampled with the card's own linear filter. */
const BILINEAR = `#version 300 es
precision highp float;
uniform sampler2D src;
uniform vec2 outSize;
out vec4 o;
void main() {
  vec2 uv = gl_FragCoord.xy / outSize;
  o = vec4(texture(src, vec2(uv.x, 1.0 - uv.y)).rgb, 1.0);
}`;

/** EASU: twelve texels around each output pixel, weighted along the edge they lie on (ffx_fsr1.h, FsrEasuF). */
const EASU = `#version 300 es
precision highp float;
uniform sampler2D src;
uniform vec2 inSize;
uniform vec2 outSize;
out vec4 o;

ivec2 lim;
vec3 at(ivec2 base, int x, int y) { return texelFetch(src, clamp(base + ivec2(x, y), ivec2(0), lim), 0).rgb; }
float luma(vec3 c) { return c.b * 0.5 + (c.r * 0.5 + c.g); }

void easuSet(inout vec2 dir, inout float len, float w, float lA, float lB, float lC, float lD, float lE) {
  float dc = lD - lC, cb = lC - lB;
  float lenX = max(abs(dc), abs(cb));
  float dirX = lD - lB;
  dir.x += dirX * w;
  lenX = clamp(abs(dirX) / max(lenX, 1e-6), 0.0, 1.0);
  len += lenX * lenX * w;
  float ec = lE - lC, ca = lC - lA;
  float lenY = max(abs(ec), abs(ca));
  float dirY = lE - lA;
  dir.y += dirY * w;
  lenY = clamp(abs(dirY) / max(lenY, 1e-6), 0.0, 1.0);
  len += lenY * lenY * w;
}

void easuTap(inout vec3 aC, inout float aW, vec2 off, vec2 dir, vec2 len, float lob, float clp, vec3 c) {
  vec2 v = vec2(off.x * dir.x + off.y * dir.y, off.x * -dir.y + off.y * dir.x) * len;
  float d2 = min(v.x * v.x + v.y * v.y, clp);
  float wB = 2.0 / 5.0 * d2 - 1.0;
  float wA = lob * d2 - 1.0;
  wB *= wB;
  wA *= wA;
  wB = 25.0 / 16.0 * wB - (25.0 / 16.0 - 1.0);
  float w = wB * wA;
  aC += c * w;
  aW += w;
}

void main() {
  lim = ivec2(inSize) - 1;
  // Output pixels count from the top here, as the texture's rows do.
  vec2 op = vec2(gl_FragCoord.x, outSize.y - gl_FragCoord.y);
  vec2 pp = op * inSize / outSize - 0.5;
  vec2 fp = floor(pp);
  pp -= fp;
  ivec2 b0 = ivec2(fp);
  //    b c
  //  e f g h
  //  i j k l
  //    n o
  vec3 b = at(b0, 0, -1), c = at(b0, 1, -1);
  vec3 e = at(b0, -1, 0), f = at(b0, 0, 0), g = at(b0, 1, 0), h = at(b0, 2, 0);
  vec3 i = at(b0, -1, 1), j = at(b0, 0, 1), k = at(b0, 1, 1), l = at(b0, 2, 1);
  vec3 n = at(b0, 0, 2), oo = at(b0, 1, 2);
  float bL = luma(b), cL = luma(c), eL = luma(e), fL = luma(f), gL = luma(g), hL = luma(h);
  float iL = luma(i), jL = luma(j), kL = luma(k), lL = luma(l), nL = luma(n), oL = luma(oo);
  vec2 dir = vec2(0.0);
  float len = 0.0;
  easuSet(dir, len, (1.0 - pp.x) * (1.0 - pp.y), bL, eL, fL, gL, jL);
  easuSet(dir, len, pp.x * (1.0 - pp.y), cL, fL, gL, hL, kL);
  easuSet(dir, len, (1.0 - pp.x) * pp.y, fL, iL, jL, kL, nL);
  easuSet(dir, len, pp.x * pp.y, gL, jL, kL, lL, oL);
  vec2 dir2 = dir * dir;
  float dirR = dir2.x + dir2.y;
  bool zro = dirR < 1.0 / 32768.0;
  dirR = zro ? 1.0 : inversesqrt(dirR);
  dir.x = zro ? 1.0 : dir.x;
  dir *= dirR;
  len = len * 0.5;
  len *= len;
  float stretch = (dir.x * dir.x + dir.y * dir.y) / max(abs(dir.x), abs(dir.y));
  vec2 len2 = vec2(1.0 + (stretch - 1.0) * len, 1.0 - 0.5 * len);
  float lob = 0.5 + (1.0 / 4.0 - 0.04 - 0.5) * len;
  float clp = 1.0 / lob;
  vec3 mn = min(min(f, g), min(j, k));
  vec3 mx = max(max(f, g), max(j, k));
  vec3 aC = vec3(0.0);
  float aW = 0.0;
  easuTap(aC, aW, vec2(0.0, -1.0) - pp, dir, len2, lob, clp, b);
  easuTap(aC, aW, vec2(1.0, -1.0) - pp, dir, len2, lob, clp, c);
  easuTap(aC, aW, vec2(-1.0, 1.0) - pp, dir, len2, lob, clp, i);
  easuTap(aC, aW, vec2(0.0, 1.0) - pp, dir, len2, lob, clp, j);
  easuTap(aC, aW, vec2(0.0, 0.0) - pp, dir, len2, lob, clp, f);
  easuTap(aC, aW, vec2(-1.0, 0.0) - pp, dir, len2, lob, clp, e);
  easuTap(aC, aW, vec2(1.0, 1.0) - pp, dir, len2, lob, clp, k);
  easuTap(aC, aW, vec2(2.0, 1.0) - pp, dir, len2, lob, clp, l);
  easuTap(aC, aW, vec2(2.0, 0.0) - pp, dir, len2, lob, clp, h);
  easuTap(aC, aW, vec2(1.0, 0.0) - pp, dir, len2, lob, clp, g);
  easuTap(aC, aW, vec2(1.0, 2.0) - pp, dir, len2, lob, clp, oo);
  easuTap(aC, aW, vec2(0.0, 2.0) - pp, dir, len2, lob, clp, n);
  o = vec4(min(mx, max(mn, aC / aW)), 1.0);
}`;

/** RCAS: sharpening by as much as the neighbours allow without clipping (ffx_fsr1.h, FsrRcasF), with its noise damping. */
const RCAS = `#version 300 es
precision highp float;
uniform sampler2D src;
uniform vec2 outSize;
uniform float sharp;
out vec4 o;
ivec2 lim;
vec3 at(ivec2 p) { return texelFetch(src, clamp(p, ivec2(0), lim), 0).rgb; }
void main() {
  lim = ivec2(outSize) - 1;
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec3 b = at(p + ivec2(0, 1)), d = at(p + ivec2(-1, 0)), e = at(p), f = at(p + ivec2(1, 0)), h = at(p + ivec2(0, -1));
  float bL = b.b * 0.5 + (b.r * 0.5 + b.g), dL = d.b * 0.5 + (d.r * 0.5 + d.g), eL = e.b * 0.5 + (e.r * 0.5 + e.g);
  float fL = f.b * 0.5 + (f.r * 0.5 + f.g), hL = h.b * 0.5 + (h.r * 0.5 + h.g);
  float nz = 0.25 * (bL + dL + fL + hL) - eL;
  float range = max(max(max(bL, dL), max(eL, fL)), hL) - min(min(min(bL, dL), min(eL, fL)), hL);
  nz = clamp(abs(nz) / max(range, 1e-6), 0.0, 1.0);
  nz = -0.5 * nz + 1.0;
  vec3 mn4 = min(min(b, d), min(f, h));
  vec3 mx4 = max(max(b, d), max(f, h));
  vec3 hitMin = min(mn4, e) / max(4.0 * mx4, 1e-5);
  vec3 hitMax = (1.0 - max(mx4, e)) / min(4.0 * min(mn4, e) - 4.0, -1e-5);
  vec3 lobeRGB = max(-hitMin, hitMax);
  float lobe = max(-(0.25 - 1.0 / 16.0), min(max(max(lobeRGB.r, lobeRGB.g), lobeRGB.b), 0.0)) * exp2(-sharp);
  lobe *= nz;
  vec3 c = (lobe * (b + d + f + h) + e) / (4.0 * lobe + 1.0);
  o = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

function compile(gl: WebGL2RenderingContext, frag: string): WebGLProgram {
  const make = (type: number, src: string): WebGLShader => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`shader: ${gl.getShaderInfoLog(s) ?? 'did not compile'}`);
    return s;
  };
  const p = gl.createProgram()!;
  gl.attachShader(p, make(gl.VERTEX_SHADER, VERT));
  gl.attachShader(p, make(gl.FRAGMENT_SHADER, frag));
  gl.bindAttribLocation(p, 0, 'p');
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`program: ${gl.getProgramInfoLog(p) ?? 'did not link'}`);
  return p;
}

/**
 * Draws each frame scaled up with WebGL 2 onto a canvas of its own. The canvas gets the size `target` says (the
 * screen's pixels; outputSize), so what is drawn is what the screen shows, pixel for pixel.
 */
export class GlUpscaler implements FrameOutput {
  readonly element: HTMLCanvasElement;
  readonly mode: 'bilinear' | 'sharpen' | 'fsr';
  note: FrameOutput['note'] = null;
  #gl: WebGL2RenderingContext;
  #first: WebGLProgram;
  #rcas: WebGLProgram | null;
  #src: WebGLTexture;
  #mid: { tex: WebGLTexture; fb: WebGLFramebuffer; w: number; h: number } | null = null;
  #target: (srcW: number, srcH: number) => { width: number; height: number };

  constructor(
    canvas: HTMLCanvasElement,
    mode: 'bilinear' | 'sharpen' | 'fsr',
    target: (srcW: number, srcH: number) => { width: number; height: number },
  ) {
    this.element = canvas;
    this.mode = mode;
    this.#target = target;
    // As the page's own canvas: nothing shows through, and the low-latency path where the system has it.
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, desynchronized: true, preserveDrawingBuffer: false, powerPreference: 'high-performance' });
    if (!gl) throw new Error('WebGL 2 is not available');
    this.#gl = gl;
    this.#first = compile(gl, mode === 'fsr' ? EASU : BILINEAR);
    this.#rcas = mode === 'bilinear' ? null : compile(gl, RCAS);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW); // one triangle over the whole view
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.#src = this.#texture(mode === 'fsr' ? gl.NEAREST : gl.LINEAR);
  }

  #texture(filter: number): WebGLTexture {
    const gl = this.#gl;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  draw(frame: VideoFrame | ImageBitmap): void {
    const t0 = performance.now();
    const gl = this.#gl;
    const inW = 'displayWidth' in frame ? frame.displayWidth : frame.width;
    const inH = 'displayHeight' in frame ? frame.displayHeight : frame.height;
    const out = this.#target(inW, inH);
    if (out.width < 1 || out.height < 1) return frame.close();
    if (this.element.width !== out.width || this.element.height !== out.height) {
      this.element.width = out.width;
      this.element.height = out.height;
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.#src);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
    frame.close();
    if (this.#rcas) {
      const mid = this.#midTarget(out.width, out.height);
      gl.bindTexture(gl.TEXTURE_2D, this.#src); // making the middle picture bound its own texture: read the frame, not it
      gl.bindFramebuffer(gl.FRAMEBUFFER, mid.fb);
      this.#pass(this.#first, out.width, out.height, inW, inH);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, mid.tex);
      this.#pass(this.#rcas, out.width, out.height, inW, inH);
    } else this.#pass(this.#first, out.width, out.height, inW, inH);
    this.note = { inW, inH, outW: out.width, outH: out.height, ms: performance.now() - t0 };
  }

  #pass(prog: WebGLProgram, w: number, h: number, inW: number, inH: number): void {
    const gl = this.#gl;
    gl.useProgram(prog);
    gl.viewport(0, 0, w, h);
    gl.uniform1i(gl.getUniformLocation(prog, 'src'), 0);
    gl.uniform2f(gl.getUniformLocation(prog, 'outSize'), w, h);
    const inLoc = gl.getUniformLocation(prog, 'inSize');
    if (inLoc) gl.uniform2f(inLoc, inW, inH);
    const sharpLoc = gl.getUniformLocation(prog, 'sharp');
    if (sharpLoc) gl.uniform1f(sharpLoc, SHARPNESS[this.mode === 'fsr' ? 'fsr' : 'sharpen']);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** The picture between the two passes, at the output size. Its rows run bottom up, as the canvas's do: RCAS reads it as is. */
  #midTarget(w: number, h: number): { tex: WebGLTexture; fb: WebGLFramebuffer } {
    const gl = this.#gl;
    if (this.#mid && this.#mid.w === w && this.#mid.h === h) return this.#mid;
    if (this.#mid) {
      gl.deleteTexture(this.#mid.tex);
      gl.deleteFramebuffer(this.#mid.fb);
    }
    const tex = this.#texture(gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.#mid = { tex, fb, w, h };
    return this.#mid;
  }

  close(): void {
    this.#gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

// ---------------------------------------------------------------- the <video> element

interface TrackGenerator extends MediaStreamTrack {
  writable: WritableStream<VideoFrame>;
}
type TrackGeneratorClass = new (init: { kind: 'video' }) => TrackGenerator;

/** Whether this browser can put frames made in the page into a <video> (Chrome and Edge can). */
export function videoOutputSupported(): boolean {
  return typeof (globalThis as { MediaStreamTrackGenerator?: unknown }).MediaStreamTrackGenerator === 'function' && typeof VideoFrame === 'function';
}

/**
 * Each frame goes into a MediaStream track shown by a <video>, where the browser's own video upscaler can work on it.
 * A frame that finds the track still busy with the one before is dropped, not queued: a queue would be delay.
 */
export class VideoElementOutput implements FrameOutput {
  readonly mode = 'video' as const;
  readonly element: HTMLVideoElement;
  note: FrameOutput['note'] = null;
  #track: TrackGenerator;
  #writer: WritableStreamDefaultWriter<VideoFrame>;
  #busy = false;
  #stamp = 0;

  constructor(video: HTMLVideoElement) {
    const Gen = (globalThis as unknown as { MediaStreamTrackGenerator: TrackGeneratorClass }).MediaStreamTrackGenerator;
    this.#track = new Gen({ kind: 'video' });
    this.#writer = this.#track.writable.getWriter();
    this.element = video;
    video.muted = true; // the sound has its own way (audio-player.ts); a muted video may play without a tap
    video.playsInline = true;
    video.srcObject = new MediaStream([this.#track]);
    void video.play().catch(() => {});
  }

  draw(source: VideoFrame | ImageBitmap): void {
    const t0 = performance.now();
    if (this.#busy) return source.close();
    const frame = 'displayWidth' in source ? source : new VideoFrame(source, { timestamp: (this.#stamp += 16_667) });
    if (frame !== source) source.close();
    const inW = frame.displayWidth;
    const inH = frame.displayHeight;
    this.#busy = true;
    this.#writer.write(frame).then(
      () => (this.#busy = false),
      () => (this.#busy = false),
    );
    if (this.element.paused) void this.element.play().catch(() => {});
    this.note = { inW, inH, outW: this.element.videoWidth, outH: this.element.videoHeight, ms: performance.now() - t0 };
  }

  close(): void {
    void this.#writer.close().catch(() => {});
    this.#track.stop();
    this.element.srcObject = null;
  }
}
