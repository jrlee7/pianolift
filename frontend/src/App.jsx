import { useEffect, useState, useCallback, useRef } from 'react'
import UploadZone from './components/UploadZone.jsx'
import JobCard from './components/JobCard.jsx'
import ResultView from './components/ResultView.jsx'
import LibraryView from './components/LibraryView.jsx'
import LocalLibraryView from './components/LocalLibraryView.jsx'
import SourcesView from './components/SourcesView.jsx'
import PlayerView from './components/PlayerView.jsx'
import GotekView from './components/GotekView.jsx'
import { localList } from './localLibrary.js'
import AuthView from './components/AuthView.jsx'
import ActivationModal from './components/ActivationModal.jsx'
import SheetUploadZone from './components/SheetUploadZone.jsx'
import SheetJobCard from './components/SheetJobCard.jsx'
import SheetResultView from './components/SheetResultView.jsx'
import {
  listJobs, uploadMp3, submitUrl, probeUrl, probePlaylist, deleteJob, verifyJob,
  midiUrl, audioUrl, fetchMidiBase64, archiveVideo, videoSyncFields,
  buildDiskFromJobs, listSheetJobs, uploadSheet
} from './api.js'
import ChapterSplitModal from './components/ChapterSplitModal.jsx'
import PlaylistModal from './components/PlaylistModal.jsx'
import DiskTitlesModal from './components/DiskTitlesModal.jsx'
import UsbPrepareModal from './components/UsbPrepareModal.jsx'
import {
  firebaseReady, saveSong, saveSourceUrl, listSongs,
  onAuth, getAccount, isFamilyUser, signOut, recordConversion
} from './firebase.js'
import { localSave } from './localLibrary.js'
import { dupContext, findDup, dupWhere, libraryList, sameSong } from './songDupes.js'

// Slider settings used for bulk export/move. Per-song tuning happens in the
// open editor; batch actions render with the pipeline defaults.
const DEFAULTS = {
  velMin: 20, velMax: 112, gamma: 1.0, offsetMs: 0, pedal: true,
  releaseMs: 0, capSustain: true
}

// Strip characters Windows/FAT (USB stick) filesystems reject.
function fsSafe(name) {
  // Windows-illegal chars, plus '&' (the Enspire's USB song indexer silently
  // skips any file whose name contains it), then cap length — the Enspire also
  // drops very long names from the list. Trim trailing space/dot after slicing.
  const cleaned = (name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f&]/g, '_')
    .replace(/[ .]+$/, '')
    .slice(0, 60)
    .replace(/[ .]+$/, '')
  return cleaned || 'song'
}

// "Already added" list for a batch that skipped songs, or null when none were.
function skippedNote(names, what) {
  if (!names.length) return null
  return 'Skipped ' + names.length + ' ' + what + ' already queued, converted or in '
    + 'your library:\n\n' + names.join('\n')
}

async function writeInto(dir, filename, data) {
  const fh = await dir.getFileHandle(filename, { create: true })
  const w = await fh.createWritable()
  await w.write(data)
  await w.close()
}

export default function App() {
  const [tab, setTab] = useState('convert')
  const [jobs, setJobs] = useState([])
  const [openJobId, setOpenJobId] = useState(null)
  const [backendUp, setBackendUp] = useState(true)
  const [cleanAllBusy, setCleanAllBusy] = useState(null) // "3/15" while running
  const [selected, setSelected] = useState(function () { return new Set() })
  const [batch, setBatch] = useState(null) // null | { done, total, verb }
  const [batchResult, setBatchResult] = useState(null)
  // null | { mode: 'write'|'download', jobs: [...] } — the title editor shown
  // before an .hfe is built.
  const [diskPrompt, setDiskPrompt] = useState(null)
  // Blank-USB formatter. Opened from either tab's "no Gotek stick" dead end,
  // as well as from the Disk tab.
  const [prepareUsb, setPrepareUsb] = useState(false)
  const [search, setSearch] = useState('')
  // Play tab target: {jobId} (Convert song) or {libSong} (library song).
  // A fresh object per click so PlayerView re-targets even for the same song.
  const [playerInit, setPlayerInit] = useState(null)

  // ---- Sheet tab: PDF/MusicXML -> pedal + dynamics suggestions ----
  const [sheetJobs, setSheetJobs] = useState([])
  const [openSheetJobId, setOpenSheetJobId] = useState(null)
  const [sheetUploading, setSheetUploading] = useState(false)

  const refreshSheet = useCallback(async function () {
    try {
      setSheetJobs(await listSheetJobs())
    } catch (e) { /* backend blip — next refresh reconciles */ }
  }, [])

  useEffect(function () {
    refreshSheet()
    // PDF jobs run OMR in the background (can take a while), so poll like
    // the Convert tab does for its audio jobs.
    const t = setInterval(refreshSheet, 2000)
    return function () { clearInterval(t) }
  }, [refreshSheet])

  async function handleSheetFiles(files) {
    setSheetUploading(true)
    let lastId = null
    for (let i = 0; i < files.length; i++) {
      try {
        const job = await uploadSheet(files[i])
        lastId = job.id
      } catch (e) {
        alert('Upload failed: ' + e.message)
      }
    }
    setSheetUploading(false)
    if (lastId) setOpenSheetJobId(lastId)
    refreshSheet()
  }

  // ---- Accounts & the 5-song free tier ----
  const [user, setUser] = useState(null)
  const [account, setAccount] = useState(null) // { family, activated, conversions, remaining }
  const [authChecked, setAuthChecked] = useState(!firebaseReady) // no Firebase → no gate
  const [showActivation, setShowActivation] = useState(false)
  // {url, chapters, pianoOnly, includeVideo} while the album-split prompt
  // is open for a link whose video has chapter markers; null otherwise.
  const [splitPrompt, setSplitPrompt] = useState(null)
  // {url, title, entries, hasSingle, pianoOnly, includeVideo} while the
  // playlist prompt is open for a link that resolved to a playlist; null else.
  const [playlistPrompt, setPlaylistPrompt] = useState(null)
  const accountRef = useRef(null)
  // Consecutive failed job-list polls. The packaged backend (PyInstaller
  // onefile + torch/librosa imports) takes 15-40s to bind :8000 on launch,
  // and a heavy CPU-bound conversion can briefly stall a poll. Flipping to
  // "backend not reachable" on the very first failure made the Convert page
  // look broken on every launch. Only show the notice after a few misses in
  // a row, so a booting/busy backend rides through.
  const backendFailsRef = useRef(0)
  // Anchor for shift-click range selection of the song checkboxes (the last
  // box the user clicked without shift), like a file-manager list.
  const lastSelectedRef = useRef(null)
  const movingRef = useRef(false)
  // The folder chosen for the last bulk "copy to folder", so repeat copies can
  // skip the OS picker. { label, write } — see pickTargetFolder().
  const lastFolderRef = useRef(null)
  const [lastFolderLabel, setLastFolderLabel] = useState(null)
  useEffect(function () { accountRef.current = account }, [account])

  useEffect(function () {
    if (!firebaseReady) return undefined
    return onAuth(async function (u) {
      setUser(u)
      setAuthChecked(true)
      try { setAccount(u ? await getAccount(u) : null) } catch (e) { setAccount(null) }
    })
  }, [])

  const isFamily = account ? account.family : false

  // A conversion may proceed when there's no gate (Firebase off), the account is
  // family/activated, or a free credit remains — consuming one in that case.
  function consumeCredit() {
    if (!firebaseReady) return true
    const a = accountRef.current
    if (!a || a.family || a.activated) return true
    if (a.remaining <= 0) { setShowActivation(true); return false }
    const next = { ...a, conversions: a.conversions + 1, remaining: a.remaining - 1 }
    accountRef.current = next
    setAccount(next)
    recordConversion(user).catch(function () { /* best-effort counter */ })
    return true
  }

  async function reloadAccount() {
    if (user) { try { setAccount(await getAccount(user)) } catch (e) { /* keep */ } }
  }

  const refresh = useCallback(async function () {
    try {
      const items = await listJobs()
      setJobs(items)
      backendFailsRef.current = 0
      setBackendUp(true)
    } catch (e) {
      // ~30s (15 misses at the 2s poll) of grace before declaring it down. The
      // packaged backend (PyInstaller onefile + torch/librosa) can take 15-40s
      // to bind :8000 on a cold launch; a shorter grace flashed "not reachable"
      // for the rest of that boot even though nothing was wrong.
      backendFailsRef.current += 1
      if (backendFailsRef.current >= 15) setBackendUp(false)
    }
  }, [])

  useEffect(function () {
    refresh()
    const t = setInterval(function () {
      refresh()
    }, 2000)
    return function () { clearInterval(t) }
  }, [refresh])

  // A song already queued, converted or in the library is never added again
  // by accident: one file asks first, a multi-file drop skips those and says
  // which.
  async function handleFiles(files, pianoOnly) {
    const ctx = await dupContext(isFamily)
    for (let i = 0; i < files.length; i++) {
      const item = { title: files[i].name.replace(/\.[^.]+$/, '') }
      const dup = findDup(ctx, item)
      if (dup) {
        if (files.length > 1) { ctx.skipped.push(files[i].name); continue }
        if (!confirm('"' + (dup.title || item.title) + '" is ' + dupWhere(dup.where)
          + '. Convert it again anyway?')) continue
      }
      if (!consumeCredit()) break // free tier exhausted → activation modal
      try {
        await uploadMp3(files[i], pianoOnly)
        ctx.added.push(item)
      } catch (e) {
        alert('Upload failed: ' + e.message)
      }
    }
    refresh()
    const note = skippedNote(ctx.skipped, 'file(s)')
    if (note) alert(note)
  }

  // The single-video path (unchanged behavior): one job for the whole link.
  // opts.title: known video title, shown on the queued card right away.
  // opts.ctx: dupContext of a multi-job add. Copies already queued, converted
  // or in the library are then skipped without asking (named in
  // ctx.skipped); a lone add asks first instead. Returns false to stop a
  // batch, 'dup' for a skipped song.
  async function startUrlJob(url, pianoOnly, includeVideo, section, opts) {
    const o = opts || {}
    const item = {
      title: section ? section.name : (o.title || ''),
      sourceUrl: url,
      section: section ? [section.start, section.end] : null
    }
    const ctx = o.ctx || await dupContext(isFamily)
    const dup = findDup(ctx, item)
    if (dup) {
      if (o.ctx) {
        ctx.skipped.push(item.title || dup.title || url)
        return 'dup'
      }
      if (!confirm('"' + (dup.title || item.title || 'This song') + '" is '
        + dupWhere(dup.where) + '. Convert it again anyway?')) return 'dup'
    }
    if (!consumeCredit()) return false // free tier exhausted → activation modal
    try {
      await submitUrl(url, pianoOnly, includeVideo, section, o.title)
      ctx.added.push(item)
      // Keep a history of every converted link so the source video can be
      // found again later (see the Links tab). Best-effort — a Firebase blip
      // must not block the conversion that already started.
      if (firebaseReady) saveSourceUrl(url).catch(function () { /* best-effort */ })
    } catch (e) {
      alert('Could not start download: ' + e.message)
      return false
    }
    return true
  }

  async function handleUrl(url, pianoOnly, includeVideo) {
    // A link with list=… is (or contains) a playlist. Expand it first; if it
    // has ≥2 videos, offer to convert the whole thing. A watch?v=…&list=… link
    // also names one video, so the modal can offer "just this one" too.
    if (/[?&]list=/i.test(url)) {
      try {
        const pl = await probePlaylist(url)
        const entries = pl.entries || []
        if (entries.length >= 2) {
          setPlaylistPrompt({
            url, title: pl.title || '', entries,
            hasSingle: /[?&]v=/i.test(url), pianoOnly, includeVideo
          })
          return
        }
      } catch (e) { /* best-effort — fall through to the single-video path */ }
    }
    let chapters = []
    let title = ''
    try {
      const probe = await probeUrl(url)
      chapters = probe.chapters || []
      title = probe.title || ''
    } catch (e) { /* best-effort — a probe failure just skips the split offer */ }
    if (chapters.length >= 2) {
      setSplitPrompt({ url, title, chapters, pianoOnly, includeVideo })
      return
    }
    await startUrlJob(url, pianoOnly, includeVideo, null, { title })
    refresh()
  }

  async function handlePlaylistConfirm(selected) {
    const { pianoOnly, includeVideo } = playlistPrompt
    setPlaylistPrompt(null)
    // One whole-video job per entry, in playlist order. Each consumes a free
    // credit inside startUrlJob; the loop stops if the tier runs out. Videos
    // already queued, converted or in the library are skipped.
    const ctx = await dupContext(isFamily)
    for (let i = 0; i < selected.length; i++) {
      const ok = await startUrlJob(selected[i].url, pianoOnly, includeVideo,
        null, { title: selected[i].title, ctx })
      if (ok === false) break
    }
    refresh()
    const note = skippedNote(ctx.skipped, 'video(s)')
    if (note) alert(note)
  }

  async function handlePlaylistSingle() {
    // "Just this one video" — drop the list= context and convert the single
    // video the link names (which may itself carry chapter markers).
    const { url, pianoOnly, includeVideo } = playlistPrompt
    setPlaylistPrompt(null)
    const single = url.replace(/([?&])list=[^&]*/i, '$1').replace(/[?&]$/, '')
    await handleUrl(single, pianoOnly, includeVideo)
  }

  async function handleSplitConfirm(selected) {
    const { url, pianoOnly, includeVideo } = splitPrompt
    setSplitPrompt(null)
    const ctx = await dupContext(isFamily)
    for (let i = 0; i < selected.length; i++) {
      const ch = selected[i]
      const ok = await startUrlJob(url, pianoOnly, includeVideo, {
        start: ch.start, end: ch.end,
        name: ch.title || ('Track ' + (i + 1))
      }, { ctx })
      if (!ok) break // out of free credits or a submit failed — stop the batch
    }
    refresh()
    const note = skippedNote(ctx.skipped, 'track(s)')
    if (note) alert(note)
  }

  async function handleSplitSingle() {
    const { url, title, pianoOnly, includeVideo } = splitPrompt
    setSplitPrompt(null)
    await startUrlJob(url, pianoOnly, includeVideo, null, { title })
    refresh()
  }

  // Songs converted before the pipeline verified notes against the audio.
  // Library imports have no stem to check against, so they never qualify.
  const cleanable = jobs.filter(function (j) {
    return j.status === 'done' && j.pianoStem && !j.verified
  })

  async function handleCleanAll() {
    if (!confirm('Clean up ' + cleanable.length + ' song(s)? Removes ghost '
      + 'notes and trims over-held notes — about 20 seconds per song. '
      + 'Reset to original in the editor undoes it per song.')) return
    let ghosts = 0
    let trimmed = 0
    const failed = []
    for (let i = 0; i < cleanable.length; i++) {
      setCleanAllBusy((i + 1) + '/' + cleanable.length)
      try {
        const r = await verifyJob(cleanable[i].id)
        ghosts += r.ghostCount
        trimmed += r.trimmedCount
      } catch (e) {
        failed.push(cleanable[i].name)
      }
      refresh()
    }
    setCleanAllBusy(null)
    alert('Clean-up done: removed ' + ghosts + ' ghost notes, trimmed '
      + trimmed + ' over-held note endings across ' + (cleanable.length - failed.length)
      + ' songs.' + (failed.length ? ' Failed: ' + failed.join(', ') : ''))
  }

  // Library → editor: the imported job already lives in the backend, so jump
  // to Convert, open it, and refresh so it appears in the list.
  const handleEditFromLibrary = useCallback(async function (jobId) {
    setTab('convert')
    setOpenJobId(jobId)
    await refresh()
  }, [refresh])

  // Open the video-sync player targeting a Convert-tab job.
  const handlePlayJob = useCallback(function (jobId) {
    setPlayerInit({ jobId: jobId })
    setTab('play')
  }, [])

  // Open the player on a library song (played straight from its baked MIDI —
  // the library copy stays put, no import).
  const handleWatchFromLibrary = useCallback(function (song) {
    setPlayerInit({ libSong: song })
    setTab('play')
  }, [])

  // Save-to-library succeeded: the song now lives in the cloud library, so
  // drop the finished job off the Convert tab and collapse the editor.
  async function handleArchived(jobId) {
    try {
      await deleteJob(jobId)
    } catch (e) {
      // already gone / backend blip — refresh will reconcile
    }
    setOpenJobId(null)
    refresh()
  }

  const doneJobs = jobs.filter(function (j) { return j.status === 'done' })

  // Newest first (backend sorts oldest-first by creation time); the search
  // box narrows by name, case-insensitive.
  const shownJobs = jobs.slice().reverse().filter(function (j) {
    return !search ||
      (j.name || '').toLowerCase().includes(search.toLowerCase())
  })

  function toggleSelect(id, shift) {
    // Shift-click: select the contiguous run of finished songs between the
    // last-clicked box and this one, in the on-screen order (search/reverse
    // already applied to shownJobs). Matches how file managers range-select.
    if (shift && lastSelectedRef.current && lastSelectedRef.current !== id) {
      const order = shownJobs
        .filter(function (j) { return j.status === 'done' })
        .map(function (j) { return j.id })
      const a = order.indexOf(lastSelectedRef.current)
      const b = order.indexOf(id)
      if (a !== -1 && b !== -1) {
        const lo = Math.min(a, b)
        const hi = Math.max(a, b)
        setSelected(function (prev) {
          const next = new Set(prev)
          for (let i = lo; i <= hi; i++) next.add(order[i])
          return next
        })
        lastSelectedRef.current = id
        return
      }
    }
    setSelected(function (prev) {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    lastSelectedRef.current = id
  }

  function selectAllDone() {
    setSelected(new Set(doneJobs.map(function (j) { return j.id })))
  }

  function clearSelection() {
    setSelected(new Set())
  }

  function chosenJobs() {
    return jobs.filter(function (j) {
      return selected.has(j.id) && j.status === 'done'
    })
  }

  // A job's saved editor tuning, falling back to pipeline defaults for songs
  // never opened/tuned.
  function jobSettings(job) {
    return job.settings ? { ...DEFAULTS, ...job.settings } : DEFAULTS
  }

  // Open the OS folder browser (desktop shell) or the File System Access API
  // (browser) and return a { label, write(name, blob) } target, or null if the
  // user cancelled / the platform can't pick a folder. Unifies both shells so
  // callers don't branch, and so the choice can be cached for repeat copies.
  async function pickTargetFolder() {
    if (window.desktop) {
      const dirPath = await window.desktop.pickFolder()
      if (!dirPath) return null // cancelled
      return {
        label: dirPath.split(/[\\/]/).filter(Boolean).pop() || dirPath,
        write: async (name, blob) =>
          window.desktop.writeFile(dirPath, name, new Uint8Array(await blob.arrayBuffer()))
      }
    }
    if (!window.showDirectoryPicker) {
      alert('Your browser can\'t pick a folder. Use Chrome/Edge or the desktop app.')
      return null
    }
    let dir
    try {
      dir = await window.showDirectoryPicker({ mode: 'readwrite' })
    } catch (e) {
      if (e && e.name === 'AbortError') return null // user cancelled the picker
      alert('Could not open folder: ' + e.message)
      return null
    }
    return { label: dir.name, write: function (name, blob) { return writeInto(dir, name, blob) } }
  }

  // Copy every selected finished song (rendered .mid + accompaniment .mp3) into
  // a folder — typically the ENSPIRE USB stick. Runs in-browser: the MIDI/MP3
  // are fetched from the backend render endpoints. `reuse` skips the picker and
  // writes straight to the last folder used, for fast repeat copies.
  async function handleCopyToUsb(reuse) {
    const chosen = chosenJobs()
    if (!chosen.length) return
    // `native` unifies desktop + browser behind write(name, blob).
    let native
    if (reuse && lastFolderRef.current) {
      native = lastFolderRef.current
    } else {
      try {
        native = await pickTargetFolder()
      } catch (e) {
        alert('Could not open folder: ' + e.message)
        return
      }
      if (!native) return // cancelled / unsupported
      lastFolderRef.current = native
      setLastFolderLabel(native.label)
    }
    setBatchResult(null)
    setBatch({ done: 0, total: chosen.length, verb: 'Copying' })
    const errors = []
    let done = 0
    for (const job of chosen) {
      const base = fsSafe(job.name)
      try {
        const midiRes = await fetch(midiUrl(job.id, jobSettings(job)))
        if (!midiRes.ok) throw new Error('MIDI render failed (' + midiRes.status + ')')
        await native.write(base + '.mid', await midiRes.blob())
        if (job.accompaniment) {
          const mp3Res = await fetch(audioUrl(job.id, 'accompaniment'))
          if (!mp3Res.ok) throw new Error('MP3 fetch failed (' + mp3Res.status + ')')
          await native.write(base + ' (no piano).mp3', await mp3Res.blob())
        }
      } catch (e) {
        errors.push(job.name + ' — ' + (e.message || String(e)))
      }
      done++
      setBatch({ done: done, total: chosen.length, verb: 'Copying' })
    }
    setBatch(null)
    setBatchResult({ verb: 'Copied', ok: chosen.length - errors.length, total: chosen.length, errors: errors })
    clearSelection()
  }

  // Move every selected finished song to the cloud library (MIDI + accompaniment
  // MP3), then drop it from the Convert list so each song lives in one place.
  // The ref locks out a second click right away; without it, clicks during the
  // (slow) duplicate lookup each started their own move and saved every song
  // again.
  async function handleMoveToLibrary() {
    if (!firebaseReady || movingRef.current) return
    const chosen = chosenJobs()
    if (!chosen.length) return
    movingRef.current = true
    setBatch({ done: 0, total: chosen.length, verb: 'Moving' })
    try {
      await moveToLibrary(chosen)
    } finally {
      movingRef.current = false
      setBatch(null)
    }
  }

  async function moveToLibrary(chosen) {
    // Songs already in the library (same video, or same title for files) —
    // and a second selected copy of one song — stay in the Convert list
    // instead of being saved twice. Adding a deliberate extra copy is still
    // possible one song at a time from its editor, which asks first. A lookup
    // failure skips the check rather than blocking the move.
    let existing = []
    try { existing = await libraryList(isFamily) } catch (e) { /* dedupe best-effort */ }
    const toMove = []
    const skipped = []
    chosen.forEach(function (j) {
      const dup = existing.some(function (s) { return sameSong(s, j) })
        || toMove.some(function (m) { return sameSong(m, j) })
      if (dup) skipped.push(j.name)
      else toMove.push(j)
    })
    if (!toMove.length) {
      alert('All selected songs are already in the library — nothing moved.')
      return
    }
    if (!confirm('Move ' + toMove.length + ' song' + (toMove.length === 1 ? '' : 's') +
      ' to the library? They leave the Convert list. Renders use each song\'s ' +
      'saved editor tuning (defaults if never opened).' +
      (skipped.length
        ? '\n\nSkipping ' + skipped.length + ' already in your library (they stay ' +
          'in the Convert list):\n' + skipped.join('\n')
        : ''))) return
    setBatchResult(null)
    setBatch({ done: 0, total: toMove.length, verb: 'Moving' })
    const errors = []
    const mp3Failed = []
    let done = 0
    for (const job of toMove) {
      try {
        const b64 = await fetchMidiBase64(job.id, jobSettings(job))
        if (isFamily && b64.length > 900000) throw new Error('MIDI too large for cloud (>900KB)')
        let mp3Blob = null
        if (job.accompaniment) {
          try {
            const res = await fetch(audioUrl(job.id, 'accompaniment'))
            if (res.ok) mp3Blob = await res.blob()
          } catch (e) { /* archive MIDI-only if audio fetch fails */ }
        }
        // Videos are too big for the cloud: park the file in the backend's
        // local media folder (it would die with the job otherwise) and store
        // only its filename on the song.
        // The archive also reports how the baked MIDI lines up with the video
        // (measured now, while the job's source audio still exists).
        const settings = jobSettings(job)
        let localVideo = null
        let videoSync = {}
        if (job.videoFile) {
          try {
            const archived = await archiveVideo(job.id, settings.offsetMs)
            localVideo = archived.file
            videoSync = videoSyncFields(archived)
          } catch (e) { /* video archive best-effort — song still moves */ }
        }
        const songMeta = {
          title: job.name,
          noteCount: job.noteCount,
          pedalCount: job.pedalCount,
          settings: { ...settings, ...videoSync },
          midiBase64: b64,
          sourceUrl: job.sourceUrl || null,
          // album-split track: which chapter of the shared video it is
          sourceSection: job.section || null,
          localVideo: localVideo,
          videoIsBacking: job.videoFile === 'video_bg.mp4'
        }
        // Family → shared cloud library; customers → on-device local library.
        if (isFamily) {
          const r = await saveSong(songMeta, mp3Blob)
          if (mp3Blob && !r.mp3Uploaded) {
            mp3Failed.push(job.name + ' — ' + (r.mp3Error || 'unknown error'))
          }
        } else await localSave(songMeta, mp3Blob)
        await deleteJob(job.id)
        if (openJobId === job.id) setOpenJobId(null)
      } catch (e) {
        errors.push(job.name + ' — ' + (e.message || String(e)))
      }
      done++
      setBatch({ done: done, total: toMove.length, verb: 'Moving' })
    }
    setBatch(null)
    setBatchResult({ verb: 'Moved', ok: toMove.length - errors.length, total: toMove.length, errors: errors })
    if (mp3Failed.length) {
      // Usually Storage quota/permissions — the songs are saved MIDI-only.
      alert('These songs were saved to the library WITHOUT their MP3 (audio ' +
        'upload failed — check your Storage usage):\n\n' + mp3Failed.join('\n'))
    }
    clearSelection()
    refresh()
  }

  // Pack every selected finished song onto ONE floppy image (many songs per
  // Gotek slot, instead of one song per slot). Writes to the next free slot by
  // default, or a slot the user names — overwriting an occupied one on confirm.
  function handleBuildDisk() {
    const chosen = chosenJobs()
    if (!chosen.length) return
    setDiskPrompt({ mode: 'write', jobs: chosen })
  }

  async function writeDisk(chosen, titles, slot) {
    const ids = chosen.map(function (j) { return j.id })
    setBatchResult(null)
    setBatch({ done: 0, total: chosen.length, verb: 'Building' })
    try {
      let res
      try {
        res = await buildDiskFromJobs(ids, { slot: slot, titles: titles })
      } catch (e) {
        if (e.status === 409 &&
          confirm('Slot ' + slot + ' already holds a song. Overwrite it?')) {
          res = await buildDiskFromJobs(ids, {
            slot: slot, titles: titles, overwrite: true })
        } else {
          throw e
        }
      }
      setBatch(null)
      setBatchResult({
        verb: 'Wrote', ok: chosen.length, total: chosen.length, errors: [],
        note: 'onto slot ' + res.slot + ' (' + res.filename + '). '
          + 'Power-cycle the piano/emulator so it re-indexes, then pick disk '
          + res.slot + ' — all ' + chosen.length + ' songs are on it.'
      })
      clearSelection()
    } catch (e) {
      const msg = e.message || String(e)
      setBatch(null)
      setBatchResult({
        verb: 'Wrote', ok: 0, total: chosen.length, errors: [msg],
        // Nothing to write to: offer to build an emulator stick out of a
        // blank USB rather than dead-ending on the error.
        noStick: /no gotek/i.test(msg)
      })
    }
  }

  // Bulk-delete every selected finished song from the Convert list.
  async function handleBulkDelete() {
    const chosen = chosenJobs()
    if (!chosen.length) return
    if (!confirm('Delete ' + chosen.length + ' song' + (chosen.length === 1 ? '' : 's') +
      '? This can\'t be undone.')) return
    setBatchResult(null)
    setBatch({ done: 0, total: chosen.length, verb: 'Deleting' })
    const errors = []
    let done = 0
    for (const job of chosen) {
      try {
        await deleteJob(job.id)
        if (openJobId === job.id) setOpenJobId(null)
      } catch (e) {
        errors.push(job.name + ' — ' + (e.message || String(e)))
      }
      done++
      setBatch({ done: done, total: chosen.length, verb: 'Deleting' })
    }
    setBatch(null)
    setBatchResult({ verb: 'Deleted', ok: chosen.length - errors.length, total: chosen.length, errors: errors })
    clearSelection()
    refresh()
  }

  // Same multi-song floppy image, but hand back the .hfe file to save/drop on
  // the stick manually (no plugged-in Gotek required).
  function handleDownloadDisk() {
    const chosen = chosenJobs()
    if (!chosen.length) return
    setDiskPrompt({ mode: 'download', jobs: chosen })
  }

  async function downloadDisk(chosen, titles) {
    const ids = chosen.map(function (j) { return j.id })
    setBatchResult(null)
    setBatch({ done: 0, total: chosen.length, verb: 'Building' })
    try {
      const blob = await buildDiskFromJobs(ids, {
        download: true, titles: titles })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = 'PIANODISK.hfe'
      a.click()
      URL.revokeObjectURL(url)
      setBatch(null)
      setBatchResult({
        verb: 'Built', ok: chosen.length, total: chosen.length, errors: [],
        note: 'as PIANODISK.hfe — rename it DSKAxxxx.hfe on the stick to fill a slot.'
      })
      clearSelection()
    } catch (e) {
      setBatch(null)
      setBatchResult({
        verb: 'Built', ok: 0, total: chosen.length,
        errors: [e.message || String(e)]
      })
    }
  }

  // Auth gate: with Firebase on, require sign-in before the app is usable.
  if (firebaseReady && !authChecked) {
    return <div className="auth-wrap"><div className="meta">Loading…</div></div>
  }
  if (firebaseReady && !user) {
    return <AuthView />
  }

  return (
    <div>
      <h1><img src="./pianoforge.png" alt="PianoForge" className="logo" /></h1>

      {firebaseReady && user && (
        <div className="account-bar">
          <span className="acct-email">{user.email}</span>
          {account && account.family && <span className="acct-badge family">Family · unlimited</span>}
          {account && !account.family && (account.activated
            ? <span className="acct-badge activated">Activated · unlimited</span>
            : <span className="acct-badge">
                {account.remaining} free conversion{account.remaining === 1 ? '' : 's'} left
                <button className="linklike" onClick={function () { setShowActivation(true) }}> · Activate</button>
              </span>)}
          <button className="ghost acct-signout" onClick={function () { signOut() }}>Sign out</button>
        </div>
      )}

      {prepareUsb && (
        <UsbPrepareModal onClose={function () { setPrepareUsb(false) }} />
      )}

      <div className="tabs">
        <button
          className={tab === 'convert' ? 'active' : ''}
          onClick={function () { setTab('convert') }}
        >Convert</button>
        <button
          className={tab === 'library' ? 'active' : ''}
          onClick={function () { setTab('library') }}
        >Library</button>
        <button
          className={tab === 'play' ? 'active' : ''}
          onClick={function () { setTab('play') }}
        >Play</button>
        <button
          className={tab === 'disk' ? 'active' : ''}
          onClick={function () { setTab('disk') }}
        >Disk</button>
        <button
          className={tab === 'links' ? 'active' : ''}
          onClick={function () { setTab('links') }}
        >Links</button>
        <button
          className={tab === 'sheet' ? 'active' : ''}
          onClick={function () { setTab('sheet') }}
        >Sheet</button>
      </div>

      {tab === 'convert' && (
        <div>
          {!backendUp && (
            <div className="notice warn">
              Backend not reachable. Start it with <code>run-backend.cmd</code> (or
              <code> uvicorn app.main:app --port 8000</code> in backend/).
            </div>
          )}
          <UploadZone onFiles={handleFiles} onUrl={handleUrl} />
          {splitPrompt && (
            <ChapterSplitModal
              title={splitPrompt.title || 'This link'}
              chapters={splitPrompt.chapters}
              remainingCredits={
                firebaseReady && account && !account.family && !account.activated
                  ? account.remaining : null
              }
              onConfirm={handleSplitConfirm}
              onSingle={handleSplitSingle}
              onCancel={function () { setSplitPrompt(null) }}
            />
          )}
          {playlistPrompt && (
            <PlaylistModal
              title={playlistPrompt.title}
              entries={playlistPrompt.entries}
              hasSingle={playlistPrompt.hasSingle}
              remainingCredits={
                firebaseReady && account && !account.family && !account.activated
                  ? account.remaining : null
              }
              onConfirm={handlePlaylistConfirm}
              onSingle={handlePlaylistSingle}
              onCancel={function () { setPlaylistPrompt(null) }}
            />
          )}
          {diskPrompt && (
            <DiskTitlesModal
              mode={diskPrompt.mode}
              items={diskPrompt.jobs.map(function (j) {
                return { key: j.id, title: j.name || 'Song' }
              })}
              onCancel={function () { setDiskPrompt(null) }}
              onConfirm={async function (r) {
                const jobs = diskPrompt.jobs
                const mode = diskPrompt.mode
                setDiskPrompt(null)
                if (mode === 'write') await writeDisk(jobs, r.titles, r.slot)
                else await downloadDisk(jobs, r.titles)
              }}
            />
          )}

          {doneJobs.length > 0 && (
            <div className="lib-select-bar">
              <button className="ghost" onClick={selectAllDone}>
                Select all ({doneJobs.length})
              </button>
              {selected.size > 0 && (
                <button className="ghost" onClick={clearSelection}>Clear</button>
              )}
              <span className="meta">{selected.size} selected</span>
              <button
                className="primary"
                disabled={selected.size === 0 || Boolean(batch)}
                title="Pick a folder (USB stick or anywhere) and copy every selected song's MIDI + accompaniment into it."
                onClick={function () { handleCopyToUsb(false) }}
              >
                {batch && batch.verb === 'Copying'
                  ? 'Copying ' + batch.done + '/' + batch.total + '…'
                  : '💾 Copy ' + (selected.size || '') + ' to folder…'}
              </button>
              {lastFolderLabel && (
                <button
                  className="ghost"
                  disabled={selected.size === 0 || Boolean(batch)}
                  title={'Copy straight into "' + lastFolderLabel + '" again — no folder picker.'}
                  onClick={function () { handleCopyToUsb(true) }}
                >
                  ↪ Copy to {lastFolderLabel}
                </button>
              )}
              <button
                className="primary"
                disabled={selected.size === 0 || Boolean(batch)}
                title="Pack every selected song onto ONE 1995-Disklavier floppy slot (Gotek). One slot then holds many songs."
                onClick={handleBuildDisk}
              >
                {batch && batch.verb === 'Building'
                  ? 'Building disk…'
                  : '💿 Build 1 floppy (' + (selected.size || '') + ' songs)'}
              </button>
              <button
                className="ghost"
                disabled={selected.size === 0 || Boolean(batch)}
                title="Download the combined floppy image (.hfe) to drop on the stick yourself — no plugged-in Gotek needed."
                onClick={handleDownloadDisk}
              >⬇ .hfe</button>
              {firebaseReady && (
                <button
                  className="primary"
                  disabled={selected.size === 0 || Boolean(batch)}
                  onClick={handleMoveToLibrary}
                >
                  {batch && batch.verb === 'Moving'
                    ? 'Moving ' + batch.done + '/' + batch.total + '…'
                    : (isFamily ? '☁ Move ' : '📁 Move ') + (selected.size || '') + ' to library'}
                </button>
              )}
              <button
                className="ghost danger"
                disabled={selected.size === 0 || Boolean(batch)}
                onClick={handleBulkDelete}
              >
                {batch && batch.verb === 'Deleting'
                  ? 'Deleting ' + batch.done + '/' + batch.total + '…'
                  : '🗑 Delete ' + (selected.size || '') + ' song' + (selected.size === 1 ? '' : 's')}
              </button>
            </div>
          )}

          {batchResult && (
            <div className="notice" style={{
              borderColor: batchResult.errors.length ? 'var(--red, #c0392b)' : 'var(--green)'
            }}>
              ✓ {batchResult.verb} <strong>{batchResult.ok}/{batchResult.total}</strong> song
              {batchResult.total === 1 ? '' : 's'}
              {batchResult.note ? ' ' + batchResult.note : '.'}
              {batchResult.errors.length > 0 && (
                <div style={{ marginTop: 6 }}>
                  Failed: {batchResult.errors.join('; ')}
                </div>
              )}
              {batchResult.noStick && (
                <div style={{ marginTop: 8 }}>
                  <button className="primary"
                    onClick={function () { setPrepareUsb(true) }}>
                    🖫 Prepare a blank USB
                  </button>
                  <span className="meta" style={{ marginLeft: 8 }}>
                    Turns an empty FAT32 stick into an emulator stick the piano
                    reads, then try the write again.
                  </span>
                </div>
              )}
            </div>
          )}

          {cleanable.length > 0 && (
            <div className="row" style={{ margin: '12px 0' }}>
              <button disabled={!!cleanAllBusy} onClick={handleCleanAll}>
                {cleanAllBusy
                  ? 'Cleaning ' + cleanAllBusy + '…'
                  : '✨ Clean up ' + cleanable.length + ' song'
                    + (cleanable.length === 1 ? '' : 's')
                    + ' — remove ghost notes, fix held notes'}
              </button>
            </div>
          )}
          {jobs.length > 3 && (
            <input
              type="text"
              className="url-input"
              style={{ width: '100%', margin: '10px 0 4px', boxSizing: 'border-box' }}
              placeholder="🔍 Search songs by name…"
              value={search}
              onChange={function (e) { setSearch(e.target.value) }}
            />
          )}
          {shownJobs.map(function (job) {
            const isOpen = openJobId === job.id
            return (
              <div key={job.id} className={isOpen ? 'job-open' : ''}>
                <JobCard
                  job={job}
                  open={isOpen}
                  onToggle={function () {
                    setOpenJobId(isOpen ? null : job.id)
                  }}
                  onDeleted={refresh}
                  onCleaned={refresh}
                  onRenamed={refresh}
                  selected={selected.has(job.id)}
                  onSelectToggle={toggleSelect}
                />
                {isOpen && job.status === 'done' && (
                  <ResultView
                    job={job}
                    firebaseReady={firebaseReady}
                    isFamily={isFamily}
                    onArchived={handleArchived}
                    onPlayVideo={handlePlayJob}
                  />
                )}
              </div>
            )
          })}
        </div>
      )}

      {tab === 'library' && (
        isFamily
          ? <LibraryView onEdit={handleEditFromLibrary} onWatch={handleWatchFromLibrary} />
          : <LocalLibraryView onWatch={handleWatchFromLibrary} />
      )}

      {tab === 'play' && (
        <PlayerView jobs={jobs} initial={playerInit} isFamily={isFamily}
          loadLibrary={isFamily ? (firebaseReady ? listSongs : null) : localList} />
      )}

      {tab === 'disk' && (
        <GotekView
          jobs={doneJobs}
          loadLibrary={isFamily ? listSongs : localList}
          onEditJob={handleEditFromLibrary} />
      )}

      {tab === 'links' && <SourcesView />}

      {tab === 'sheet' && (
        <div>
          {!backendUp && (
            <div className="notice warn">
              Backend not reachable. Start it with <code>run-backend.cmd</code> (or
              <code> uvicorn app.main:app --port 8000</code> in backend/).
            </div>
          )}
          <SheetUploadZone onFiles={handleSheetFiles} />
          {sheetUploading && <div className="meta">Uploading…</div>}
          {sheetJobs.slice().reverse().map(function (job) {
            const isOpen = openSheetJobId === job.id
            return (
              <div key={job.id}>
                <SheetJobCard
                  job={job}
                  open={isOpen}
                  onToggle={function () { setOpenSheetJobId(isOpen ? null : job.id) }}
                  onDeleted={function () {
                    if (isOpen) setOpenSheetJobId(null)
                    refreshSheet()
                  }}
                />
                {isOpen && (
                  <SheetResultView
                    job={job}
                    onChanged={refreshSheet}
                    onOpenSong={function (songJob) {
                      // Land in the piano-roll editor: the new job is a
                      // finished Convert-tab job, so open its card there.
                      setTab('convert')
                      setOpenJobId(songJob.id)
                      refresh()
                    }}
                  />
                )}
              </div>
            )
          })}
        </div>
      )}

      {showActivation && (
        <ActivationModal
          reason="limit"
          onActivated={function () { setShowActivation(false); reloadAccount() }}
          onClose={function () { setShowActivation(false) }}
        />
      )}
    </div>
  )
}
