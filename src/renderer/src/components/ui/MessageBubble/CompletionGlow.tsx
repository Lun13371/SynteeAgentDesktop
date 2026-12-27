import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import type { Message } from '../../../../../shared/types'
import { playPendingEffect, type CompletionEffect } from '../../../store/completionEffect'
import './CompletionGlow.css'

const VERT_SRC = `#version 300 es
layout(location=0) in vec2 a_pos;
out vec2 v_uv;
void main(){
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`

// Общий код двух финальных шейдеров: мягкая волна-фронт + переливающаяся
// тонкоплёночная интерференция. Рисуем на низком разрешении (canvas растянут
// по сообщению) — это декоративное свечение, а не текст, поэтому 90k пикселей
// хватает с запасом и GPU не нагружается на длинных ответах.
const FRAG_COMMON = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform vec2  u_res;
uniform float u_time;
uniform float u_progress;
uniform float u_intensity;
uniform float u_burst;
uniform float u_ease;
uniform float u_direction;
uniform vec3  u_color;
uniform float u_seed;

float hash11(float p){ p = fract(p * 443.8975); p += dot(p, p + 19.19); return fract(p * 0.6019); }
float hash21(vec2 p){ return hash11(p.x + p.y * 127.1); }
float vnoise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
float fbm2(vec2 p){
  float v = 0.0, a = 0.5;
  for(int i = 0; i < 2; i++){ v += a * vnoise(p); p *= 2.03; a *= 0.5; }
  return v;
}
float fbm3(vec2 p){
  float v = 0.0, a = 0.5;
  for(int i = 0; i < 3; i++){ v += a * vnoise(p); p *= 2.03; a *= 0.5; }
  return v;
}

// s = 0 на стартовом краю сообщения, 1 на финальном.
// crest — яркий бегущий фронт, trail — затухающий шлейф позади него.
// burst — короткая вспышка на старте; eased — взрывной старт с плавным
// замедлением после середины (ease-out, а не равномерное скольжение).
float waveFront(){
  float progress = clamp(u_progress, 0.0, 1.0);
  float eased = 1.0 - pow(1.0 - progress, u_ease);
  return mix(-0.045, 1.07, eased);
}

float envelope(float s, out float crest, out float trail, out float burst){
  float progress = clamp(u_progress, 0.0, 1.0);
  float front = waveFront();
  float d = s - front;
  crest = exp(-d * d * 150.0);
  trail = exp(d * 4.8) * (1.0 - smoothstep(-0.035, 0.035, d));
  burst = u_burst;
  return 1.0 - smoothstep(0.90, 1.0, progress);
}

vec3 iridescence(float phase){
  return 0.5 + 0.5 * cos(6.28318 * (phase + vec3(0.0, 0.33, 0.67)));
}
`

// ── ПРИЛИВ: биолюминесцентная жидкость с радужной плёнкой, каустикой и
//    искрами на гребне. Течёт снизу вверх (или наоборот) по сообщению. ──
const TIDE_FRAG = FRAG_COMMON + `
void main(){
  vec2 uv = v_uv;
  float asp = u_res.x / max(u_res.y, 1.0);
  vec2 p = vec2(uv.x * asp, uv.y);
  float t = u_time * 0.55 + u_seed * 13.0;
  float s = u_direction > 0.0 ? uv.y : 1.0 - uv.y;

  float crest, trail, burst;
  float fade = envelope(s, crest, trail, burst);
  if(fade < 0.001){ fragColor = vec4(0.0); return; }

  // Двухслойный domain warp: жидкость закручивается и перетекает.
  vec2 q = vec2(
    fbm2(p * vec2(2.2, 1.7) + vec2(t * 0.35, -t * 0.50)),
    fbm2(p * vec2(2.2, 1.7) + vec2(4.7, 1.3) + vec2(-t * 0.25, t * 0.40))
  );
  vec2 r = vec2(
    fbm2(p * vec2(3.1, 2.4) + q * 2.4 + vec2(t * 0.60, t * 0.20)),
    fbm2(p * vec2(3.1, 2.4) + q * 2.4 + vec2(7.1, 5.3) - vec2(t * 0.50, t * 0.30))
  );
  float f = fbm3(p * vec2(2.8, 2.0) + r * 2.2 + vec2(0.0, t * 0.35));
  float fine = fbm2(p * vec2(7.0, 5.0) + r * 3.0 + vec2(t * 0.80, -t * 0.40));

  // Тонкие светящиеся каустики — как блики на воде.
  float ridge = pow(clamp(1.0 - abs(f * 2.0 - 1.0), 0.0, 1.0), 5.0);
  float caustic = pow(clamp(1.0 - abs(fine * 2.0 - 1.0), 0.0, 1.0), 9.0);

  // Радужная плёнка: толщина зависит от течения и шума.
  float thick = f * 2.6 + r.x * 1.8 + q.y * 1.2 + t * 0.08;
  vec3 iri = iridescence(thick);
  vec3 tint = mix(vec3(0.22, 0.95, 0.90), u_color, 0.55);
  vec3 col = mix(iri, tint, 0.28);
  col += iri * ridge * 0.85;
  col += vec3(0.78, 1.0, 1.0) * caustic * 0.60;

  // Взрывная вспышка на стартовом краю: резкий удар света, потом волна.
  float flash = burst * exp(-s * 8.0);
  col += iri * burst * 0.55 + vec3(1.0) * flash * 0.30;

  // Живые гребни волн, бегущие вместе с фронтом.
  float wave = sin((s * 11.0 + f * 4.5 + t * 2.4) * 3.14159);
  float waveLine = pow(clamp(0.5 + 0.5 * wave, 0.0, 1.0), 8.0);
  col += mix(iri, vec3(1.0), 0.35) * waveLine * 0.48;

  // Искры-пена на кромке фронта; на старте они разлетаются от края.
  vec2 cell = floor(vec2(uv.x * 90.0, s * 120.0));
  float spark = step(0.975 - burst * 0.035, hash21(cell + floor(t * 6.0))) * (0.4 + 0.6 * hash21(cell + 3.1));
  spark *= exp(-abs(s - waveFront()) * 18.0) + burst * exp(-s * 9.0);
  col += vec3(1.0, 0.98, 1.0) * spark * 1.5;

  float body = smoothstep(0.18, 0.85, f) * 0.55 + ridge * 0.35 + caustic * 0.35;
  float alpha = (crest * (0.38 + body * 0.62) + trail * body * 0.42
    + flash * (0.30 + body * 0.35) + burst * 0.10) * fade * u_intensity;
  alpha = clamp(alpha, 0.0, 0.96);
  fragColor = vec4(clamp(col, 0.0, 1.5) * alpha, alpha);
}`

// ── АВРОРА: шёлковые занавесы северного сияния с иридесцентными складками
//    и мерцающими звёздами. Второй характер: вертикальные ленты, а не волны. ──
const AURORA_FRAG = FRAG_COMMON + `
void main(){
  vec2 uv = v_uv;
  float asp = u_res.x / max(u_res.y, 1.0);
  vec2 p = vec2(uv.x * asp, uv.y);
  float t = u_time * 0.42 + u_seed * 11.0;
  float s = u_direction > 0.0 ? uv.y : 1.0 - uv.y;

  float crest, trail, burst;
  float fade = envelope(s, crest, trail, burst);
  if(fade < 0.001){ fragColor = vec4(0.0); return; }

  // Лёгкое дыхание полотна: два слоя шума искажают координаты.
  vec2 q = vec2(
    fbm2(p * vec2(1.8, 2.4) + vec2(t * 0.30, 0.0)),
    fbm2(p * vec2(1.8, 2.4) + vec2(5.2, 1.3) - vec2(0.0, t * 0.25))
  );
  vec2 r = vec2(
    fbm2(p * vec2(2.6, 3.0) + q * 2.8 + vec2(1.7, 9.2) + vec2(t * 0.45, t * 0.10)),
    fbm2(p * vec2(2.6, 3.0) + q * 2.8 + vec2(8.3, 2.8) - vec2(t * 0.35, t * 0.15))
  );
  float f = fbm3(p * vec2(2.4, 2.8) + r * 2.5 + vec2(0.0, t * 0.20));

  // Вертикальные занавесы, изгибающиеся от шума.
  float curtainX = p.x * 2.6 + q.x * 2.0 + r.y * 1.4 + sin(p.y * 3.0 + t * 1.2) * 0.35;
  float curtain = pow(clamp(0.5 + 0.5 * sin(curtainX * 3.2 + f * 3.0), 0.0, 1.0), 3.0);
  float curtain2 = pow(clamp(0.5 + 0.5 * sin(curtainX * 6.4 - f * 4.0 + t * 0.8), 0.0, 1.0), 5.0);

  // Иридесцентные складки шёлка.
  float fold = smoothstep(0.44, 0.50, f) - smoothstep(0.50, 0.56, f);
  float thick = f * 3.2 + r.x * 2.2 + curtain * 0.9 + t * 0.12;
  vec3 iri = iridescence(thick);
  vec3 cool = vec3(0.24, 0.95, 0.76);
  vec3 col = mix(iri, mix(cool, u_color, smoothstep(0.2, 0.8, f)), 0.38);
  col += vec3(0.9, 1.0, 1.0) * fold * 0.72;
  col += iri * curtain2 * 0.58;

  // Взрывной старт: занавес вспыхивает от стартового края и летит вперёд.
  float flash = burst * exp(-s * 8.0);
  col += iri * burst * 0.50 + vec3(1.0) * flash * 0.25;

  // Звёздная пыль в потоке.
  vec2 cell = floor(vec2(uv.x * 110.0, s * 150.0));
  float star = step(0.982 - burst * 0.030, hash21(cell + floor(t * 4.0))) * (0.35 + 0.65 * hash21(cell + 7.3));
  star *= exp(-abs(s - waveFront()) * 20.0) + burst * exp(-s * 9.0);
  col += vec3(0.9, 1.0, 1.0) * star * 1.25;

  float body = curtain * 0.55 + curtain2 * 0.35 + smoothstep(0.3, 0.8, f) * 0.35;
  float alpha = (crest * (0.32 + body * 0.60) + trail * body * 0.45
    + flash * (0.28 + body * 0.35) + burst * 0.08) * fade * u_intensity;
  alpha = clamp(alpha, 0.0, 0.94);
  fragColor = vec4(clamp(col, 0.0, 1.5) * alpha, alpha);
}`

const SHADERS: Record<CompletionEffect['style'], string> = {
  tide: TIDE_FRAG,
  aurora: AURORA_FRAG,
}

const activeContexts = new Set<WebGL2RenderingContext>()
const MAX_ACTIVE_CONTEXTS = 6

function parseCssColor(value: string): [number, number, number] | null {
  const v = value.trim()
  const hex = v.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].split('').map(c => c + c).join('') : hex[1]
    return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255]
  }
  const rgb = v.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i)
  if (rgb) return [Number(rgb[1]) / 255, Number(rgb[2]) / 255, Number(rgb[3]) / 255]
  return null
}

function resolveColor(color: string, host: HTMLElement): [number, number, number] {
  if (color !== 'accent') return parseCssColor(color) ?? [0.55, 0.53, 1.0]
  const raw = getComputedStyle(host).getPropertyValue('--accent').trim()
  const direct = parseCssColor(raw)
  if (direct) return direct
  // --accent может быть color-mix()/переменной — даём браузеру вычислить цвет.
  const probe = document.createElement('span')
  probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;color:var(--accent)'
  host.appendChild(probe)
  const resolved = parseCssColor(getComputedStyle(probe).color)
  probe.remove()
  return resolved ?? [0.55, 0.53, 1.0]
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const shader = gl.createShader(type)
  if (!shader) return null
  gl.shaderSource(shader, src)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    console.error('[completion-glow] shader compile:', gl.getShaderInfoLog(shader))
    gl.deleteShader(shader)
    return null
  }
  return shader
}

function createProgram(gl: WebGL2RenderingContext, fsSrc: string): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc)
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs)
    if (fs) gl.deleteShader(fs)
    return null
  }
  const program = gl.createProgram()
  if (!program) {
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    return null
  }
  gl.attachShader(program, vs)
  gl.attachShader(program, fs)
  gl.linkProgram(program)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.error('[completion-glow] program link:', gl.getProgramInfoLog(program))
    gl.deleteProgram(program)
    return null
  }
  return program
}

export function MessageCompletionGlow({ message }: { message: Message }) {
  const [effect, setEffect] = useState<CompletionEffect>()
  useLayoutEffect(() => playPendingEffect(message, setEffect), [message])
  return effect ? <CompletionGlow effect={effect} onEnd={() => setEffect(undefined)} /> : null
}

export function CompletionGlow({ effect, onEnd }: { effect: CompletionEffect; onEnd: () => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const onEndRef = useRef(onEnd)

  useEffect(() => {
    onEndRef.current = onEnd
  }, [onEnd])

  useEffect(() => {
    const canvas = canvasRef.current
    const host = canvas?.parentElement
    if (!canvas || !host) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      onEndRef.current()
      return
    }
    if (activeContexts.size >= MAX_ACTIVE_CONTEXTS) {
      onEndRef.current()
      return
    }

    const gl = canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'low-power',
    })
    if (!gl) {
      onEndRef.current()
      return
    }
    activeContexts.add(gl)

    const program = createProgram(gl, SHADERS[effect.style] ?? TIDE_FRAG)
    if (!program) {
      activeContexts.delete(gl)
      onEndRef.current()
      return
    }

    const uni = {
      res: gl.getUniformLocation(program, 'u_res'),
      time: gl.getUniformLocation(program, 'u_time'),
      progress: gl.getUniformLocation(program, 'u_progress'),
      intensity: gl.getUniformLocation(program, 'u_intensity'),
      burst: gl.getUniformLocation(program, 'u_burst'),
      ease: gl.getUniformLocation(program, 'u_ease'),
      direction: gl.getUniformLocation(program, 'u_direction'),
      color: gl.getUniformLocation(program, 'u_color'),
      seed: gl.getUniformLocation(program, 'u_seed'),
    }
    const buffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.useProgram(program)

    const [r, g, b] = resolveColor(effect.color, host)
    const seed = Math.random()
    gl.uniform3f(uni.color, r, g, b)
    gl.uniform1f(uni.intensity, Math.min(1, Math.max(0.1, effect.intensity / 100)))
    gl.uniform1f(uni.direction, effect.direction === 'down' ? -1 : 1)
    gl.uniform1f(uni.seed, seed)

    let raf = 0
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      cancelAnimationFrame(raf)
      activeContexts.delete(gl)
      gl.deleteBuffer(buffer)
      gl.deleteProgram(program)
      // В StrictMode эффект монтируется повторно на том же canvas — терять
      // контекст сразу нельзя. Освобождаем его, только если canvas уже ушёл из DOM.
      const lose = gl.getExtension('WEBGL_lose_context')
      if (lose) window.setTimeout(() => { if (!canvas.isConnected) lose.loseContext() }, 0)
    }

    let cssHeight = 1
    const resize = () => {
      const rect = canvas.getBoundingClientRect()
      const w = Math.max(1, rect.width)
      const h = Math.max(1, rect.height)
      cssHeight = h
      // Низкое разрешение — эффект мягкий; кап по площади бережёт GPU на длинных ответах.
      const scale = Math.min(1, 360 / w, 540 / h, Math.sqrt(90000 / (w * h)))
      const rw = Math.max(1, Math.round(w * scale))
      const rh = Math.max(1, Math.round(h * scale))
      if (canvas.width !== rw || canvas.height !== rh) {
        canvas.width = rw
        canvas.height = rh
      }
      gl.viewport(0, 0, rw, rh)
      gl.uniform2f(uni.res, rw, rh)
    }
    resize()
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null
    ro?.observe(canvas)

    const start = performance.now()
    const baseDuration = Math.max(600, effect.duration)
    // Очень длинное сообщение — большая физическая дистанция. На коротких
    // ответах оставляем взрывной характер, а для высоких рядов растягиваем
    // проход и смягчаем ease-out, чтобы волна не проскакивала тысячи px
    // за первые кадры.
    const heightFactor = Math.min(4, Math.max(1, Math.sqrt(cssHeight / 480)))
    const duration = baseDuration * heightFactor
    const easePower = Math.min(2.7, Math.max(1.45, 2.7 * Math.sqrt(480 / cssHeight)))
    gl.uniform1f(uni.ease, easePower)
    const draw = (now: number) => {
      if (cleaned) return
      const elapsed = now - start
      const progress = Math.min(1, elapsed / duration)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.useProgram(program)
      gl.uniform1f(uni.time, elapsed / 1000)
      gl.uniform1f(uni.progress, progress)
      gl.uniform1f(uni.burst, Math.exp(-elapsed / 240))
      gl.drawArrays(gl.TRIANGLES, 0, 6)
      if (progress >= 1) {
        ro?.disconnect()
        cleanup()
        onEndRef.current()
        return
      }
      raf = requestAnimationFrame(draw)
    }
    raf = requestAnimationFrame(draw)

    return () => {
      ro?.disconnect()
      cleanup()
    }
  }, [effect])

  const style = {
    '--glow-color': effect.color === 'accent' ? 'var(--accent)' : effect.color,
  } as CSSProperties

  return (
    <div aria-hidden="true" style={style} className={`completion-glow completion-glow--${effect.style}`}>
      <canvas ref={canvasRef} className="completion-glow__canvas" />
    </div>
  )
}
