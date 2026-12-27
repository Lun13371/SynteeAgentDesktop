#!/usr/bin/env python3
"""Procedural sound-effect synthesizer (numpy + stdlib wave).

Usage:
  python synth.py <preset> <out.wav> [--dur 0.6] [--pitch 1.0] [--seed 1]
Presets: click, impact, whoosh, laser, pickup, explosion, ui-hover, engine, bell
"""
import argparse, math, os, wave
import numpy as np

SR = 48000


def env_exp(n, decay=12.0):
    t = np.linspace(0.0, 1.0, n, endpoint=False)
    return np.exp(-t * decay)


def env_adsr(n, a=0.01, d=0.1, s=0.6, r=0.2):
    t = np.linspace(0.0, 1.0, n, endpoint=False)
    e = np.ones(n) * s
    e = np.where(t < a, t / max(a, 1e-6), e)
    e = np.where((t >= a) & (t < a + d), 1 - (1 - s) * ((t - a) / max(d, 1e-6)), e)
    e = np.where(t > 1 - r, s * (1 - t) / max(r, 1e-6), e)
    return np.clip(e, 0, 1)


def sine(freq, n, phase=0.0):
    t = np.arange(n) / SR
    return np.sin(2 * np.pi * freq * t + phase)


def sweep(f0, f1, n, exp=True):
    t = np.arange(n) / SR
    if exp:
        f = f0 * (f1 / f0) ** (t / max(t[-1], 1e-6))
    else:
        f = np.linspace(f0, f1, n)
    return np.sin(2 * np.pi * np.cumsum(f) / SR)


def noise(n, rng):
    return rng.uniform(-1, 1, n)


def lowpass(x, cutoff, slope=2):
    """One-pole lowpass repeated `slope` times."""
    y = x.copy()
    a = math.exp(-2 * math.pi * cutoff / SR)
    for _ in range(slope):
        out = np.empty_like(y)
        prev = 0.0
        for i in range(len(y)):
            prev = (1 - a) * y[i] + a * prev
            out[i] = prev
        y = out
    return y


def highpass(x, cutoff, slope=1):
    return x - lowpass(x, cutoff, slope)


def mix(*parts):
    n = max(len(p) for p in parts)
    out = np.zeros(n)
    for p in parts:
        out[:len(p)] += p
    return out


def place(parts):
    """parts: list of (start_seconds, array). Returns mixed buffer."""
    total = max(int(s * SR) + len(a) for s, a in parts)
    out = np.zeros(total)
    for s, a in parts:
        i = int(s * SR)
        out[i:i + len(a)] += a
    return out


def soft_clip(x, drive=1.0):
    return np.tanh(x * drive)


def normalize(x, peak=0.9):
    m = np.max(np.abs(x))
    return x * (peak / m) if m > 0 else x


def preset(name, dur, pitch, rng):
    n = max(64, int(SR * dur))

    if name == "click":
        x = sweep(1800 * pitch, 600 * pitch, n) * env_exp(n, 28)
        return x * 0.8
    if name == "ui-hover":
        x = sine(1200 * pitch, n) * env_exp(n, 30) * 0.5 + noise(n, rng) * env_exp(n, 60) * 0.15
        return x
    if name == "impact":
        body = sweep(160 * pitch, 45 * pitch, n) * env_exp(n, 10)
        click = noise(n, rng) * env_exp(n, 90) * 0.5
        return soft_clip(body * 0.9 + click, 1.4)
    if name == "explosion":
        rumble = lowpass(noise(n, rng), 180 * pitch, 2) * env_exp(n, 4.5) * 2.2
        crack = highpass(noise(n, rng), 1500, 1) * env_exp(n, 40) * 0.5
        sub = sine(55 * pitch, n) * env_exp(n, 6) * 0.7
        return soft_clip(mix(rumble, crack, sub), 1.8)
    if name == "whoosh":
        cut = np.linspace(300, 2500, n) * pitch
        src = noise(n, rng)
        # cheap time-varying filter: crossfade two lowpasses
        lo = lowpass(src, float(cut.min()), 2)
        hi = lowpass(src, float(cut.max()), 2)
        k = np.linspace(0, 1, n) ** 2
        x = lo * (1 - k) + hi * k
        x *= np.sin(np.pi * np.linspace(0, 1, n)) ** 1.5
        return x * 1.2
    if name == "laser":
        x = sweep(2600 * pitch, 180 * pitch, n, exp=True)
        x += 0.25 * sine(1300 * pitch, n) * np.exp(-np.linspace(0, 1, n) * 8)
        return soft_clip(x * env_adsr(n, 0.005, 0.15, 0.6, 0.25), 1.2)
    if name == "pickup":
        a = 0.35 * dur
        n1, n2 = int(SR * a), int(SR * (dur - a))
        p1 = sine(660 * pitch, n1) * env_exp(n1, 8)
        p2 = sine(990 * pitch, n2) * env_exp(n2, 8)
        return mix(p1, np.concatenate([np.zeros(n1), p2]))
    if name == "engine":
        t = np.arange(n) / SR
        f = (70 + 25 * np.sin(2 * np.pi * 3 * t)) * pitch
        x = np.zeros(n)
        for h, amp in ((1, 1.0), (2, 0.5), (3, 0.3), (4, 0.18), (6, 0.1)):
            x += amp * np.sin(2 * np.pi * np.cumsum(f * h) / SR)
        x *= 0.5 + 0.5 * np.sin(2 * np.pi * 6 * t)
        return soft_clip(x * 0.5, 1.3)
    if name == "bell":
        t = np.arange(n) / SR
        partials = ((1.0, 1.0, 3.0), (2.76, 0.5, 5.0), (5.4, 0.25, 8.0), (8.93, 0.12, 12.0))
        x = np.zeros(n)
        for ratio, amp, dec in partials:
            x += amp * np.sin(2 * np.pi * 440 * pitch * ratio * t) * np.exp(-t * dec)
        return x * 0.6
    raise SystemExit(f"unknown preset: {name}")


def main():
    global SR
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("preset")
    ap.add_argument("out")
    ap.add_argument("--dur", type=float, default=None)
    ap.add_argument("--pitch", type=float, default=1.0)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--rate", type=int, default=SR)
    a = ap.parse_args()

    defaults = {"click": 0.12, "ui-hover": 0.08, "impact": 0.6, "explosion": 1.5,
                "whoosh": 0.8, "laser": 0.35, "pickup": 0.3, "engine": 1.2, "bell": 1.5}
    dur = a.dur or defaults.get(a.preset, 0.6)
    rng = np.random.default_rng(a.seed)
    SR = a.rate
    x = preset(a.preset, dur, a.pitch, rng)
    x = normalize(x, 0.9)
    x = np.clip(x, -1, 1)
    # 1 ms fade in/out to avoid clicks without eating short transient peaks
    f = min(len(x) // 4, max(1, int(SR * 0.001)))
    if f > 1:
        x[:f] *= np.linspace(0, 1, f)
        x[-f:] *= np.linspace(1, 0, f)
    x = normalize(x, 0.9)

    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    pcm = (x * 32767).astype("<i2").tobytes()
    with wave.open(a.out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm)
    print(f"{a.out}: {len(x) / SR:.2f}s @ {SR} Hz, {len(pcm)} bytes")


if __name__ == "__main__":
    main()
