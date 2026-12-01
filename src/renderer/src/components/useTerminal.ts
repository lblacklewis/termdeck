import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'

import type { ClipboardSettings, SessionExitInfo, TerminalSettings, Theme } from '@shared/types'
import { buildTerminalOptions, terminalThemeFor, xtermCursorStyle } from './terminalTheme'
import {
  LineTimestamps,
  applyCursorBlink,
  applyCursorInk,
  applyCursorShape,
  fitsArePaused,
  forgetSelectionState,
  noteClickCount,
  registerRefit,
  registerStamps,
  registerTerminal,
  reportTerminalActivity,
  selectionTextFor,
  unregisterRefit,
  unregisterStamps,
  unregisterTerminal
} from './terminalRegistry'
import { registerSink, routeInput, unregisterSink } from './broadcast'
import { attachSuggestions } from './commandSuggest'
import { attachHighlighter } from './highlight'
import { attachFinder, type FindStatus, type TerminalFinder } from './terminalFind'
import { matchesBinding } from './useShortcuts'

export interface TerminalHandle {
  /** Re-measure the terminal against its container and notify the backend. */
  refit(): void
  /** Notify the backend of the current size again, even if it has not changed. */
  resendSize(): void
  focus(): void
  getSelection(): string
  paste(text: string): void
  write(text: string): void
  /** Apply changed appearance settings to the live terminal. */
  applySettings(settings: TerminalSettings): void
  /** Repaint with a different theme palette. */
  applyTheme(theme: Theme): void
  /** Text search over the scrollback; the pane's own search bar drives it. */
  find: TerminalFinder
}

interface UseTerminalOptions {
  terminal: TerminalSettings
  clipboard: ClipboardSettings
  /** Active theme, so the terminal palette follows the app. */
  theme: Theme
  onExit?: (info: SessionExitInfo) => void
  /** Ctrl+F inside the pane. The pane owns the box, so it decides what to show. */
  /**
   * The chord that opens this pane's search box, as configured in settings.
   *
   * Empty means unbound. The pane claims this chord and this chord only — see the key
   * handler below for why the old unconditional `Ctrl+F` had to go.
   */
  findKeys?: string
  onFindRequest?: () => void
  /** Which hit of how many, for the box's counter. */
  onFindStatus?: (status: FindStatus) => void
}

/**
 * Make sure the primary terminal face is loaded before xterm measures the cell.
 *
 * Resolves true only when there was actually a face to load — a bundled woff2 that
 * was not in the cache yet. A family the browser resolves from the system, or one
 * that is not installed at all, has nothing to load and resolves to no faces, so
 * callers can use the answer to skip a redundant refit.
 */
export async function loadTerminalFont(stack: string): Promise<boolean> {
  const primary = stack.split(',')[0]?.trim().replace(/^["']|["']$/g, '')
  if (!primary) return false
  try {
    const faces = await document.fonts.load(`16px "${primary}"`)
    return faces.length > 0
  } catch {
    // A malformed family is not worth failing a font change over; the browser
    // falls back on its own.
    return false
  }
}

export function useTerminal(
  containerRef: React.RefObject<HTMLDivElement | null>,
  sessionId: string,
  options: UseTerminalOptions
): { handle: React.RefObject<TerminalHandle | null>; container: HTMLDivElement | null } {
  const handleRef = useRef<TerminalHandle | null>(null)
  // The terminal's host element, published once mounted so consumers (clipboard
  // listeners) can bind immediately instead of waiting for a re-render.
  const [container, setContainer] = useState<HTMLDivElement | null>(null)

  // Latest values, without re-creating the terminal or re-binding listeners.
  const optionsRef = useRef(options)
  optionsRef.current = options

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const term = new Terminal({
      ...buildTerminalOptions(optionsRef.current.terminal),
      theme: terminalThemeFor(optionsRef.current.theme)
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(new WebLinksAddon())
    term.open(container)
    // The cursor's shape and ink are ours to draw (see the hollow cursor rules in
    // the stylesheet), so they are set here rather than left to xterm's defaults.
    applyCursorShape(container, optionsRef.current.terminal.cursorStyle)
    applyCursorInk(container, terminalThemeFor(optionsRef.current.theme).foreground)

    /*
     * Re-measure once the chosen face is really available.
     *
     * xterm measures the character cell the moment it opens, and a bundled font
     * (Roboto Mono, JetBrains Mono) may still be in flight — measuring the
     * fallback leaves every pane at the wrong columns until something else
     * happens to refit it. A font the browser cannot resolve resolves anyway, so
     * this costs one promise and no waiting when the font is already loaded.
     */
    void loadTerminalFont(optionsRef.current.terminal.fontFamily).then((loaded) => {
      if (loaded) scheduleFit()
    })

    /*
     * Stamp the session id onto the terminal's root element.
     *
     * Every pane renders the same markup, so without this there is no way to tell
     * which `.xterm` belongs to which session from outside; a probe measuring
     * "the terminal" was silently measuring whichever pane happened to come first
     * in DOM order, and reported a healthy other pane while a broken one sat
     * beside it.
     */
    const root = container.querySelector<HTMLElement>('.xterm')
    if (root) root.dataset.terminalId = sessionId

    /*
     * Output highlighting, attached here because nothing else holds this terminal.
     *
     * It reads the settings through a ref rather than taking them as an argument: the
     * pane re-renders on every settings change, this effect does not, and the scan
     * happens on its own schedule rather than during a render.
     */
    const highlight = attachHighlighter(term, () => optionsRef.current.terminal)

    /*
     * Text search lives here because the buffer does: the pane has no way to read the
     * scrollback, and a search that had to round-trip through the main process could
     * not answer a keystroke.
     */
    const finder = attachFinder(term, (status) => optionsRef.current.onFindStatus?.(status))

    /*
     * Leave the session shortcuts alone.
     *
     * xterm claims keys before the window sees them and, for a key it handles,
     * calls `stopPropagation` — so `Alt`+digit and `Alt`+`[` / `Alt`+`]` never
     * reached the app's own listener, and the app's own listener is the only thing
     * that knows what they mean here.
     *
     * Worse than doing nothing: xterm reads them as "Alt plus a character" and
     * sends an escape sequence to the shell. `Alt`+`]` sends a bare `ESC ]`, which
     * opens an OSC string in the shell's line editor and leaves it waiting — every
     * keystroke after it disappears into the sequence until a terminator arrives.
     *
     * Returning false here means xterm neither sends anything nor stops the event.
     */
    term.attachCustomKeyEventHandler((event: KeyboardEvent) => {
      /*
       * The pane's search box, on the chord the user configured — and on nothing else.
       *
       * `Ctrl+F` used to be claimed unconditionally here, which meant a full-screen
       * program never received it: page-forward in `vim` and `less`, forward-char in
       * every readline line editor. Nobody could give it back, because the claim was
       * hard-coded. Now only the configured chord is claimed; anything else falls
       * through to xterm, which sends `0x06` for `Ctrl+F` — exactly what those programs
       * are waiting for.
       *
       * Returning false keeps the *claimed* chord out of the data stream and tells the
       * pane directly, rather than through the app's window listener, which xterm's own
       * `stopPropagation` would have hidden.
       */
      const findKeys = optionsRef.current.findKeys ?? ''
      if (findKeys && matchesBinding(event, findKeys)) {
        event.preventDefault()
        optionsRef.current.onFindRequest?.()
        return false
      }

      if (event.altKey && !event.ctrlKey && !event.metaKey) {
        const isSessionChord =
          event.key === '[' || event.key === ']' || /^[1-9]$/.test(event.key)
        if (isSessionChord) return false
      }
      return true
    })

    let disposed = false
    let rafId = 0
    let lastCols = 0
    let lastRows = 0
    /**
     * Set when the size has to be sent even though it has not changed.
     *
     * A reconnect builds a new PTY behind the same pane. The terminal never resized, so
     * the "only when it changed" guard below would never tell the new backend how big
     * the screen is, and a full-screen program draws for whatever size it was born
     * with. Cleared only once a fit has actually gone through, because a pane that is
     * hidden (an inactive tab measures 0x0) cannot push anything yet.
     */
    let resendPending = false

    const api = window.termdeck

    /**
     * Whether xterm's renderer has measured its cell yet.
     *
     * `FitAddon.proposeDimensions()` returns early when the rendered cell has no
     * size, so `fit()` silently does nothing and the terminal stays at xterm's
     * default 80x24 — while the pane around it is the correct 791px tall. Calling
     * `fit()` again in that window cannot help, because the early return happens
     * before any measurement; the fix is to wait until the renderer is ready.
     */
    const rendererReady = (): boolean => {
      const dims = (term as unknown as {
        _core?: { _renderService?: { dimensions?: { css?: { cell?: { height?: number } } } } }
      })._core?._renderService?.dimensions?.css?.cell?.height
      return typeof dims === 'number' && dims > 0
    }

    /**
     * Test hook: the last few fit attempts and why they bailed.
     *
     * Only under `localStorage.tdDebug`. A terminal that will not fit has several
     * distinct causes — a zero-size container, an unmeasured renderer, a throw from
     * `fit()` — and from outside they look identical.
     */
    const noteFit = (message: string): void => {
      if (window.localStorage.getItem('tdDebug') !== '1') return
      const log = ((window as unknown as Record<string, unknown>)['__tdFitTrail'] ??= []) as string[]
      log.push(`${Math.round(performance.now())} ${message}`)
      if (log.length > 40) log.shift()
    }

    const doFit = (): void => {
      if (disposed) return
      // An inactive dockview tab keeps its element in the DOM but at 0x0, and
      // fit() throws for a zero-size element — skip rather than spam errors.
      if (container.clientWidth === 0 || container.clientHeight === 0) {
        noteFit('zero-size container')
        return
      }
      if (!rendererReady()) {
        noteFit('renderer not measured')
        return
      }
      const w = container.clientWidth
      const h = container.clientHeight
      try {
        fit.fit()
      } catch (err) {
        noteFit('fit threw: ' + String((err as Error)?.message || err))
        return
      }
      noteFit(`fit ${w}x${h} -> ${term.cols}x${term.rows}`)
      if (resendPending || term.cols !== lastCols || term.rows !== lastRows) {
        lastCols = term.cols
        lastRows = term.rows
        resendPending = false
        api.resizeSession(sessionId, term.cols, term.rows)
      }
    }

    /**
     * Tell the backend the current size again, changed or not.
     *
     * Called when the session behind this terminal is replaced: the pane is the same
     * one and its box has not moved, so nothing else would ever send it.
     */
    const resendSize = (): void => {
      resendPending = true
      doFit()
    }

    /**
     * Keep the terminal fitted to its container.
     *
     * Event-driven fitting is not sufficient here. `ResizeObserver` only fires on
     * a *change*, `requestAnimationFrame` coalesces, and the pane settles over
     * several frames as dockview and the flex layout resolve — so the one fit that
     * matters can be computed against an intermediate box and never repeated,
     * leaving the pane 791px tall with the terminal still at xterm's 80x24
     * default.
     *
     * A short bounded watchdog therefore drives the fit directly: it compares the
     * height the rows need against the height available and refits while they
     * disagree, then stops. It costs a comparison per tick and is independent of
     * which layout event happens to arrive.
     */
    const fitToBox = (): void => {
      if (disposed) return
      /*
       * A drag in progress is measured once, at the end, rather than on every
       * frame of it: see `setFitsPaused`. The resume fits everything, so nothing
       * is left at the size it happened to have mid-gesture.
       */
      if (fitsArePaused()) return
      const h = container.clientHeight
      const w = container.clientWidth
      if (h <= 0 || w <= 0) return

      doFit()

      const screen = container.querySelector('.xterm-screen') as HTMLElement | null
      const cell = screen && term.rows > 0 ? screen.getBoundingClientRect().height / term.rows : 0
      if (cell > 0 && Math.abs(term.rows * cell - h) >= cell) scheduleFit()
    }

    const scheduleFit = (): void => {
      if (rafId) cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(fitToBox)
    }

    /*
     * Keep fitting until the terminal matches its box, then stop.
     *
     * This used to stop after six seconds regardless. That is enough while the
     * pane settles during startup, but a pane added into an arrangement that is
     * still resolving can take longer than that to reach its final height — and
     * once the watchdog had stopped, nothing was left to notice: the terminal
     * stayed at xterm's 80x24 default with an empty screen while the pane around
     * it was the correct 791px tall. A fix that passes on the runs where the pane
     * happened to settle quickly is not a fix.
     *
     * Success is the exit condition, not elapsed time. It is still bounded by a
     * tick count so a box that can never be satisfied cannot spin forever.
     */
    let ticks = 0
    const watchdog = window.setInterval(() => {
      if (disposed) return
      ticks++
      const h = container.clientHeight
      const screen = container.querySelector('.xterm-screen') as HTMLElement | null
      const cell = screen && term.rows > 0 ? screen.getBoundingClientRect().height / term.rows : 0
      const ready = rendererReady() && cell > 0
      // The renderer may not have measured its cell yet, in which case the fit did
      // nothing and has to be retried; otherwise compare rows against the box.
      const wrong = h > 0 && (!ready || Math.abs(term.rows * cell - h) >= cell)
      if (wrong) scheduleFit()
      // A terminal with real rows in it has been fitted; anything more is drift.
      else if (ready && term.rows > 24) window.clearInterval(watchdog)
      if (ticks > 900) window.clearInterval(watchdog)
    }, 120)

    const paste = (text: string): void => {
      // term.paste() respects bracketed-paste mode, which is what a shell
      // expects; feeding the raw string via write() would corrupt multi-line
      // input in editors like vim.
      term.paste(text)
    }

    handleRef.current = {
      refit: scheduleFit,
      /** For a reconnect: the new backend has never been told the pane's size. */
      resendSize,
      focus: () => term.focus(),
      getSelection: () => term.getSelection(),
      paste,
      write: (text: string) => term.write(text),
      applySettings: (settings: TerminalSettings) => {
        term.options.fontFamily = settings.fontFamily
        term.options.fontSize = settings.fontSize
        term.options.lineHeight = settings.lineHeight
        term.options.cursorStyle = xtermCursorStyle(settings.cursorStyle)
        // Cursor blinking is driven by our own CSS (see applyCursorBlink): xterm
        // only toggles its blink class while its own option is on, and its built-in
        // tick is far too fast. Leaving the option off keeps the cursor steady at
        // the xterm level and lets the chosen rate apply.
        term.options.cursorBlink = false
        applyCursorBlink(container, settings.cursorBlink, settings.cursorBlinkMs)
        applyCursorShape(container, settings.cursorStyle)
        term.options.scrollback = settings.scrollback
        // The rules, the palette or the switch itself may have changed.
        highlight.refresh()
        scheduleFit()
        // Switching to a bundled face has the same race as opening with one: the
        // first measurement can land on the fallback.
        void loadTerminalFont(settings.fontFamily).then((loaded) => {
          if (loaded) scheduleFit()
        })
      },
      applyTheme: (theme: Theme) => {
        // xterm repaints on the next frame with the new palette.
        const palette = terminalThemeFor(theme)
        term.options.theme = palette
        applyCursorInk(container, palette.foreground)
      },
      find: finder
    }

    // Expose the resolved container so consumers can attach DOM listeners now
    // rather than waiting for a re-render that never comes.
    setContainer(container)

    // Per-line timestamps for the optional gutter beside the terminal.
    //
    // Synced from `onWriteParsed`, not right after `write()`: xterm parses a
    // write asynchronously, so a sync taken immediately after sees the buffer as
    // it was *before* the chunk — every line then stays unstamped forever, and
    // the gutter renders its full height of blank rows next to real output.
    const stamps = new LineTimestamps(term)
    const writeParsedSub = term.onWriteParsed(() => stamps.sync())
    /*
     * A resize re-wraps the buffer, so text moves between rows and the parallel array of
     * times no longer lines up with it. `onWriteParsed` would only notice that on the next
     * write, so the terminal's own resize event re-anchors the times to the bottom of the
     * buffer right away: the newest lines keep the times they had, instead of the whole
     * column shifting by a reflow's worth of rows.
     */
    const stampResizeSub = term.onResize(() => stamps.rewrap())
    applyCursorBlink(container, optionsRef.current.terminal.cursorBlink, optionsRef.current.terminal.cursorBlinkMs)

    // Test hook: lets the smoke harness drive a real selection, which is what
    // copy-on-select reacts to. Enabled only under localStorage.tdDebug.
    // Test hook: exposes the terminal so the smoke harness can drive a real
    // selection and inspect the buffer. Enabled only under localStorage.tdDebug.
    if (window.localStorage.getItem('tdDebug') === '1') {
      const debug = ((window as unknown as Record<string, unknown>)['__tdTerminals'] ??= {}) as Record<
        string,
        unknown
      >
      debug[sessionId] = { term, handle: handleRef.current, stamps, find: finder }
    }
    // Always available: copy/save-output and the timestamp gutter read the
    // scrollback through this, and those must work outside debug builds.
    registerTerminal(sessionId, term)
    registerStamps(sessionId, stamps)
    // Published so the docking layer can ask every terminal to re-measure after
    // it corrects the container's size.
    registerRefit(sessionId, scheduleFit)

    scheduleFit()
    term.focus()

    /*
     * Inline suggestions, attached to this pane's own container so the popup is
     * positioned against the cursor and its keys are captured before xterm turns
     * them into escape sequences. Created before the input subscription below,
     * which feeds it.
     */
    const suggest = attachSuggestions({
      container,
      term,
      write: (data) => api.writeSession(sessionId, data),
      enabled: optionsRef.current.terminal.suggestions !== false,
      // History stores what the shell is about to run, not the keys typed.
      report: (command) => void api.recordCommand(sessionId, command)
    })

    /*
     * A full-screen program takes the alternate buffer, and the popup belongs to the
     * shell prompt only. Watching the repaint is what closes it on the Enter that
     * started vim — there is no keystroke after that to react to.
     */
    const writeSub = term.onWriteParsed(() => suggest.sync())

    const dataSub = term.onData((data) => {
      /*
       * Fan out to the other panes, then always write to this one. `routeInput`
       * returns false by design so this pane's own write is not suppressed — it is
       * the pane the user is typing in, and it has to show what they typed.
       */
      routeInput(sessionId, data)
      api.writeSession(sessionId, data)
      // Mirror the keystroke into the line the suggestions filter on. Fed after the
      // write so the popup only ever completes text the shell already has.
      suggest.feed(data)
    })

    // How a keystroke typed in another pane reaches this one.
    registerSink(sessionId, (data) => api.writeSession(sessionId, data))

    /*
     * Remember how many clicks a press was.
     *
     * A triple-click selects the whole line, and xterm does not report the click count
     * back through any event — so it is noted here, on the way in, and read by the copy
     * paths. `detail` is the browser's own click counter, which is what xterm itself
     * dispatches on.
     */
    const onMouseDown = (event: MouseEvent): void => noteClickCount(sessionId, event.detail)
    container.addEventListener('mousedown', onMouseDown, true)

    // Copy-on-select: mirror any new selection straight to the OS clipboard, so
    // Ctrl+C stays free for the remote shell. A line selection is copied with its
    // newline; see `selectionTextFor`.
    const selectionSub = term.onSelectionChange(() => {
      if (!optionsRef.current.clipboard.copyOnSelect) return
      const selection = selectionTextFor(sessionId)
      if (selection) void api.copyToClipboard(selection)
    })

    // Output produced before this terminal subscribed (SSH handshakes can take
    // seconds) is replayed from the main process's rolling buffer. `seenSeq`
    // guards against rendering a chunk twice when replay and live data overlap.
    let seenSeq = 0

    const offData = api.onSessionData((id, chunk, seq) => {
      if (id !== sessionId) return
      if (seq <= seenSeq) return
      seenSeq = seq
      term.write(chunk)
      /*
       * Live output from the backend — the replay above and TermDeck's own
       * error/exit lines stay out of it. Whether this counts as *background*
       * activity is decided by whoever listens; this only says "this pane
       * printed something just now".
       */
      reportTerminalActivity(sessionId)
    })

    void api
      .replaySession(sessionId)
      .then((replay) => {
        if (disposed || !replay) return
        if (replay.seq > seenSeq) seenSeq = replay.seq
        if (replay.data) term.write(replay.data)
      })
      .catch(() => {
        // Session already gone; the exit event will report it.
      })

    const offError = api.onSessionError((id, message) => {
      if (id === sessionId) term.write(`\r\n\x1b[31m[termdeck] ${message}\x1b[0m\r\n`)
    })

    const offExit = api.onSessionExit((id, info) => {
      if (id !== sessionId) return
      term.write(`\r\n\x1b[33m[termdeck] session ended (exit ${info.code ?? 'n/a'})\x1b[0m\r\n`)
      optionsRef.current.onExit?.(info)
    })

    const observer = new ResizeObserver(scheduleFit)
    observer.observe(container)

    /*
     * Fit once now, and once more after layout settles.
     *
     * Registering the observer alone is not enough: it only fires on a *change*,
     * and dockview can attach a panel before its group has been measured. Without
     * this first fit the terminal keeps xterm's default 80x24 forever, so it
     * paints 456px tall inside a 791px host — which left a dead band at the
     * bottom of the pane that the snippet bar appeared to cover.
     */
    scheduleFit()
    const settleTimer = window.setTimeout(scheduleFit, 120)

    // Broadcast by ReactContentRenderer.onShow when a hidden pane reappears.
    const onShown = (): void => scheduleFit()
    window.addEventListener('termdeck:panel-shown', onShown)

    return () => {
      disposed = true
      if (rafId) cancelAnimationFrame(rafId)
      window.clearTimeout(settleTimer)
      window.clearInterval(watchdog)
      handleRef.current = null
      highlight.dispose()
      finder.dispose()
      unregisterTerminal(sessionId)
      unregisterRefit(sessionId)
      unregisterStamps(sessionId)
      unregisterSink(sessionId)
      forgetSelectionState(sessionId)
      container.removeEventListener('mousedown', onMouseDown, true)
      stamps.dispose()
      if (window.localStorage.getItem('tdDebug') === '1') {
        const debug = (window as unknown as Record<string, unknown>)['__tdTerminals'] as
          | Record<string, unknown>
          | undefined
        if (debug) delete debug[sessionId]
      }
      observer.disconnect()
      window.removeEventListener('termdeck:panel-shown', onShown)
      suggest.dispose()
      dataSub.dispose()
      writeSub.dispose()
      selectionSub.dispose()
      writeParsedSub.dispose()
      stampResizeSub.dispose()
      offData()
      offError()
      offExit()
      term.dispose()
    }
  }, [containerRef, sessionId])

  // Apply appearance changes to the live terminal without rebuilding it, so
  // changing the font in settings updates every open pane immediately.
  const highlightRuleKey = options.terminal.highlightRules.join(',')
  useEffect(() => {
    handleRef.current?.applySettings(options.terminal)
  }, [
    options.terminal.fontFamily,
    options.terminal.fontSize,
    options.terminal.lineHeight,
    options.terminal.cursorStyle,
    options.terminal.cursorBlink,
    options.terminal.scrollback,
    options.terminal.highlightEnabled,
    options.terminal.highlightScheme,
    // Joined: a settings load hands over a fresh array with the same contents, and
    // comparing identities would re-apply every appearance setting on every save.
    highlightRuleKey
  ])

  // Follow the active theme without rebuilding the terminal.
  useEffect(() => {
    handleRef.current?.applyTheme(options.theme)
  }, [options.theme])

  return { handle: handleRef, container }
}
