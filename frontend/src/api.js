// Dev (vite server): '/api' is proxied to the backend on :8000. Packaged app
// (loaded via file://, no proxy): hit the local backend directly.
const BASE = (typeof location !== 'undefined' && location.protocol === 'file:')
  ? 'http://127.0.0.1:8000/api'
  : '/api'

export async function uploadMp3(file, pianoOnly) {
  const form = new FormData()
  form.append('file', file)
  form.append('piano_only', pianoOnly ? 'true' : 'false')
  const res = await fetch(BASE + '/jobs', { method: 'POST', body: form })
  if (!res.ok) throw new Error('Upload failed (' + res.status + ')')
  return res.json()
}

// section: { start, end, name } to download only one chapter of a video
// that has an album's worth of chapter markers on it (see probeUrl).
// title: the video's title if already known (probe / playlist listing), so
// the queued job card shows it before the download starts.
export async function submitUrl(url, pianoOnly, includeVideo, section, title) {
  const body = {
    url: url, pianoOnly: pianoOnly, includeVideo: Boolean(includeVideo)
  }
  if (title) body.title = title
  if (section) {
    body.sectionStart = section.start
    body.sectionEnd = section.end
    body.trackName = section.name
  }
  const res = await fetch(BASE + '/jobs/url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.detail || 'Fetch failed')
  return data
}

// Look up a link's chapter markers without downloading anything, so the UI
// can offer to split an album-as-one-video into per-track jobs.
export async function probeUrl(url) {
  const res = await fetch(BASE + '/probe-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: url })
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.detail || 'Could not read that link')
  return data
}

// Expand a playlist link into its videos (title + per-video URL) without
// downloading anything, so the UI can offer to convert the whole playlist as
// one job per video. entries is [] when the link isn't a playlist.
export async function probePlaylist(url) {
  const res = await fetch(BASE + '/probe-playlist', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: url })
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.detail || 'Could not read that link')
  return data
}

// Re-open a library song in the editor: the backend decodes its baked MIDI
// back into editable events and returns a finished, MIDI-only job. settings
// (the sliders the song was archived with) let the backend invert the
// velocity mapping so re-exports don't compress the dynamic range.
export async function importFromLibrary(name, midiBase64, settings) {
  const res = await fetch(BASE + '/jobs/from-library', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: name, midiBase64: midiBase64, settings: settings || null
    })
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.detail || 'Import failed')
  return data
}

export async function listJobs() {
  // Timeout so a hung request (backend still booting, or pegged mid-
  // conversion) rejects instead of stalling the 2s poll indefinitely.
  const res = await fetch(BASE + '/jobs', { signal: AbortSignal.timeout(8000) })
  if (!res.ok) throw new Error('Failed to list jobs')
  return res.json()
}

export async function getJob(id) {
  const res = await fetch(BASE + '/jobs/' + id)
  if (!res.ok) throw new Error('Job not found')
  return res.json()
}

export async function deleteJob(id) {
  const res = await fetch(BASE + '/jobs/' + id, { method: 'DELETE' })
  // 404 = the job is already gone, which is what a delete wants.
  if (res.status === 404) return { ok: true }
  if (!res.ok) throw new Error('Delete failed (' + res.status + ')')
  return res.json()
}

export async function getEvents(id) {
  // no-store: after a trim/reset the backend rewrites events.json; a cached
  // response would show the pre-trim (dead-space) version.
  const res = await fetch(BASE + '/jobs/' + id + '/events', { cache: 'no-store' })
  if (!res.ok) throw new Error('Events not ready')
  return res.json()
}

export async function saveEvents(id, events) {
  // strip editor-only _id fields before sending
  const notes = []
  for (let i = 0; i < events.notes.length; i++) {
    const n = events.notes[i]
    notes.push({
      onset: n.onset, offset: n.offset,
      pitch: n.pitch, velocity: n.velocity
    })
  }
  const pedals = []
  for (let i = 0; i < events.pedals.length; i++) {
    const p = events.pedals[i]
    pedals.push({ onset: p.onset, offset: p.offset })
  }
  const res = await fetch(BASE + '/jobs/' + id + '/events', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ notes: notes, pedals: pedals })
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.detail || 'Save failed')
  return data
}

// Re-check a finished song's notes against its piano stem (ghost-note
// removal + held-note trimming) — for songs converted before the pipeline
// ran this pass itself. Safe to run once per song; a repeat finds nothing.
export async function verifyJob(id) {
  const res = await fetch(BASE + '/jobs/' + id + '/verify', { method: 'POST' })
  const data = await res.json()
  if (!res.ok) throw new Error(data.detail || 'Clean-up failed')
  return data
}

// Persist the export sliders on the job so bulk USB-copy / library-move can
// render each song as tuned. Best-effort — callers ignore failures.
export async function saveJobSettings(id, settings) {
  const res = await fetch(BASE + '/jobs/' + id + '/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settings)
  })
  if (!res.ok) throw new Error('Settings save failed')
  return res.json()
}

export async function renameJob(id, name) {
  const res = await fetch(BASE + '/jobs/' + id + '/name', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: name })
  })
  if (!res.ok) {
    const data = await res.json().catch(function () { return {} })
    throw new Error(data.detail || 'Rename failed')
  }
  return res.json()
}

export async function resetEvents(id) {
  const res = await fetch(BASE + '/jobs/' + id + '/events/reset', {
    method: 'POST'
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.detail || 'Reset failed')
  return data
}

export function midiUrl(id, settings) {
  const params = new URLSearchParams({
    vel_min: String(settings.velMin),
    vel_max: String(settings.velMax),
    gamma: String(settings.gamma),
    offset_ms: String(settings.offsetMs),
    pedal: settings.pedal ? 'true' : 'false',
    release_ms: String(settings.releaseMs),
    cap_sustain: settings.capSustain ? 'true' : 'false',
    vol_pct: String(settings.volPct != null ? settings.volPct : 100)
  })
  return BASE + '/jobs/' + id + '/midi?' + params.toString()
}

export function audioUrl(id, which) {
  return BASE + '/jobs/' + id + '/audio/' + which
}

// Set start/end trim (seconds, original timeline). Backend re-encodes the
// accompaniment MP3 and every export honors the same window, keeping sync.
export async function trimJob(id, trimStart, trimEnd) {
  const params = new URLSearchParams({ trim_start: String(trimStart) })
  if (trimEnd != null) params.set('trim_end', String(trimEnd))
  const res = await fetch(BASE + '/jobs/' + id + '/trim?' + params.toString(), {
    method: 'POST'
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.detail || 'Trim failed')
  return data
}

export function hfeUrl(id, settings) {
  const params = new URLSearchParams({
    vel_min: String(settings.velMin),
    vel_max: String(settings.velMax),
    gamma: String(settings.gamma),
    offset_ms: String(settings.offsetMs),
    pedal: settings.pedal ? 'true' : 'false',
    release_ms: String(settings.releaseMs),
    cap_sustain: settings.capSustain ? 'true' : 'false',
    vol_pct: String(settings.volPct != null ? settings.volPct : 100)
  })
  return BASE + '/jobs/' + id + '/hfe?' + params.toString()
}

export async function getDrives() {
  const res = await fetch(BASE + '/drives')
  if (!res.ok) throw new Error('Drive listing failed')
  return res.json()
}

export async function exportToDrive(id, kind, dest, settings) {
  const params = new URLSearchParams({
    kind: kind,
    dest: dest,
    vel_min: String(settings.velMin),
    vel_max: String(settings.velMax),
    gamma: String(settings.gamma),
    offset_ms: String(settings.offsetMs),
    pedal: settings.pedal ? 'true' : 'false',
    release_ms: String(settings.releaseMs),
    cap_sustain: settings.capSustain ? 'true' : 'false',
    vol_pct: String(settings.volPct != null ? settings.volPct : 100)
  })
  const res = await fetch(BASE + '/jobs/' + id + '/export?' + params.toString(), {
    method: 'POST'
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.detail || 'Export failed')
  return data
}

// Full contents of the Gotek stick: every slot with the songs on it. Backend
// decodes each disk's FAT/PIANODIR, so a big stick takes a few seconds.
export async function getGotekCatalog() {
  const res = await fetch(BASE + '/gotek/catalog')
  if (!res.ok) throw new Error('Gotek scan failed (' + res.status + ')')
  return res.json()
}

export async function getUsbStatus() {
  const res = await fetch(BASE + '/usb')
  if (!res.ok) throw new Error('USB status failed')
  return res.json()
}

// --- Preparing a blank stick as a Gotek/Nalbantov emulator stick ----------
// A new USB is just empty FAT32; the piano sees nothing until the HxC config
// and a blank DSKAxxxx.hfe per slot are on it. Writing ~2GB takes minutes, so
// the backend runs it on a thread and we poll.

// Dry run. Returns { ok, blockers[], warnings[], needsForce, ... } — warnings
// list data that would be destroyed, and require force on the real call.
export async function checkUsbPrepare(drive, slots) {
  const params = new URLSearchParams({ drive: drive, slots: String(slots) })
  const res = await fetch(BASE + '/usb/prepare/check?' + params.toString())
  const data = await res.json().catch(function () { return {} })
  if (!res.ok) throw new Error(data.detail || 'USB check failed')
  return data
}

export async function startUsbPrepare(drive, slots, force) {
  const res = await fetch(BASE + '/usb/prepare', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ drive: drive, slots: slots, force: Boolean(force) })
  })
  const data = await res.json().catch(function () { return {} })
  if (!res.ok) {
    const err = new Error(data.detail || 'USB prepare failed')
    err.status = res.status
    throw err
  }
  return data
}

export async function getUsbPrepareStatus() {
  const res = await fetch(BASE + '/usb/prepare/status')
  if (!res.ok) throw new Error('USB prepare status failed')
  return res.json()
}

export async function cancelUsbPrepare() {
  const res = await fetch(BASE + '/usb/prepare/cancel', { method: 'POST' })
  if (!res.ok) throw new Error('Cancel failed')
  return res.json()
}

export async function saveToUsb(id, settings) {
  const params = new URLSearchParams({
    vel_min: String(settings.velMin),
    vel_max: String(settings.velMax),
    gamma: String(settings.gamma),
    offset_ms: String(settings.offsetMs),
    pedal: settings.pedal ? 'true' : 'false',
    release_ms: String(settings.releaseMs),
    cap_sustain: settings.capSustain ? 'true' : 'false',
    vol_pct: String(settings.volPct != null ? settings.volPct : 100)
  })
  const res = await fetch(BASE + '/jobs/' + id + '/usb?' + params.toString(), {
    method: 'POST'
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.detail || 'USB save failed')
  return data
}

export function eseqUrl(id, settings) {
  const params = new URLSearchParams({
    vel_min: String(settings.velMin),
    vel_max: String(settings.velMax),
    gamma: String(settings.gamma),
    offset_ms: String(settings.offsetMs),
    pedal: settings.pedal ? 'true' : 'false',
    release_ms: String(settings.releaseMs),
    cap_sustain: settings.capSustain ? 'true' : 'false',
    vol_pct: String(settings.volPct != null ? settings.volPct : 100)
  })
  return BASE + '/jobs/' + id + '/eseq?' + params.toString()
}

// Video kept with a conversion (URL fetch with "include video" or an
// uploaded video file), streamed with Range support so seeking works.
export function jobVideoUrl(id) {
  return BASE + '/jobs/' + id + '/video'
}

// Archived video in the backend's local media folder (library songs).
export function mediaVideoUrl(name) {
  return BASE + '/media/' + encodeURIComponent(name)
}

// Videos in the local media folder: [{ name, size }].
export async function listMedia() {
  const res = await fetch(BASE + '/media')
  const data = await res.json()
  if (!res.ok) throw new Error(data.detail || 'Could not list videos')
  return data.files || []
}

// Delete one archived video file (the song keeps its audio and MIDI).
export async function deleteMedia(name) {
  const res = await fetch(BASE + '/media/' + encodeURIComponent(name), { method: 'DELETE' })
  const data = await res.json().catch(function () { return {} })
  if (!res.ok) throw new Error(data.detail || 'Could not delete the video')
  return data
}

// Delete the video kept with a Convert-tab song.
export async function deleteJobVideo(id) {
  const res = await fetch(BASE + '/jobs/' + id + '/video', { method: 'DELETE' })
  const data = await res.json().catch(function () { return {} })
  if (!res.ok) throw new Error(data.detail || 'Could not delete the video')
  return data
}

// Move a job's kept video into the local media folder before the job is
// deleted (move-to-library). offsetMs = the export offset the library MIDI is
// baked with. Returns { file, videoStartSec, videoAlignMs, ... } — store them
// on the song (see videoSyncFields) so the Play tab lines the baked MIDI up
// with the video without re-measuring.
export async function archiveVideo(id, offsetMs) {
  const res = await fetch(BASE + '/jobs/' + id + '/archive-video?offset_ms=' +
    encodeURIComponent(offsetMs || 0), { method: 'POST' })
  const data = await res.json()
  if (!res.ok) throw new Error(data.detail || 'Video archive failed')
  return data
}

// The settings keys a library song keeps for the Play tab, from an
// archiveVideo() result: where MIDI time 0 sits in the video, and the measured
// residual on top. Merged into the song's `settings`.
export function videoSyncFields(archived) {
  if (!archived) return {}
  const out = {}
  if (archived.videoStartSec != null) out.videoStartSec = archived.videoStartSec
  if (archived.videoAlignMs != null) out.videoAlignMs = archived.videoAlignMs
  return out
}

// Decode a library song's baked MIDI into note/pedal events for the
// video-sync player — no throwaway job, the library copy stays put.
export async function decodeMidi(midiBase64) {
  const res = await fetch(BASE + '/midi/decode', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ midiBase64: midiBase64 })
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.detail || 'MIDI decode failed')
  return data
}

// Turn a library song's stored MIDI down by volPct (1-100) without touching
// its timing/dynamics shape — used by the "copy to USB folder" path so an
// ENSPIRE .mid drops in step with its accompaniment. Returns scaled base64.
export async function scaleMidi(midiBase64, volPct) {
  if (volPct == null || volPct >= 100) return midiBase64
  const res = await fetch(BASE + '/midi/scale', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ midiBase64: midiBase64, volPct: volPct })
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.detail || 'MIDI volume scale failed')
  return data.midiBase64
}

// Volume (1-100) a library song's accompaniment MP3 must be written at to
// match its piano. The song's own volume slider (settings.volPct) was baked
// into its stored MIDI's velocities at save time, but the stored MP3 is the
// untouched full-volume accompaniment — so the MP3 needs song x bulk, while
// the MIDI only needs the bulk drop on top.
export function libraryMp3Vol(song, bulkVol) {
  const own = song && song.settings && song.settings.volPct != null
    ? Number(song.settings.volPct) : 100
  const bulk = bulkVol != null ? Number(bulkVol) : 100
  return Math.max(1, Math.min(100, own * bulk / 100))
}

// Run a song's MIDI to the end of its accompaniment. The ENSPIRE ends a song
// (and starts the next) at the MIDI's End-of-Track, so a MIDI that stops at the
// last piano note cuts the backing's outro off mid-phrase. Library songs baked
// before renders did this themselves get it here, at copy time, from the exact
// MP3 being written beside them. Returns padded base64 (events untouched).
// Best effort: any failure hands back the MIDI unchanged.
export async function fitMidiToAudio(midiBase64, audioBlob) {
  try {
    const fd = new FormData()
    fd.append('midi_base64', midiBase64)
    fd.append('audio', audioBlob, 'accompaniment.mp3')
    const res = await fetch(BASE + '/midi/fit-to-audio', { method: 'POST', body: fd })
    const data = await res.json()
    if (!res.ok) throw new Error(data.detail || 'MIDI length fix failed')
    return data.midiBase64
  } catch (e) {
    console.warn('fitMidiToAudio: copying MIDI unchanged —', e)
    return midiBase64
  }
}

// Attenuate an mp3 Blob by volPct (1-100) via the backend (ffmpeg). Returns a
// new Blob. At full volume the original blob is returned untouched.
export async function applyMp3Gain(blob, volPct) {
  if (volPct == null || volPct >= 100) return blob
  const fd = new FormData()
  fd.append('file', blob, 'in.mp3')
  fd.append('vol_pct', String(volPct))
  const res = await fetch(BASE + '/audio/gain', { method: 'POST', body: fd })
  if (!res.ok) {
    let msg = 'Audio volume failed'
    try { msg = (await res.json()).detail || msg } catch (e) { /* non-JSON */ }
    throw new Error(msg)
  }
  return res.blob()
}

// Auto-sync (job video): matches the kept video's audio against the audio the
// notes were transcribed from (exact), falling back to a pitch-aware note
// match. The backend caches the result on the job; force re-measures.
// Returns { offsetMs, confidence (0..1), method: 'audio'|'midi' }.
export async function autoSyncJob(id, force) {
  const res = await fetch(BASE + '/jobs/' + id + '/auto-sync' +
    (force ? '?force=true' : ''), { method: 'POST' })
  const data = await res.json()
  if (!res.ok) throw new Error(data.detail || 'Auto-sync failed')
  return data
}

// Auto-sync (library song): archived video + baked MIDI. Pass the song's
// accompaniment MP3 (audioBlob) whenever there is one — it is the same audio as
// a backing-track video, so the match is exact; without it the note match
// searches ±searchSec. startSec = where the caller places MIDI time 0 in the
// video; the returned offsetMs is what to add on top.
export async function autoSyncMedia(opts) {
  const fd = new FormData()
  fd.append('filename', opts.filename)
  fd.append('midi_base64', opts.midiBase64)
  fd.append('offset_ms', String(opts.offsetMs || 0))
  fd.append('start_sec', String(opts.startSec || 0))
  fd.append('search_sec', String(opts.searchSec || 20))
  if (opts.audioBlob) fd.append('audio', opts.audioBlob, 'accompaniment.mp3')
  const res = await fetch(BASE + '/media/auto-sync', { method: 'POST', body: fd })
  const data = await res.json()
  if (!res.ok) throw new Error(data.detail || 'Auto-sync failed')
  return data
}

// --- Multi-song floppy disk (many songs per Gotek slot) -------------------
// One slot = one .hfe = one 720K floppy. These pack several songs onto it.
// `opts`: { slot, overwrite, download }. Save actions return JSON
// { drive, slot, filename }; a 409 (slot occupied) throws an Error whose
// .status is 409 so the caller can offer to overwrite.

async function postDisk(path, body) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  return res
}

async function saveDiskResult(res) {
  const data = await res.json().catch(function () { return {} })
  if (!res.ok) {
    const err = new Error(data.detail || 'Disk build failed')
    err.status = res.status
    throw err
  }
  return data
}

// Build one floppy from converted jobs. jobIds render in the given order
// (song 01, 02, …). Pass { download: true } to get the .hfe as a Blob.
// `opts.titles` (same order/length) renames the songs on the piano's display
// without touching the job names.
export async function buildDiskFromJobs(jobIds, opts) {
  const o = opts || {}
  const res = await postDisk('/disk/build', {
    jobIds: jobIds, titles: o.titles || null,
    slot: o.slot != null ? o.slot : null,
    overwrite: Boolean(o.overwrite), download: Boolean(o.download),
    volPct: o.volPct != null ? o.volPct : null
  })
  if (o.download) {
    if (!res.ok) throw await saveDiskResult(res)
    return res.blob()
  }
  return saveDiskResult(res)
}

// Build one floppy from library songs. `songs`: [{ name, midiBase64, settings }].
export async function buildDiskFromLibrary(songs, opts) {
  const o = opts || {}
  const res = await postDisk('/disk/build-midi', {
    songs: songs, slot: o.slot != null ? o.slot : null,
    overwrite: Boolean(o.overwrite), download: Boolean(o.download),
    volPct: o.volPct != null ? o.volPct : null
  })
  if (o.download) {
    if (!res.ok) throw await saveDiskResult(res)
    return res.blob()
  }
  return saveDiskResult(res)
}

// --- Editing an existing slot's songs (reorder / delete / rename / add) ---
// One slot = one floppy that may hold many songs. These read a slot's song
// list with full fidelity and rebuild it from an edited list.

// Song titles + DOS names on one slot, in play order. Slower than the catalog
// scan (full-decodes every track), so only called when a slot is opened.
export async function getSlotSongs(slot) {
  const res = await fetch(BASE + '/gotek/slot/' + slot)
  const data = await res.json().catch(function () { return {} })
  if (!res.ok) throw new Error(data.detail || 'Slot read failed')
  return data
}

// Rebuild a slot from an edited song list. `songs` is the final play order,
// each item one of:
//   { source: 'keep', index, title? }            keep a song already on the slot
//   { source: 'job', jobId, title? }             add a converted job
//   { source: 'library', name, midiBase64, settings, title? }  add a library song
//   { source: 'midi', name, midiBase64, title? }  add a MIDI file from disk
// An empty list clears the slot. Overwrites the slot in place.
export async function rewriteSlot(slot, songs) {
  const res = await postDisk('/gotek/slot/rewrite', { slot: slot, songs: songs })
  return saveDiskResult(res)
}

// Preflight a MIDI file picked off the hard drive / a USB stick before it is
// written to a floppy: what the piano would actually play, and what had to be
// dropped (drum track, notes outside the 88 keys) to get there.
export async function inspectMidi(name, midiBase64) {
  const res = await fetch(BASE + '/midi/inspect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: name, midiBase64: midiBase64 })
  })
  const data = await res.json().catch(function () { return {} })
  if (!res.ok) throw new Error(data.detail || 'Could not read that MIDI file')
  return data
}

// Pull one song off a slot into the app: decodes its E-SEQ data back into
// notes/pedals and returns a finished, MIDI-only job (same shape as
// importFromLibrary) that opens straight in the editor.
export async function importSongFromDisk(slot, index) {
  const res = await fetch(BASE + '/gotek/slot/' + slot + '/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ index: index })
  })
  const data = await res.json().catch(function () { return {} })
  if (!res.ok) throw new Error(data.detail || 'Import failed')
  return data
}

// --- Sheet music (PDF/MusicXML -> pedal + dynamics suggestions) ----------

export async function uploadSheet(file) {
  const form = new FormData()
  form.append('file', file)
  const res = await fetch(BASE + '/sheet-jobs', { method: 'POST', body: form })
  if (!res.ok) throw new Error('Upload failed (' + res.status + ')')
  return res.json()
}

export async function listSheetJobs() {
  const res = await fetch(BASE + '/sheet-jobs')
  if (!res.ok) throw new Error('Failed to list sheet jobs')
  return res.json()
}

export async function deleteSheetJob(id) {
  const res = await fetch(BASE + '/sheet-jobs/' + id, { method: 'DELETE' })
  if (!res.ok) throw new Error('Delete failed')
  return res.json()
}

// Convert a finished sheet job's score into a playable note-events job
// (same finished-job shape as importFromLibrary) that opens straight in
// the piano-roll editor on the Convert tab.
export async function sheetToSong(id) {
  const res = await fetch(BASE + '/sheet-jobs/' + id + '/to-song', {
    method: 'POST'
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.detail || 'Convert failed')
  return data
}

export function sheetMusicXmlUrl(id) {
  // cache-bust: the working score changes on every edit/reset, and a
  // stale cached copy would show marks that no longer exist.
  return BASE + '/sheet-jobs/' + id + '/musicxml?t=' + Date.now()
}

export async function fetchSheetMusicXml(id) {
  const res = await fetch(BASE + '/sheet-jobs/' + id + '/musicxml', { cache: 'no-store' })
  if (!res.ok) throw new Error('Score not ready')
  return res.text()
}

// xmlText is the whole edited MusicXML document, re-serialized client-side.
export async function saveSheetMusicXml(id, xmlText) {
  const form = new FormData()
  form.append('file', new Blob([xmlText], { type: 'application/xml' }), 'score.musicxml')
  const res = await fetch(BASE + '/sheet-jobs/' + id + '/musicxml', {
    method: 'PUT', body: form
  })
  if (!res.ok) throw new Error('Save failed')
  return res.json()
}

export async function resetSheetJob(id) {
  const res = await fetch(BASE + '/sheet-jobs/' + id + '/reset', { method: 'POST' })
  const data = await res.json()
  if (!res.ok) throw new Error(data.detail || 'Reset failed')
  return data
}

export function sheetExportUrl(id) {
  return BASE + '/sheet-jobs/' + id + '/export'
}

export async function fetchMidiBase64(id, settings) {
  const res = await fetch(midiUrl(id, settings))
  if (!res.ok) throw new Error('MIDI render failed')
  const buf = await res.arrayBuffer()
  const bytes = new Uint8Array(buf)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i])
  }
  return btoa(bin)
}
