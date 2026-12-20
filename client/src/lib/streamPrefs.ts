// The smooth, fading reveal of a streamed answer (Settings → Preferences): on by default, kept in this browser. `prefers-reduced-motion` always wins:
// with it the answer shows per chunk, no pacing and no fade.
export const STREAM_MOTION_KEY = 'prism-smooth-stream'

let session = true // the choice when storage is blocked

export function readStreamMotion(): boolean {
  try {
    return localStorage.getItem(STREAM_MOTION_KEY) !== 'off'
  } catch {
    return session
  }
}

export function writeStreamMotion(on: boolean): void {
  session = on
  try {
    localStorage.setItem(STREAM_MOTION_KEY, on ? 'on' : 'off')
  } catch {
    // storage blocked: the choice lasts for this session only
  }
}

/** pacing + fade are active: the preference is on and the system does not ask for reduced motion */
export function streamMotionOn(): boolean {
  const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
  return !reduced && readStreamMotion()
}
