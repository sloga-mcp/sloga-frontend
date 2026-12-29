/**
 * Jumping to a message (or to the newest one) scrolls from a timer once the
 * new rows are on the page. The list stays mounted when the channel changes,
 * so leaving within that time ran the timer against the next channel: it
 * threw on the missing row, or marked the next channel's own load as done.
 *
 * A load that was taken over also emptied the buffer the next channel's load
 * was collecting into, which left that channel on its placeholder rows.
 *
 * Run: node --conditions=browser --test jumpAndLeave.scan.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const LIST = readFileSync(new URL("./Messages.tsx", import.meta.url), "utf8")
  .replace(/^\s*\/\/.*$/gm, "")
  .replace(/\s+/g, " ");

const part = (from: string, to: string) => {
  const start = LIST.indexOf(from);
  const end = LIST.indexOf(to, start);
  assert.ok(start !== -1 && end > start, `${from} .. ${to}`);
  return LIST.slice(start, end);
};

test("every scroll timer after a jump stops when the load was taken over", () => {
  for (const [from, to] of [
    ["async function caseJumpToBottom(", "async function caseJumpToMessage("],
    ["async function caseJumpToMessage(", "onMount("],
  ]) {
    const body = part(from, to);
    const timers = body.match(/setTimeout\(\(\) => \{ .{0,24}/g) ?? [];
    assert.equal(timers.length, 2, from);
    for (const timer of timers)
      assert.match(timer, /\{ if \((preempted\(\)\) return;|!preempted\(\)\))/);
  }
});

test("leaving the chat takes the load over", () => {
  assert.match(LIST, /onCleanup\(\(\) => preemptFetch\?\.\(\)\);/);
});

test("a row that is not there does not throw", () => {
  assert.match(
    LIST,
    /listRef\?\.children\[index \+ \(atStart\(\) \? 1 : 0\)\]\?\.scrollIntoView\(/,
  );
});

test("only taking over empties the buffer, not the load taken over", () => {
  const preempt = part("function preempt()", "function newPreempted()");
  assert.match(preempt, /preemptFetch\?\.\(\); collectedMessages = undefined;/);
  assert.doesNotMatch(
    LIST,
    /if \(preempted\(\)\) \{ collectedMessages = undefined;/,
  );
});

test("a load that fails after it was taken over reports nothing", () => {
  const all = LIST.match(/\} catch \{ [^}]*setFailure\(true\);/g) ?? [];
  assert.equal(all.length, 5);
  for (const block of all)
    assert.match(block, /^\} catch \{ if \(preempted\(\)\) return;/);
});

test("a collecting load that fails gives its buffer up", () => {
  for (const [from, to] of [
    ["async function caseInitialLoad(", "async function caseFetchUpwards("],
    ["async function caseJumpToBottom(", "async function caseJumpToMessage("],
  ])
    assert.match(
      part(from, to),
      /\} catch \{ if \(preempted\(\)\) return; collectedMessages = undefined; setFailure\(true\);/,
    );
});
