/** Track row heights in CSS pixels. Mono rows start at 50 px and stereo rows at 70 px. */
export const TRACK_HEIGHT_MIN = 50
export const TRACK_HEIGHT_MAX = 280
export const TRACK_BASE_HEIGHT_MONO = 50
export const TRACK_BASE_HEIGHT_STEREO = 70
/** Automatic fit caps keep default rows compact while still allowing manual expansion. */
export const TRACK_FIT_MAX_HEIGHT_MONO = 66
export const TRACK_FIT_MAX_HEIGHT_STEREO = 92

export function baseTrackHeight(channels: number): number {
  return channels >= 2 ? TRACK_BASE_HEIGHT_STEREO : TRACK_BASE_HEIGHT_MONO
}

export function fitTrackScale(
  trackChannelsList: readonly number[],
  viewportHeight: number,
  rulerHeight: number,
): number {
  if (!trackChannelsList.length) return 1
  const total = trackChannelsList.reduce((sum, channels) => sum + baseTrackHeight(channels), 0)
  const available = viewportHeight - rulerHeight - trackChannelsList.length
  if (!total || available <= 0) return 1
  const maxScale = Math.min(
    ...trackChannelsList.map((channels) => (
      channels >= 2
        ? TRACK_FIT_MAX_HEIGHT_STEREO / TRACK_BASE_HEIGHT_STEREO
        : TRACK_FIT_MAX_HEIGHT_MONO / TRACK_BASE_HEIGHT_MONO
    )),
  )
  return Math.max(1, Math.min(available / total, maxScale))
}

/** A stored height overrides the automatic row height; anything invalid means automatic. */
export function normalizeTrackHeight(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const height = Number(value)
  if (!Number.isFinite(height)) return undefined
  return Math.round(Math.min(TRACK_HEIGHT_MAX, Math.max(TRACK_HEIGHT_MIN, height)))
}
