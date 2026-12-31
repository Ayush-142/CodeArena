import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createResultTracker, onMissedEvents } from './resultTracker';

interface Request {
  id: string;
  reply: (status: string) => Promise<void>;
  fail: (err: Error) => Promise<void>;
}

describe('createResultTracker', () => {
  let requests: Request[];
  const onResult = vi.fn();
  const gone = new Error('gone');

  function create() {
    return createResultTracker<string>({
      fetchResult: (id) =>
        new Promise((resolve, reject) => {
          const settle = async (action: () => void) => {
            action();
            await vi.advanceTimersByTimeAsync(0);
          };
          requests.push({ id, reply: (s) => settle(() => resolve(s)), fail: (e) => settle(() => reject(e)) });
        }),
      isFinal: (status) => status !== 'queued' && status !== 'running',
      onResult,
      isPermanentError: (err) => err === gone,
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    requests = [];
    onResult.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it('asks after 800 ms and then every 10 s, without any event', async () => {
    create().track('a');
    await vi.advanceTimersByTimeAsync(799);
    expect(requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toHaveLength(1);
    await requests[0].reply('queued');
    await vi.advanceTimersByTimeAsync(9_200);
    expect(requests).toHaveLength(2);
    await requests[1].reply('running');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requests).toHaveLength(3);
    expect(onResult.mock.calls).toEqual([['queued'], ['running']]);
  });

  it.each(['AC', 'WA', 'CE', 'JE'])('stops at the final result %s', async (status) => {
    const tracker = create();
    tracker.track('a');
    tracker.check();
    await requests[0].reply(status);
    tracker.check();
    tracker.check('a');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests).toHaveLength(1);
    expect(onResult.mock.calls).toEqual([[status]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports a final result once, also when two requests were open', async () => {
    const tracker = create();
    tracker.track('a');
    tracker.check();
    tracker.check();
    await requests[0].reply('AC');
    await requests[1].reply('AC');
    expect(onResult).toHaveBeenCalledTimes(1);
  });

  it('ignores replies and events for an older one', async () => {
    const tracker = create();
    tracker.track('old');
    tracker.check();
    tracker.track('new');
    await requests[0].reply('WA');
    expect(onResult).not.toHaveBeenCalled();
    tracker.check('old');
    expect(requests).toHaveLength(1);
    tracker.check('new');
    expect(requests[1].id).toBe('new');
    await requests[1].reply('AC');
    expect(onResult.mock.calls).toEqual([['AC']]);
  });

  it('ignores a reply that a newer request has overtaken', async () => {
    const tracker = create();
    tracker.track('a');
    tracker.check();
    tracker.check();
    await requests[1].reply('running');
    await requests[0].reply('queued');
    expect(onResult.mock.calls).toEqual([['running']]);
  });

  it('keeps asking after a failed request, and while one hangs', async () => {
    const tracker = create();
    tracker.track('a');
    tracker.check();
    await requests[0].fail(new Error('offline'));
    await vi.advanceTimersByTimeAsync(800); // hangs
    await vi.advanceTimersByTimeAsync(9_200);
    expect(requests).toHaveLength(3);
    await requests[2].reply('AC');
    expect(onResult.mock.calls).toEqual([['AC']]);
  });

  it('gives up on a permanent error, unless it is about an older one', async () => {
    const tracker = create();
    tracker.track('old');
    tracker.check();
    tracker.track('a');
    await requests[0].fail(gone);
    tracker.check();
    expect(requests).toHaveLength(2);
    await requests[1].fail(gone);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does nothing after stop(), but can track again', async () => {
    const tracker = create();
    tracker.track('a');
    tracker.check();
    tracker.stop();
    await requests[0].reply('AC');
    tracker.check();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests).toHaveLength(1);
    expect(onResult).not.toHaveBeenCalled();
    tracker.track('b');
    await vi.advanceTimersByTimeAsync(800);
    expect(requests).toHaveLength(2);
  });
});

describe('onMissedEvents', () => {
  function setup() {
    const socket = new EventEmitter();
    const page = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState });
    const check = vi.fn();
    const show = (state: DocumentVisibilityState) => {
      page.visibilityState = state;
      page.dispatchEvent(new Event('visibilitychange'));
    };
    return { socket, page, check, show };
  }

  it('checks when the socket connects and when the page becomes visible, not when it is hidden', () => {
    const { socket, page, check, show } = setup();
    onMissedEvents(check, socket, page);
    socket.emit('connect');
    expect(check).toHaveBeenCalledTimes(1);
    show('hidden');
    expect(check).toHaveBeenCalledTimes(1);
    show('visible');
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('works without a socket, and removes its listeners', () => {
    const { socket, page, check, show } = setup();
    onMissedEvents(check, null, page)();
    onMissedEvents(check, socket, page)();
    socket.emit('connect');
    show('visible');
    expect(check).not.toHaveBeenCalled();
    expect(socket.listenerCount('connect')).toBe(0);
  });
});
