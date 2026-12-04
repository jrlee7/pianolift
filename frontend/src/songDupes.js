// One rule for "is this song already here?", shared by every way a song gets
// added: converting a link or file (checked against the convert queue, the
// finished Convert list and the library) and moving a song into the library.

import { listJobs } from './api.js'
import { listSongs } from './firebase.js'
import { localList } from './localLibrary.js'

// Name a URL job carries until its title is known — never a real title.
const PLACEHOLDER = 'fetching from link…'

// Identity of the video a link points at, ignoring share/playlist junk
// (si=, index=, pp=, list=) so two pastes of one song compare equal.
export function videoKey(url) {
  const m = /(?:[?&]v=|youtu\.be\/|\/shorts\/|\/live\/|\/embed\/)([\w-]{11})/i.exec(url || '')
  return m ? 'yt:' + m[1] : String(url || '').trim()
}

function norm(s) {
  const t = (s || '').trim().toLowerCase()
  return t === PLACEHOLDER ? '' : t
}

// Works on a job ({ name, sourceUrl, section }), a library song
// ({ title, sourceUrl, sourceSection }) or a song about to be added.
function ident(x) {
  return {
    title: norm(x.title != null ? x.title : x.name),
    key: x.sourceUrl ? videoKey(x.sourceUrl) : '',
    section: x.section || x.sourceSection || null
  }
}

// Two links decide on their own: different videos are different songs, even
// with the same title. Every track split off an album video shares its link,
// so tracks are told apart by where they start (or, for tracks saved before
// that was recorded, by title). With no link to compare, the title decides.
export function sameSong(a, b) {
  const A = ident(a)
  const B = ident(b)
  if (A.key && B.key) {
    if (A.key !== B.key) return false
    if (A.section && B.section) return Math.abs(A.section[0] - B.section[0]) < 1
    if (!A.section && !B.section) return true
    return A.title !== '' && A.title === B.title
  }
  return A.title !== '' && A.title === B.title
}

// The library this user saves into: the shared cloud library for family
// accounts, the on-device one for everyone else.
export async function libraryList(isFamily) {
  return isFamily ? listSongs() : localList()
}

// Snapshot of everything a new song could collide with. Fetch it once per
// add (or once per batch — the library listing can be large) and record each
// job queued during the batch with ctx.added.push(item) so a batch can't
// queue one song twice either; ctx.skipped collects what a batch left out.
// A failed lookup leaves that part empty rather than blocking the add.
export async function dupContext(isFamily) {
  const [jobs, library] = await Promise.all([
    listJobs().catch(function () { return [] }),
    libraryList(isFamily).catch(function () { return [] })
  ])
  return { jobs: jobs, library: library, added: [], skipped: [] }
}

// First existing copy of `item` ({ title, sourceUrl, section }) as
// { where: 'queue'|'convert'|'library', title }, or null. Failed jobs don't
// count — converting again is how those get retried.
export function findDup(ctx, item) {
  for (const a of ctx.added) {
    if (sameSong(a, item)) return { where: 'queue', title: a.title || item.title }
  }
  for (const j of ctx.jobs) {
    if (j.status !== 'processing' && j.status !== 'done') continue
    if (sameSong(j, item)) {
      return { where: j.status === 'processing' ? 'queue' : 'convert', title: j.name }
    }
  }
  for (const s of ctx.library) {
    if (sameSong(s, item)) return { where: 'library', title: s.title }
  }
  return null
}

export function dupWhere(where) {
  if (where === 'queue') return 'already waiting in the convert queue'
  if (where === 'convert') return 'already converted (in the Convert tab)'
  return 'already in your library'
}
