'use client';

import type { ReactNode } from 'react';

/** Keeps the root layout's client boundary without eagerly opening a socket. */
export function SocketWorkerProvider({ children }: { children: ReactNode }) {
  return children;
}
