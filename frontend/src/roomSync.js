// One-button TV <-> piano timing (the Play tab's "room trim").
//
// The trim is whatever is left between the TV and the piano after the hardware
// calibration. Rather than model every delay, measure the residual directly,
// through the same scheduler real songs use:
//
//   1. TV: play clicks out the TV's sound at exact times (Web Audio, scheduled
//      against performance.now) and time each one with the laptop mic. A video
//      frame and its sound leave the computer together, so a click at time P
//      stands in for "the picture at P".
//   2. Piano: drive the real video->MIDI scheduler from a virtual video with a
//      note on each beat (current trim + calibration applied, exactly as in a
//      song) and time each strike with the same mic.
//
// Both go through the same mic, so its own delay cancels. Piano arrival minus
// TV arrival is the error; the new trim is the old one minus that error.
// The two phases never overlap, so the mic never has to tell a click from a
// note.
//
// Assumes the TV keeps its sound lined up with its picture (TVs do this for
// lip sync; a separate soundbar may not).

import { createCalibrator, effectiveCalibration } from './calibrate.js'
import { prepareEvents, createVideoMidiPlayer } from './videoMidiPlayer.js'
import { createVirtualVideo } from './components/VisualTest.jsx'

export const SYNC_PITCH = 60   // middle C
const SYNC_VEL = 90
const GAP_MS = 1600            // between events: windows below never overlap
const REPS = 5
// first piano beat (s): room for the scheduler to fire early, even with the
// piano's 500 ms MIDI IN Delay and a negative trim
const FIRST_BEAT = 1.5
const TV_WINDOW = [-80, 900]   // ms around a click where its sound may land
const PIANO_WINDOW = [-700, 900]
const NOISY_MS = 30            // median absolute deviation above this = shaky

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms) }) }

function median(xs) {
  if (!xs.length) return null
  const s = xs.slice().sort(function (a, b) { return a - b })
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

function mad(xs) {
  const m = median(xs)
  return median(xs.map(function (x) { return Math.abs(x - m) }))
}

// First onset in [p + lo, p + hi], as ms after p; null if none.
function firstIn(onsets, p, win) {
  let best = null
  for (let i = 0; i < onsets.length; i++) {
    const d = onsets[i] - p
    if (d >= win[0] && d <= win[1] && (best === null || d < best)) best = d
  }
  return best
}

// A click (short decaying 2 kHz burst) that leaves the computer at an exact
// performance.now() time, on the TV's output when one is chosen.
export async function createClickPlayer(sinkId) {
  const Ctx = window.AudioContext || window.webkitAudioContext
  const ctx = new Ctx({ latencyHint: 'interactive' })
  if (sinkId && typeof ctx.setSinkId === 'function') {
    try { await ctx.setSinkId(sinkId) } catch (e) { /* stays on the default output */ }
  }
  if (ctx.state === 'suspended') await ctx.resume()
  const sr = ctx.sampleRate
  const n = Math.floor(sr * 0.06)
  const buf = ctx.createBuffer(1, n, sr)
  const d = buf.getChannelData(0)
  for (let i = 0; i < n; i++) {
    const t = i / sr
    d[i] = Math.sin(2 * Math.PI * 2000 * t) * Math.exp(-t * 80) * 0.9
  }
  // let the output clock start so getOutputTimestamp has real numbers
  await sleep(250)

  function ctxTimeFor(perf) {
    const o = ctx.getOutputTimestamp ? ctx.getOutputTimestamp() : null
    if (o && o.performanceTime > 0) {
      return o.contextTime + (perf - o.performanceTime) / 1000
    }
    const outLat = ctx.outputLatency || ctx.baseLatency || 0
    return ctx.currentTime + (perf - performance.now()) / 1000 - outLat
  }

  function clickAt(perf) {
    const t = ctxTimeFor(perf)
    if (t < ctx.currentTime + 0.005) return false
    const src = ctx.createBufferSource()
    src.buffer = buf
    src.connect(ctx.destination)
    src.start(t)
    return true
  }

  return {
    clickAt: clickAt,
    close: function () { try { ctx.close() } catch (e) { /* */ } }
  }
}

// The piano side: a virtual video with one middle-C per beat, played through
// the real scheduler with the current trim and calibration. onNote(perf) gets
// the picture's time for each note (the scheduler's target minus the trim).
export function createBeatPiano(midi, opts) {
  const o = opts || {}
  const beats = o.beats
  const notes = beats.map(function (t) {
    return { onset: t, offset: t + 0.25, pitch: SYNC_PITCH, velocity: SYNC_VEL }
  })
  const prepared = prepareEvents({ notes: notes, pedals: [] },
    { releaseMs: 0, capSustain: false }, true, 0)
  const vv = createVirtualVideo(beats[beats.length - 1] + 2)
  const eff = effectiveCalibration(o.calibration)
  const player = createVideoMidiPlayer(vv, midi, prepared, {
    syncMs: o.trimMs || 0, pedalMs: 0, velScale: 1, pedalOn: false,
    latencyCurve: eff.curve, tvLatencyMs: eff.tvLatencyMs, uniformComp: eff.uniformComp
  })
  if (o.onNote) {
    player.setOnScheduled(function (ev) { o.onNote(ev.soundTs - (o.trimMs || 0)) })
  }
  player.attach()
  return {
    vv: vv,
    play: function () { vv.play() },
    setTrim: function (ms) { player.setSyncMs(ms) },
    // performance.now() at which virtual time vt is "on screen"
    perfAt: function (vt) { return performance.now() + (vt - vv.currentTime) * 1000 },
    stop: function () { vv.pause(); player.detach() }
  }
}

// Measure and return the trim that lines the piano up with the TV.
// -> { trimMs, errMs, tvMs, pianoMs, noisy, heardTv, heardPiano }
export async function measureRoomTrim(opts) {
  const o = opts || {}
  const progress = o.onProgress || function () {}
  const trimMs = o.trimMs || 0
  const cal = createCalibrator(null)
  progress(0, 'Starting the microphone…')
  await cal.startMic()
  let clicker = null
  let piano = null
  try {
    clicker = await createClickPlayer(o.tvSinkId)
    await sleep(500) // mic noise floor settles

    // --- 1. TV clicks
    cal.clearOnsets()
    const t0 = performance.now() + 400
    const clicks = []
    for (let k = 0; k < REPS; k++) {
      const p = t0 + k * GAP_MS
      if (clicker.clickAt(p)) clicks.push(p)
    }
    const end1 = t0 + (REPS - 1) * GAP_MS + TV_WINDOW[1] + 100
    while (performance.now() < end1) {
      const k = Math.min(REPS, Math.floor((performance.now() - t0) / GAP_MS) + 1)
      progress(0.05 + 0.45 * Math.max(0, k) / REPS,
        '📺 Click ' + Math.max(1, k) + ' of ' + REPS + ' on the TV…')
      await sleep(100)
    }
    const on1 = cal.onsets()
    const tvD = clicks.map(function (p) { return firstIn(on1, p, TV_WINDOW) })
      .filter(function (x) { return x !== null })

    // --- 2. Piano notes, through the real scheduler
    await sleep(300)
    cal.clearOnsets()
    const beats = []
    for (let k = 0; k < REPS; k++) beats.push(FIRST_BEAT + k * GAP_MS / 1000)
    const noteTimes = []
    // noteTimes are the picture's time for each note, so the measured delay
    // includes the current trim.
    piano = createBeatPiano(o.midi, {
      beats: beats, trimMs: trimMs, calibration: o.calibration,
      onNote: function (perf) { noteTimes.push(perf) }
    })
    const startPerf = performance.now()
    piano.play()
    const end2 = startPerf + (beats[beats.length - 1] * 1000) + Math.max(PIANO_WINDOW[1], trimMs + 900) + 100
    while (performance.now() < end2) {
      const k = Math.min(REPS, Math.floor((performance.now() - startPerf - FIRST_BEAT * 1000) / GAP_MS) + 1)
      progress(0.5 + 0.45 * Math.max(0, k) / REPS,
        '🎹 Note ' + Math.max(1, k) + ' of ' + REPS + ' on the piano…')
      await sleep(100)
    }
    piano.stop()
    piano = null
    const on2 = cal.onsets()
    const pianoD = noteTimes.map(function (p) { return firstIn(on2, p, pianoWindow(trimMs)) })
      .filter(function (x) { return x !== null })

    progress(1, 'Done')
    const heardTv = tvD.length
    const heardPiano = pianoD.length
    if (heardTv < 3 || heardPiano < 3) {
      return { trimMs: null, heardTv: heardTv, heardPiano: heardPiano, reps: REPS }
    }
    const tvMs = median(tvD)
    const pianoMs = median(pianoD)
    // pianoMs is measured from the picture's time, so it already carries
    // the current trim; the error is how far the piano lands after the TV.
    const errMs = pianoMs - tvMs
    const next = Math.max(-2000, Math.min(2000, Math.round(trimMs - errMs)))
    return {
      trimMs: next,
      errMs: Math.round(errMs),
      tvMs: Math.round(tvMs),
      pianoMs: Math.round(pianoMs),
      noisy: mad(tvD) > NOISY_MS || mad(pianoD) > NOISY_MS,
      heardTv: heardTv,
      heardPiano: heardPiano,
      reps: REPS
    }
  } finally {
    if (piano) piano.stop()
    if (clicker) clicker.close()
    cal.stopMic()
  }
}

// The piano's window is centred on where the note should land with the
// current trim, so a big existing trim doesn't push it out of the window.
function pianoWindow(trimMs) {
  return [PIANO_WINDOW[0] + trimMs, PIANO_WINDOW[1] + trimMs]
}
