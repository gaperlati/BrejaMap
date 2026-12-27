import { test } from "node:test";
import assert from "node:assert/strict";
import { stripUrlSecrets } from "./analytics-privacy";

const clean = (url: string) => stripUrlSecrets({ type: "pageview", url }).url;

test("analytics events never carry the query string or the fragment", () => {
  const page = "https://brejamap.example/conta";
  assert.equal(clean(`${page}#access_token=a&refresh_token=b&type=magiclink`), page);
  assert.equal(clean(`${page}?code=abc`), page);
  assert.equal(clean(`${page}?code=abc#access_token=a`), page);
  assert.equal(clean(`${page}#access_token=a?b=c`), page);
  assert.equal(clean(page), page);
  assert.equal(clean("https://brejamap.example/"), "https://brejamap.example/");
});

test("the rest of the event is kept and the original is not changed", () => {
  const event = { type: "vital", url: "https://brejamap.example/#x", route: "/" };
  assert.deepEqual(stripUrlSecrets(event), { type: "vital", url: "https://brejamap.example/", route: "/" });
  assert.equal(event.url, "https://brejamap.example/#x");
});
