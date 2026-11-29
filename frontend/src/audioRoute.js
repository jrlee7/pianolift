// Where the Play tab's video sound comes out: the TV (HDMI), the piano's
// speakers (laptop audio out -> ENSPIRE OMNI IN), or both.
//
// No Web Audio here on purpose: the packaged app runs from file:// and the
// video streams from the local backend over http, so routing it through an
// AudioContext would be cross-origin and play silence. Instead:
//   * TV / default -> the <video> element itself, pointed at that device
//                     with setSinkId
//   * piano / both -> a hidden <audio> copy of the same file plays to the
//                     piano's speakers, locked to the video's clock and
//                     shifted by a measured delay (see startMirror and
//                     measureSpeakerDelay), so it lands with the TV's picture
//                     and sound. In piano-only mode the video itself is muted.
import { createCalibrator, makeBeepPlayer } from './calibrate.js'

export const OUTPUT_MODES = [
  { id: 'default', label: 'Computer default' },
  { id: 'tv', label: 'TV' },
  { id: 'piano', label: 'Piano speakers' },
  { id: 'both', label: 'TV + piano speakers' }
]

export function sinkSupported() {
  return typeof HTMLMediaElement !== 'undefined' &&
    typeof HTMLMediaElement.prototype.setSinkId === 'function'
}

// Audio outputs as [{ id, name }]. Browsers hide device names until a media
// permission was granted; `unlock` asks once (the desktop app grants it
// silently) so the list shows "HDMI…" / "Speakers…" instead of blanks.
export async function listOutputs(unlock) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return []
  let devs = await navigator.mediaDevices.enumerateDevices()
  const unnamed = devs.some(function (d) { return d.kind === 'audiooutput' && !d.label })
  if (unnamed && unlock && navigator.mediaDevices.getUserMedia) {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true })
      s.getTracks().forEach(function (t) { t.stop() })
      devs = await navigator.mediaDevices.enumerateDevices()
    } catch (e) { /* declined: ids still work, names stay generic */ }
  }
  const out = []
  let n = 0
  devs.forEach(function (d) {
    if (d.kind !== 'audiooutput') return
    if (d.deviceId === 'default' || d.deviceId === 'communications') return
    n++
    out.push({ id: d.deviceId, name: d.label || ('Audio output ' + n) })
  })
  return out
}

// Point a media element at a device ('' = computer default). Resolves to an
// error message, or null on success.
export async function routeTo(el, deviceId) {
  if (!el || !sinkSupported()) return 'Choosing a sound output isn\'t supported here.'
  try {
    if ((el.sinkId || '') !== (deviceId || '')) await el.setSinkId(deviceId || '')
    return null
  } catch (e) {
    return 'Couldn\'t switch sound output: ' + (e.message || e.name)
  }
}

// Measure how much later the TV makes a sound than the piano's speakers do,
// with the laptop mic: alternate clicks on each output, time each one, take
// the medians. The mic's own delay is the same for both, so it cancels.
// Returns { delayMs, tvMs, pianoMs } where delayMs is what the piano-speaker
// copy needs (+ = play later) to land with the TV — and since the TV keeps its
// own sound with its picture, also with the picture. Throws on failure.
export async function measureSpeakerDelay(tvId, pianoId, onProgress) {
  const REPS = 4
  const progress = onProgress || function () {}
  const cal = createCalibrator(null)
  const tv = makeBeepPlayer(tvId)
  const piano = makeBeepPlayer(pianoId)
  const tvS = []
  const pianoS = []
  try {
    progress('Listening with the microphone…')
    await cal.startMic()
    for (let r = 0; r < REPS; r++) {
      progress('Click ' + (r + 1) + ' of ' + REPS + ' on the TV…')
      const a = await cal.measureTv({ beep: tv.beep, reps: 1 })
      if (a != null) tvS.push(a)
      progress('Click ' + (r + 1) + ' of ' + REPS + ' on the piano speakers…')
      const b = await cal.measureTv({ beep: piano.beep, reps: 1 })
      if (b != null) pianoS.push(b)
    }
  } finally {
    tv.dispose(); piano.dispose(); cal.stopMic()
  }
  if (tvS.length < 2 || pianoS.length < 2) {
    throw new Error('the microphone didn\'t hear enough clicks from ' +
      (tvS.length < 2 ? 'the TV' : 'the piano speakers') +
      ' — turn both up, keep the room quiet, and try again')
  }
  const med = function (xs) {
    const s = xs.slice().sort(function (x, y) { return x - y })
    const m = Math.floor(s.length / 2)
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
  }
  const tvMs = med(tvS)
  const pianoMs = med(pianoS)
  return { delayMs: Math.round(tvMs - pianoMs), tvMs: Math.round(tvMs), pianoMs: Math.round(pianoMs) }
}

// Keep `audio` playing the same moment as `video`, delayMs later (positive =
// the copy plays later, to match a slower output). Small drift is pulled in by
// nudging the copy's speed; big jumps (seeks) snap it. Returns stop().
export function startMirror(video, audio, getDelayMs) {
  // Seeking lands late by its own load time, so only jump for big gaps and
  // pull everything else in by speed.
  const HARD_SEC = 0.4     // farther apart than this: jump straight there
  const SOFT_SEC = 0.015   // closer than this: leave it alone
  let stopped = false

  function target() {
    return video.currentTime - (getDelayMs() || 0) / 1000
  }
  function snap() {
    const t = target()
    if (t < 0) return
    try { audio.currentTime = t } catch (e) { /* not seekable yet */ }
  }
  function onPlay() {
    snap()
    audio.playbackRate = video.playbackRate
    const p = audio.play()
    if (p && p.catch) p.catch(function () { /* blocked; retried on next tick */ })
  }
  function onPause() { audio.pause(); snap() }
  function onSeeked() { snap() }
  function onRate() { audio.playbackRate = video.playbackRate }

  video.addEventListener('play', onPlay)
  video.addEventListener('pause', onPause)
  video.addEventListener('seeked', onSeeked)
  video.addEventListener('ratechange', onRate)

  const timer = setInterval(function () {
    if (stopped) return
    if (video.paused) { if (!audio.paused) audio.pause(); return }
    const t = target()
    if (t < 0) { if (!audio.paused) audio.pause(); return }
    if (audio.paused) { onPlay(); return }
    const diff = audio.currentTime - t   // + = copy ahead
    if (Math.abs(diff) > HARD_SEC) {
      snap()
      audio.playbackRate = video.playbackRate
    } else if (Math.abs(diff) > SOFT_SEC) {
      // close the gap over ~0.7 s, never more than 12% off speed
      const k = Math.max(-0.12, Math.min(0.12, -diff * 1.5))
      audio.playbackRate = video.playbackRate * (1 + k)
    } else {
      audio.playbackRate = video.playbackRate
    }
  }, 200)

  if (!video.paused) onPlay(); else snap()

  return function stop() {
    stopped = true
    clearInterval(timer)
    video.removeEventListener('play', onPlay)
    video.removeEventListener('pause', onPause)
    video.removeEventListener('seeked', onSeeked)
    video.removeEventListener('ratechange', onRate)
    audio.pause()
  }
}
