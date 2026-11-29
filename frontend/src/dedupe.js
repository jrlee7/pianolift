// Finds extra library copies of a song that are safe to delete from Unfiled.

// Copies of one conversion share title and note/pedal counts. The source link
// alone is not enough: every track split off an album video shares it.
function key(song) {
  return JSON.stringify([
    (song.title || '').trim().toLowerCase(), song.noteCount, song.pedalCount])
}

// True when keeping `k` loses nothing that `s` has.
function covers(k, s) {
  return (!s.mp3Path || Boolean(k.mp3Path)) &&
    (!s.localVideo || Boolean(k.localVideo))
}

function richness(s) {
  return (s.mp3Path ? 2 : 0) + (s.localVideo ? 1 : 0)
}

function millis(s) {
  return s.createdAt && s.createdAt.toMillis ? s.createdAt.toMillis() : 0
}

// Songs in a folder are never returned. An Unfiled song is returned only when a
// copy that stays has the same accompaniment/video it does.
export function unfiledDuplicates(songs) {
  const groups = new Map()
  songs.forEach(function (s) {
    const k = key(s)
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k).push(s)
  })
  const extra = []
  groups.forEach(function (group) {
    const kept = group.filter(function (s) { return s.folder })
    group.filter(function (s) { return !s.folder })
      .sort(function (a, b) {
        return richness(b) - richness(a) || millis(a) - millis(b)
      })
      .forEach(function (s) {
        if (kept.some(function (k) { return covers(k, s) })) extra.push(s)
        else kept.push(s)
      })
  })
  return extra
}
