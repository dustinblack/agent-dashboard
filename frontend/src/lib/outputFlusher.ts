/**
 * Bounded output buffer with backpressure-aware flushing
 * for terminal output streams.
 *
 * Fixes two unbounded-growth failure modes in long-running
 * terminal sessions (issue #75):
 *
 * 1. **Unbounded memory in backgrounded windows.**
 *    requestAnimationFrame is fully suspended by Chrome in
 *    hidden tabs/windows, while Socket.IO output events keep
 *    arriving. A plain "append to string, flush on rAF"
 *    buffer therefore grows without limit while a terminal
 *    popup is minimized or covered. This flusher detects a
 *    hidden document and drains on a timer instead, and
 *    enforces a hard byte cap that forces an immediate
 *    synchronous flush as a last resort.
 *
 * 2. **Unbounded write backlog inside xterm.js.** Feeding
 *    term.write() faster than xterm can parse grows an
 *    internal queue, and user keystroke echo queues behind
 *    it — per-keystroke latency grows monotonically until
 *    the tab is restarted. This flusher requires the write
 *    sink to signal completion via a callback, and only
 *    schedules the next flush after the previous chunk has
 *    been fully processed, so a fast producer can never
 *    outrun the consumer by more than one chunk.
 */

/** Options controlling the flusher's behavior. */
export interface OutputFlusherOptions {
  /**
   * Hard cap on buffered characters. Exceeding it forces an
   * immediate synchronous flush (when no write is already in
   * flight) so the buffer can never grow without bound.
   */
  maxBufferedChars: number;

  /**
   * Flush interval in milliseconds used while the document
   * is hidden, because requestAnimationFrame never fires in
   * backgrounded windows.
   */
  hiddenFlushMs: number;

  /** Returns whether the document is currently hidden. */
  isHidden: () => boolean;

  /**
   * Schedules a callback on the next animation frame.
   * Defaults to window.requestAnimationFrame. Injectable for
   * tests.
   */
  scheduleFrame?: (cb: () => void) => number;

  /** Cancels a frame scheduled by scheduleFrame. */
  cancelFrame?: (id: number) => void;

  /**
   * The write sink (e.g. xterm's term.write). Must invoke
   * onDone exactly once, after the chunk has been fully
   * processed — this is the backpressure signal.
   */
  write: (chunk: string, onDone: () => void) => void;
}

/** Handle returned by createOutputFlusher. */
export interface OutputFlusher {
  /** Append output data to the buffer and schedule a flush. */
  push: (data: string) => void;
  /**
   * Switch a pending animation-frame flush to a timer.
   * Call when the document becomes hidden — rAF callbacks
   * already scheduled will never fire while hidden.
   */
  onHidden: () => void;
  /** Drop all buffered data and cancel pending flushes. */
  dispose: () => void;
}

/**
 * Creates an output flusher. See the module docstring for
 * the growth problems this guards against.
 *
 * @param opts - Behavior configuration, including the write
 *   sink and its completion callback contract.
 * @returns A handle with push/onHidden/dispose methods.
 */
export function createOutputFlusher(opts: OutputFlusherOptions): OutputFlusher {
  let buffer = '';
  let frameId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let writeInFlight = false;
  let disposed = false;

  const scheduleFrame =
    opts.scheduleFrame ??
    ((cb: () => void) => window.requestAnimationFrame(cb));
  const cancelFrame =
    opts.cancelFrame ?? ((id: number) => window.cancelAnimationFrame(id));

  const cancelPending = () => {
    if (frameId !== null) {
      cancelFrame(frameId);
      frameId = null;
    }
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  const flush = () => {
    frameId = null;
    timerId = null;
    if (!buffer) return;
    const chunk = buffer;
    buffer = '';
    writeInFlight = true;
    opts.write(chunk, () => {
      // The sink finished processing the chunk. Only now do
      // we feed it more — this caps the internal write
      // backlog at one chunk regardless of producer rate.
      writeInFlight = false;
      if (!disposed && buffer) schedule();
    });
  };

  const schedule = () => {
    cancelPending();
    if (writeInFlight) return; // completion callback will reschedule
    if (opts.isHidden()) {
      // rAF never fires while hidden — drain on a timer so
      // the buffer stays bounded in backgrounded windows.
      timerId = setTimeout(flush, opts.hiddenFlushMs);
    } else {
      frameId = scheduleFrame(flush);
    }
  };

  return {
    push(data: string) {
      if (disposed || !data) return;
      buffer += data;
      if (buffer.length >= opts.maxBufferedChars) {
        // Hard cap exceeded — flush synchronously rather
        // than let the buffer grow without bound.
        cancelPending();
        if (!writeInFlight) flush();
      } else if (frameId === null && timerId === null && !writeInFlight) {
        schedule();
      }
    },

    onHidden() {
      // A frame scheduled while visible will never fire now
      // that the document is hidden — reschedule on a timer.
      if (buffer && frameId !== null) schedule();
    },

    dispose() {
      disposed = true;
      cancelPending();
      buffer = '';
    },
  };
}
