import { describe, expect, it } from 'vitest';

import { chatRefusesMessages, drainQueue } from './wa-send-errors.js';

describe('messages waiting for a reconnect', () => {
  it('a group that refuses messages does not hold up the others', async () => {
    const queue = ['removed-group', 'a', 'removed-group', 'b'];
    const sent: string[] = [];
    const refused: string[] = [];
    await drainQueue(
      queue,
      async (x) => {
        if (x === 'removed-group') throw new Error('forbidden');
        sent.push(x);
      },
      (x) => refused.push(x),
    );
    expect(sent).toEqual(['a', 'b']);
    expect(refused).toHaveLength(2);
    expect(queue).toEqual([]);
  });

  it('a connection failure keeps the message, in order, for the next try', async () => {
    const queue = ['a', 'b'];
    const send = async (x: string) => {
      if (x === 'a') throw new Error('Connection Closed');
    };
    await expect(drainQueue(queue, send, () => {})).rejects.toThrow('Connection Closed');
    expect(queue).toEqual(['a', 'b']);
  });

  it('only a refusal by the chat counts as permanent', () => {
    expect(chatRefusesMessages(new Error('forbidden'))).toBe(true);
    expect(chatRefusesMessages(new Error('Timed Out'))).toBe(false);
    expect(chatRefusesMessages('forbidden')).toBe(false);
  });
});
