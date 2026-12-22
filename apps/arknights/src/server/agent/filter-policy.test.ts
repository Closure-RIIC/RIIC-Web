import assert from "node:assert/strict";
import test from "node:test";
import { compileFilterPolicy, createFilteredTextBuffer, gatewayFilterOptions, parseFilterPolicy } from "./filter-policy.ts";
const policy = { rules: [{ id: "test", text: "secret", kind: "word" as const, enabled: true }], allow: [] };
test("normalization, exact allow spans and bounded patterns", () => {
  const filter = compileFilterPolicy(policy);
  assert.throws(() => filter.assert("ＳＥＣ\u200bＲＥＴ"));
  assert.equal(filter.mask("a secret b").text, "a *** b");
  const allowed = compileFilterPolicy({ ...policy, allow: ["secret garden"] });
  assert.equal(allowed.mask("secret garden / secret").text, "secret garden / ***");
  assert.throws(() => parseFilterPolicy({ ...policy, rules: [{ ...policy.rules[0], kind: "pattern", text: "(a+)+" }] }));
  assert.throws(() => compileFilterPolicy({ ...policy, rules: [{ ...policy.rules[0], kind: "pattern", text: "key=????" }] }).assert("key=1234"));
  assert.deepEqual(gatewayFilterOptions({ ...policy, allow: ["secret garden"] }).words, []);
});
test("all chunk boundaries produce the same masked text, including normalization and emoji", () => {
  const filter = compileFilterPolicy(policy);
  for (const text of ["hello secret world 🐱", "a ＳＥＣ\u200bＲＥＴ b", "secretsecret", "prefix e\u0301 secret tail"]) {
    for (let split = 0; split <= text.length; split++) {
      const buffer = createFilteredTextBuffer(filter);
      const output = buffer.push(text.slice(0, split)) + buffer.push(text.slice(split)) + buffer.push("", true);
      assert.equal(output, filter.mask(text).text, `split=${split}`);
    }
  }
});
test("a paid continuation masks only the new suffix of a split match", () => {
  const filter = compileFilterPolicy(policy);
  const buffer = createFilteredTextBuffer(filter, undefined, "已显示的前文ＳＥ");
  assert.equal(buffer.pending(), "");
  assert.equal(buffer.push("cr") + buffer.push("et，后半段。", true), "***，后半段。");
  assert.equal(createFilteredTextBuffer(filter, undefined, "前半段").push("", true), "");
});
test("one-code-unit chunks, allow spans, and aborted tails never leak a match", () => {
  const filter = compileFilterPolicy({ ...policy, allow: ["secret garden"] });
  const text = "secret garden / secret / safe";
  const buffer = createFilteredTextBuffer(filter); let output = "";
  for (const char of text.split("")) output += buffer.push(char);
  output += buffer.push("", true);
  assert.equal(output, filter.mask(text).text);
  const aborted = createFilteredTextBuffer(filter);
  assert.equal(aborted.push("secr"), ""); aborted.discard();
  assert.equal(aborted.push("", true), "");
});

test("large deltas redact matches across internal windows and provider deltas", () => {
  const filter = compileFilterPolicy(policy);
  const hits: string[][] = [];
  const buffer = createFilteredTextBuffer(filter, ids => hits.push(ids));
  const prefix = "x".repeat(2_045);
  const body = "y".repeat(33_000);
  const first = buffer.push(`${prefix}\uFF33\uFF25\uFF23\u200B\uFF32\uFF25\uFF34${body}secr`);
  assert.ok(first.startsWith(`${prefix}***`));
  assert.ok(!first.endsWith("secr"));
  const output = first + buffer.push("et safe", true);
  assert.equal(output, `${prefix}***${body}*** safe`);
  assert.deepEqual(hits, [["test"], ["test"]]);
});

test("a window boundary never emits the unmasked start of overlapping hits", () => {
  const filter = compileFilterPolicy({ rules: [
    { id: "first", text: "abcd", kind: "word", enabled: true },
    { id: "second", text: "cdef", kind: "word", enabled: true },
  ], allow: [] });
  const prefix = "x".repeat(2_039);
  const buffer = createFilteredTextBuffer(filter);
  assert.equal(buffer.push(`${prefix}abcdef123 tail`, true), `${prefix}******123 tail`);
});

test("allow phrases still exempt a hit after their prefix has been sent", () => {
  const filter = compileFilterPolicy({ ...policy, allow: ["my secret", "\u200B"] });
  const prefix = "x".repeat(2_034);
  const delta = `${prefix}my secret / secret / ${"y".repeat(33_000)}`;
  const expected = `${prefix}my secret / *** / ${"y".repeat(33_000)}`;
  assert.equal(filter.mask(delta).text, expected);
  const buffer = createFilteredTextBuffer(filter);
  assert.equal(buffer.push(delta, true), expected);
});

test("oversized deltas, unresolved normalized tails and graphemes fail without flushing their contents", () => {
  const filter = compileFilterPolicy(policy);
  for (const [delta, error] of [
    ["x".repeat(1_048_577), /delta limit/],
    ["\u200B".repeat(32_769), /buffer limit/],
    ["a" + "\u0301".repeat(256), /grapheme limit/],
  ] as const) {
    const buffer = createFilteredTextBuffer(filter);
    assert.equal(buffer.push("secr"), "");
    assert.throws(() => buffer.push(delta), error);
    assert.equal(buffer.push("", true), "");
  }
});

test("tiny deltas cannot force unbounded rescans of a large unresolved filter tail", () => {
  const buffer = createFilteredTextBuffer(compileFilterPolicy(policy));
  assert.equal(buffer.push("\u200B".repeat(16_384)), "");
  let attempts = 0;
  assert.throws(() => {
    for (; attempts < 100; attempts++) buffer.push("\u200B");
  }, /buffer work limit/);
  assert.ok(attempts < 100);
  assert.equal(buffer.push("", true), "");
});
