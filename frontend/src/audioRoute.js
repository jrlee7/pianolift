// Where the Play tab's video sound comes out: the TV (HDMI), the piano's
// speakers (laptop audio out -> ENSPIRE OMNI IN), or both.
//
// No Web Audio here on purpose: the packaged app runs from file:// and the
// video streams from the local backend over http, so routing it through an
// AudioContext would be cross-origin and play silence. Instead:
//   * one output  -> the <video> element itself, pointed at that device
//                    with setSinkId
//   * both        -> the <video> plays to the TV, and a hidden <audio> copy
//                    of the same file plays to the piano's speakers, kept
//                    locked to the video's clock (see startMirror).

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

// Keep `audio` playing the same moment as `video`, delayMs later (positive =
// the copy plays later, to match a slower output). Small drift is pulled in by
// nudging the copy's speed; big jumps (seeks) snap it. Returns stop().
export function startMirror(video, audio, getDelayMs) {
  const HARD_SEC = 0.25    // farther apart than this: jump straight there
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
      // catch up over ~1 s, never more than 5% off speed
      const k = Math.max(-0.05, Math.min(0.05, -diff))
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
