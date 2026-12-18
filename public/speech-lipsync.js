/**
 * Real-time Speech & Phoneme-to-GNM-v4 OpenXR 3D Lip-Sync Engine.
 * Converts spoken sentences into timed viseme tracks driving jaw_drop,
 * lip_funneler, lip_pucker, lip_stretcher, lips_toward, tongue_up/out,
 * plus conversational eyebrow emphasis, blinking, and subtle head nods.
 */

const VISEME_SHAPES = {
  REST: {},
  AA: { jaw_drop: 0.62, lower_lip_depressor_l: 0.35, lower_lip_depressor_r: 0.35, upper_lip_raiser_l: 0.16, upper_lip_raiser_r: 0.16 },
  EH: { jaw_drop: 0.38, lip_stretcher_l: 0.42, lip_stretcher_r: 0.42, lip_corner_puller_l: 0.2, lip_corner_puller_r: 0.2 },
  EE: { jaw_drop: 0.22, lip_stretcher_l: 0.66, lip_stretcher_r: 0.66, lip_corner_puller_l: 0.38, lip_corner_puller_r: 0.38 },
  OH: { jaw_drop: 0.48, lip_funneler_lb: 0.72, lip_funneler_lt: 0.72, lip_funneler_rb: 0.72, lip_funneler_rt: 0.72, lip_pucker_l: 0.3, lip_pucker_r: 0.3 },
  OO: { jaw_drop: 0.26, lip_pucker_l: 0.82, lip_pucker_r: 0.82, lip_funneler_lb: 0.52, lip_funneler_lt: 0.52, lip_funneler_rb: 0.52, lip_funneler_rt: 0.52 },
  MBP: { jaw_drop: 0.04, lips_toward: 0.88, lip_pressor_l: 0.65, lip_pressor_r: 0.65 },
  FV: { jaw_drop: 0.14, lip_suck_lb: 0.58, lip_suck_rb: 0.58, upper_lip_raiser_l: 0.34, upper_lip_raiser_r: 0.34 },
  LTH: { jaw_drop: 0.28, tongue_up: 0.62, tongue_out: 0.32, upper_lip_raiser_l: 0.14, upper_lip_raiser_r: 0.14 },
  CH: { jaw_drop: 0.2, lip_funneler_lb: 0.45, lip_funneler_lt: 0.45, lip_funneler_rb: 0.45, lip_funneler_rt: 0.45, lip_stretcher_l: 0.18, lip_stretcher_r: 0.18 },
};

const MOOD_OVERLAYS = {
  neutral: {},
  warm: {
    lip_corner_puller_l: 0.34,
    lip_corner_puller_r: 0.34,
    cheek_raiser_l: 0.22,
    cheek_raiser_r: 0.22,
    inner_brow_raiser_l: 0.14,
    inner_brow_raiser_r: 0.14,
  },
  thoughtful: {
    brow_lowerer_l: 0.24,
    brow_lowerer_r: 0.24,
    inner_brow_raiser_l: 0.2,
    inner_brow_raiser_r: 0.2,
    lid_tightener_l: 0.18,
    lid_tightener_r: 0.18,
  },
  amused: {
    lip_corner_puller_l: 0.55,
    lip_corner_puller_r: 0.55,
    cheek_raiser_l: 0.38,
    cheek_raiser_r: 0.38,
    outer_brow_raiser_r: 0.3,
  },
  surprised: {
    inner_brow_raiser_l: 0.58,
    inner_brow_raiser_r: 0.58,
    outer_brow_raiser_l: 0.48,
    outer_brow_raiser_r: 0.48,
    upper_lid_raiser_l: 0.42,
    upper_lid_raiser_r: 0.42,
  },
  solemn: {
    brow_lowerer_l: 0.32,
    brow_lowerer_r: 0.32,
    lip_corner_depressor_l: 0.22,
    lip_corner_depressor_r: 0.22,
  },
};

function wordToVisemes(word) {
  const clean = word.toLowerCase().replace(/[^a-z]/g, '');
  if (!clean) return ['REST'];
  const out = [];
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    const next = clean[i + 1] || '';
    const pair = ch + next;

    if (pair === 'th') { out.push('LTH'); i++; continue; }
    if (pair === 'sh' || pair === 'ch' || pair === 'zh') { out.push('CH'); i++; continue; }
    if (pair === 'oo' || pair === 'ou' || pair === 'ow') { out.push('OO'); i++; continue; }
    if (pair === 'ee' || pair === 'ea' || pair === 'ie') { out.push('EE'); i++; continue; }

    if (ch === 'a') out.push('AA');
    else if (ch === 'e') out.push(i === clean.length - 1 && clean.length > 2 ? 'REST' : 'EH');
    else if (ch === 'i' || ch === 'y') out.push('EE');
    else if (ch === 'o') out.push('OH');
    else if (ch === 'u' || ch === 'w') out.push('OO');
    else if (ch === 'm' || ch === 'b' || ch === 'p') out.push('MBP');
    else if (ch === 'f' || ch === 'v') out.push('FV');
    else if (ch === 'l' || ch === 't' || ch === 'd' || ch === 'n') out.push('LTH');
    else if (ch === 's' || ch === 'z' || ch === 'c' || ch === 'j' || ch === 'r') out.push('CH');
    else out.push('EH');
  }
  return out.length ? out : ['AA'];
}

function buildTimeline(text, rate = 1.0) {
  const tokens = text.split(/(\s+|[,.;!?—]+)/).filter(Boolean);
  const cues = [];
  let t = 0;
  const speed = Math.max(0.65, Math.min(1.5, rate));

  for (const tok of tokens) {
    if (/^\s+$/.test(tok)) {
      t += 0.035 / speed;
      continue;
    }
    if (/^[,;—]+$/.test(tok)) {
      cues.push({ start: t, end: t + 0.16 / speed, viseme: 'REST', emphasis: 0 });
      t += 0.16 / speed;
      continue;
    }
    if (/^[.!?]+$/.test(tok)) {
      cues.push({ start: t, end: t + 0.28 / speed, viseme: 'REST', emphasis: 0 });
      t += 0.28 / speed;
      continue;
    }

    const vis = wordToVisemes(tok);
    const step = (0.072 / speed);
    const isStressed = tok.length >= 5 ? 0.65 : 0.25;
    for (let i = 0; i < vis.length; i++) {
      const dur = (vis[i] === 'AA' || vis[i] === 'OH' || vis[i] === 'OO' || vis[i] === 'EE')
        ? step * 1.35
        : step * 0.85;
      cues.push({ start: t, end: t + dur, viseme: vis[i], emphasis: i === 0 ? isStressed : 0.15 });
      t += dur;
    }
  }
  return { cues, totalDuration: Math.max(0.5, t) };
}

export class SpeechLipSyncController {
  constructor() {
    this.speaking = false;
    this.mood = 'warm';
    this.cues = [];
    this.totalDuration = 0;
    this.startTimeMs = 0;
    this.speechClockSec = 0;
    this.currentText = '';
    this.voices = [];
    this.selectedVoiceName = '';
    this.muted = false;
    this.onStateChange = null;

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      const refresh = () => {
        this.voices = window.speechSynthesis.getVoices() || [];
      };
      refresh();
      window.speechSynthesis.onvoiceschanged = refresh;
    }
  }

  getAvailableVoices() {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      const v = window.speechSynthesis.getVoices();
      if (v && v.length) this.voices = v;
    }
    return this.voices;
  }

  pickVoiceForArtwork(voicePref = {}) {
    const voices = this.getAvailableVoices();
    if (!voices.length) return null;
    if (this.selectedVoiceName) {
      const exact = voices.find((v) => v.name === this.selectedVoiceName);
      if (exact) return exact;
    }
    const enVoices = voices.filter((v) => /^en/i.test(v.lang));
    const pool = enVoices.length ? enVoices : voices;
    const femaleHints = /(samantha|victoria|karen|moira|tessa|fiona|google uk english female|aria|zira|susan|female)/i;
    const maleHints = /(daniel|alex|fred|oliver|arthur|google uk english male|guy|david|mark|male)/i;
    const targetRe = voicePref.preferFemale ? femaleHints : maleHints;
    const matched = pool.find((v) => targetRe.test(v.name));
    return matched || pool[0];
  }

  stop() {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    this.speaking = false;
    this.cues = [];
    this.onStateChange?.(false, '');
  }

  speak(text, opts = {}) {
    const clean = String(text || '').trim();
    if (!clean) return;
    this.stop();

    const voicePref = opts.voice || { pitch: 1.0, rate: 0.96, preferFemale: false };
    this.mood = opts.mood || 'warm';
    this.currentText = clean;

    const tl = buildTimeline(clean, voicePref.rate || 0.96);
    this.cues = tl.cues;
    this.totalDuration = tl.totalDuration;
    this.startTimeMs = performance.now();
    this.speechClockSec = 0;
    this.speaking = true;
    this.onStateChange?.(true, clean);

    const hasTTS = typeof window !== 'undefined' && 'speechSynthesis' in window && !this.muted;
    if (!hasTTS) return;

    try {
      const utt = new SpeechSynthesisUtterance(clean);
      const chosen = this.pickVoiceForArtwork(voicePref);
      if (chosen) utt.voice = chosen;
      utt.pitch = voicePref.pitch ?? 1.0;
      utt.rate = voicePref.rate ?? 0.96;

      // Keep timeline locked to actual audio progress when browser emits word boundaries
      utt.onboundary = (ev) => {
        if (typeof ev.charIndex === 'number' && clean.length > 0) {
          const frac = Math.max(0, Math.min(1, ev.charIndex / clean.length));
          this.speechClockSec = frac * this.totalDuration;
          this.startTimeMs = performance.now() - this.speechClockSec * 1000;
        }
      };

      utt.onend = () => {
        this.speaking = false;
        this.onStateChange?.(false, clean);
      };
      utt.onerror = () => {
        // Keep visual lip-sync running until timeline completes if TTS fails
      };
      window.speechSynthesis.speak(utt);
    } catch {
      // Visual lip-sync continues smoothly via wall-clock fallback
    }
  }

  /**
   * Samples current speech visemes + mood + conversational brow/head gestures
   * into GNM-v4 OpenXR expression array & returns gesture head Euler offsets.
   */
  sampleFrame(nowMs, exprIndex, outExpr) {
    outExpr.fill(0);

    // Subtle persistent mood expression
    const moodMap = MOOD_OVERLAYS[this.mood] || MOOD_OVERLAYS.warm;
    for (const [k, v] of Object.entries(moodMap)) {
      const idx = exprIndex.get(k);
      if (idx !== undefined) outExpr[idx] = v;
    }

    if (!this.speaking || !this.cues.length) {
      return { nodPitch: 0, swayYaw: 0, tiltRoll: 0, energy: 0 };
    }

    const elapsed = (nowMs - this.startTimeMs) / 1000;
    if (elapsed > this.totalDuration + 0.35) {
      this.speaking = false;
      this.onStateChange?.(false, this.currentText);
      return { nodPitch: 0, swayYaw: 0, tiltRoll: 0, energy: 0 };
    }

    // Find active viseme cue
    let activeCue = null;
    for (let i = 0; i < this.cues.length; i++) {
      const c = this.cues[i];
      if (elapsed >= c.start && elapsed <= c.end) {
        activeCue = c;
        break;
      }
    }

    let energy = 0;
    if (activeCue) {
      const shape = VISEME_SHAPES[activeCue.viseme] || VISEME_SHAPES.REST;
      const cueFrac = (elapsed - activeCue.start) / Math.max(0.01, activeCue.end - activeCue.start);
      // Smooth bell envelope inside each phoneme
      const env = Math.sin(Math.min(1, Math.max(0, cueFrac)) * Math.PI);
      const gain = 0.38 + 0.62 * env;
      energy = activeCue.viseme === 'REST' ? 0 : gain;

      for (const [name, val] of Object.entries(shape)) {
        const idx = exprIndex.get(name);
        if (idx !== undefined) {
          outExpr[idx] = Math.max(outExpr[idx], val * gain);
        }
      }

      // Expressive eyebrow emphasis on stressed syllables
      if (activeCue.emphasis > 0.25) {
        const browBoost = activeCue.emphasis * 0.42 * env;
        for (const bn of ['inner_brow_raiser_l', 'inner_brow_raiser_r', 'outer_brow_raiser_l', 'outer_brow_raiser_r']) {
          const idx = exprIndex.get(bn);
          if (idx !== undefined) outExpr[idx] = Math.min(1.0, outExpr[idx] + browBoost);
        }
      }
    }

    // Natural conversational head gestures while speaking
    const nodPitch = Math.sin(elapsed * 3.1) * 0.045 * (0.4 + energy) - 0.015;
    const swayYaw = Math.sin(elapsed * 1.45) * 0.075;
    const tiltRoll = Math.cos(elapsed * 1.15) * 0.045;
    return { nodPitch, swayYaw, tiltRoll, energy };
  }
}
