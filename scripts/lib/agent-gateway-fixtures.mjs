// Local providers for the real Magpie contract. Never forward a request or persist a prompt.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";

export const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=";
export const tools = [{
  type: "function",
  function: { name: "contract_tool", parameters: {
    type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"],
  } },
}];

export async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `127.0.0.1:${server.address().port}`;
}

function chat(res, body, id, name, firstToken) {
  const text = body.messages.at(-1).content;
  const chunk = (delta, finish_reason = null, usage) => {
    const data = { id, model: body.model, created: 1, object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason }], usage };
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };
  const fail = status => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "synthetic failure" } }));
  };
  if (name === "primary" && ["fallback", "affinity-tool"].includes(text)) return fail(429);
  if ((name !== "official" && text === "http-fallback") ||
      (name === "backup" && text === "held-identity")) return fail(503);
  if (name !== "official" && text === "timeout-fallback") return;
  res.setHeader("Content-Type", "text/event-stream");
  if ((name !== "official" && text === "keepalive-fallback") ||
      (name === "primary" && text === "held-identity")) {
    chunk({ role: "assistant" });
    const timer = globalThis.setInterval(() => res.write(": still waiting\n\n"), 100);
    res.once("close", () => globalThis.clearInterval(timer));
    return;
  }
  if (text === "partial") {
    chunk({ role: "assistant", content: "partial reply" });
    const timer = globalThis.setTimeout(() => res.end(), firstToken * 1000 + 500);
    res.once("close", () => globalThis.clearTimeout(timer));
    return;
  }
  if (text === "stream-eof") {
    chunk({ role: "assistant", content: "cut short" });
    return res.end();
  }
  const call = text === "tool" || text === "affinity-tool";
  if (call) {
    assert.equal(body.tools[0].function.name, "contract_tool");
    chunk({ tool_calls: [{ index: 0, id: "tool-contract", type: "function",
      function: { name: "contract_tool", arguments: '{"ok":' } }] });
    chunk({ tool_calls: [{ index: 0, function: { arguments: "true}" } }] });
  } else {
    chunk({ role: "assistant", content: "contract ok" });
  }
  chunk({}, call ? "tool_calls" : text === "stream-limit" ? "length" : "stop", {
    prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_tokens_details: { cached_tokens: 3 },
  });
  res.end("data: [DONE]\n\n");
}

// Emit a native Responses stream, including the item boundaries consumed by AI SDK.
export function sendResponsesFixture(res, { id, model, text, calls = [], usage, incomplete = false, disconnect = false }) {
  const event = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  const response = { id, model, created_at: 1, status: "in_progress", output: [] };
  event("response.created", { response });
  if (text !== undefined) {
    const item = { id: "msg-final", type: "message", role: "assistant", status: "in_progress", content: [] };
    event("response.output_item.added", { output_index: 0, item });
    event("response.output_text.delta", { output_index: 0, content_index: 0, item_id: item.id, delta: text });
    if (disconnect) return res.end();
    item.status = "completed";
    item.content.push({ type: "output_text", text, annotations: [] });
    event("response.output_item.done", { output_index: 0, item });
    response.output.push(item);
  }
  for (const call of calls) {
    const item = { type: "function_call", id: "fc-" + call.id, call_id: call.id,
      name: call.name, arguments: "", status: "in_progress" };
    const index = { output_index: response.output.length, item_id: item.id };
    event("response.output_item.added", { output_index: index.output_index, item });
    item.arguments = call.arguments;
    event("response.function_call_arguments.delta", { ...index, delta: item.arguments });
    event("response.function_call_arguments.done", { ...index, arguments: item.arguments });
    item.status = "completed";
    event("response.output_item.done", { output_index: index.output_index, item });
    response.output.push(item);
  }
  const status = incomplete ? "incomplete" : "completed";
  event("response." + status, { response: { ...response, status, usage,
    ...(incomplete ? { incomplete_details: { reason: "max_output_tokens" } } : {}) } });
  res.end();
}

function responses(res, body, id, state) {
  assert.equal(body.reasoning?.effort, "medium");
  assert.equal(body.max_output_tokens, 32);
  res.setHeader("Content-Type", "text/event-stream");
  const serialized = JSON.stringify(body.input);
  const base = { id, model: body.model };
  if (serialized.includes("stream-limit") || serialized.includes("stream-eof")) {
    return sendResponsesFixture(res, { ...base, text: "cut short", disconnect: serialized.includes("stream-eof"),
      incomplete: true, usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } });
  }
  if (serialized.includes("cancel-contract")) {
    res.once("close", () => { state.cancelled = true; });
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { ...base, created_at: 1, status: "in_progress", output: [] } })}\n\n`);
    res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"content_index":0,"item_id":"msg-final","delta":"waiting"}\n\n');
    return;
  }
  const content = body.input.flatMap(item => Array.isArray(item.content) ? item.content : []);
  assert.ok(content.some(part => part.type === "input_image" && part.image_url === image));
  assert.equal(body.tools[0].type, "function");
  assert.equal(body.tools[0].name, "contract_tool");
  const result = body.input.find(item => item.type === "function_call_output");
  if (result) {
    assert.equal(result.call_id, "call-contract");
    assert.equal(result.output, '{"result":"verified"}');
    assert.ok(body.input.some(item => item.type === "function_call" &&
      item.call_id === result.call_id && item.name === "contract_tool"));
  }
  return sendResponsesFixture(res, { ...base,
    ...(result ? { text: "image understood" } : { calls: [{ id: "call-contract", name: "contract_tool", arguments: '{"ok":true}' }] }),
    usage: { input_tokens: 110, output_tokens: 12, total_tokens: 122,
      input_tokens_details: { cached_tokens: 30, cache_write_tokens: 20, image_tokens: 40 },
      output_tokens_details: { reasoning_tokens: 5 } } });
}

export async function localProviders(t, firstToken) {
  const state = { counts: { primary: 0, backup: 0, official: 0, responses: 0 }, cancelled: false };
  const urls = {};
  for (const name of Object.keys(state.counts)) {
    const gpt = name === "responses";
    const model = gpt ? "gpt-6.1-sol" : name === "official" ? "deepseek-flash" : "test-model";
    const server = createServer(async (req, res) => {
      try {
        if (req.url.endsWith("/models")) {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ data: [{ id: model }] }));
          return;
        }
        const id = `contract-${name}-${++state.counts[name]}`;
        assert.equal(req.url, gpt ? "/v1/responses" : "/v1/chat/completions");
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        assert.equal(body.model, model);
        assert.equal(body.stream, true);
        if (gpt) return responses(res, body, id, state);
        assert.equal(body.stream_options.include_usage, true);
        chat(res, body, id, name, firstToken);
      } catch (error) {
        state.error ??= error;
        res.statusCode = 500;
        res.end();
      }
    });
    urls[name] = `http://${await listen(server)}/v1`;
    t.after(() => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }));
  }
  t.after(() => { if (state.error) throw state.error; });
  return { urls, state };
}
