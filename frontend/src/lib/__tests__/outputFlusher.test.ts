/**
 * Unit tests for the bounded output flusher (issue #75).
 *
 * The flusher is exercised with an injectable frame
 * scheduler and manual write-completion callbacks so no
 * real animation frames or xterm instances are needed.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { createOutputFlusher } from '../outputFlusher';

/** Creates a flusher wired to a controllable fake sink. */
function makeFlusher(overrides: Record<string, unknown> = {}) {
  const writes: string[] = [];
  const pendingCallbacks: Array<() => void> = [];
  const write = (chunk: string, onDone: () => void) => {
    writes.push(chunk);
    pendingCallbacks.push(onDone);
  };
  // Manual frame control: fire() invokes scheduled callbacks.
  let frames: Array<() => void> = [];
  let nextFrameId = 1;
  const scheduleFrame = (cb: () => void) => {
    frames.push(cb);
    return nextFrameId++;
  };
  const cancelFrame = vi.fn();

  const flusher = createOutputFlusher({
    maxBufferedChars: 1024 * 1024,
    hiddenFlushMs: 150,
    isHidden: () => false,
    scheduleFrame,
    cancelFrame,
    write,
    ...overrides,
  });

  return {
    flusher,
    writes,
    /** Number of write() calls so far. */
    writeCount: () => writes.length,
    /** Complete the oldest unfinished write (backpressure signal). */
    completeWrite: () => {
      const cb = pendingCallbacks.shift();
      if (cb) cb();
    },
    /** Fire all scheduled animation frames. */
    fireFrames: () => {
      const current = frames;
      frames = [];
      current.forEach((cb) => cb());
    },
    cancelFrame,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('createOutputFlusher', () => {
  it('coalesces multiple pushes into a single write', () => {
    const t = makeFlusher();
    t.flusher.push('hello ');
    t.flusher.push('world');
    t.fireFrames();
    expect(t.writes).toEqual(['hello world']);
  });

  it('does not write an empty buffer', () => {
    const t = makeFlusher();
    t.fireFrames();
    expect(t.writeCount()).toBe(0);
  });

  it('waits for write completion before scheduling the next flush', () => {
    const t = makeFlusher();
    t.flusher.push('chunk1');
    t.fireFrames();
    expect(t.writeCount()).toBe(1);

    // While the first write is still being processed, new
    // data must NOT trigger another flush.
    t.flusher.push('chunk2');
    t.fireFrames();
    expect(t.writeCount()).toBe(1);

    // Completion (backpressure signal) releases the next one.
    t.completeWrite();
    t.fireFrames();
    expect(t.writes).toEqual(['chunk1', 'chunk2']);
  });

  it('auto-reschedules when data arrives after a completed write', () => {
    const t = makeFlusher();
    t.flusher.push('a');
    t.fireFrames();
    t.completeWrite();

    t.flusher.push('b');
    t.fireFrames();
    expect(t.writes).toEqual(['a', 'b']);
  });

  it('flushes synchronously when the hard cap is exceeded', () => {
    const t = makeFlusher({ maxBufferedChars: 10 });
    t.flusher.push('0123456789ABCDEFGH'); // 18 chars > cap
    // No frames fired — the cap forces an immediate write.
    expect(t.writeCount()).toBe(1);
    expect(t.writes).toEqual(['0123456789ABCDEFGH']);
  });

  it('uses a timer instead of frames while hidden', () => {
    vi.useFakeTimers();
    const t = makeFlusher({ isHidden: () => true });
    t.flusher.push('data');
    t.fireFrames(); // must be a no-op — nothing on frames
    expect(t.writeCount()).toBe(0);

    vi.advanceTimersByTime(150);
    expect(t.writes).toEqual(['data']);
  });

  it('switches a pending frame flush to a timer on onHidden', () => {
    vi.useFakeTimers();
    let hidden = false;
    const t = makeFlusher({ isHidden: () => hidden });
    t.flusher.push('data');
    expect(t.writeCount()).toBe(0); // scheduled on a frame

    hidden = true;
    t.flusher.onHidden();
    vi.advanceTimersByTime(150);
    expect(t.writes).toEqual(['data']);
  });

  it('dispose cancels pending flushes and drops buffered data', () => {
    const t = makeFlusher();
    t.flusher.push('data');
    t.flusher.dispose();
    t.fireFrames();
    expect(t.writeCount()).toBe(0);
    expect(t.cancelFrame).toHaveBeenCalled();
  });

  it('ignores pushes after dispose', () => {
    const t = makeFlusher({ maxBufferedChars: 5 });
    t.flusher.dispose();
    t.flusher.push('data');
    expect(t.writeCount()).toBe(0);
  });
});
