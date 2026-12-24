/**
 * Send failures that no retry can fix: WhatsApp refuses the chat itself
 * (Miro was removed from the group, only admins may write, the group is gone).
 * Queued for "when we're back online", such a message failed again on every
 * reconnect and held up the messages waiting behind it.
 */
const REFUSED = new Set(['forbidden', 'not-authorized', 'item-not-found', 'gone']);

export function chatRefusesMessages(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return REFUSED.has(err.message.trim().toLowerCase());
}

/**
 * Send everything that waited, in order. A refused message is dropped (and
 * reported), so the rest still goes out; any other failure keeps that message
 * first in line and stops until the next reconnect.
 */
export async function drainQueue<T>(
  queue: T[],
  send: (item: T) => Promise<void>,
  onRefused: (item: T, err: unknown) => void,
): Promise<void> {
  while (queue.length > 0) {
    const item = queue[0];
    try {
      await send(item);
    } catch (err) {
      if (!chatRefusesMessages(err)) throw err;
      onRefused(item, err);
    }
    const at = queue.indexOf(item);
    if (at >= 0) queue.splice(at, 1);
  }
}
