const videoExtensions = new Set(['mp4', 'mkv', 'mov', 'avi', 'webm', 'flv'])

export function isVideoInput(path: string) {
  return videoExtensions.has(path.slice(path.lastIndexOf('.') + 1).toLowerCase())
}

export function inputName(path: string) {
  const trimmed = path.replace(/[/\\]+$/, '')
  return trimmed.split(/[/\\]/).pop() || path
}

export function relativeInput(path: string, folder: string) {
  return path.startsWith(folder) ? path.slice(folder.length).replace(/^[/\\]+/, '') : path
}

export type InputFolder = {
  kind: 'directory'
  path: string
  files: string[]
  warnings: string[]
  skippedDuplicates: number
  skippedDuplicateDir: boolean
}

export type InputEntry = { kind: 'file'; path: string } | InputFolder

export type MediaScan = {
  files: string[]
  warnings: string[]
  sources: {
    path: string
    kind: 'file' | 'directory' | 'unknown'
    fileIndices: number[]
    warningIndices: number[]
    skippedDuplicates: number
    skippedDuplicateDir: boolean
  }[]
}

export function entryFiles(entry: InputEntry): string[] {
  return entry.kind === 'file' ? [entry.path] : entry.files
}

/** Claim a path once, in source order. Keep its original spelling for I/O and track selection. */
export function collectInputs(
  input: string[] | MediaScan, existing: string[], keyOf: (path: string) => string, skippedExistingFolder = false,
) {
  const seen = new Set(existing.map(keyOf))
  const entries: InputEntry[] = []
  let duplicates = 0
  let emptyFolders = 0
  let skippedDirectory = false
  function claim(path: string) {
    const key = keyOf(path)
    if (seen.has(key)) {
      duplicates++
      return false
    }
    seen.add(key)
    return true
  }
  if (Array.isArray(input)) {
    for (const path of input) {
      if (claim(path)) entries.push({ kind: 'file', path })
    }
  } else {
    // A duplicate root removed before scanning still makes this a mixed drop.
    const grouped = skippedExistingFolder || input.sources.some(source => source.kind === 'directory')
    const fileIndices = new Set<number>()
    for (const source of input.sources) {
      const before = duplicates
      duplicates += source.skippedDuplicates
      skippedDirectory ||= source.skippedDuplicateDir
      const files: string[] = []
      for (const index of source.fileIndices) {
        const path = input.files[index]
        if (!claim(path)) continue
        if (!grouped) fileIndices.add(index)
        else if (source.kind === 'file') entries.push({ kind: 'file', path })
        else files.push(path)
      }
      if (source.kind !== 'directory') continue
      if (!files.length) {
        if (before === duplicates && !source.skippedDuplicateDir && !source.warningIndices.length) emptyFolders++
        continue
      }
      entries.push({
        kind: 'directory', path: source.path, files,
        warnings: source.warningIndices.map(i => input.warnings[i]),
        skippedDuplicates: duplicates - before,
        skippedDuplicateDir: source.skippedDuplicateDir,
      })
    }
    // Historically a pure file drop follows the scanner's sorted pool, unlike the file picker.
    if (!grouped) input.files.forEach((path, i) => {
      if (fileIndices.has(i)) entries.push({ kind: 'file', path })
    })
  }
  return { entries, duplicates, skippedDirectory, emptyFolders }
}

/** Subtract only the files actually submitted or explicitly removed. */
export function subtractInputs(entries: InputEntry[], paths: string[], keyOf: (path: string) => string) {
  const keys = new Set(paths.map(keyOf))
  const kept: InputEntry[] = []
  const removed: string[] = []
  for (const entry of entries) {
    if (entry.kind === 'file') {
      if (keys.has(keyOf(entry.path))) removed.push(entry.path)
      else kept.push(entry)
      continue
    }
    const files = entry.files.filter(path => {
      if (!keys.has(keyOf(path))) return true
      removed.push(path)
      return false
    })
    if (files.length) kept.push(files.length === entry.files.length ? entry : { ...entry, files })
  }
  return { kept, removed }
}
