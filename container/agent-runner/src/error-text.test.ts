import { describe, expect, it } from 'bun:test';

import { chatErrorText } from './error-text.js';

describe('chatErrorText', () => {
  it('never passes the raw error to the chat', () => {
    for (const raw of [
      'Claude Code process exited with code 137',
      "You've hit your session limit · resets 8:50pm",
      'API Error: 403 {"type":"billing_error"}',
      'Request timed out',
      'something odd: ENOENT /workspace/x',
    ]) {
      const t = chatErrorText(raw);
      expect(t.startsWith('Sorry')).toBe(true);
      expect(t).not.toContain('137');
      expect(t).not.toContain('Error');
      expect(t).not.toContain('session limit');
    }
  });

  it('tells the person what to do', () => {
    expect(chatErrorText('Claude Code process exited with code 137')).toContain('smaller parts');
    expect(chatErrorText("You've hit your session limit")).toContain('few minutes');
  });
});
