/* THE BAND, MIXED ON THE AUDIO THREAD (2026-12-13, his: "Sometimes the audio lags/stutters ... even when I'm standing still doing nothing
   the music sometimes stutters. I'd rather the audio be perfect and the visuals lag a little bit"). fieldBand.js used to make every stroke
   its own AudioBufferSourceNode and GainNode, eight seconds ahead: 200 to 260 of them waiting at once, every one visited by the audio thread
   every 2.7 ms render quantum before it had even started (measured: 500 waiting cost a tenth of a desktop core), so on a busy phone the
   audio thread ran out of time and the sound clicked or gapped. Here the strokes are only numbers in a list until their sample comes up:
   one node for the whole band, as many seconds ahead as fieldBand likes, and nothing the page's main thread does can make a note late.

   Each stroke is the same as the node it replaces (fieldBand.js strike): its recording at its rate (the band's takes are 22.05 kHz, read
   with linear interpolation), its level starting at soft x peak and reaching peak over att seconds, and, when the rep ends (damp), held 0.12 s
   then falling with a 0.08 s time constant and stopped a second after the rep's end. Out: one channel, into the band's chain (low-pass, room,
   pan), exactly where the strokes went.

   Messages (port):
     { t: "buf", id, d: Float32Array, sr }       a recording
     { t: "ev", l: [[id, when, peak, soft, att, rate, damp, atMs], ...] }   strokes; when and damp on the audio clock, atMs on the page's
     { t: "hush", fromMs }                       call off every stroke not yet started whose atMs is at or after fromMs (-Infinity: all)
     { t: "dbg", on }                            report each voice as it starts: { t: "on", l: [[when, start, atMs], ...] } (dev-harness)
   or all at once in processorOptions (below). */
class RdmBandMixer extends AudioWorkletProcessor {
  /* options.processorOptions { bufs: [[id, d, sr]], ev: [...] }: a whole render handed in at once (fieldBand.js bandLoudness, offline,
     where a message might arrive after the render has begun) */
  constructor(options) {
    super();
    this.bufs = new Map(); this.q = []; this.qi = 0; this.v = []; this.dbg = false; this.rep = [];
    this.port.onmessage = (e) => this.msg(e.data);
    const o = options && options.processorOptions;
    if (o) { for (const [id, d, sr] of o.bufs || []) this.bufs.set(id, { d, sr }); if (o.ev) this.msg({ t: "ev", l: o.ev }); }
  }
  msg(m) {
    if (!m) return;
    if (m.t === "buf") this.bufs.set(m.id, { d: m.d, sr: m.sr });
    else if (m.t === "ev") {
      const q = this.qi ? this.q.slice(this.qi) : this.q; this.qi = 0;
      let sorted = true; for (const e of m.l) { if (q.length && e[1] < q[q.length - 1][1]) sorted = false; q.push(e); }
      if (!sorted) q.sort((a, b) => a[1] - b[1]);
      this.q = q;
    } else if (m.t === "hush") {
      const f = m.fromMs; this.q = this.q.slice(this.qi).filter((e) => !(e[7] >= f)); this.qi = 0;
    } else if (m.t === "dbg") this.dbg = !!m.on;
  }
  process(inputs, outputs) {
    const out = outputs[0] && outputs[0][0]; if (!out) return true;
    const n = out.length, sr = sampleRate, t0 = currentTime, tEnd = t0 + n / sr;
    /* the strokes whose time falls in this quantum (or has passed: a stroke that arrived late starts at once, as start() did) */
    while (this.qi < this.q.length && this.q[this.qi][1] < tEnd) {
      const e = this.q[this.qi++], b = this.bufs.get(e[0]); if (!b) continue;
      const off = Math.max(0, Math.min(n - 1, Math.round((e[1] - t0) * sr))), at = t0 + off / sr;
      const att = Math.max(1, e[4] * sr), damp = e[6];
      const dampS = damp > e[1] + e[4] ? (damp + 0.12 - at) * sr : Infinity, stopS = damp > e[1] + e[4] ? (damp + 1 - at) * sr : Infinity;
      this.v.push({ d: b.d, pos: 0, step: (b.sr / sr) * e[5], off, age: 0, peak: e[2], soft: e[3], att, dampS, stopS, k: Math.exp(-1 / (0.08 * sr)), dg: 1 });
      if (this.dbg) this.rep.push([e[1], at, e[7]]);
    }
    if (this.qi > 512) { this.q = this.q.slice(this.qi); this.qi = 0; }
    for (let j = this.v.length - 1; j >= 0; j--) {
      const v = this.v[j], d = v.d, L = d.length - 1; let done = false;
      for (let i = v.off; i < n; i++) {
        const p = v.pos, k = p | 0;
        if (k >= L || v.age >= v.stopS) { done = true; break; }
        const f = p - k, s = d[k] + (d[k + 1] - d[k]) * f;
        let g = v.age < v.att ? v.peak * (v.soft + (1 - v.soft) * (v.age / v.att)) : v.peak;
        if (v.age >= v.dampS) { g = v.peak * v.dg; v.dg *= v.k; }
        out[i] += s * g;
        v.pos = p + v.step; v.age++;
      }
      v.off = 0;
      if (done || v.dg < 1e-4) { this.v[j] = this.v[this.v.length - 1]; this.v.pop(); }
    }
    if (this.dbg && this.rep.length) { this.port.postMessage({ t: "on", l: this.rep }); this.rep = []; }
    return true;
  }
}
registerProcessor("rdm-band-mixer", RdmBandMixer);
