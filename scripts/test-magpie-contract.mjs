// Opt-in integration test for the pinned gateway, with synthetic loopback upstreams.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { streamText } from "ai";
import { buildAgentGatewayConfig } from "../deploy/agent-model-gateway-config.mjs";
import { image, listen, localProviders, tools } from "./lib/agent-gateway-fixtures.mjs";

const group = "group/riic-agent";
const primary = "riic-deepseek/test-model";
const backup = "riic-glm/test-model";
const gpt = "riic-gpt/gpt-6.1-sol";
const official = "riic-deepseek-official/deepseek-flash";
const firstToken = Number(process.env.MAGPIE_CONTRACT_FIRST_TOKEN_SECONDS ?? 1);
assert.ok(Number.isInteger(firstToken) && firstToken >= 1 && firstToken <= 10);

function requiredPath(name) {
  assert.ok(process.env[name], `Set ${name} to a verified local file. See docs/AGENT_GATEWAY_OPERATIONS.md`);
  return path.resolve(process.env[name]);
}

async function setup(root, urls) {
  const binary = requiredPath("MAGPIE_TEST_BINARY");
  const plugin = requiredPath("MAGPIE_TEST_PLUGIN");
  const bun = requiredPath("MAGPIE_BUN");
  assert.equal(createHash("sha256").update(await readFile(plugin)).digest("hex"),
    "f6bbb2609576b266eaaa71ef5e561268bab99009e6d5cea866903b41bd96550e", "word-guard 0.1.1");
  const folder = name => path.join(root, name);
  for (const name of ["magpie", "home", "tmp", "config", "local"]) await mkdir(folder(name));
  // No inherited provider keys, accounts, proxy credentials or user configuration.
  const env = {
    SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
    HOME: folder("home"), USERPROFILE: folder("home"), CODEX_HOME: folder("home/.codex"),
    TMPDIR: folder("tmp"), TMP: folder("tmp"), TEMP: folder("tmp"),
    APPDATA: folder("config"), LOCALAPPDATA: folder("local"),
    XDG_CONFIG_HOME: root, XDG_CACHE_HOME: folder("cache"),
    XDG_DATA_HOME: folder("data"), XDG_STATE_HOME: folder("state"),
    HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost",
    MAGPIE_BUN: bun, MAGPIE_NO_ACCOUNTS: "1", MAGPIE_NO_STATS: "1", MAGPIE_OTEL_ENABLED: "0", DO_NOT_TRACK: "1",
  };
  const options = { cwd: root, env, windowsHide: true };
  const version = file => execFileSync(file, ["--version"], {
    ...options, encoding: "utf8", timeout: 10000,
  }).trim();
  assert.equal(version(binary), "magpie 0.1.1203");
  assert.equal(version(bun), "1.4.2");

  const previous = { providers: [], groups: [{ id: "riic-agent", name: "riic-agent",
    members: [gpt], match: ["riic-gpt/*"], off: [primary, backup], routing: "manual",
    pick: gpt, disabled: true, rules: [{ member: gpt }], classifier: gpt, effort: "auto" }] };
  const { config } = buildAgentGatewayConfig(previous, {
    AGENT_LLM_DEEPSEEK_API_KEY: "contract-only", AGENT_LLM_DEEPSEEK_BASE_URL: urls.primary,
    AGENT_LLM_DEEPSEEK_MODEL: "test-model",
    AGENT_LLM_GLM_API_KEY: "contract-only", AGENT_LLM_GLM_BASE_URL: urls.backup, AGENT_LLM_GLM_MODEL: "test-model",
    AGENT_LLM_GPT_API_KEY: "contract-only", AGENT_LLM_GPT_BASE_URL: urls.responses, AGENT_LLM_GPT_MODEL: "gpt-6.1-sol",
    AGENT_GATEWAY_OFFICIAL_FALLBACK_ENABLED: "1", AGENT_LLM_DEEPSEEK_OFFICIAL_API_KEY: "contract-only",
    AGENT_LLM_DEEPSEEK_OFFICIAL_BASE_URL: "https://api.deepseek.com", AGENT_LLM_DEEPSEEK_OFFICIAL_MODEL: "deepseek-flash",
  });
  const managed = config.groups[0];
  assert.deepEqual(managed.members, [primary, backup, official]);
  assert.equal(managed.firstToken, 10);
  // Keep the deployment host validation intact. Only serialize local providers.
  config.providers.find(p => p.id === "riic-deepseek-official").chat = urls.official;
  for (const provider of config.providers) {
    assert.ok(Object.values(urls).includes(provider.responses ?? provider.chat));
  }
  managed.firstToken = firstToken;
  // Cross Magpie's 15 s held-header threshold in a separate test-only group.
  const id = "riic-held-identity";
  config.groups.push({ ...managed, id, name: id, firstToken: 20 });
  await writeFile(folder("magpie/providers.json"), JSON.stringify(config));
  await writeFile(folder("magpie/plugins.json"), JSON.stringify({ plugins: [{ spec: plugin,
    options: { words: ["RIIC_FILTER_BLOCK_TEST"], patterns: [], action: "reject", check: "all",
      message: "RIIC contract policy rejection" } }] }));

  const slot = createServer();
  env.MAGPIE_ADDR = await listen(slot);
  await new Promise(resolve => slot.close(resolve));
  const baseURL = `http://${env.MAGPIE_ADDR}/v1`;
  let child;
  async function stop() {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
  async function restart() {
    await stop();
    child = spawn(binary, ["serve"], { ...options, stdio: "ignore" });
    await once(child, "spawn");
    for (let i = 0; i < 80; i++) {
      assert.equal(child.exitCode, null, "Magpie exited during startup");
      const res = await globalThis.fetch(`${baseURL}/models`, {
        signal: globalThis.AbortSignal.timeout(1000),
      }).catch(() => null);
      if (res?.ok && (await res.json()).data.some(item => item.id === group)) return;
      await delay(200);
    }
    assert.fail("Magpie did not load the managed group");
  }
  return { restart, stop, baseURL };
}

function chunks(text) {
  return text.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
}

function continuation(messages, id) {
  return [...messages, { role: "assistant", content: null, tool_calls: [{
    id, type: "function", function: { name: "contract_tool", arguments: '{"ok":true}' },
  }] }, { role: "tool", tool_call_id: id, content: '{"result":"verified"}' }];
}

function checkCalls(events, id) {
  const calls = events.flatMap(e => e.choices ?? []).flatMap(c => c.delta?.tool_calls ?? []);
  assert.equal(calls.find(c => c.id)?.id, id);
  assert.equal(calls.find(c => c.function?.name)?.function.name, "contract_tool");
  assert.equal(calls.map(c => c.function?.arguments ?? "").join(""), '{"ok":true}');
}

test("Magpie v0.1.1203 with the deployed provider configuration", async t => {
  const { urls, state } = await localProviders(t, firstToken);
  const { counts } = state;
  const root = await mkdtemp(path.join(tmpdir(), "riic-magpie-contract-"));
  let gateway;
  try {
    gateway = await setup(root, urls);
    const { baseURL, restart } = gateway;
    const fetch = (path, init) => globalThis.fetch(baseURL + path, {
      signal: globalThis.AbortSignal.timeout(35000), ...init,
    });
    const route = async name => (await (await fetch("/magpie/route?session=contract-" + name)).json()).route;
    const headers = name => ({ "Content-Type": "application/json",
      "X-Magpie-Session": "contract-" + name, "X-Magpie-Response-Model": "member" });
    const request = (name, model, extra, signal) => fetch("/chat/completions", {
      method: "POST", headers: headers(name), ...(signal && { signal }),
      body: JSON.stringify({ model, messages: [{ role: "user", content: name }], stream: true,
        stream_options: { include_usage: true }, max_tokens: 32, reasoning_effort: "medium", ...extra }),
    });
    async function chat(name, model = group, extra = {}, status = 200) {
      const res = await request(name, model, extra);
      const text = await res.text();
      if (state.error) throw state.error;
      assert.equal(res.status, status, name);
      return { member: res.headers.get("x-magpie-model"), text, events: chunks(text) };
    }

    let responseId, nativeId;
    await restart();
    await t.test("normal traffic, input guard and split tool arguments", async () => {
      const normal = await chat("normal");
      assert.equal(normal.member, primary);
      assert.match(normal.text, /contract ok/);
      const before = { ...counts };
      await chat("RIIC_FILTER_BLOCK_TEST", group, {}, 400);
      assert.deepEqual(counts, before, "blocked before dispatch");
      checkCalls((await chat("tool", primary, { tools })).events, "tool-contract");
    });
    await t.test("429 changes member and retains the failed attempt", async () => {
      assert.equal((await chat("fallback")).member, backup);
      assert.ok((await route("fallback")).tries.some(r => r.status === 429));
    });
    await t.test("turn affinity survives restart and resets on a new user message", async () => {
      await restart();
      const name = "affinity-tool";
      assert.equal((await chat(name, group, { tools })).member, backup);
      const messages = continuation([{ role: "user", content: name }], "tool-contract");
      await restart();
      const before = counts.primary;
      assert.equal((await chat(name, group, { messages, tools })).member, backup);
      assert.equal(counts.primary, before);
      messages.push({ role: "assistant", content: "contract ok" }, { role: "user", content: "next turn" });
      assert.equal((await chat(name, group, { messages })).member, primary);
    });
    for (const name of ["timeout-fallback", "keepalive-fallback", "http-fallback"]) {
      await t.test(name + " reaches the third member once", async () => {
        await restart();
        const before = { ...counts };
        const start = Date.now();
        const response = await chat(name);
        assert.match(response.text, /contract ok/);
        const members = response.events.map(event => event.model).filter(Boolean);
        assert.deepEqual([...new Set(members)], [official]);
        for (const key of ["primary", "backup", "official"]) assert.equal(counts[key] - before[key], 1);
        assert.ok(Date.now() - start < firstToken * 2000 + 6000);
        const log = await route(name);
        assert.ok(log.tries.length >= 3);
        assert.equal(log.model, official);
      });
    }
    await t.test("SDK metadata identifies the final member even after early HTTP headers", async () => {
      await restart();
      const name = "held-identity";
      let early;
      const sdk = createOpenAICompatible({ name: "contract-magpie", baseURL, apiKey: "contract-only",
        includeUsage: true, headers: headers(name), fetch: async (url, init) => {
          const response = await globalThis.fetch(url, init);
          early = response.headers.get("x-magpie-model");
          return response;
        } });
      const stream = streamText({ model: sdk.chatModel("group/riic-held-identity"), prompt: name,
        maxOutputTokens: 32, maxRetries: 0, abortSignal: globalThis.AbortSignal.timeout(35000) });
      assert.equal(await stream.text, "contract ok");
      assert.equal(early, primary);
      assert.equal((await stream.response).modelId, official);
      assert.equal((await route(name)).model, official);
    });
    await t.test("no replay after partial delivery or explicit selection", async () => {
      await restart();
      assert.equal((await chat("recovered")).member, primary);
      const before = { ...counts };
      assert.match((await chat("partial")).text, /partial reply/);
      await chat("fallback", primary, {}, 429);
      assert.equal(counts.backup, before.backup);
      assert.equal(counts.official, before.official);
      assert.equal(counts.responses, 0);
    });
    await t.test("Responses preserves image, tool identity, cache and reasoning totals", async () => {
      const messages = [{ role: "user", content: [{ type: "text", text: "Read image" },
        { type: "image_url", image_url: { url: image, detail: "high" } }] }];
      const result = await chat("vision", gpt, { messages, tools });
      assert.equal(result.member, gpt);
      checkCalls(result.events, "call-contract");
      responseId = result.events.find(event => event.id)?.id;
      assert.match(responseId, /contract-responses-\d+$/);
      const usage = result.events.find(event => event.usage)?.usage;
      assert.equal(usage.prompt_tokens, 110);
      assert.equal(usage.completion_tokens, 12);
      assert.equal(usage.total_tokens, 122);
      assert.equal(usage.prompt_tokens_details.cached_tokens, 30);
      assert.equal(usage.prompt_tokens_details.cache_write_tokens, 20);
      assert.equal(usage.completion_tokens_details.reasoning_tokens, 5);
      // The pinned bridge currently drops the optional image breakdown.
      assert.equal(usage.prompt_tokens_details.image_tokens, undefined);
      const next = await chat("vision-followup", gpt, { tools, messages: continuation(messages, "call-contract") });
      assert.match(next.text, /image understood/);
    });
    await t.test("native Responses keeps the receipt id, model, image and cache counters", async () => {
      const sdk = createOpenAI({ baseURL, apiKey: "contract-only", headers: headers("native") });
      const { stream } = await sdk.responses(gpt).doStream({
        maxOutputTokens: 32, abortSignal: globalThis.AbortSignal.timeout(10000),
        providerOptions: { openai: { store: false, forceReasoning: true, reasoningEffort: "medium" } },
        prompt: [{ role: "user", content: [
          { type: "text", text: "Read image" },
          { type: "file", mediaType: "image/png", data: { type: "data", data: image.split(",")[1] } },
        ] }],
        tools: [{ type: "function", name: "contract_tool", inputSchema: tools[0].function.parameters }],
      });
      const events = await Array.fromAsync(stream);
      if (state.error) throw state.error;
      const metadata = events.find(event => event.type === "response-metadata");
      assert.equal(metadata.modelId, gpt);
      nativeId = metadata.id;
      assert.match(metadata.id, /contract-responses-\d+$/);
      assert.equal(events.find(event => event.type === "tool-call")?.toolCallId, "call-contract");
      const usage = events.find(event => event.type === "finish").usage;
      assert.deepEqual([usage.inputTokens.total, usage.inputTokens.cacheRead, usage.inputTokens.cacheWrite,
        usage.raw.input_tokens_details.image_tokens, usage.outputTokens.total, usage.raw.total_tokens], [110, 30, 20, 40, 12, 122]);
    });
    for (const model of [primary, backup, gpt]) {
      await t.test(model + " distinguishes the output limit from an unexpected end of stream", async () => {
        const limit = await chat("stream-limit", model);
        const finish = events => events.flatMap(e => e.choices ?? []).map(c => c.finish_reason).filter(Boolean);
        assert.deepEqual(finish(limit.events), ["length"]);
        const usage = limit.events.find(e => e.usage)?.usage;
        assert.equal(usage?.prompt_tokens, 10);
        assert.equal(usage?.completion_tokens, 2);
        const before = Object.values(counts).reduce((n, count) => n + count, 0);
        const eof = await chat("stream-eof", model);
        assert.match(eof.text, /cut short/);
        assert.deepEqual(finish(eof.events), []);
        assert.equal(eof.events.some(e => e.usage != null), false);
        assert.equal(Object.values(counts).reduce((n, count) => n + count, 0), before + 1);
      });
    }
    await t.test("downstream abort closes the Responses request", async () => {
      const controller = new globalThis.AbortController();
      const signal = globalThis.AbortSignal.any([controller.signal, globalThis.AbortSignal.timeout(10000)]);
      const res = await request("cancel-contract", gpt, {}, signal);
      assert.equal(res.status, 200);
      const reader = res.body.getReader();
      await reader.read();
      controller.abort();
      await reader.cancel().catch(() => {});
      for (let i = 0; i < 40 && !state.cancelled; i++) await delay(50);
      assert.ok(state.cancelled);
    });
    await t.test("ordinary inputs and cache partitions reconstruct billed totals", async () => {
      let normal, vision, native;
      for (let i = 0; i < 30 && (!normal || !vision || !native); i++) {
        const { rows } = await (await fetch("/magpie/usage/requests?limit=100&period=all")).json();
        normal = rows.find(row => row.session === "contract-normal" && row.status === 200);
        vision = rows.find(row => row.session === "contract-vision" && row.status === 200);
        native = rows.find(row => row.session === "contract-native" && row.status === 200);
        if (!normal || !vision || !native) await delay(100);
      }
      assert.ok(normal?.response_id && vision?.response_id);
      assert.equal(native.response_id, nativeId);
      assert.deepEqual([native.in, native.cache_read, native.cache_write, native.out], [60, 30, 20, 12]);
      assert.equal(normal.priced, false);
      assert.deepEqual([normal.in, normal.cache_read, normal.out], [7, 3, 2]);
      assert.deepEqual([vision.in, vision.cache_read, vision.cache_write, vision.out], [60, 30, 20, 12]);
      assert.equal(vision.response_id, responseId, "ledger and delivered SSE must share the translated ID");
    });
  } finally {
    await gateway?.stop();
    if (path.dirname(root) === path.resolve(tmpdir()) && path.basename(root).startsWith("riic-magpie-contract-")) {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});
