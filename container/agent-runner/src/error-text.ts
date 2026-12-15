/**
 * What a chat sees when a turn fails. The raw error ("Claude Code process exited
 * with code 137", "You've hit your session limit · resets 8:50pm", a billing
 * 403) means nothing to the people in a WhatsApp group and reads as broken, so
 * the chat gets a short apology that says what to do; the raw text stays in the
 * container log.
 */
export function chatErrorText(raw: string): string {
  const t = raw.toLowerCase();
  if (/code 137|out of memory|sigkill|heap|oom/.test(t))
    return 'Sorry, that was too much for me to finish in one go. Please send it in smaller parts (for example a few pages or documents at a time).';
  if (/session limit|usage limit|rate.?limit|hit your|overloaded|quota|billing|credit|429|529/.test(t))
    return "Sorry, I'm overloaded right now and couldn't answer. Please send it again in a few minutes.";
  if (/timed? ?out|timeout|aborted/.test(t))
    return 'Sorry, that took too long and I had to stop. Please send it again, or in smaller parts.';
  return "Sorry, something went wrong on my side and I couldn't finish that. Please send it again.";
}
