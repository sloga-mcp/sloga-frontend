/**
 * Telling a message that was just sent apart from the same text coming back
 * into the composer by itself.
 *
 * On Android the keyboard keeps its own copy of the field's text. When the
 * composer is emptied after a send while the keyboard still holds a word it
 * is composing, the keyboard can commit that stale copy into the now empty
 * field, often with the punctuation it was about to add. The message then
 * sits in the composer as if ready to send again.
 *
 * Kept free of imports so it runs under plain node in its spec.
 */

/**
 * How long after a send the composer refuses the same text, in milliseconds.
 * The keyboard commits within a frame or two; this leaves room for a slow
 * phone without catching a deliberate resend.
 */
export const SENT_TEXT_ECHO_WINDOW_MS = 2000;

/**
 * Characters a keyboard may add to the end of its stale copy: the sentence
 * punctuation and spacing it commits along with the last word
 */
const ECHO_TAIL = /^[\s.,!?;:…]{0,2}$/u;

/**
 * Text that left the composer in a send
 */
export interface SentText {
  /**
   * Text that was sent
   */
  content: string;

  /**
   * When it left the composer, in milliseconds since the epoch
   */
  at: number;
}

/**
 * Whether new composer text is the message just sent coming back, rather
 * than something the user typed.
 *
 * An echo arrives in one step into an empty composer, shortly after the
 * send, and is the sent text with at most a little punctuation or space
 * after it. Typing builds up a character or a word at a time, so it never
 * matches a sent message longer than one character in one step.
 * @param sent Text most recently sent from this composer
 * @param previous Composer text before this change
 * @param next Composer text after this change
 * @param now Current time, in milliseconds since the epoch
 * @returns Whether `next` should be dropped
 */
export function isSentTextEcho(
  sent: SentText | undefined,
  previous: string,
  next: string,
  now: number,
): boolean {
  if (!sent) return false;

  const age = now - sent.at;
  if (age < 0 || age > SENT_TEXT_ECHO_WINDOW_MS) return false;

  // Only a jump from an empty composer: text added to what the user has
  // started typing since is theirs
  if (previous.trim() !== "") return false;

  const sentText = sent.content.trim();
  const text = next.trim();

  // A one-character message could come back from a single keypress
  if (sentText.length < 2) return false;

  if (!text.startsWith(sentText)) return false;
  return ECHO_TAIL.test(text.slice(sentText.length));
}
