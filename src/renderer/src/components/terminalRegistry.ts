/**
 * Live terminal registry.
 *
 * A pane's current terminal is looked up by session id. This exists for the
 * features that operate on a pane's *content* — copying or saving its scrollback
 * — which need the xterm instance, not just the backend session.
 *
 * Separate from the `__tdTerminals` debug hook, which only exists under
 * `localStorage.tdDebug`; these features must work in a normal run.
 */
import type { Terminal } from '@xterm/xterm'
import type { TerminalSettings } from '@shared/types'

const terminals = new Map<string, Terminal>()
const refitters = new Map<string, () => void>()

/**
 * How a pane re-measures itself.
 *
 * Registered by `useTerminal`. The docking layer needs this: when it corrects the
 * container's size, the terminals inside have to re-measure, and the pane's own
 * watchdog may already have stopped by then — which is what left a pane at 65px
 * with a blank terminal even after the layout was put right.
 */
export function registerRefit(sessionId: string, refit: () => void): void {
  refitters.set(sessionId, refit)
}

export function unregisterRefit(sessionId: string): void {
  refitters.delete(sessionId)
}

export function refitAll(): void {
  for (const refit of refitters.values()) refit()
}

/**
 * True while the layout is being dragged.
 *
 * A sash drag, a tab drag and the rail's collapse all resize the workspace over
 * hundreds of milliseconds. Each of those frames used to reach `doFit`, which
 * measures the pane, reflows xterm and sends a `resizeSession` over IPC to resize
 * the pty. Thirty of those for one gesture is most of what a drag feels like.
 *
 * So the fits wait: measuring is skipped while this is set, and every terminal is
 * measured once when it clears — the size that matters is the one the drag ends on.
 */
let fitsPaused = false

export function fitsArePaused(): boolean {
  return fitsPaused
}

export function setFitsPaused(next: boolean): void {
  if (fitsPaused === next) return
  fitsPaused = next
  // Exposed for the smoke harness: "paused" is invisible from the outside
  // otherwise, and a probe has to be able to see that the pause really happened.
  if (window.localStorage.getItem('tdDebug') === '1') {
    ;(window as unknown as Record<string, unknown>)['__tdFitsPaused'] = next
  }
  if (!next) refitAll()
}

export function registerTerminal(sessionId: string, term: Terminal): void {
  terminals.set(sessionId, term)
}

export function unregisterTerminal(sessionId: string): void {
  terminals.delete(sessionId)
}

export function getTerminal(sessionId: string): Terminal | undefined {
  return terminals.get(sessionId)
}

/*
 * Which panes have just had a whole line selected with a triple-click.
 *
 * Selecting a line is only useful if the line can be pasted as a line, and the text
 * xterm hands over has no newline: pasting it lands glued to whatever follows. The
 * click count is not reported back through any xterm event, so it is remembered here
 * when the mouse goes down and consumed by both copy paths.
 *
 * Timed rather than sticky: a selection can also change by dragging or by a click
 * elsewhere, and a plain selection copied two minutes later must not grow a newline.
 */
const lineSelections = new Map<string, number>()
const LINE_SELECTION_WINDOW_MS = 2000

/** Remember that this pane's selection came from a triple-click, or from something else. */
export function noteClickCount(sessionId: string, detail: number): void {
  if (detail >= 3) lineSelections.set(sessionId, Date.now())
  else lineSelections.delete(sessionId)
}

export function forgetSelectionState(sessionId: string): void {
  lineSelections.delete(sessionId)
}

/**
 * The pane's selected text, ready for the clipboard.
 *
 * A line selection gets the newline it implies; anything else is copied verbatim.
 * Returns null when nothing is selected, so callers can fall back to another source.
 */
export function selectionTextFor(sessionId: string): string | null {
  const term = terminals.get(sessionId)
  if (!term) return null
  const text = term.getSelection()
  if (!text) return null
  const at = lineSelections.get(sessionId)
  const isLine = !!at && Date.now() - at < LINE_SELECTION_WINDOW_MS
  return isLine && !text.endsWith('\n') ? text + '\n' : text
}

/**
 * The full scrollback as plain text, one line per row.
 *
 * `translateToString(true)` trims trailing blanks, which matters because xterm's
 * rows are fixed-width and would otherwise pad every line with spaces.
 */
export function readScrollback(sessionId: string): string | null {
  const term = terminals.get(sessionId)
  if (!term) return null
  const buffer = term.buffer.active
  const lines: string[] = []
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i)
    lines.push(line ? line.translateToString(true) : '')
  }
  // Drop trailing blank rows so the saved file does not end in dead space.
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.join('\n')
}

/**
 * Cursor blink rate.
 *
 * xterm toggles its own `xterm-cursor-blink` class only while *its* blink option
 * is on, and we keep that off (our CSS owns the cadence). So the class is normally
 * absent — the app's animation therefore targets the cursor element itself, and
 * this attribute is what switches it on. Leaving `xterm-cursor-blink` out of the
 * selector is the whole point: a selector that waits for xterm's class never
 * matches, and the setting silently does nothing.
 *
 * `scale` is animated rather than `visibility` or `opacity`: the latter two are
 * also used for the "cursor is hidden" states, and overriding them would make a
 * hidden cursor reappear.
 */
export function applyCursorBlink(container: HTMLElement, blink: boolean, periodMs: number): void {
  const style = container.style
  if (!blink || periodMs <= 0) {
    style.removeProperty('--td-cursor-blink-duration')
    container.removeAttribute('data-cursor-blink')
    return
  }
  style.setProperty('--td-cursor-blink-duration', `${Math.max(120, periodMs)}ms`)
  container.setAttribute('data-cursor-blink', 'on')
}

/**
 * Publish the configured cursor shape as `data-cursor-style`.
 *
 * xterm can only be asked for block, bar or underline, so "outline" reaches the
 * DOM as a block; this attribute is how the stylesheet tells the two apart and
 * draws the hollow box.
 */
export function applyCursorShape(
  container: HTMLElement,
  cursorStyle: TerminalSettings['cursorStyle']
): void {
  container.setAttribute('data-cursor-style', cursorStyle)
}

/**
 * Publish the terminal's text colour as `--td-term-fg`.
 *
 * The hollow cursor is outlined in the *text* colour — that is what makes it a
 * black frame on a light palette and a white one on a dark palette — and the
 * colour lives in the palette, not in the stylesheet.
 */
export function applyCursorInk(container: HTMLElement, foreground: string | undefined): void {
  // Every palette defines a foreground; if one ever did not, leaving the property
  // unset keeps xterm's own filled cursor rather than an invisible outline.
  if (!foreground) return
  container.style.setProperty('--td-term-fg', foreground)
}

// ---- per-line timestamps -------------------------------------------------

/**
 * `[HH:MM:SS]`, to the second.
 *
 * Second resolution is deliberate: milliseconds make the column wide and the
 * digits churn faster than anyone reads them, and the clock the user compares
 * against is a wall clock. Fixed width, bracketed, matching the convention the
 * reference client (WindTerm) uses so the column reads as a gutter.
 */
function formatStamp(at: number): string {
  const d = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `[${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}]`
}

/** The second a timestamp falls in, for collapsing repeats within one second. */
function secondOf(at: number): number {
  return Math.floor(at / 1000)
}

/**
 * When each scrollback line was written.
 *
 * xterm has no per-line timestamp, so this tracks the moment a line first holds
 * text. Times are held in a parallel array and shifted whenever lines scroll off
 * the top of the buffer, which keeps the array exactly as long as the buffer and
 * needs no per-line markers.
 *
 * Two things move lines *without* scrolling them off, and neither can be followed by
 * index:
 *
 * - The alternate screen. A full-screen program (vim, less, htop, tmux) draws on a
 *   second buffer whose line numbers have nothing to do with the scrollback. xterm
 *   keeps the normal buffer untouched underneath, so nothing is recorded — and
 *   nothing dropped — while that screen is up, and the stamps are still right when
 *   the program exits.
 * - A re-wrap or a reset. Resizing re-wraps the buffer and `\x1bc` throws it away, and in
 *   both the same index ends up holding different text — but they are not the same case,
 *   and they are told apart by what the buffer looks like afterwards. A re-wrap keeps the
 *   bottom of the buffer where it was, so the times are re-anchored there: the newest
 *   lines keep the times they had, which is where the eye is, and the drift that comes
 *   from following a reflow as if it were a scroll is gone. Rows the re-wrap produced — the
 *   tail of a wrapped line, and any row the shift left without a time — inherit the newest
 *   time above them instead of being stamped with the moment of the resize, because they are
 *   those same old lines rearranged rather than new output. What no index arithmetic can
 *   recover without a reflow map, which xterm does not publish, is the exact row a shifted
 *   time belongs to: a resize can still leave a time on a nearby row. The labels are
 *   per-second and blank inside a repeated second, so a neighbour's second is usually the
 *   same one — but it is an approximation, and this is where it is written down.
 *   A reset leaves nothing behind
 *   but blank rows, so the times are dropped outright. Either way a line is never shown
 *   against a time that was measured for different text, which is what made the column
 *   look like it was jumping between wrong times.
 */
export class LineTimestamps {
  private times: Array<number | null> = []
  /** Buffer line count and base at the last sync, so moves can be detected. */
  private seenBaseY = 0
  /** Set by `rewrap()`: the next sync must re-anchor instead of following a scroll. */
  private rewrapped = false

  constructor(private readonly term: Terminal) {
    this.seenBaseY = term.buffer.active.baseY
    this.sync()
  }

  /**
   * A resize re-wrapped the buffer, so the times are re-anchored to its bottom.
   *
   * Called from the terminal's own resize event, which is the only way to tell a re-wrap
   * from a scroll: both move the base and the line count, and the difference is that a
   * re-wrap keeps the *bottom* of the buffer where it was. Anchoring there keeps the rows
   * the user is looking at right — following a scroll instead shifted the whole column by
   * a reflow's worth of lines, which is what made the times look like they were jumping.
   */
  rewrap(): void {
    this.rewrapped = true
    this.sync()
  }

  /**
   * Forget the mapping, because the buffer was cleared.
   *
   * Every time goes, and nothing is invented to replace them: the lines that survive a
   * clear are the blank ones, which have no arrival to report, and the next text to land
   * is stamped as it arrives.
   */
  reset(): void {
    const buffer = this.term.buffer.active
    this.times = new Array<number | null>(buffer.length).fill(null)
    this.rewrapped = false
    this.seenBaseY = buffer.baseY
  }

  /**
   * True when the text the array has times for has been taken away.
   *
   * Only a reset or a clear does that, and xterm 6 has no event for either, so it is
   * recognised by its result: the newest stamped lines are blank now. A line's text can
   * be *replaced*, but it cannot become empty unless something erased it — so a stamp on
   * a blank line is a leftover, and the honest answer for those lines is no time at all.
   */
  private cleared(): boolean {
    const buffer = this.term.buffer.active
    /*
     * A `clear` (erase in display) moves the viewport's content up into the scrollback,
     * so the base grows and the text is still there — it must not count as a clear. A
     * reset throws the buffer away instead, and that never grows the base.
     */
    if (buffer.baseY > this.seenBaseY) return false
    let checked = 0
    for (let i = this.times.length - 1; i >= 0 && checked < 5; i--) {
      const time = this.times[i]
      if (time === null || time === undefined) continue
      checked++
      const line = buffer.getLine(i)
      if (line && line.translateToString(true).length > 0) return false
    }
    return checked > 0
  }

  /** Call after every write; stamps newly written lines and follows scrolling. */
  sync(): void {
    const buffer = this.term.buffer.active
    const now = Date.now()

    // See the class comment: the alternate screen is a different buffer entirely.
    if (buffer.type === 'alternate') return

    if (this.cleared()) this.reset()

    const scrolled = buffer.baseY - this.seenBaseY
    /*
     * Read before the branches below clear it: the stamping has to know that these rows
     * came out of a re-wrap rather than arriving as new output.
     */
    const rewrapped = this.rewrapped
    if (rewrapped || scrolled < 0 || buffer.length < this.times.length) {
      /*
       * Not a scroll: the buffer was re-wrapped (flagged by `rewrap`), or lines were
       * dropped from the top by an erase of the scrollback (`\x1b[3J`, which lowers the
       * base without anything new arriving). The bottom of the buffer still holds what it
       * held, so the times — the newest of which live at the tail — are re-anchored there.
       */
      const overflow = this.times.length - buffer.length
      if (overflow > 0) this.times.splice(0, overflow)
      for (let i = 0; i < -overflow; i++) this.times.unshift(null)
      this.rewrapped = false
      this.seenBaseY = buffer.baseY
    } else if (scrolled > 0) {
      // A plain scroll: lines left the top of the buffer, and their times leave with them.
      this.times.splice(0, scrolled)
      this.seenBaseY = buffer.baseY
    }

    // Grow to match the buffer.
    while (this.times.length < buffer.length) this.times.push(null)

    // Stamp any line that now holds text and has no timestamp yet.
    for (let i = 0; i < buffer.length; i++) {
      if (this.times[i] !== null) continue
      const line = buffer.getLine(i)
      if (!line || line.translateToString(true).length === 0) continue
      /*
       * After a re-wrap these rows are the *same* lines rearranged, not new output: a row
       * that grew out of a wrapped line arrived with its parent, and the newest time above
       * it is the parent's. Stamping `now` here is what made the newest lines show the
       * moment of the resize — and a resize that landed in the same second as the write
       * hid it, which is why `smoke:features2` now waits for a second boundary first.
       */
      this.times[i] = (rewrapped ? this.nearestAbove(i) : null) ?? now
    }
  }

  /** The newest time above a line: a re-wrap's rows inherit from the row above them. */
  private nearestAbove(line: number): number | null {
    for (let i = line - 1; i >= 0; i--) {
      const t = this.times[i]
      if (t !== null && t !== undefined) return t
    }
    return null
  }

  /**
   * Timestamp for a buffer line, or null when the line was never written.
   *
   * Also null while a full-screen program owns the screen, and for every line once
   * the buffer has been remapped behind our back: a blank cell is a smaller lie than
   * a time that belongs to some other line.
   */
  at(line: number): string | null {
    if (this.unusable()) return null
    const t = this.times[line]
    return t === null || t === undefined ? null : formatStamp(t)
  }

  /**
   * The label to draw for a run of lines, blank inside a repeated second.
   *
   * Several lines usually land in the same second, and repeating the same
   * `[HH:MM:SS]` down the column is noise that makes the gutter hard to scan. The
   * time is drawn once, on the first line of each second, and the rest of that
   * second is left blank — so the eye follows the transitions instead.
   */
  labelAt(line: number): string | null {
    if (this.unusable()) return null
    const t = this.times[line]
    if (t === null || t === undefined) return null
    const previous = line > 0 ? this.times[line - 1] : null
    if (previous !== null && previous !== undefined && secondOf(previous) === secondOf(t)) {
      return null
    }
    return formatStamp(t)
  }

  /**
   * True when the array says nothing about the buffer that is on screen now.
   *
   * The alternate screen is the whole of it: a full-screen program draws on a second
   * buffer whose line numbers have nothing to do with the scrollback, and its own rows
   * have no arrival times to show. Everything else is handled in `sync`, so a read that
   * lands between two syncs still shows times that belong to the lines they name.
   */
  private unusable(): boolean {
    return this.term.buffer.active.type === 'alternate'
  }

  /** Total buffer lines, so a gutter can match the terminal's row count. */
  get lineCount(): number {
    return this.times.length
  }

  dispose(): void {
    this.times = []
  }
}

const stampRegistry = new Map<string, LineTimestamps>()

export function registerStamps(sessionId: string, stamps: LineTimestamps): void {
  stampRegistry.set(sessionId, stamps)
}

export function unregisterStamps(sessionId: string): void {
  stampRegistry.delete(sessionId)
}

export function getStamps(sessionId: string): LineTimestamps | undefined {
  return stampRegistry.get(sessionId)
}

/**
 * Run `listener` whenever the terminal repaints, which covers both new output
 * and scrolling.
 *
 * Used instead of a `requestAnimationFrame` loop by the timestamp gutter: a rAF
 * loop set up inside an effect can have its first frame cancelled by that
 * effect's own cleanup (React's double-invocation in development, and dockview
 * re-parenting), leaving a gutter that never populates. xterm's `onRender` is
 * driven by the terminal itself, so there is no such race.
 */
export function onTerminalRender(sessionId: string, listener: () => void): () => void {
  const term = terminals.get(sessionId)
  if (!term) return () => {}
  const sub = term.onRender(() => listener())
  return () => sub.dispose()
}

/*
 * Background-output activity.
 *
 * A pane the user is not looking at that starts printing is worth a hint — a dot
 * on its tab, a dot on its sidebar row. The report happens here rather than in
 * App state because the writer is `useTerminal`, which sits inside a pane and has
 * no path back to the app except through panel params it must not churn on every
 * chunk. Live backend data only: the replayed backlog a pane prints while it is
 * still the pane being watched, and TermDeck's own exit/error lines, are not
 * "activity somewhere else".
 */
const activityListeners = new Set<(sessionId: string) => void>()

/** Subscribe to live-output reports. Returns the unsubscribe function. */
export function onTerminalActivity(listener: (sessionId: string) => void): () => void {
  activityListeners.add(listener)
  return () => {
    activityListeners.delete(listener)
  }
}

/** Report that the session printed live output. Fired per chunk; cheap to ignore. */
export function reportTerminalActivity(sessionId: string): void {
  for (const listener of activityListeners) listener(sessionId)
}
