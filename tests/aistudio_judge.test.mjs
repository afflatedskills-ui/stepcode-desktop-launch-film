import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";

import {
  createCdpSender,
  runJudge,
  waitForCondition,
  waitForDom,
  waitForEvent,
} from "../aistudio_judge.mjs";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/**
 * Minimal zero-dependency RFC 6455 WebSocket server connection wrapper for mock CDP tests.
 */
function upgradeToWebSocket(req, socket) {
  const key = req.headers["sec-websocket-key"];
  const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n")
  );

  let buf = Buffer.alloc(0);
  const messageHandlers = [];
  const closeHandlers = [];

  const sendFrame = (opcode, payloadBuf) => {
    if (socket.destroyed || socket.writableEnded || !socket.writable) return;
    const len = payloadBuf.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    socket.write(Buffer.concat([header, payloadBuf]));
  };

  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buf.length < offset + 2) return;
        payloadLen = buf.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (buf.length < offset + 8) return;
        payloadLen = Number(buf.readBigUInt64BE(offset));
        offset += 8;
      }

      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + payloadLen) return;

      const maskKey = masked ? buf.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const payload = Buffer.from(buf.subarray(offset, offset + payloadLen));
      buf = buf.subarray(offset + payloadLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        sendFrame(0x8, Buffer.alloc(0));
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        sendFrame(0x0a, payload);
        continue;
      }
      if (opcode === 0x1) {
        const text = payload.toString("utf8");
        for (const fn of messageHandlers) fn(text);
      }
    }
  });

  socket.on("error", () => {});
  socket.on("close", () => {
    for (const fn of closeHandlers) fn();
  });

  return {
    sendJson(obj) {
      sendFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8"));
    },
    onMessage(fn) {
      messageHandlers.push(fn);
    },
    onClose(fn) {
      closeHandlers.push(fn);
    },
    close() {
      if (!socket.destroyed) {
        sendFrame(0x8, Buffer.alloc(0));
        socket.end();
      }
    },
  };
}

/**
 * Minimal in-memory DOM + MutationObserver sandbox so waitForDom's generated
 * browser JS executes directly inside vm without stubs.
 */
function createMockDomEnv({
  initialThinkingLevel = "Medium",
  retryRunClickOnce = false,
  navigateUrlAfterComplete = true,
  uploadDelayMs = 20,
  generationDelayMs = 30,
  urlNavigateDelayMs = 25,
} = {}) {
  const observers = new Set();
  const notifyObservers = () => {
    for (const obs of [...observers]) {
      obs._trigger();
    }
  };

  class MockMutationObserver {
    constructor(cb) {
      this._cb = cb;
      this._connected = false;
      this._disconnectedCount = 0;
    }
    observe(_target, _opts) {
      this._connected = true;
      observers.add(this);
    }
    disconnect() {
      this._connected = false;
      this._disconnectedCount++;
      observers.delete(this);
    }
    _trigger() {
      if (this._connected) {
        this._cb([], this);
      }
    }
  }

  const makeRect = (left, top, width, height) => ({
    left,
    top,
    width,
    height,
    toJSON() {
      return { left, top, width, height };
    },
  });

  const makeEl = ({
    tag = "div",
    innerText = "",
    attrs = {},
    rect = makeRect(0, 0, 0, 0),
    disabled = false,
    classes = [],
    onClick = null,
  } = {}) => {
    const classSet = new Set(classes);
    const el = {
      tagName: tag.toUpperCase(),
      innerText,
      get textContent() {
        return this.innerText;
      },
      disabled,
      value: "",
      _attrs: { ...attrs },
      _rect: rect,
      getAttribute(k) {
        return k in this._attrs ? this._attrs[k] : null;
      },
      setAttribute(k, v) {
        this._attrs[k] = String(v);
        notifyObservers();
      },
      classList: {
        add(c) {
          classSet.add(c);
          notifyObservers();
        },
        remove(c) {
          classSet.delete(c);
          notifyObservers();
        },
        contains(c) {
          return classSet.has(c);
        },
      },
      getBoundingClientRect() {
        return this._rect;
      },
      focus() {},
      dispatchEvent(evt) {
        if (evt.type === "input") {
          state.promptInjected = true;
          setTimeout(() => {
            state.runButton.disabled = false;
            notifyObservers();
          }, 10);
        }
      },
      click() {
        if (onClick) onClick();
      },
      querySelector() {
        return null;
      },
    };
    return el;
  };

  const state = {
    shellReady: false,
    thinkingLevel: initialThinkingLevel,
    thinkingMenuOpen: false,
    uploadedFiles: [],
    editButtonReady: false,
    modalOpen: false,
    agenticSelected: false,
    agenticSaved: false,
    promptInjected: false,
    runClicks: 0,
    running: false,
    turns: [],
    href: "https://aistudio.google.com/prompts/new_chat",
    onWithinDocNavigate: null,
  };

  const tlSelect = makeEl({
    tag: "mat-select",
    innerText: initialThinkingLevel,
    attrs: { "aria-label": "Thinking Level" },
    rect: makeRect(100, 100, 120, 32),
  });

  const extraHighOpt = makeEl({
    tag: "mat-option",
    innerText: "Extra High",
    rect: makeRect(100, 150, 120, 32),
  });

  const editBtn = makeEl({
    tag: "button",
    innerText: "Edit video options",
    attrs: { "aria-label": "Edit video options" },
    rect: makeRect(200, 200, 140, 32),
    disabled: true,
  });

  const agenticBtn = makeEl({
    tag: "mat-radio-button",
    innerText: "Agentic",
    attrs: { role: "radio", "aria-checked": "false" },
    rect: makeRect(300, 250, 100, 32),
  });

  const saveBtn = makeEl({
    tag: "button",
    innerText: "Save",
    rect: makeRect(300, 320, 80, 32),
    onClick() {
      state.modalOpen = false;
      state.agenticSaved = true;
      notifyObservers();
    },
  });

  const textarea = makeEl({
    tag: "textarea",
    attrs: { "aria-label": "Enter a prompt" },
    rect: makeRect(50, 500, 500, 80),
  });

  const runButton = makeEl({
    tag: "button",
    innerText: "Run",
    rect: makeRect(600, 520, 80, 36),
    disabled: true,
  });
  state.runButton = runButton;

  const stopButton = makeEl({
    tag: "button",
    innerText: "Stop",
    attrs: { "aria-label": "Stop" },
    rect: makeRect(600, 520, 80, 36),
  });

  const fileInput = makeEl({
    tag: "input",
    attrs: { type: "file" },
  });

  const overlayContainer = {
    querySelectorAll(sel) {
      const results = [];
      if (state.thinkingMenuOpen && sel.includes("mat-option")) {
        results.push(extraHighOpt);
      }
      if (state.modalOpen) {
        if (sel.includes("mat-radio-button") || sel.includes("[role=radio]")) {
          results.push(agenticBtn);
        }
        if (sel.includes("button")) {
          results.push(saveBtn);
        }
      }
      return results;
    },
  };

  const document = {
    documentElement: { tagName: "HTML" },
    body: {
      get innerText() {
        const parts = ["Gemini 4 Neon"];
        if (state.agenticSaved) parts.push("Agentic");
        return parts.join(" ");
      },
      get textContent() {
        return this.innerText;
      },
    },
    querySelector(sel) {
      if (!state.shellReady) return null;
      if (sel === "mat-select[aria-label='Thinking Level']") return tlSelect;
      if (sel === "input[type='file']") return fileInput;
      if (sel === "button[aria-label='Edit video options']") return editBtn;
      if (sel === ".cdk-overlay-container") return overlayContainer;
      if (sel.includes("textarea")) return textarea;
      if (sel.includes("ctrl-enter-submits")) return runButton;
      return null;
    },
    querySelectorAll(sel) {
      if (!state.shellReady) return [];
      if (sel === "mat-option") return state.thinkingMenuOpen ? [extraHighOpt] : [];
      if (sel === "ms-chat-turn") return state.turns;
      if (sel === "button") {
        const list = [editBtn, runButton];
        if (state.modalOpen) list.push(saveBtn);
        if (state.running) list.push(stopButton);
        return list;
      }
      if (sel.includes("ms-prompt-media")) return [];
      if (sel.includes("ms-prompt-input-wrapper")) {
        return state.agenticSaved ? [{ innerText: "Agentic" }] : [];
      }
      return [];
    },
  };

  const hitTest = (el, x, y) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height;
  };

  const handleMouseReleased = (x, y) => {
    if (hitTest(tlSelect, x, y)) {
      setTimeout(() => {
        state.thinkingMenuOpen = true;
        notifyObservers();
      }, 10);
      return;
    }
    if (state.thinkingMenuOpen && hitTest(extraHighOpt, x, y)) {
      setTimeout(() => {
        state.thinkingMenuOpen = false;
        state.thinkingLevel = "Extra High";
        tlSelect.innerText = "Extra High";
        notifyObservers();
      }, 10);
      return;
    }
    if (!editBtn.disabled && hitTest(editBtn, x, y)) {
      setTimeout(() => {
        state.modalOpen = true;
        notifyObservers();
      }, 10);
      return;
    }
    if (state.modalOpen && hitTest(agenticBtn, x, y)) {
      setTimeout(() => {
        state.agenticSelected = true;
        agenticBtn.setAttribute("aria-checked", "true");
        agenticBtn.classList.add("mat-mdc-radio-checked");
        notifyObservers();
      }, 10);
      return;
    }
    if (state.modalOpen && hitTest(saveBtn, x, y)) {
      setTimeout(() => {
        state.modalOpen = false;
        state.agenticSaved = true;
        notifyObservers();
      }, 10);
      return;
    }
    if (!runButton.disabled && hitTest(runButton, x, y)) {
      state.runClicks++;
      if (retryRunClickOnce && state.runClicks === 1) {
        return;
      }
      setTimeout(() => {
        state.running = true;
        state.turns = [
          makeEl({
            tag: "ms-chat-turn",
            innerText: "User prompt",
            attrs: { "data-turn-role": "User" },
          }),
        ];
        notifyObservers();
        setTimeout(() => {
          state.running = false;
          state.turns.push(
            makeEl({
              tag: "ms-chat-turn",
              innerText: "Model Verdict: " + "PASS ".repeat(140),
              attrs: { "data-turn-role": "Model" },
            })
          );
          notifyObservers();
          if (navigateUrlAfterComplete) {
            setTimeout(() => {
              state.href = "https://aistudio.google.com/prompts/12345-mock-judge";
              if (state.onWithinDocNavigate) {
                state.onWithinDocNavigate(state.href);
              }
            }, urlNavigateDelayMs);
          }
        }, generationDelayMs);
      }, 10);
    }
  };

  const sandbox = {
    document,
    location: {
      get href() {
        return state.href;
      },
    },
    Event: class Event {
      constructor(type, opts = {}) {
        this.type = type;
        this.bubbles = Boolean(opts.bubbles);
      }
    },
    MutationObserver: MockMutationObserver,
    requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 5),
    setTimeout,
    clearTimeout,
  };
  const context = vm.createContext(sandbox);

  return {
    state,
    observers,
    notifyObservers,
    handleMouseReleased,
    triggerUploadComplete() {
      setTimeout(() => {
        editBtn.disabled = false;
        state.editButtonReady = true;
        notifyObservers();
      }, uploadDelayMs);
    },
    triggerShellReady() {
      setTimeout(() => {
        state.shellReady = true;
        notifyObservers();
      }, 15);
    },
    async evaluate(expression) {
      const value = await vm.runInContext(expression, context);
      return value;
    },
  };
}

/**
 * Starts a local mock CDP HTTP + WebSocket server.
 */
async function startMockCdpServer(domOpts = {}) {
  const dom = createMockDomEnv(domOpts);
  const calls = [];
  const targetId = "MOCK-TARGET-1";
  let targetCreated = false;
  let targetClosed = false;
  let pageConn = null;

  const server = http.createServer((req, res) => {
    const addr = server.address();
    const host = `127.0.0.1:${addr.port}`;
    if (req.url === "/json/version") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://${host}/devtools/browser` }));
      return;
    }
    if (req.url === "/json/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      const list = targetCreated && !targetClosed
        ? [{ id: targetId, webSocketDebuggerUrl: `ws://${host}/devtools/page/${targetId}` }]
        : [];
      res.end(JSON.stringify(list));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    const conn = upgradeToWebSocket(req, socket);
    if (req.url === "/devtools/browser") {
      conn.onMessage((text) => {
        const msg = JSON.parse(text);
        calls.push({ target: "browser", method: msg.method, params: msg.params });
        if (msg.method === "Target.createTarget") {
          targetCreated = true;
          conn.sendJson({ id: msg.id, result: { targetId } });
          return;
        }
        if (msg.method === "Target.closeTarget") {
          targetClosed = true;
          conn.sendJson({ id: msg.id, result: { success: true } });
          return;
        }
        conn.sendJson({ id: msg.id, result: {} });
      });
      return;
    }

    if (req.url === `/devtools/page/${targetId}`) {
      pageConn = conn;
      dom.state.onWithinDocNavigate = (url) => {
        conn.sendJson({ method: "Page.navigatedWithinDocument", params: { url } });
      };
      conn.onMessage(async (text) => {
        const msg = JSON.parse(text);
        calls.push({ target: "page", method: msg.method, params: msg.params });

        if (msg.method === "Page.enable") {
          conn.sendJson({ id: msg.id, result: {} });
          return;
        }
        if (msg.method === "Page.navigate") {
          conn.sendJson({ id: msg.id, result: { frameId: "F1" } });
          setTimeout(() => {
            conn.sendJson({ method: "Page.loadEventFired", params: { timestamp: Date.now() / 1000 } });
            dom.triggerShellReady();
          }, 15);
          return;
        }
        if (msg.method === "DOM.enable") {
          conn.sendJson({ id: msg.id, result: {} });
          return;
        }
        if (msg.method === "DOM.getDocument") {
          conn.sendJson({ id: msg.id, result: { root: { nodeId: 1 } } });
          return;
        }
        if (msg.method === "DOM.querySelector") {
          conn.sendJson({ id: msg.id, result: { nodeId: 2 } });
          return;
        }
        if (msg.method === "DOM.setFileInputFiles") {
          dom.state.uploadedFiles = msg.params.files || [];
          conn.sendJson({ id: msg.id, result: {} });
          dom.triggerUploadComplete();
          return;
        }
        if (msg.method === "Input.dispatchMouseEvent") {
          if (msg.params.type === "mouseReleased") {
            dom.handleMouseReleased(msg.params.x, msg.params.y);
          }
          conn.sendJson({ id: msg.id, result: {} });
          return;
        }
        if (msg.method === "Runtime.evaluate") {
          try {
            const value = await dom.evaluate(msg.params.expression);
            conn.sendJson({ id: msg.id, result: { result: { value } } });
          } catch (err) {
            conn.sendJson({
              id: msg.id,
              result: { exceptionDetails: { text: err.message } },
            });
          }
          return;
        }
        conn.sendJson({ id: msg.id, result: {} });
      });
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    dom,
    getPageConn: () => pageConn,
    isTargetClosed: () => targetClosed,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe("CDP & DOM wait helpers", () => {
  it("waitForEvent resolves on matching event and cleans up listeners", async () => {
    const server = http.createServer();
    let serverConn = null;
    server.on("upgrade", (req, socket) => {
      serverConn = upgradeToWebSocket(req, socket);
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address();

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((r, j) => {
      ws.addEventListener("open", r, { once: true });
      ws.addEventListener("error", j, { once: true });
    });

    try {
      const p = waitForEvent(ws, "Page.loadEventFired", 1000);
      serverConn.sendJson({ method: "Network.requestWillBeSent", params: {} });
      serverConn.sendJson({ method: "Page.loadEventFired", params: { timestamp: 42 } });
      const params = await p;
      assert.deepEqual(params, { timestamp: 42 });

      await assert.rejects(
        () => waitForEvent(ws, "Page.neverFires", 60),
        /Timed out waiting for CDP event Page\.neverFires/
      );
    } finally {
      ws.close();
      await new Promise((r) => server.close(r));
    }
  });

  it("waitForDom resolves immediately, on async MutationObserver change, and rejects on timeout with cleanup", async () => {
    const dom = createMockDomEnv();
    dom.state.shellReady = true;
    const ev = (expr) => dom.evaluate(expr);

    // Immediate resolution
    const immediate = await waitForDom(ev, `Boolean(document.querySelector("input[type='file']"))`, 500);
    assert.equal(immediate, true);
    assert.equal(dom.observers.size, 0);

    // Async MutationObserver resolution
    setTimeout(() => {
      dom.state.thinkingMenuOpen = true;
      dom.notifyObservers();
    }, 20);
    const asyncFound = await waitForDom(ev, `document.querySelectorAll("mat-option").length > 0`, 500);
    assert.equal(asyncFound, true);
    assert.equal(dom.observers.size, 0);

    // Timeout error + observer disconnected
    await assert.rejects(
      () => waitForDom(ev, `false`, 50),
      /waitForDom timed out after 50ms/
    );
    assert.equal(dom.observers.size, 0);
  });

  it("waitForCondition retries with bounded backoff and rejects on timeout", async () => {
    let calls = 0;
    const res = await waitForCondition(
      () => {
        calls++;
        return calls >= 3 ? "ready" : null;
      },
      { timeoutMs: 500, initialDelayMs: 10, maxDelayMs: 30 }
    );
    assert.equal(res, "ready");
    assert.equal(calls, 3);

    await assert.rejects(
      () => waitForCondition(() => null, { timeoutMs: 50, initialDelayMs: 10, maxDelayMs: 20, label: "test-cond" }),
      /Timed out waiting for test-cond after 50ms/
    );
  });
});

describe("runJudge end-to-end with mock CDP server", () => {
  it("completes full flow using Page.enable, Page.loadEventFired, MutationObserver waits, and Page.navigatedWithinDocument", async () => {
    const mock = await startMockCdpServer();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "judge-test-"));
    const outJsonPath = path.join(tmpDir, "out.json");
    const logs = [];

    try {
      const start = performance.now();
      const result = await runJudge({
        videoPath: "/tmp/fake-video.mp4",
        promptText: "Audit this launch film.",
        outJsonPath,
        cdpBaseUrl: mock.baseUrl,
        logger: { log: (...args) => logs.push(args.join(" ")) },
        timeouts: {
          completionPollInitialMs: 10,
          completionPollMaxMs: 30,
        },
      });
      const elapsedMs = performance.now() - start;

      // Verify tab created at about:blank
      const createCall = mock.calls.find((c) => c.method === "Target.createTarget");
      assert.equal(createCall.params.url, "about:blank");
      assert.equal(createCall.params.background, true);

      // Verify Page.enable called before Page.navigate
      const pageEnableIdx = mock.calls.findIndex((c) => c.method === "Page.enable");
      const pageNavigateIdx = mock.calls.findIndex((c) => c.method === "Page.navigate");
      assert.ok(pageEnableIdx >= 0 && pageNavigateIdx > pageEnableIdx);
      assert.equal(mock.calls[pageNavigateIdx].params.url, "https://aistudio.google.com/prompts/new_chat");

      // Verify output JSON schema and values
      const written = JSON.parse(fs.readFileSync(outJsonPath, "utf8"));
      assert.deepEqual(written, result);
      assert.equal(written.preGate.tl, "Extra High");
      assert.ok(written.preGate.agenticCount >= 1);
      assert.equal(written.url, "https://aistudio.google.com/prompts/12345-mock-judge");
      assert.equal(written.turnsCount, 2);
      assert.ok(written.txtLen > 500);

      // Verify tab closed in finally and all MutationObservers cleaned up
      assert.equal(mock.isTargetClosed(), true);
      assert.equal(mock.dom.observers.size, 0);

      // Event-driven run should finish far faster than the old 18.6s of sleeps
      assert.ok(elapsedMs < 2000, `Expected fast event-driven run, took ${elapsedMs.toFixed(1)}ms`);
    } finally {
      await mock.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("retries Run click only when ms-chat-turn wait times out", async () => {
    const mock = await startMockCdpServer({ retryRunClickOnce: true });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "judge-retry-"));
    const outJsonPath = path.join(tmpDir, "out.json");
    const logs = [];

    try {
      const result = await runJudge({
        videoPath: "/tmp/fake-video.mp4",
        promptText: "Audit retry",
        outJsonPath,
        cdpBaseUrl: mock.baseUrl,
        logger: { log: (...args) => logs.push(args.join(" ")) },
        timeouts: {
          runTurnMs: 80,
          completionPollInitialMs: 10,
          completionPollMaxMs: 30,
        },
      });
      assert.equal(mock.dom.state.runClicks, 2);
      assert.ok(logs.some((l) => l.includes("Retrying Run click")));
      assert.equal(result.turnsCount, 2);
      assert.equal(mock.isTargetClosed(), true);
    } finally {
      await mock.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back to current location.href if URL stays on /prompts/new_chat after urlSettleMs", async () => {
    const mock = await startMockCdpServer({ navigateUrlAfterComplete: false });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "judge-fallback-"));
    const outJsonPath = path.join(tmpDir, "out.json");

    try {
      const result = await runJudge({
        videoPath: "/tmp/fake-video.mp4",
        promptText: "Audit fallback",
        outJsonPath,
        cdpBaseUrl: mock.baseUrl,
        logger: { log: () => {} },
        timeouts: {
          urlSettleMs: 100,
          completionPollInitialMs: 10,
          completionPollMaxMs: 30,
        },
      });
      assert.equal(result.url, "https://aistudio.google.com/prompts/new_chat");
      assert.ok(fs.existsSync(outJsonPath));
      assert.equal(mock.isTargetClosed(), true);
    } finally {
      await mock.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("propagates timeout errors and still closes the background target in finally", async () => {
    const mock = await startMockCdpServer({ uploadDelayMs: 5000 });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "judge-timeout-"));
    const outJsonPath = path.join(tmpDir, "out.json");

    try {
      await assert.rejects(
        () =>
          runJudge({
            videoPath: "/tmp/fake-video.mp4",
            promptText: "Audit timeout",
            outJsonPath,
            cdpBaseUrl: mock.baseUrl,
            logger: { log: () => {} },
            timeouts: {
              uploadTotalMs: 100,
              uploadSliceMs: 50,
            },
          }),
        /Failed to toggle Agentic video options/
      );
      assert.equal(mock.isTargetClosed(), true);
    } finally {
      await mock.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

const CHROME_BIN = "/usr/bin/google-chrome";
describe("Real headless Chrome CDP verification", { skip: !fs.existsSync(CHROME_BIN) }, () => {
  it("verifies Page.enable, Page.loadEventFired, Page.navigatedWithinDocument, and real Blink MutationObserver", async () => {
    const pageServer = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(
        "<div id='root'>initial</div><script>setTimeout(()=>{const b=document.createElement('button');b.id='ready-btn';b.textContent='Ready';document.body.appendChild(b);},50);</script>"
      );
    });
    await new Promise((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
    const pagePort = pageServer.address().port;

    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chrome-cdp-"));
    const chrome = spawn(
      CHROME_BIN,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"], detached: true }
    );

    let stderrBuf = "";
    const wsUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Chrome startup timed out: ${stderrBuf}`)), 15000);
      chrome.stderr.on("data", (d) => {
        stderrBuf += d.toString();
        const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      chrome.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early (${code}): ${stderrBuf}`));
      });
    });

    const bws = new WebSocket(wsUrl);
    await new Promise((r, j) => {
      bws.addEventListener("open", r, { once: true });
      bws.addEventListener("error", j, { once: true });
    });
    const bsend = createCdpSender(bws);
    const port = new URL(wsUrl).port;

    const { targetId } = await bsend("Target.createTarget", { url: "about:blank", background: true });
    let ws = null;
    try {
      const tab = await waitForCondition(
        async () => {
          const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
          return list.find((t) => t.id === targetId) || null;
        },
        { timeoutMs: 5000, initialDelayMs: 25, maxDelayMs: 100 }
      );

      ws = new WebSocket(tab.webSocketDebuggerUrl);
      await new Promise((r, j) => {
        ws.addEventListener("open", r, { once: true });
        ws.addEventListener("error", j, { once: true });
      });
      const send = createCdpSender(ws);
      const ev = async (expr) => {
        const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
        return r.result?.value;
      };

      await send("Page.enable");
      const loadFired = waitForEvent(ws, "Page.loadEventFired", 10000);
      await send("Page.navigate", {
        url: `http://127.0.0.1:${pagePort}/prompts/new_chat`,
      });
      await loadFired;

      // Test real Blink MutationObserver via waitForDom
      const txt = await waitForDom(ev, `document.getElementById('ready-btn')?.textContent || null`, 5000);
      assert.equal(txt, "Ready");

      // Test waitForDom timeout in real Blink
      await assert.rejects(
        () => waitForDom(ev, `document.getElementById('does-not-exist')`, 60),
        /waitForDom timed out after 60ms/
      );

      // Test Page.navigatedWithinDocument via history.pushState
      const navPromise = waitForEvent(ws, "Page.navigatedWithinDocument", 5000);
      await ev(`history.pushState({}, "", "/prompts/12345")`);
      const navParams = await navPromise;
      assert.ok(navParams.url.endsWith("/prompts/12345"));
    } finally {
      if (ws) try { ws.close(); } catch {}
      try { await bsend("Target.closeTarget", { targetId }); } catch {}
      const exited = new Promise((resolve) => chrome.once("exit", resolve));
      try { await bsend("Browser.close"); } catch {}
      bws.close();
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))]);
      try { process.kill(-chrome.pid, "SIGKILL"); } catch {}
      await new Promise((resolve) => pageServer.close(resolve));
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    }
  });
});
