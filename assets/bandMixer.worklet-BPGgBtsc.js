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
     { t: "ev", f: Float64Array }                strokes, 8 numbers each: id, when, peak, soft, att, rate, damp, atMs (or l: [[...], ...])
     when and damp on the audio clock, atMs on the page's
     { t: "hush", fromMs }                       call off every stroke not yet started whose atMs is at or after fromMs (-Infinity: all)
     { t: "dbg", on }                            report each voice as it starts: { t: "on", l: [[when, start, atMs], ...] } (dev-harness)
   or all at once in processorOptions (below). */
/* ⚠️ NO GARBAGE ON THE AUDIO THREAD (2026-12-16, his "keep working on drumline smoothness and stuttering pls"). This thread has 2.67 ms
   a block, and its collector runs inside those blocks. The 12-13 mixer copied the whole waiting queue (30 s ahead: a thousand strokes or
   more) and often re-sorted it on every batch, every 50 ms, and made a new object for every stroke it started: garbage, and on a busy phone
   a collection landing in a block is a click. Now: the queue is one Float64Array, 8 numbers a stroke, kept in time order by insertion
   (a stroke equal in time goes after the ones already there, exactly where the old stable sort put it); the voices are a pool of reused
   objects, removed the same way as before (the last one moved into the gap), so the output is the same sample for sample; and the page
   sends a batch as one Float64Array ({ t: "ev", f }), the array form ({ t: "ev", l }) still taken (processorOptions, older pages).
   dev-harness/_bandmixer1216.cjs proves both: the same sound as the 12-16 mixer exactly, and no collection in 60 s of a full band. */
const F = 8;   /* numbers a stroke: id, when, peak, soft, att, rate, damp, atMs */
class RdmBandMixer extends AudioWorkletProcessor {
  /* options.processorOptions { bufs: [[id, d, sr]], ev: [...] }: a whole render handed in at once (fieldBand.js bandLoudness, offline,
     where a message might arrive after the render has begun) */
  constructor(options) {
    super();
    this.bufs = new Map(); this.Q = new Float64Array(F * 16384); this.qh = 0; this.qt = 0;   /* waiting strokes: [qh, qt) in stroke slots; 16384 is 30 s ahead of a full band, so it never has to grow while playing */
    this.v = []; this.nv = 0; this.dbg = false; this.rep = [];
    this.port.onmessage = (e) => this.msg(e.data);
    const o = options && options.processorOptions;
    if (o) { for (const [id, d, sr] of o.bufs || []) this.bufs.set(id, { d, sr }); if (o.ev) this.msg({ t: "ev", l: o.ev }); }
  }
  /* room for one more stroke at the tail: slide the queue to the front, or (rarely, only ever growing) double it */
  room() {
    const Q = this.Q;
    if ((this.qt + 1) * F <= Q.length) return;
    if (this.qh > 0) { Q.copyWithin(0, this.qh * F, this.qt * F); this.qt -= this.qh; this.qh = 0; if ((this.qt + 1) * F <= Q.length) return; }
    const R = new Float64Array(Q.length * 2); R.set(Q.subarray(0, this.qt * F)); this.Q = R;
  }
  /* one stroke into its place by time: after every waiting stroke at or before its time */
  add(src, o) {
    this.room();
    const Q = this.Q, when = src[o + 1];
    let lo = this.qh, hi = this.qt;
    if (hi > lo && Q[(hi - 1) * F + 1] > when) {   /* not the common in-order case: binary search for the first stroke later than it */
      while (lo < hi) { const m = (lo + hi) >> 1; if (Q[m * F + 1] <= when) lo = m + 1; else hi = m; }
      Q.copyWithin((lo + 1) * F, lo * F, this.qt * F);
    } else lo = this.qt;
    for (let k = 0; k < F; k++) Q[lo * F + k] = src[o + k];
    this.qt++;
  }
  msg(m) {
    if (!m) return;
    if (m.t === "buf") this.bufs.set(m.id, { d: m.d, sr: m.sr });
    else if (m.t === "ev") {
      if (m.f) { const f = m.f; for (let o = 0; o + F <= f.length; o += F) this.add(f, o); }
      else if (m.l) for (const e of m.l) this.add(e, 0);
    } else if (m.t === "hush") {
      const f = m.fromMs, Q = this.Q; let w = this.qh;
      for (let r = this.qh; r < this.qt; r++) if (!(Q[r * F + 7] >= f)) { if (w !== r) Q.copyWithin(w * F, r * F, r * F + F); w++; }
      this.qt = w;
    } else if (m.t === "dbg") this.dbg = !!m.on;
  }
  process(inputs, outputs) {
    const out = outputs[0] && outputs[0][0]; if (!out) return true;
    const n = out.length, sr = sampleRate, t0 = currentTime, tEnd = t0 + n / sr, Q = this.Q;
    /* the strokes whose time falls in this quantum (or has passed: a stroke that arrived late starts at once, as start() did) */
    while (this.qh < this.qt && Q[this.qh * F + 1] < tEnd) {
      const o = this.qh * F; this.qh++;
      const b = this.bufs.get(Q[o] | 0); if (!b) continue;   /* | 0: an integer key, never a boxed number */
      const when = Q[o + 1], att0 = Q[o + 4], damp = Q[o + 6];
      const off = Math.max(0, Math.min(n - 1, Math.round((when - t0) * sr))), at = t0 + off / sr;
      const att = Math.max(1, att0 * sr);
      const dampS = damp > when + att0 ? (damp + 0.12 - at) * sr : Infinity, stopS = damp > when + att0 ? (damp + 1 - at) * sr : Infinity;
      let v = this.v[this.nv]; if (!v) { v = {}; this.v[this.nv] = v; }
      v.d = b.d; v.pos = 0; v.step = (b.sr / sr) * Q[o + 5]; v.off = off; v.age = 0; v.peak = Q[o + 2]; v.soft = Q[o + 3];
      v.att = att; v.dampS = dampS; v.stopS = stopS; v.k = Math.exp(-1 / (0.08 * sr)); v.dg = 1;
      this.nv++;
      if (this.dbg) this.rep.push([when, at, Q[o + 7]]);
    }
    if (this.qh === this.qt) { this.qh = 0; this.qt = 0; }
    for (let j = this.nv - 1; j >= 0; j--) {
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
      if (done || v.dg < 1e-4) { const last = this.nv - 1; this.v[j] = this.v[last]; this.v[last] = v; v.d = null; this.nv = last; }
    }
    if (this.dbg && this.rep.length) { this.port.postMessage({ t: "on", l: this.rep }); this.rep = []; }
    return true;
  }
}
registerProcessor("rdm-band-mixer", RdmBandMixer);
