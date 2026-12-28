'use client';

import { lazy, Suspense, useEffect, useState, type ComponentType } from 'react';

const LazyCommandPalette = lazy(() =>
  import('@/components/common/CommandPalette').then((mod) => ({ default: mod.CommandPalette }))
);

const LazyRenderWarningModal = lazy(() => import('@/components/layout/RenderWarningModal'));

const LazyOfflineNotification = lazy(() =>
  import('@/components/notifications/OfflineNotification').then((mod) => ({
    default: mod.OfflineNotification,
  }))
);

const LazyCourseNotificationListener = lazy(() =>
  import('@/components/notifications/CourseNotificationListener').then((mod) => ({
    default: mod.CourseNotificationListener,
  }))
);

/**
 * Renders a lazy client-only widget strictly after mount, keeping heavy code
 * out of initial JS without using `next/dynamic({ ssr: false })` (which
 * triggers Next.js 16's `browser()` error during `instant` validation).
 */
function ClientOnlyLazy({ Component }: { Component: ComponentType }) {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    const id = window.setTimeout(() => setMounted(true), 0);
    return () => window.clearTimeout(id);
  }, []);

  if (!mounted) return null;

  return (
    <Suspense fallback={null}>
      <Component />
    </Suspense>
  );
}

/**
 * Layout-level widgets that are never part of first paint (FE-050).
 */
export function DeferredCommandPalette() {
  return <ClientOnlyLazy Component={LazyCommandPalette} />;
}

export function DeferredRenderWarningModal() {
  return <ClientOnlyLazy Component={LazyRenderWarningModal} />;
}

export function DeferredOfflineNotification() {
  return <ClientOnlyLazy Component={LazyOfflineNotification} />;
}

/**
 * Course notification socket bridge. Renders nothing until the socket drops,
 * so connecting after hydration is invisible — and keeps socket.io-client out
 * of every route's first-load JS (FE-076).
 */
export function DeferredCourseNotificationListener() {
  return <ClientOnlyLazy Component={LazyCourseNotificationListener} />;
}
