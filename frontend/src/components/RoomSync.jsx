// "Sync TV & piano": one button that sets the room trim.
//  * Mic (default): the laptop listens to a few TV clicks and piano notes and
//    works the trim out (roomSync.js). ~15 seconds, no judging.
//  * By ear (fallback): the TV flashes + clicks while the piano plays the same
//    beat; answer "piano first / TV first / together" until it sounds as one.

import { useEffect, useRef, useState } from 'react'
import { measureRoomTrim, createClickPlayer, createBeatPiano } from '../roomSync.js'

export default function RoomSync({ midi, calibration, trimMs, tvSinkId, onApply, onClose }) {
  const [step, setStep] = useState('intro') // intro|running|done|error|ear
  const [progress, setProgress] = useState(0)
  const [progressMsg, setProgressMsg] = useState('')
  const [result, setResult] = useState(null)
  const [errMsg, setErrMsg] = useState('')
  const busyRef = useRef(false)

  async function runMic() {
    if (busyRef.current) return
    busyRef.current = true
    setErrMsg('')
    setResult(null)
    setStep('running')
    setProgress(0)
    try {
      const r = await measureRoomTrim({
        midi: midi, calibration: calibration, trimMs: trimMs, tvSinkId: tvSinkId,
        onProgress: function (f, msg) { setProgress(f); if (msg) setProgressMsg(msg) }
      })
      if (r.trimMs == null) {
        setErrMsg(r.heardTv < 3
          ? 'The microphone didn\'t hear the TV clicks (' + r.heardTv + ' of ' + r.reps +
            '). Turn the TV sound up, make sure the computer\'s sound goes to the TV, and try again.'
          : 'The microphone didn\'t hear the piano notes (' + r.heardPiano + ' of ' + r.reps +
            '). Turn the piano\'s volume up, keep the room quiet, and try again.')
        setStep('error')
      } else {
        setResult(r)
        onApply(r.trimMs)
        setStep('done')
      }
    } catch (e) {
      const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')
      setErrMsg(denied
        ? 'The app wasn\'t allowed to use the microphone. Allow it, or set the timing by ear instead.'
        : (e && e.message) || String(e))
      setStep('error')
    } finally {
      busyRef.current = false
    }
  }

  if (step === 'ear') {
    return (
      <EarTest midi={midi} calibration={calibration} trimMs={trimMs}
        tvSinkId={tvSinkId}
        onDone={function (ms) { onApply(ms); onClose() }}
        onCancel={function () { setStep('intro') }} />
    )
  }

  const connected = midi.connected
  return (
    <div className="cal-modal-backdrop">
      <div className="cal-modal">
        <div className="cal-head">
          <h3>🎯 Sync TV &amp; piano</h3>
          <button className="cal-x" onClick={onClose}>✕</button>
        </div>

        {step === 'intro' && (
          <div className="cal-body">
            <p>The laptop listens to a few clicks from the TV and a few notes from
              the piano, then sets the timing so the piano lands with the picture.
              Takes about 15 seconds.</p>
            <ul className="cal-list">
              <li>Computer sound going to the TV, TV volume up</li>
              <li>Piano volume up, room quiet</li>
              <li>Laptop somewhere it can hear both</li>
            </ul>
            {!connected && <p className="cal-warn">⚠ Connect the piano first (USB TO HOST).</p>}
            <div className="cal-actions">
              <button className="primary" disabled={!connected} onClick={runMic}>
                🎤 Start
              </button>
              <button disabled={!connected} onClick={function () { setStep('ear') }}>
                👂 Do it by ear instead
              </button>
              <button onClick={onClose}>Cancel</button>
            </div>
          </div>
        )}

        {step === 'running' && (
          <div className="cal-body">
            <p>{progressMsg || 'Listening…'}</p>
            <div className="cal-progress">
              <div className="cal-progress-fill" style={{ width: Math.round(progress * 100) + '%' }} />
            </div>
            <p className="meta">Stay quiet for a moment.</p>
          </div>
        )}

        {step === 'done' && result && (
          <div className="cal-body">
            <p>
              {Math.abs(result.errMs) < 10
                ? '✓ Already in sync (within ' + Math.abs(result.errMs) + ' ms).'
                : '✓ The piano was ' + Math.abs(result.errMs) + ' ms ' +
                  (result.errMs > 0 ? 'behind' : 'ahead of') + ' the TV.'}
            </p>
            <p>Timing is now <strong>{result.trimMs} ms</strong>, saved for every song.</p>
            {result.noisy && (
              <p className="cal-warn">The readings jumped around a bit. Run it again to
                confirm, or check by ear.</p>
            )}
            <div className="cal-actions">
              <button className="primary" onClick={onClose}>Done</button>
              <button onClick={runMic}>Run again</button>
              <button onClick={function () { setStep('ear') }}>👂 Check by ear</button>
            </div>
          </div>
        )}

        {step === 'error' && (
          <div className="cal-body">
            <p className="cal-warn">{errMsg}</p>
            <div className="cal-actions">
              <button className="primary" onClick={runMic}>Try again</button>
              <button onClick={function () { setStep('ear') }}>👂 Do it by ear</button>
              <button onClick={onClose}>Cancel</button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

// --- By-ear fallback --------------------------------------------------------
// One beat a second: the screen flashes and the TV clicks, and the piano plays
// middle C through the real scheduler with the trim being tried. Each answer
// moves the trim; the step halves when the answer flips direction (so it
// homes in), and holds when it doesn't (so a big error is still reachable).
const BEAT_SEC = 1.0
const FIRST_BEAT = 2.0 // leaves the scheduler room to fire early for the piano's own delay
const BEATS = 600 // ten minutes; nobody needs that long

function EarTest({ midi, calibration, trimMs, tvSinkId, onDone, onCancel }) {
  const [trim, setTrim] = useState(Math.round(trimMs))
  const [stepMs, setStepMs] = useState(100)
  const [lastDir, setLastDir] = useState(0)
  const [answers, setAnswers] = useState(0)
  const [flash, setFlash] = useState(false)
  const [err, setErr] = useState(null)
  const pianoRef = useRef(null)

  useEffect(function () {
    let dead = false
    let clicker = null
    let piano = null
    let timer = 0
    let raf = 0
    const beats = []
    for (let k = 0; k < BEATS; k++) beats.push(FIRST_BEAT + k * BEAT_SEC)
    let nextClick = 0
    ;(async function () {
      try { clicker = await createClickPlayer(tvSinkId) } catch (e) {
        if (!dead) setErr('Could not play sound: ' + ((e && e.message) || e))
        return
      }
      if (dead) { clicker.close(); return }
      piano = createBeatPiano(midi, { beats: beats, trimMs: trim, calibration: calibration })
      pianoRef.current = piano
      piano.play()
      // clicks scheduled a little ahead, on the picture's beat times
      timer = setInterval(function () {
        const vt = piano.vv.currentTime
        while (nextClick < beats.length && beats[nextClick] < vt + 0.4) {
          if (beats[nextClick] > vt) clicker.clickAt(piano.perfAt(beats[nextClick]))
          nextClick++
        }
      }, 50)
      function loop() {
        const t = piano.vv.currentTime
        const on = t >= FIRST_BEAT && ((t - FIRST_BEAT) % BEAT_SEC) < 0.1
        setFlash(function (f) { return f === on ? f : on })
        raf = requestAnimationFrame(loop)
      }
      raf = requestAnimationFrame(loop)
    })()
    return function () {
      dead = true
      clearInterval(timer)
      cancelAnimationFrame(raf)
      if (piano) piano.stop()
      if (clicker) clicker.close()
      pianoRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(function () {
    if (pianoRef.current) pianoRef.current.setTrim(trim)
  }, [trim])

  // dir +1 = piano needs to be later, -1 = earlier
  function answer(dir) {
    const s = lastDir !== 0 && dir !== lastDir ? Math.max(10, Math.round(stepMs / 2)) : stepMs
    setStepMs(s)
    setLastDir(dir)
    setAnswers(function (n) { return n + 1 })
    setTrim(function (t) { return Math.max(-2000, Math.min(2000, t + dir * s)) })
  }

  useEffect(function () {
    function onKey(e) {
      if (e.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return function () { window.removeEventListener('keydown', onKey) }
  }, [onCancel])

  return (
    <div className="visual-test">
      <div className="vt-bar">
        <strong>👂 Sync by ear</strong>
        <span className="meta">
          Watch the flash and listen: does the piano hit with the TV&apos;s click?
          After each answer, listen to 2–3 beats.
        </span>
        <button onClick={onCancel}>✕ Close</button>
      </div>
      <div className={'ear-flash' + (flash ? ' on' : '')}>
        <div className="ear-trim">{trim} ms</div>
        {err && <div className="cal-warn">{err}</div>}
      </div>
      <div className="ear-answers">
        <button onClick={function () { answer(1) }}>🎹 Piano first</button>
        <button className="primary" onClick={function () { onDone(trim) }}>
          ✓ Together — save
        </button>
        <button onClick={function () { answer(-1) }}>📺 TV first</button>
      </div>
      <div className="meta ear-hint">
        {answers === 0
          ? 'Can\'t tell which is first? That\'s "together".'
          : 'Next step ' + stepMs + ' ms. Steps shrink as you close in.'}
      </div>
    </div>
  )
}
