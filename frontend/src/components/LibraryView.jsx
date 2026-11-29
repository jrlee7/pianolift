import { useEffect, useMemo, useRef, useState } from 'react'
import { unfiledDuplicates } from '../dedupe.js'
import {
  firebaseReady, listSongs, deleteSong, renameSong, downloadMidiBase64,
  listFolders, createFolder, deleteFolder, setSongFolder,
  backfillMp3Sizes, STORAGE_LIMIT_BYTES, STORAGE_WARN_FRACTION
} from '../firebase.js'
import {
  importFromLibrary, buildDiskFromLibrary, scaleMidi, applyMp3Gain, libraryMp3Vol,
  fitMidiToAudio
} from '../api.js'
import DiskTitlesModal from './DiskTitlesModal.jsx'
import UsbPrepareModal from './UsbPrepareModal.jsx'

function millis(song) {
  return song.createdAt && song.createdAt.toMillis ? song.createdAt.toMillis() : 0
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

function fmtBytes(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + ' GB'
  if (n >= 1e6) return (n / 1e6).toFixed(1) + ' MB'
  return Math.round(n / 1e3) + ' KB'
}

function b64ToBytes(b64) {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

async function writeInto(dir, filename, data) {
  const fh = await dir.getFileHandle(filename, { create: true })
  const w = await fh.createWritable()
  await w.write(data)
  await w.close()
}

export default function LibraryView({ onEdit, onWatch }) {
  const [songs, setSongs] = useState([])
  const [importingId, setImportingId] = useState(null)
  const [folders, setFolders] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [folderError, setFolderError] = useState(null)
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState('new')
  const [active, setActive] = useState('all') // 'all' | 'unfiled' | folder name
  const [editingId, setEditingId] = useState(null)
  const [draft, setDraft] = useState('')
  const [newFolder, setNewFolder] = useState(null) // null = closed, '' = typing
  const [selected, setSelected] = useState(function () { return new Set() })
  const lastSelectedRef = useRef(null) // anchor for shift-click ranges
  // Transfer-time volume drop (1-100%) applied to the selected songs as they're
  // copied/burned — non-destructive, the stored library copy is untouched.
  const [bulkVol, setBulkVol] = useState(100)
  const [copying, setCopying] = useState(null) // null | { done, total }
  const [copyResult, setCopyResult] = useState(null)
  // null | { mode: 'write'|'download', songs: [...] } — title editor shown
  // before the .hfe is built.
  const [diskPrompt, setDiskPrompt] = useState(null)
  // Blank-USB formatter, offered when a disk write finds no emulator stick.
  const [prepareUsb, setPrepareUsb] = useState(false)
  // Old songs saved before the storage meter: how many MP3 sizes are still
  // being looked up in the background (0 = none).
  const [measuring, setMeasuring] = useState(0)

  async function refresh() {
    setLoading(true)
    try {
      const items = await listSongs()
      setSongs(items)
      setError(null)
      const missing = items.filter(function (s) {
        return s.mp3Path && typeof s.mp3Bytes !== 'number'
      })
      if (missing.length) {
        setMeasuring(missing.length)
        backfillMp3Sizes(items, function (id, bytes) {
          setSongs(function (prev) {
            return prev.map(function (s) {
              return s.id === id ? { ...s, mp3Bytes: bytes } : s
            })
          })
          setMeasuring(function (n) { return Math.max(0, n - 1) })
        }).catch(function () { /* meter stays partial */ })
          .finally(function () { setMeasuring(0) })
      }
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
    // Folders are best-effort: if the Firestore rules haven't been updated to
    // allow the `folders` collection yet, songs must still render.
    try {
      setFolders(await listFolders())
      setFolderError(null)
    } catch (e) {
      setFolderError(e.message)
    }
  }

  useEffect(function () {
    refresh()
  }, [])

  const folderNames = useMemo(function () {
    return folders.map(function (f) { return f.name })
  }, [folders])

  // count per folder key for the chip badges
  const counts = useMemo(function () {
    const c = { all: songs.length, unfiled: 0 }
    songs.forEach(function (s) {
      if (!s.folder) c.unfiled++
      else c[s.folder] = (c[s.folder] || 0) + 1
    })
    return c
  }, [songs])

  // Cloud Storage used by the stored MP3s (sizes cached on each song doc).
  const usage = useMemo(function () {
    let bytes = 0
    let unmeasured = 0
    songs.forEach(function (s) {
      if (typeof s.mp3Bytes === 'number') bytes += s.mp3Bytes
      else if (s.mp3Path) unmeasured++
    })
    return { bytes: bytes, unmeasured: unmeasured }
  }, [songs])

  const visible = useMemo(function () {
    const q = search.trim().toLowerCase()
    const list = songs.filter(function (s) {
      if (active === 'unfiled' && s.folder) return false
      if (active !== 'all' && active !== 'unfiled' && s.folder !== active) return false
      return !q || (s.title || '').toLowerCase().includes(q)
    })
    list.sort(function (a, b) {
      if (sort === 'title') return (a.title || '').localeCompare(b.title || '')
      if (sort === 'old') return millis(a) - millis(b)
      return millis(b) - millis(a) // 'new'
    })
    return list
  }, [songs, search, sort, active])

  const duplicates = useMemo(function () {
    return unfiledDuplicates(songs)
  }, [songs])

  if (!firebaseReady) {
    return (
      <div className="notice warn">
        Firebase not configured. Copy <code>.env.example</code> to <code>.env</code> in
        frontend/ and fill in the Firebase web app credentials, then restart the dev server.
      </div>
    )
  }

  async function handleEditInEditor(song) {
    if (!song.midiBase64) {
      alert('This song has no stored MIDI to edit.')
      return
    }
    setImportingId(song.id)
    try {
      const job = await importFromLibrary(song.title, song.midiBase64, song.settings)
      // Moving back to Convert: drop the library copy so the song lives in one
      // place only (no duplicates). Its stored MP3 goes too — editor imports are
      // MIDI-only anyway. Delete before navigating so it runs while mounted.
      try {
        const res = await deleteSong(song.id, song.mp3Path)
        setSongs(function (prev) {
          return prev.filter(function (s) { return s.id !== song.id })
        })
        if (res.mp3Error) {
          alert('Opened in editor. Library entry removed, but its stored MP3 ' +
            'could not be deleted: ' + res.mp3Error)
        }
      } catch (e) {
        alert('Opened in editor, but could not remove the old library copy: '
          + e.message)
      }
      if (onEdit) await onEdit(job.id)
    } catch (e) {
      alert('Could not open in editor: ' + e.message +
        '\n(The Convert backend must be running.)')
    } finally {
      setImportingId(null)
    }
  }

  async function handleDelete(song) {
    if (!confirm('Delete "' + song.title + '" from the library?' +
      (song.mp3Url ? ' Its stored MP3 is deleted too.' : ''))) return
    try {
      const res = await deleteSong(song.id, song.mp3Path)
      refresh()
      if (res.mp3Error) {
        alert('Song removed from the library, but its stored MP3 could not be ' +
          'deleted: ' + res.mp3Error)
      }
    } catch (e) {
      alert(e.message)
    }
  }

  function startRename(song) {
    setEditingId(song.id)
    setDraft(song.title || '')
  }

  async function commitRename(song) {
    const title = draft.trim()
    setEditingId(null)
    if (!title || title === song.title) return
    setSongs(function (prev) {
      return prev.map(function (s) {
        return s.id === song.id ? { ...s, title: title } : s
      })
    })
    try {
      await renameSong(song.id, title)
    } catch (e) {
      alert('Rename failed: ' + e.message)
      refresh()
    }
  }

  async function moveSong(song, folder) {
    const next = folder || null
    setSongs(function (prev) {
      return prev.map(function (s) {
        return s.id === song.id ? { ...s, folder: next } : s
      })
    })
    try {
      await setSongFolder(song.id, next)
    } catch (e) {
      alert('Move failed: ' + e.message)
      refresh()
    }
  }

  // Move songs into one folder ('' = Unfiled) in a single go: the selected
  // ones, or everything on screen when nothing is selected.
  async function handleBulkMove(folder) {
    let chosen = songs.filter(function (s) { return selected.has(s.id) })
    if (!selected.size) {
      chosen = visible.filter(function (s) { return (s.folder || '') !== folder })
      if (!chosen.length) return
      if (!confirm('Move all ' + chosen.length + ' song' +
        (chosen.length === 1 ? '' : 's') + ' shown to ' +
        (folder ? '"' + folder + '"' : 'Unfiled') + '?')) return
    }
    if (!chosen.length) return
    const next = folder || null
    const ids = new Set(chosen.map(function (s) { return s.id }))
    setSongs(function (prev) {
      return prev.map(function (s) {
        return ids.has(s.id) ? { ...s, folder: next } : s
      })
    })
    setCopyResult(null)
    const errors = []
    for (let i = 0; i < chosen.length; i += 10) {
      await Promise.all(chosen.slice(i, i + 10).map(async function (s) {
        try {
          await setSongFolder(s.id, next)
        } catch (e) {
          errors.push(s.title + ' — ' + (e.message || String(e)))
        }
      }))
    }
    setCopyResult({
      verb: 'Moved', ok: chosen.length - errors.length, total: chosen.length,
      errors: errors, note: 'to ' + (next ? '"' + next + '"' : 'Unfiled') + '.'
    })
    clearSelection()
    if (errors.length) refresh()
  }

  async function handleCreateFolder() {
    const name = (newFolder || '').trim()
    setNewFolder(null)
    if (!name) return
    if (folderNames.indexOf(name) !== -1) {
      setActive(name)
      return
    }
    try {
      await createFolder(name)
      setActive(name)
      const fold = await listFolders()
      setFolders(fold)
    } catch (e) {
      alert('Could not create folder: ' + e.message)
    }
  }

  // Shift-click selects the whole run from the last box clicked to this one.
  function toggleSelect(id, shift) {
    const order = visible.map(function (s) { return s.id })
    const a = order.indexOf(lastSelectedRef.current)
    const b = order.indexOf(id)
    lastSelectedRef.current = id
    if (shift && a !== -1 && b !== -1 && a !== b) {
      setSelected(function (prev) {
        const next = new Set(prev)
        order.slice(Math.min(a, b), Math.max(a, b) + 1)
          .forEach(function (x) { next.add(x) })
        return next
      })
      return
    }
    setSelected(function (prev) {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function selectAllVisible() {
    setSelected(new Set(visible.map(function (s) { return s.id })))
  }

  function clearSelection() {
    setSelected(new Set())
  }

  // Copy every selected song (baked .mid + accompaniment .mp3) into a folder the
  // user picks — typically a folder on the ENSPIRE USB stick. Runs entirely in
  // the browser: MIDI is decoded from Firestore, the MP3 fetched from Storage.
  async function handleCopyToUsb() {
    const chosen = songs.filter(function (s) { return selected.has(s.id) })
    if (!chosen.length) return
    // Desktop shell: native OS folder browser + Node write. Browser: File
    // System Access API. `native.write(name, data)` takes a Blob or Uint8Array.
    async function toBytes(data) {
      return data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data
    }
    let native
    if (window.desktop) {
      let dirPath
      try {
        dirPath = await window.desktop.pickFolder()
      } catch (e) {
        alert('Could not open folder: ' + e.message)
        return
      }
      if (!dirPath) return // user cancelled
      native = { write: async (name, data) => window.desktop.writeFile(dirPath, name, await toBytes(data)) }
    } else {
      if (!window.showDirectoryPicker) {
        alert('Your browser can\'t pick a folder. Use Chrome/Edge or the desktop app.')
        return
      }
      let dir
      try {
        dir = await window.showDirectoryPicker({ mode: 'readwrite' })
      } catch (e) {
        if (e && e.name === 'AbortError') return // user cancelled the picker
        alert('Could not open folder: ' + e.message)
        return
      }
      native = { write: (name, data) => writeInto(dir, name, data) }
    }
    setCopyResult(null)
    setCopying({ done: 0, total: chosen.length })
    const errors = []
    let done = 0
    for (const song of chosen) {
      const base = fsSafe(song.title)
      try {
        let mp3 = null
        if (song.mp3Url) {
          const res = await fetch(song.mp3Url)
          if (!res.ok) throw new Error('MP3 download failed (' + res.status + ')')
          // Drop the accompaniment to match the piano: the song's own volume
          // (already baked into its MIDI) times the bulk drop.
          mp3 = await applyMp3Gain(await res.blob(), libraryMp3Vol(song, bulkVol))
        }
        if (song.midiBase64) {
          // Turn the piano down (velocity) if a volume drop is set; the backend
          // rescales without disturbing timing or dynamics shape.
          let midi = await scaleMidi(song.midiBase64, bulkVol)
          // Run the MIDI to the end of the accompaniment so the ENSPIRE doesn't
          // jump to the next song at the last piano note.
          if (mp3) midi = await fitMidiToAudio(midi, mp3)
          await native.write(base + '.mid', b64ToBytes(midi))
        }
        if (mp3) await native.write(base + ' (no piano).mp3', mp3)
      } catch (e) {
        errors.push(song.title + ' — ' + (e.message || String(e)))
      }
      done++
      setCopying({ done: done, total: chosen.length })
    }
    setCopying(null)
    setCopyResult({ ok: chosen.length - errors.length, total: chosen.length, errors: errors })
    clearSelection()
  }

  // Pack every selected library song onto ONE 1995-Disklavier floppy image
  // (many songs per Gotek slot). Songs are stored as baked MIDI; the backend
  // decodes each and renders E-SEQ. Writes to the next free slot by default, or
  // a slot the user names — overwriting an occupied one on confirm.
  // Selected songs that actually carry MIDI, or null (with a nag) if none do.
  function diskCandidates() {
    const chosen = songs.filter(function (s) { return selected.has(s.id) })
    const withMidi = chosen.filter(function (s) { return s.midiBase64 })
    if (!withMidi.length) {
      alert('None of the selected songs have stored MIDI to put on a disk.')
      return null
    }
    return withMidi
  }

  function handleBuildDisk() {
    const withMidi = diskCandidates()
    if (!withMidi) return
    setDiskPrompt({ mode: 'write', songs: withMidi })
  }

  async function writeDisk(withMidi, titles, slot) {
    const payload = withMidi.map(function (s, i) {
      return { name: titles[i], midiBase64: s.midiBase64, settings: s.settings }
    })
    setCopyResult(null)
    setCopying({ done: 0, total: withMidi.length, disk: true })
    try {
      let res
      try {
        res = await buildDiskFromLibrary(payload, { slot: slot, volPct: bulkVol })
      } catch (e) {
        if (e.status === 409 &&
          confirm('Slot ' + slot + ' already holds a song. Overwrite it?')) {
          res = await buildDiskFromLibrary(
            payload, { slot: slot, overwrite: true, volPct: bulkVol })
        } else {
          throw e
        }
      }
      setCopying(null)
      setCopyResult({
        ok: withMidi.length, total: withMidi.length, errors: [],
        note: 'onto slot ' + res.slot + ' (' + res.filename + '). Power-cycle '
          + 'the piano/emulator to re-index, then pick disk ' + res.slot + '.'
      })
      clearSelection()
    } catch (e) {
      const msg = e.message || String(e)
      setCopying(null)
      // Nothing to write to: offer to build an emulator stick out of a blank
      // USB rather than dead-ending on the error.
      setCopyResult({
        ok: 0, total: withMidi.length, errors: [msg],
        noStick: /no gotek/i.test(msg)
      })
    }
  }

  // Same multi-song floppy image, downloaded as a .hfe file to place on the
  // stick manually (no plugged-in Gotek required).
  function handleDownloadDisk() {
    const withMidi = diskCandidates()
    if (!withMidi) return
    setDiskPrompt({ mode: 'download', songs: withMidi })
  }

  async function downloadDisk(withMidi, titles) {
    const payload = withMidi.map(function (s, i) {
      return { name: titles[i], midiBase64: s.midiBase64, settings: s.settings }
    })
    setCopyResult(null)
    setCopying({ done: 0, total: withMidi.length, disk: true })
    try {
      const blob = await buildDiskFromLibrary(
        payload, { download: true, volPct: bulkVol })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = 'PIANODISK.hfe'
      a.click()
      URL.revokeObjectURL(url)
      setCopying(null)
      setCopyResult({
        ok: withMidi.length, total: withMidi.length, errors: [],
        note: 'as PIANODISK.hfe — rename it DSKAxxxx.hfe on the stick to fill a slot.'
      })
      clearSelection()
    } catch (e) {
      setCopying(null)
      setCopyResult({ ok: 0, total: withMidi.length, errors: [e.message || String(e)] })
    }
  }

  // Bulk-delete every selected song from the library (Firestore doc + stored MP3).
  async function handleBulkDelete() {
    const chosen = songs.filter(function (s) { return selected.has(s.id) })
    if (!chosen.length) return
    if (!confirm('Delete ' + chosen.length + ' song' + (chosen.length === 1 ? '' : 's') +
      ' from the library? Stored MP3s are deleted too. This can\'t be undone.')) return
    await deleteSongs(chosen)
  }

  async function handleRemoveDuplicates() {
    const chosen = duplicates
    if (!chosen.length) return
    const titles = Array.from(new Set(chosen.map(function (s) { return s.title })))
    if (!confirm('Delete ' + chosen.length + ' extra cop' +
      (chosen.length === 1 ? 'y' : 'ies') + ' from Unfiled? One copy of each ' +
      'song stays. This can\'t be undone.\n\n' + titles.join('\n'))) return
    await deleteSongs(chosen)
  }

  async function deleteSongs(chosen) {
    setCopyResult(null)
    setCopying({ done: 0, total: chosen.length, del: true })
    const errors = []
    let done = 0
    for (const song of chosen) {
      try {
        const res = await deleteSong(song.id, song.mp3Path)
        if (res.mp3Error) {
          errors.push(song.title + ' — MP3 not deleted: ' + res.mp3Error)
        }
      } catch (e) {
        errors.push(song.title + ' — ' + (e.message || String(e)))
      }
      done++
      setCopying({ done: done, total: chosen.length, del: true })
    }
    setCopying(null)
    setCopyResult({
      verb: 'Deleted', ok: chosen.length - errors.length, total: chosen.length, errors: errors,
      note: 'from the library.'
    })
    clearSelection()
    refresh()
  }

  async function handleDeleteFolder(folder) {
    const inFolder = songs.filter(function (s) { return s.folder === folder.name })
    if (!confirm(
      'Delete folder "' + folder.name + '"?' +
      (inFolder.length
        ? ' Its ' + inFolder.length + ' song(s) move to Unfiled (not deleted).'
        : ''))) return
    try {
      await Promise.all(inFolder.map(function (s) {
        return setSongFolder(s.id, null)
      }))
      await deleteFolder(folder.id)
      if (active === folder.name) setActive('all')
      refresh()
    } catch (e) {
      alert('Delete folder failed: ' + e.message)
    }
  }

  const usedFrac = usage.bytes / STORAGE_LIMIT_BYTES
  const meterLevel = usedFrac >= 0.95 ? 'crit' : usedFrac >= STORAGE_WARN_FRACTION ? 'warn' : 'ok'

  return (
    <div>
      <div className={'storage-meter ' + meterLevel}>
        <div className="storage-meter-top">
          <span>
            ☁ Storage: <strong>{fmtBytes(usage.bytes)}</strong> of{' '}
            {fmtBytes(STORAGE_LIMIT_BYTES)} free ({Math.min(999, Math.round(usedFrac * 100))}%)
          </span>
          <span className="meta">
            {measuring > 0
              ? 'measuring ' + measuring + ' older song' + (measuring === 1 ? '' : 's') + '…'
              : usage.unmeasured > 0
                ? usage.unmeasured + ' song' + (usage.unmeasured === 1 ? '' : 's') + ' couldn\'t be measured (reload to retry)'
                : ''}
          </span>
        </div>
        <div className="storage-bar">
          <div className="storage-bar-fill"
            style={{ width: Math.min(100, usedFrac * 100) + '%' }} />
        </div>
        {meterLevel !== 'ok' && (
          <div className="storage-meter-msg">
            {meterLevel === 'crit'
              ? 'Almost out of free Storage — new MP3s past the limit are billed on the Blaze plan. Delete songs you don\'t need.'
              : 'Getting close to the free Storage allowance. Past it, extra MP3s are billed on the Blaze plan.'}
          </div>
        )}
      </div>

      <div className="folder-bar">
        <button
          className={'chip' + (active === 'all' ? ' active' : '')}
          onClick={function () { setActive('all') }}
        >All <span className="chip-count">{counts.all}</span></button>
        <button
          className={'chip' + (active === 'unfiled' ? ' active' : '')}
          onClick={function () { setActive('unfiled') }}
        >Unfiled <span className="chip-count">{counts.unfiled}</span></button>
        {folders.map(function (f) {
          return (
            <span key={f.id} className={'chip-wrap' + (active === f.name ? ' active' : '')}>
              <button
                className={'chip' + (active === f.name ? ' active' : '')}
                onClick={function () { setActive(f.name) }}
              >📁 {f.name} <span className="chip-count">{counts[f.name] || 0}</span></button>
              <button className="chip-x" title="Delete folder"
                onClick={function () { handleDeleteFolder(f) }}>✕</button>
            </span>
          )
        })}
        {newFolder === null ? (
          <button className="chip chip-new"
            onClick={function () { setNewFolder('') }}>+ New folder</button>
        ) : (
          <input
            className="url-input folder-new-input"
            autoFocus
            placeholder="Folder name…"
            value={newFolder}
            onChange={function (e) { setNewFolder(e.target.value) }}
            onBlur={handleCreateFolder}
            onKeyDown={function (e) {
              if (e.key === 'Enter') handleCreateFolder()
              if (e.key === 'Escape') setNewFolder(null)
            }}
          />
        )}
      </div>

      {folderError && (
        <div className="notice warn">
          Folders need a Firestore rules update. Deploy the updated{' '}
          <code>firestore.rules</code> (adds the <code>folders</code> collection),
          then reload. Songs still work meanwhile.
        </div>
      )}

      <div className="lib-toolbar">
        <input
          className="url-input lib-search"
          type="text"
          placeholder="Search library…"
          value={search}
          onChange={function (e) { setSearch(e.target.value) }}
        />
        <select value={sort} onChange={function (e) { setSort(e.target.value) }}>
          <option value="new">Newest first</option>
          <option value="old">Oldest first</option>
          <option value="title">Title A–Z</option>
        </select>
        <span className="meta lib-count">
          {visible.length}{search ? ' of ' + songs.length : ''} song
          {visible.length === 1 ? '' : 's'}
        </span>
        {!loading && duplicates.length > 0 && (
          <button className="ghost danger" disabled={Boolean(copying)}
            title="Delete extra copies from Unfiled. Songs in folders are never touched."
            onClick={handleRemoveDuplicates}>
            🧹 Remove {duplicates.length} duplicate{duplicates.length === 1 ? '' : 's'} in Unfiled
          </button>
        )}
      </div>

      {!loading && visible.length > 0 && (
        <div className="lib-select-bar lib-sticky">
          <button className="ghost" onClick={selectAllVisible}>
            Select all ({visible.length})
          </button>
          {selected.size > 0 && (
            <button className="ghost" onClick={clearSelection}>Clear</button>
          )}
          <span className="meta">{selected.size} selected</span>
          <select
            className="lib-folder-sel lib-move-sel"
            value=""
            disabled={Boolean(copying)}
            title="Move the selected songs (or everything shown) into a folder. Shift-click boxes to select a range."
            onChange={function (e) {
              if (e.target.value === '') return
              handleBulkMove(e.target.value === '__unfiled__' ? '' : e.target.value)
            }}
          >
            <option value="">
              📁 Move {selected.size ? selected.size + ' selected' : 'all ' + visible.length + ' shown'} to…
            </option>
            <option value="__unfiled__">📂 Unfiled</option>
            {folderNames.map(function (n) {
              return <option key={n} value={n}>📁 {n}</option>
            })}
          </select>
          <label className="bulk-vol"
            title="Turn the selected songs down as they transfer — non-destructive, the stored library copies stay full-volume. Affects both the piano velocity and the accompaniment. 100% = untouched.">
            🔊
            <input type="range" min="10" max="100" step="1" value={bulkVol}
              disabled={Boolean(copying)}
              onChange={function (e) { setBulkVol(Number(e.target.value)) }} />
            <span className="meta">{bulkVol}%</span>
          </label>
          <button
            className="primary"
            disabled={selected.size === 0 || Boolean(copying)}
            onClick={handleCopyToUsb}
          >
            {copying && !copying.disk && !copying.del
              ? 'Copying ' + copying.done + '/' + copying.total + '…'
              : '💾 Copy ' + (selected.size || '') + ' to USB folder…'}
          </button>
          <button
            className="primary"
            disabled={selected.size === 0 || Boolean(copying)}
            title="Pack every selected song onto ONE 1995-Disklavier floppy slot (Gotek). One slot then holds many songs."
            onClick={handleBuildDisk}
          >
            {copying && copying.disk
              ? 'Building disk…'
              : '💿 Build 1 floppy (' + (selected.size || '') + ' songs)'}
          </button>
          <button
            className="ghost"
            disabled={selected.size === 0 || Boolean(copying)}
            title="Download the combined floppy image (.hfe) to drop on the stick yourself — no plugged-in Gotek needed."
            onClick={handleDownloadDisk}
          >⬇ .hfe</button>
          <button
            className="ghost danger"
            disabled={selected.size === 0 || Boolean(copying)}
            onClick={handleBulkDelete}
          >
            {copying && copying.del
              ? 'Deleting ' + copying.done + '/' + copying.total + '…'
              : '🗑 Delete ' + (selected.size || '') + ' song' + (selected.size === 1 ? '' : 's')}
          </button>
        </div>
      )}

      {copyResult && (
        <div className="notice" style={{
          borderColor: copyResult.errors.length ? 'var(--red, #c0392b)' : 'var(--green)'
        }}>
          ✓ {copyResult.verb || (copyResult.note ? 'Wrote' : 'Copied')} <strong>{copyResult.ok}/{copyResult.total}</strong> song
          {copyResult.total === 1 ? '' : 's'}
          {copyResult.note ? ' ' + copyResult.note : ' (.mid + accompaniment .mp3) to the folder.'}
          {copyResult.errors.length > 0 && (
            <div style={{ marginTop: 6 }}>
              Failed: {copyResult.errors.join('; ')}
            </div>
          )}
          {copyResult.noStick && (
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

      {prepareUsb && (
        <UsbPrepareModal onClose={function () { setPrepareUsb(false) }} />
      )}

      {diskPrompt && (
        <DiskTitlesModal
          mode={diskPrompt.mode}
          items={diskPrompt.songs.map(function (s) {
            return { key: s.id, title: s.title || 'Song' }
          })}
          onCancel={function () { setDiskPrompt(null) }}
          onConfirm={async function (r) {
            const picked = diskPrompt.songs
            const mode = diskPrompt.mode
            setDiskPrompt(null)
            if (mode === 'write') await writeDisk(picked, r.titles, r.slot)
            else await downloadDisk(picked, r.titles)
          }}
        />
      )}

      {loading && <div className="meta">Loading…</div>}
      {error && <div className="notice warn">Error: {error}</div>}
      {!loading && songs.length === 0 && !error && (
        <div className="notice">
          No saved songs yet. Convert an MP3, then hit "Move to library".
        </div>
      )}
      {!loading && songs.length > 0 && visible.length === 0 && (
        <div className="notice">
          {search ? 'No songs match “' + search + '”.' : 'This folder is empty.'}
        </div>
      )}

      <div className="lib-grid">
        {visible.map(function (song) {
          const editing = editingId === song.id
          const isSel = selected.has(song.id)
          return (
            <div className={'card lib-card' + (isSel ? ' lib-card-sel' : '')} key={song.id}>
              <label className="lib-select">
                <input type="checkbox" checked={isSel}
                  onChange={function (e) { toggleSelect(song.id, e.nativeEvent.shiftKey) }} />
                <span>Select</span>
              </label>
              <div className="lib-card-head">
                {editing ? (
                  <input
                    className="url-input lib-rename"
                    autoFocus
                    value={draft}
                    onChange={function (e) { setDraft(e.target.value) }}
                    onBlur={function () { commitRename(song) }}
                    onKeyDown={function (e) {
                      if (e.key === 'Enter') commitRename(song)
                      if (e.key === 'Escape') setEditingId(null)
                    }}
                  />
                ) : (
                  <h3
                    className="lib-title"
                    title="Click to rename"
                    onClick={function () { startRename(song) }}
                  >{song.title}</h3>
                )}
                <div className="meta">
                  {song.noteCount} notes · {song.pedalCount} pedal
                  {song.createdAt && song.createdAt.toDate
                    ? ' · ' + song.createdAt.toDate().toLocaleDateString()
                    : ''}
                </div>
                {song.sourceUrl && (
                  <div className="meta">
                    <a href={song.sourceUrl} target="_blank" rel="noreferrer"
                      title="Open the original source video">🔗 source video</a>
                  </div>
                )}
                <select
                  className="lib-folder-sel"
                  value={song.folder || ''}
                  onChange={function (e) { moveSong(song, e.target.value) }}
                >
                  <option value="">📂 Unfiled</option>
                  {folderNames.map(function (n) {
                    return <option key={n} value={n}>📁 {n}</option>
                  })}
                </select>
              </div>
              {song.mp3Url && (
                <div className="lib-audio">
                  <audio controls preload="none" src={song.mp3Url} />
                </div>
              )}
              <div className="lib-card-actions">
                <button
                  className="primary"
                  onClick={async function () {
                    // Run the MIDI to the end of its accompaniment, same as Copy to
                    // USB, so a song saved before the fix still plays to the end.
                    let midi = song.midiBase64
                    if (song.mp3Url) {
                      try {
                        const res = await fetch(song.mp3Url)
                        if (res.ok) midi = await fitMidiToAudio(midi, await res.blob())
                      } catch (e) { console.warn('⬇ .mid: MP3 fetch failed, MIDI unchanged —', e) }
                    }
                    downloadMidiBase64(midi, song.title + '.mid')
                  }}
                >⬇ .mid</button>
                {song.mp3Url && (
                  <a className="lib-mp3-dl" href={song.mp3Url}
                    download={song.title + ' (no piano).mp3'}
                    title="Download the accompaniment (piano removed) that plays with the MIDI">
                    <button className="ghost">⬇ .mp3</button>
                  </a>
                )}
                {onWatch && song.midiBase64 && (
                  <button className="ghost"
                    title="Watch the video while the Disklavier plays live (song stays in the library)"
                    onClick={function () { onWatch(song) }}>
                    🎬 Watch
                  </button>
                )}
                <button className="ghost"
                  title="Re-open in the editor to cap sustain, edit notes, re-export"
                  disabled={importingId === song.id}
                  onClick={function () { handleEditInEditor(song) }}>
                  {importingId === song.id ? 'Opening…' : '🎹 Edit'}
                </button>
                <button className="ghost"
                  onClick={function () { startRename(song) }}>✎</button>
                <button className="ghost danger"
                  onClick={function () { handleDelete(song) }}>✕</button>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
