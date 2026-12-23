import { EventEmitter } from 'node:events';
import { describe, expect, it, beforeEach } from '@jest/globals';
import { Response } from 'express';
import { sseSessionManager as manager, SseSessionManager } from '../src/sse/SseSessionManager.js';
import {
  _clearRecentEvents,
  _recentCount,
  forwardNotification,
  NOTIFICATIONS_CHANNEL,
  replayMissedEvents,
  RECENT_EVENTS_PER_USER,
  RECENT_EVENT_BYTES_MAX,
  RECENT_USERS_MAX,
  _recentUserCount,
} from '../src/sse/notificationStream.js';

const createMockResponse = (): Response => {
  const res = new EventEmitter() as EventEmitter & {
    destroyed: boolean;
    writableEnded: boolean;
    write: jest.Mock;
  };
  res.destroyed = false;
  res.writableEnded = false;
  res.write = jest.fn(() => true);
  return res as unknown as Response;
};

const notifMessage = (id: string, title: string, userId?: string): string =>
  JSON.stringify({
    id,
    type: 'announcement',
    ...(userId ? { userId } : {}),
    title,
    message: title,
    read: false,
    createdAt: new Date().toISOString(),
  });

describe('SSE Notification Stream (#1122)', () => {
  beforeEach(() => {
    _clearRecentEvents();
  });

  it('exposes the course_notifications Redis channel', () => {
    expect(NOTIFICATIONS_CHANNEL).toBe('course_notifications');
  });

  it('forwards targeted events to the session of the recipient user only', () => {
    const aliceRes = createMockResponse();
    const bobRes = createMockResponse();

    const aliceClient = manager.addClient('alice', aliceRes);
    const bobClient = manager.addClient('bob', bobRes);

    forwardNotification(notifMessage('notif-1', 'For Alice', 'alice'));

    expect(aliceRes.write).toHaveBeenCalledWith(expect.stringContaining('event: announcement'));
    expect(aliceRes.write).toHaveBeenCalledWith(expect.stringContaining('"title":"For Alice"'));
    expect(bobRes.write).not.toHaveBeenCalled();

    manager.removeClient('alice', aliceClient);
    manager.removeClient('bob', bobClient);
  });

  it('includes an id: line when an event id is provided (Last-Event-ID support)', () => {
    const res = createMockResponse();
    const clientId = manager.addClient('alice', res);

    forwardNotification(notifMessage('notif-42', 'Hi', 'alice'));

    expect(res.write).toHaveBeenCalledWith(expect.stringContaining('id: notif-42'));
    expect(res.write).toHaveBeenCalledWith(expect.stringContaining('event: announcement'));

    manager.removeClient('alice', clientId);
  });

  it('broadcasts to all connected clients when no userId is targeted', () => {
    const aliceRes = createMockResponse();
    const bobRes = createMockResponse();

    const aliceClient = manager.addClient('alice', aliceRes);
    const bobClient = manager.addClient('bob', bobRes);

    forwardNotification(notifMessage('notif-broadcast', 'Global announcement'));

    expect(aliceRes.write).toHaveBeenCalledWith(
      expect.stringContaining('"title":"Global announcement"')
    );
    expect(bobRes.write).toHaveBeenCalledWith(
      expect.stringContaining('"title":"Global announcement"')
    );

    manager.removeClient('alice', aliceClient);
    manager.removeClient('bob', bobClient);
  });

  it('remembers recent events per user for reconnection replay', () => {
    const res = createMockResponse();
    const clientId = manager.addClient('alice', res);

    // Targeted
    forwardNotification(notifMessage('notif-1', 'A', 'alice'));
    // Broadcast
    forwardNotification(notifMessage('notif-2', 'B'));

    expect(_recentCount('alice')).toBeGreaterThanOrEqual(1);
    expect(_recentCount(undefined)).toBeGreaterThanOrEqual(1);

    manager.removeClient('alice', clientId);
  });

  it('replays only events with an id newer than Last-Event-ID', () => {
    const res = createMockResponse();
    const clientId = manager.addClient('alice', res);

    forwardNotification(notifMessage('notif-1', 'Old', 'alice'));
    forwardNotification(notifMessage('notif-2', 'Mid', 'alice'));
    forwardNotification(notifMessage('notif-3', 'New', 'alice'));

    const replayRes = createMockResponse();
    replayMissedEvents('alice', 'notif-2', replayRes);

    const allWrites = (replayRes.write as unknown as jest.Mock).mock.calls
      .map((call) => String(call[0]))
      .join('');
    expect(allWrites).toContain('notif-3');
    expect(allWrites).not.toContain('notif-1');
    expect(allWrites).not.toContain('notif-2');

    manager.removeClient('alice', clientId);
  });

  it('replays nothing when no Last-Event-ID is provided', () => {
    const res = createMockResponse();
    const clientId = manager.addClient('alice', res);
    forwardNotification(notifMessage('notif-1', 'A', 'alice'));

    const replayRes = createMockResponse();
    replayMissedEvents('alice', null, replayRes);
    expect(replayRes.write).not.toHaveBeenCalled();

    manager.removeClient('alice', clientId);
  });

  it('caps the per-user replay buffer', () => {
    const res = createMockResponse();
    const clientId = manager.addClient('alice', res);

    for (let i = 0; i < RECENT_EVENTS_PER_USER + 50; i++) {
      forwardNotification(notifMessage(`notif-${i}`, `N${i}`, 'alice'));
    }

    const replayRes = createMockResponse();
    replayMissedEvents('alice', 'notif-0', replayRes);
    // Buffer is bounded — not all 150 events survive.
    const allWrites = (replayRes.write as unknown as jest.Mock).mock.calls
      .map((call) => String(call[0]))
      .join('');
    expect(allWrites).toContain('notif-149');
    expect(allWrites).not.toContain('notif-0');

    manager.removeClient('alice', clientId);
  });

  it('bounds replay memory across inactive users', () => {
    for (let i = 0; i < RECENT_USERS_MAX + 10; i += 1) {
      forwardNotification(notifMessage(`notif-${i}`, 'A', `user-${i}`));
    }

    expect(_recentUserCount()).toBeLessThanOrEqual(RECENT_USERS_MAX);
  });

  it('does not retain oversized notification payloads in the replay cache', () => {
    const oversized = JSON.stringify({
      id: 'notif-large',
      type: 'announcement',
      userId: 'large-user',
      message: 'x'.repeat(RECENT_EVENT_BYTES_MAX + 1),
    });

    expect(forwardNotification(oversized)).toBe(true);
    expect(_recentCount('large-user')).toBe(0);
  });

  it('ignores malformed messages', () => {
    expect(forwardNotification('not json')).toBe(false);
    expect(forwardNotification(JSON.stringify({ type: 'announcement' }))).toBe(false);
  });
});
