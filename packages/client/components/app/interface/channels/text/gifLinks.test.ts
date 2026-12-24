import assert from "node:assert/strict";
import { test } from "node:test";

import { GIF_PROVIDERS_REGEX } from "./gifLinks.ts";

const hides = (url: string) => GIF_PROVIDERS_REGEX.test(url);

test("the GIF picker's own links are recognized", () => {
  // What delta's `map_gif` hands the picker: GIPHY's `images.original.url`
  assert.ok(
    hides(
      "https://media0.giphy.com/media/v1.Y2lkPWQwMGZk/6Kjg2s59kkpiGD6uFu/giphy.gif?cid=d00fdf&ep=v1_gifs_search&rid=giphy.gif&ct=g",
    ),
  );
  assert.ok(hides("https://media4.giphy.com/media/abc/giphy.gif"));
  assert.ok(hides("https://media.giphy.com/media/abc/giphy.gif"));
  assert.ok(hides("https://i.giphy.com/abc.gif"));
});

test("provider pages still are", () => {
  assert.ok(hides("https://giphy.com/gifs/abc"));
  assert.ok(hides("https://tenor.com/view/abc-123"));
  assert.ok(hides("https://gifbox.me/view/abc"));
});

test("a look-alike or plain http host keeps its link on show", () => {
  for (const url of [
    "https://giphy.com.example.net/a.gif",
    "https://media0.giphy.com.example.net/a.gif",
    "https://media0-giphy.com/a.gif",
    "https://notgiphy.com/a.gif",
    "https://example.net/giphy.com/a.gif",
    "https://media0xgiphy.com/a.gif",
    "https://giphy.com@example.net/a.gif",
    "http://giphy.com/a.gif",
  ])
    assert.ok(!hides(url), url);
});
