'use client';

import { useEffect, useRef, useState } from 'react';
import { useSocket } from '@/components/SocketProvider';
import { ApiError } from './api';
import { createResultTracker, onMissedEvents, type ResultTracker } from './resultTracker';

type AppSocket = NonNullable<ReturnType<typeof useSocket>>;

interface Options<T> {
  fetchResult: (id: string) => Promise<T>;
  isFinal: (result: T) => boolean;
  onResult: (result: T) => void;
  /**
   * Listens for the event that announces a result, and returns how to stop. The event only says "ask
   * again": REST is truth, so its payload is never shown. Must be defined outside the component.
   */
  subscribe: (socket: AppSocket, check: (id: string) => void) => () => void;
}

/** A ResultTracker connected to the socket and the page. Stops when the component unmounts. */
export function useResultTracker<T>({ subscribe, ...options }: Options<T>): ResultTracker {
  const socket = useSocket();
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });

  const [tracker] = useState(() =>
    createResultTracker<T>({
      fetchResult: (id) => latest.current.fetchResult(id),
      isFinal: (result) => latest.current.isFinal(result),
      onResult: (result) => latest.current.onResult(result),
      // It doesn't exist (any more): run results are deleted after ten minutes.
      isPermanentError: (err) => err instanceof ApiError && err.status === 404,
    }),
  );

  useEffect(() => tracker.stop, [tracker]);
  useEffect(() => onMissedEvents(() => tracker.check(), socket, document), [tracker, socket]);
  useEffect(() => (socket ? subscribe(socket, tracker.check) : undefined), [tracker, socket, subscribe]);

  return tracker;
}
