// Live "how soft can the piano go" test for the Play tab. Song files on the
// ENSPIRE's USB stick get the piano's own volume handling (every note strength
// sounded the same in testing), so this sends notes LIVE over USB TO HOST
// instead, stepping the strength up from barely-touching. The user listens for
// the softest step that still sounds every note.
//
// midi: the Play tab's MIDI out (real or mock) — needs noteOn/noteOff(ts).
// onStep({ index, total, velocity } | null): called as each step starts, and
// with null when the run finishes or is stopped.
// Returns stop(); the caller should also clear the MIDI queue / panic.

export const SOFT_TEST_STEPS = [5, 10, 15, 20, 25, 30, 40, 50, 60]

const CHORD = [48, 52, 55, 60]   // C3 E3 G3 C4: mid-range, where soft notes speak best
const HITS = 3                   // chords per step
const HIT_SEC = 1.0              // chord spacing
const HOLD_SEC = 0.6             // how long each chord is held
const GAP_SEC = 2.0              // silence between steps
const LEAD_SEC = 0.3             // first note this far after the click

export function stepStartSec(i) {
  return LEAD_SEC + i * (HITS * HIT_SEC + GAP_SEC)
}

export function startSoftTest(midi, onStep) {
  const t0 = performance.now()
  const timers = []
  SOFT_TEST_STEPS.forEach(function (vel, i) {
    const start = stepStartSec(i)
    for (let h = 0; h < HITS; h++) {
      const on = t0 + (start + h * HIT_SEC) * 1000
      const off = on + HOLD_SEC * 1000
      CHORD.forEach(function (p) {
        midi.noteOn(p, vel, on)
        midi.noteOff(p, off)
      })
    }
    timers.push(setTimeout(function () {
      onStep({ index: i, total: SOFT_TEST_STEPS.length, velocity: vel })
    }, start * 1000))
  })
  const endSec = stepStartSec(SOFT_TEST_STEPS.length - 1) + HITS * HIT_SEC
  timers.push(setTimeout(function () { onStep(null) }, endSec * 1000))
  return function stop() {
    timers.forEach(clearTimeout)
    onStep(null)
  }
}
