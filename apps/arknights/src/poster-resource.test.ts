import test from "node:test";
import assert from "node:assert/strict";
import { fetchPosterPayload, isPosterAbortError, PosterResourceError, runInPosterExportHost, withPosterTimeout } from "./poster-resource.ts";

test("idempotent GET and HEAD (case-insensitive) retry once after a network failure with backoff", async (t) => {
  for (const method of [undefined, "GET", "get"] as const) {
    let calls = 0;
    const timestamps: number[] = [];
    t.mock.method(globalThis, "fetch", async () => {
      timestamps.push(Date.now());
      if (++calls === 1) throw new TypeError("Failed to fetch");
      return Response.json({ document: { version: 1 } });
    });

    const payload = await fetchPosterPayload("/api/schedule-posters?code=abcdef012345", {
      ...(method ? { method } : {}),
      retryDelayMs: 30,
    });
    assert.deepEqual(payload, { document: { version: 1 } });
    assert.equal(calls, 2);
    assert.ok(timestamps[1]! - timestamps[0]! >= 20, `expected retry backoff for ${method ?? "default GET"}`);
  }

  for (const method of ["head", "HEAD"] as const) {
    let calls = 0;
    const timestamps: number[] = [];
    t.mock.method(globalThis, "fetch", async () => {
      timestamps.push(Date.now());
      if (++calls === 1) throw new TypeError("Failed to fetch");
      return new Response(null, { status: 200 });
    });

    const payload = await fetchPosterPayload("/api/schedule-posters?code=abcdef012345", {
      method,
      retryDelayMs: 30,
    });
    assert.equal(payload, null);
    assert.equal(calls, 2);
    assert.ok(timestamps[1]! - timestamps[0]! >= 20, `expected retry backoff for ${method}`);
  }

  for (const status of [204, 205] as const) {
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status }));
    assert.equal(await fetchPosterPayload("/api/schedule-posters?code=abcdef012345"), null);
  }
});

test("non-idempotent methods (POST/post/PUT) never retry even when maxAttempts > 1", async (t) => {
  for (const method of ["POST", "post", "PUT"] as const) {
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => {
      calls++;
      throw new TypeError("Failed to fetch");
    });

    await assert.rejects(
      fetchPosterPayload("/api/schedule-posters", { method, maxAttempts: 3, retryDelayMs: 5 }),
      (error: unknown) => error instanceof PosterResourceError && error.kind === "network",
    );
    assert.equal(calls, 1);
  }
});

test("5xx on GET cancels the failed response body before retrying and preserves status on exhaustion", async (t) => {
  let calls = 0;
  let canceledCount = 0;
  t.mock.method(globalThis, "fetch", async () => {
    const currentAttempt = ++calls;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: "服务暂时不可用" })));
        if (currentAttempt >= 2) controller.close();
      },
      cancel() {
        canceledCount++;
      },
    });
    return new Response(stream, { status: 503, headers: { "Content-Type": "application/json" } });
  });

  await assert.rejects(
    fetchPosterPayload("/api/schedule-posters?code=abcdef012345", { retryDelayMs: 5 }),
    (error: unknown) => (
      error instanceof PosterResourceError
      && error.kind === "http"
      && error.status === 503
      && error.serverMessage === "服务暂时不可用"
    ),
  );
  assert.equal(calls, 2);
  assert.equal(canceledCount, 1);
});

test("5xx retry does not stall when response.body.cancel() never resolves", async (t) => {
  let calls = 0;
  let cancelCalled = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (calls === 1) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("unavailable"));
        },
        cancel() {
          cancelCalled++;
          return new Promise<void>(() => {});
        },
      });
      return new Response(stream, { status: 503 });
    }
    return Response.json({ ok: true });
  });

  const payload = await fetchPosterPayload("/api/schedule-posters?code=abcdef012345", { retryDelayMs: 10, timeoutMs: 500 });
  assert.deepEqual(payload, { ok: true });
  assert.equal(calls, 2);
  assert.equal(cancelCalled, 1);
});

test("unclosed 2xx stream with complete JSON still rejects on caller abort and on timeout", async (t) => {
  // 1. Caller AbortSignal must throw AbortError instead of resolving buffered JSON.
  let abortCanceled = 0;
  const outer = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"ok":true}'));
        setTimeout(() => outer.abort("unmounted"), 20);
      },
      cancel() {
        abortCanceled++;
      },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "application/json" } });
  });

  await assert.rejects(
    fetchPosterPayload("/api/schedule-posters?code=abcdef012345", { signal: outer.signal, timeoutMs: 5_000 }),
    (error: unknown) => isPosterAbortError(error),
  );
  assert.equal(abortCanceled, 1);

  // 2. Per-attempt timeout must throw PosterResourceError("timeout") instead of resolving buffered JSON.
  let timeoutCanceled = 0;
  t.mock.method(globalThis, "fetch", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"ok":true}'));
      },
      cancel() {
        timeoutCanceled++;
      },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "application/json" } });
  });

  await assert.rejects(
    fetchPosterPayload("/api/schedule-posters?code=abcdef012345", { timeoutMs: 25, maxAttempts: 1 }),
    (error: unknown) => error instanceof PosterResourceError && error.kind === "timeout",
  );
  assert.equal(timeoutCanceled, 1);
});

test("stalled 2xx response body respects timeoutMs and cancels the stream", async (t) => {
  let canceled = 0;
  t.mock.method(globalThis, "fetch", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"partial":'));
      },
      cancel() {
        canceled++;
      },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "application/json" } });
  });

  await assert.rejects(
    fetchPosterPayload("/api/schedule-posters?code=abcdef012345", { timeoutMs: 25, maxAttempts: 1 }),
    (error: unknown) => error instanceof PosterResourceError && error.kind === "timeout",
  );
  assert.equal(canceled, 1);
});

test("4xx responses never retry and preserve truncated server error messages", async (t) => {
  for (const [status, serverText] of [
    [400, "作业文件格式不正确：draft.shifts 无效"],
    [403, "请在本站生成作业码。"],
    [404, "未找到作业。请确认作业码和网站地址；本地作业码只在生成它的服务中有效。"],
    [413, "作业文件不能超过 256 KB。"],
  ] as const) {
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => {
      calls++;
      return Response.json({ error: serverText }, { status });
    });

    await assert.rejects(
      fetchPosterPayload("/api/schedule-posters", { method: "GET", retryDelayMs: 5 }),
      (error: unknown) => (
        error instanceof PosterResourceError
        && error.kind === "http"
        && error.status === status
        && error.serverMessage === serverText
      ),
    );
    assert.equal(calls, 1);
  }

  let longCalls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    longCalls++;
    return Response.json({ error: `  ${"x".repeat(600)}\u0000  ` }, { status: 400 });
  });
  await assert.rejects(
    fetchPosterPayload("/api/schedule-posters", { method: "POST" }),
    (error: unknown) => (
      error instanceof PosterResourceError
      && error.kind === "http"
      && error.status === 400
      && typeof error.serverMessage === "string"
      && error.serverMessage.length <= 401
      && !error.serverMessage.includes("\u0000")
      && error.serverMessage.endsWith("…")
    ),
  );
  assert.equal(longCalls, 1);

  t.mock.method(globalThis, "fetch", async () => new Response("plain text not found", { status: 404 }));
  await assert.rejects(
    fetchPosterPayload("/api/schedule-posters?code=abcdef012345"),
    (error: unknown) => (
      error instanceof PosterResourceError
      && error.kind === "http"
      && error.status === 404
      && error.serverMessage === undefined
    ),
  );
});

test("2xx non-JSON responses fail without retrying as invalid-json", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return new Response("<html>proxy error</html>", { status: 200, headers: { "Content-Type": "text/html" } });
  });

  await assert.rejects(
    fetchPosterPayload("/api/schedule-posters?code=abcdef012345", { retryDelayMs: 5 }),
    (error: unknown) => (
      error instanceof PosterResourceError
      && error.kind === "invalid-json"
      && error.status === 200
    ),
  );
  assert.equal(calls, 1);
});

test("per-attempt timeout retries GET once and rejects as timeout, while POST never retries", async (t) => {
  let getCalls = 0;
  t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    getCalls++;
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
    });
  });

  await assert.rejects(
    fetchPosterPayload("/api/schedule-posters?code=abcdef012345", { timeoutMs: 25, retryDelayMs: 5 }),
    (error: unknown) => error instanceof PosterResourceError && error.kind === "timeout",
  );
  assert.equal(getCalls, 2);

  let postCalls = 0;
  t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    postCalls++;
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
    });
  });

  await assert.rejects(
    fetchPosterPayload("/api/schedule-posters", { method: "POST", timeoutMs: 25, retryDelayMs: 5 }),
    (error: unknown) => error instanceof PosterResourceError && error.kind === "timeout",
  );
  assert.equal(postCalls, 1);
});

test("caller AbortSignal immediately aborts before fetch, mid-flight, and during retry backoff without retrying", async (t) => {
  // 1. Pre-aborted signal never invokes fetch.
  let preCalls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    preCalls++;
    return Response.json({ ok: true });
  });
  const preAborted = new AbortController();
  preAborted.abort("unmounted");
  await assert.rejects(
    fetchPosterPayload("/api/schedule-posters?code=abcdef012345", { signal: preAborted.signal }),
    (error: unknown) => isPosterAbortError(error),
  );
  assert.equal(preCalls, 0);

  // 2. Mid-flight outer abort rejects with AbortError and never retries.
  let flightCalls = 0;
  const flightController = new AbortController();
  t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    flightCalls++;
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
      setTimeout(() => flightController.abort("switched-code"), 10);
    });
  });
  await assert.rejects(
    fetchPosterPayload("/api/schedule-posters?code=abcdef012345", { signal: flightController.signal, timeoutMs: 5_000, retryDelayMs: 5 }),
    (error: unknown) => isPosterAbortError(error),
  );
  assert.equal(flightCalls, 1);

  // 3. Outer abort during retry backoff cancels retry before attempt 2.
  let backoffCalls = 0;
  const backoffController = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    backoffCalls++;
    setTimeout(() => backoffController.abort("unmounted-during-backoff"), 15);
    throw new TypeError("Failed to fetch");
  });
  await assert.rejects(
    fetchPosterPayload("/api/schedule-posters?code=abcdef012345", { signal: backoffController.signal, retryDelayMs: 500 }),
    (error: unknown) => isPosterAbortError(error),
  );
  assert.equal(backoffCalls, 1);
});

test("withPosterTimeout passes through fast work, calls onTimeout on slow work, and ignores late rejections", async () => {
  let called = 0;
  assert.equal(await withPosterTimeout(Promise.resolve(42), 100, () => { called++; }), 42);
  assert.equal(called, 0);

  await assert.rejects(
    withPosterTimeout(Promise.reject(new Error("decode failed")), 100, () => { called++; }),
    /decode failed/,
  );
  assert.equal(called, 0);

  let rejectLate!: (error: Error) => void;
  const slowWork = new Promise<string>((_resolve, reject) => {
    rejectLate = reject;
  });
  await assert.rejects(
    withPosterTimeout(slowWork, 15, () => {
      called++;
      rejectLate(new Error("late failure after src cleared"));
    }),
    (error: unknown) => error instanceof PosterResourceError && error.kind === "timeout",
  );
  assert.equal(called, 1);
});

test("runInPosterExportHost isolates concurrent exports on timeout/abort and removes host on clone-stage errors", async () => {
  type FakeNode = {
    tagName: string;
    attributes: Record<string, string>;
    children: FakeNode[];
    parent: FakeNode | null;
    setAttribute(name: string, value: string): void;
    appendChild(child: FakeNode): FakeNode;
    remove(): void;
  };
  const makeNode = (tagName: string): FakeNode => {
    const node: FakeNode = {
      tagName,
      attributes: {},
      children: [],
      parent: null,
      setAttribute(name, value) { node.attributes[name] = value; },
      appendChild(child) {
        child.parent = node;
        node.children.push(child);
        return child;
      },
      remove() {
        if (!node.parent) return;
        node.parent.children = node.parent.children.filter(item => item !== node);
        node.parent = null;
      },
    };
    return node;
  };
  const body = makeNode("body");
  const doc = {
    createElement: (tagName: "div") => makeNode(tagName),
    body,
  };

  // 1. Export A times out while concurrent Export B mounts an .html2canvas-container iframe directly in body:
  //    A's host (and its iframe) is removed, while B's iframe remains intact.
  const controllerA = new AbortController();
  const capturedA: { host?: FakeNode; iframe?: FakeNode } = {};
  const iframeB = makeNode("iframe");
  iframeB.setAttribute("class", "html2canvas-container");
  let timedOutCalled = 0;

  await assert.rejects(
    runInPosterExportHost({
      doc,
      signal: controllerA.signal,
      timeoutMs: 20,
      onTimeout: () => {
        timedOutCalled++;
        controllerA.abort("timeout");
      },
      render: (container) => {
        capturedA.host = container;
        assert.equal(container.attributes["data-html2canvas-ignore"], "true");
        capturedA.iframe = makeNode("iframe");
        capturedA.iframe.setAttribute("class", "html2canvas-container");
        container.appendChild(capturedA.iframe);
        // Concurrent export B creates its own iframe after A started.
        body.appendChild(iframeB);
        return new Promise<never>(() => {});
      },
    }),
    (error: unknown) => error instanceof PosterResourceError && error.kind === "timeout",
  );
  assert.equal(timedOutCalled, 1);
  assert.equal(controllerA.signal.aborted, true);
  assert.ok(capturedA.host && !body.children.includes(capturedA.host), "Export A host must be removed on timeout");
  assert.equal(capturedA.host.parent, null);
  assert.ok(body.children.includes(iframeB), "Concurrent Export B iframe must remain intact after Export A timeout");

  // 2. Export A throws during clone stage well within timeout while still mounted (signal not aborted):
  //    A's host is still unconditionally removed in finally, while B's iframe stays intact.
  const controllerCloneFail = new AbortController();
  const capturedCloneFail: { host?: FakeNode } = {};
  await assert.rejects(
    runInPosterExportHost({
      doc,
      signal: controllerCloneFail.signal,
      timeoutMs: 5_000,
      render: async (container) => {
        capturedCloneFail.host = container;
        container.appendChild(makeNode("iframe"));
        throw new Error("toIFrame failed during clone");
      },
    }),
    /toIFrame failed during clone/,
  );
  assert.equal(controllerCloneFail.signal.aborted, false);
  assert.ok(capturedCloneFail.host && !body.children.includes(capturedCloneFail.host), "Host must be removed unconditionally on clone error");
  assert.ok(body.children.includes(iframeB), "Export B iframe must stay intact after Export A clone error");

  // 3. Unmount/abort while render is pending removes host immediately without waiting for timeout.
  const controllerUnmount = new AbortController();
  const capturedUnmount: { host?: FakeNode } = {};
  const startedAt = Date.now();
  await assert.rejects(
    runInPosterExportHost({
      doc,
      signal: controllerUnmount.signal,
      timeoutMs: 5_000,
      render: (container) => {
        capturedUnmount.host = container;
        container.appendChild(makeNode("iframe"));
        setTimeout(() => controllerUnmount.abort("unmounted"), 15);
        return new Promise<never>(() => {});
      },
    }),
    (error: unknown) => isPosterAbortError(error),
  );
  assert.ok(Date.now() - startedAt < 1_000, "Abort must unwind export without waiting for full timeout");
  assert.ok(capturedUnmount.host && !body.children.includes(capturedUnmount.host), "Host must be removed immediately on abort");
  assert.deepEqual(body.children, [iframeB], "Only concurrent Export B iframe remains in document.body");
});
