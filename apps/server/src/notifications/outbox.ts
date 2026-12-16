import { eq } from 'drizzle-orm';
import { db, sqlite } from '../db';
import { approvalRequests, notificationChannels } from '../db/mcp-tables';
import { sendNotification, type Channel, type Notification } from './dispatcher';

const MINUTE = 60_000;
/** Wait before each retry. After the last one the notification is given up on. */
export const RETRY_DELAYS_MS = [1, 5, 30, 120, 360].map((minutes) => minutes * MINUTE);
const FLUSH_INTERVAL_MS = 30_000;

interface OutboxRow {
  id: string;
  channel_id: string;
  notification_json: string;
  attempts: number;
}

/** Short reason for the row; never the URL or anything else from the channel's configuration. */
function reason(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return /^(Notification provider returned HTTP \d+|Refusing to send to |Telegram rejected|Feishu rejected)/.test(message)
    ? message.slice(0, 200)
    : err instanceof Error && err.name === 'TimeoutError' ? 'Timed out' : 'Delivery failed';
}

/**
 * Sends a notification to a channel that subscribes to its event. When the channel does not take it (provider
 * down, timeout), the notification is parked in the outbox and retried with growing delays instead of being lost.
 *
 * `skipped`: the channel does not subscribe to this event. `queued`: it will be retried.
 */
export async function deliver(channel: Channel, notification: Notification): Promise<'sent' | 'queued' | 'skipped'> {
  if (!(JSON.parse(channel.eventsJson) as string[]).includes(notification.event)) return 'skipped';
  try {
    await sendNotification(channel, notification);
    return 'sent';
  } catch (err) {
    const now = Date.now();
    sqlite.run(
      `INSERT INTO notification_outbox (id, channel_id, notification_json, attempts, next_attempt_at, last_error, created_at)
       VALUES (?, ?, ?, 1, ?, ?, ?)`,
      [crypto.randomUUID(), channel.id, JSON.stringify(notification), now + RETRY_DELAYS_MS[0]!, reason(err), now]
    );
    console.warn('[flarehub] notification queued for retry', channel.id, notification.event);
    return 'queued';
  }
}

/** Whether a parked notification is still worth sending. */
function stillRelevant(channel: Channel | undefined, notification: Notification): channel is Channel {
  if (!channel?.enabled) return false;
  if (!notification.approvalId) return true;
  // An approval that was decided or expired in the meantime needs no one's attention any more.
  const approval = db.select({ status: approvalRequests.status }).from(approvalRequests).where(eq(approvalRequests.id, notification.approvalId)).get();
  return approval?.status === 'pending';
}

/** Retries every notification that is due. */
export async function flushOutbox(now = Date.now()): Promise<{ sent: number; retrying: number; dropped: number }> {
  const report = { sent: 0, retrying: 0, dropped: 0 };
  const due = sqlite
    .query<OutboxRow, [number]>('SELECT id, channel_id, notification_json, attempts FROM notification_outbox WHERE next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 50')
    .all(now);
  for (const row of due) {
    const notification = JSON.parse(row.notification_json) as Notification;
    const channel = db.select().from(notificationChannels).where(eq(notificationChannels.id, row.channel_id)).get();
    const remove = () => sqlite.run('DELETE FROM notification_outbox WHERE id = ?', [row.id]);
    if (!stillRelevant(channel, notification)) {
      remove();
      report.dropped += 1;
      continue;
    }
    try {
      await sendNotification(channel, notification);
      remove();
      report.sent += 1;
    } catch (err) {
      const delay = RETRY_DELAYS_MS[row.attempts];
      if (delay === undefined) {
        remove();
        report.dropped += 1;
        console.warn('[flarehub] notification given up after', row.attempts + 1, 'attempts', row.channel_id, notification.event);
      } else {
        sqlite.run('UPDATE notification_outbox SET attempts = attempts + 1, next_attempt_at = ?, last_error = ? WHERE id = ?', [now + delay, reason(err), row.id]);
        report.retrying += 1;
      }
    }
  }
  return report;
}

/** Works through the outbox every 30 seconds. Returns the stop function. */
export function startOutbox(): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    flushOutbox()
      .catch((err) => console.error('[flarehub] notification outbox failed:', err))
      .finally(() => { running = false; });
  }, FLUSH_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
