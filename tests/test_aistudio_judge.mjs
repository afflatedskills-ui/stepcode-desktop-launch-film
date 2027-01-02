import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  buildPollExpression,
  buildFinalFetchExpression,
  pollForCompletion,
} from "../aistudio_judge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const judgePath = path.resolve(__dirname, "..", "aistudio_judge.mjs");

function createMockDom({
  buttons = [],
  turns = [],
  bodyTextContent = "",
  bodyInnerText = "",
  href = "https://aistudio.google.com/prompts/test-chat",
} = {}) {
  const stats = {
    innerTextReads: 0,
    textContentReads: 0,
    rectReads: 0,
    rectReadButtons: [],
    bodyTextContentReads: 0,
    bodyInnerTextReads: 0,
  };

  const wrappedButtons = buttons.map((b, idx) => ({
    get innerText() {
      stats.innerTextReads++;
      return b.innerText ?? "";
    },
    get textContent() {
      stats.textContentReads++;
      return b.textContent ?? "";
    },
    getAttribute(name) {
      if (name === "aria-label") return b.ariaLabel ?? null;
      return null;
    },
    getBoundingClientRect() {
      stats.rectReads++;
      stats.rectReadButtons.push(b.id ?? idx);
      return { width: b.width ?? 0 };
    },
  }));

  const wrappedTurns = turns.map((t) => ({
    querySelector(sel) {
      if (sel === "[data-turn-role='Model']" && t.hasModelChild) return {};
      return null;
    },
    getAttribute(name) {
      if (name === "data-turn-role") return t.role ?? null;
      return null;
    },
    get innerText() {
      stats.innerTextReads++;
      return t.innerText ?? "";
    },
    get textContent() {
      stats.textContentReads++;
      return t.textContent ?? "";
    },
  }));

  const document = {
    querySelectorAll(sel) {
      if (sel === "button") return wrappedButtons;
      if (sel === "ms-chat-turn") return wrappedTurns;
      return [];
    },
    body: {
      get textContent() {
        stats.bodyTextContentReads++;
        return bodyTextContent;
      },
      get innerText() {
        stats.bodyInnerTextReads++;
        return bodyInnerText;
      },
    },
  };

  const location = { href };

  const evalExpr = (expr) => vm.runInNewContext(expr, { document, location });
  return { stats, evalExpr };
}

test("normal poll tick omits txt/head/agCount/url, avoids innerText, skips body scan, and gates getBoundingClientRect", () => {
  const buttons = Array.from({ length: 40 }, (_, i) => ({
    id: `btn-${i}`,
    textContent: `Action ${i}`,
    innerText: `Action ${i}`,
    ariaLabel: `Action ${i}`,
    width: 100,
  }));
  buttons.push({
    id: "stop-btn",
    textContent: "stop_circle",
    innerText: "Stop",
    ariaLabel: "Stop generating",
    width: 32,
  });

  const longResponse = "G01 PASS\n".repeat(100);
  const { stats, evalExpr } = createMockDom({
    buttons,
    turns: [
      { role: "User", textContent: "Prompt text", innerText: "Prompt text" },
      { role: "Model", textContent: longResponse, innerText: longResponse },
    ],
    bodyTextContent: "Agentic mode active Agentic",
    bodyInnerText: "Agentic mode active Agentic",
  });

  const result = evalExpr(buildPollExpression(false));

  assert.deepEqual(Object.keys(result).sort(), ["running", "turnsCount", "txtLen"]);
  assert.equal(result.running, true);
  assert.equal(result.turnsCount, 2);
  assert.equal(result.txtLen, longResponse.length);
  assert.equal("txt" in result, false);
  assert.equal("head" in result, false);
  assert.equal("agCount" in result, false);
  assert.equal("url" in result, false);
  assert.equal(stats.innerTextReads, 0);
  assert.equal(stats.bodyInnerTextReads, 0);
  assert.equal(stats.bodyTextContentReads, 0);
  assert.deepEqual(stats.rectReadButtons, ["stop-btn"]);
});

test("log poll tick (i % 5 === 0) includes agCount and head using textContent, still omits txt and avoids innerText", () => {
  const response = "Line 1\nLine 2\n" + "x".repeat(600);
  const { stats, evalExpr } = createMockDom({
    buttons: [
      { id: "run", textContent: "Run", ariaLabel: "Run prompt", width: 80 },
    ],
    turns: [
      { role: "User", textContent: "Evaluate video", innerText: "Evaluate video" },
      { hasModelChild: true, textContent: response, innerText: response },
    ],
    bodyTextContent: "Header Agentic badge Agentic footer",
    bodyInnerText: "Header Agentic badge Agentic footer",
  });

  const result = evalExpr(buildPollExpression(true));

  assert.deepEqual(Object.keys(result).sort(), ["agCount", "head", "running", "turnsCount", "txtLen"]);
  assert.equal(result.running, false);
  assert.equal(result.turnsCount, 2);
  assert.equal(result.txtLen, response.length);
  assert.equal(result.agCount, 2);
  assert.equal(result.head, response.slice(0, 120).replace(/\n/g, " | "));
  assert.equal("txt" in result, false);
  assert.equal(stats.innerTextReads, 0);
  assert.equal(stats.bodyInnerTextReads, 0);
  assert.equal(stats.bodyTextContentReads, 1);
  assert.equal(stats.rectReads, 0);
});

test("poll and final expressions handle null/missing last turn safely without throwing", () => {
  const { evalExpr } = createMockDom({
    buttons: [],
    turns: [],
    bodyTextContent: "",
    bodyInnerText: "",
  });

  const pollRes = evalExpr(buildPollExpression(true));
  assert.equal(pollRes.running, false);
  assert.equal(pollRes.turnsCount, 0);
  assert.equal(pollRes.txtLen, 0);
  assert.equal(pollRes.head, "");

  const finalRes = evalExpr(buildFinalFetchExpression());
  assert.equal(finalRes.running, false);
  assert.equal(finalRes.turnsCount, 0);
  assert.equal(finalRes.txtLen, 0);
  assert.equal(finalRes.txt, "");
  assert.equal(finalRes.head, "");
  assert.equal(finalRes.url, "https://aistudio.google.com/prompts/test-chat");
});

test("pollForCompletion re-checks rendered innerText length and transfers full txt only once", async () => {
  const hiddenInflatedText = " ".repeat(600) + "Short";
  const finalRenderedText = "Final 12-gate evaluation:\n" + "PASS ".repeat(140);

  // Tick 0: running
  // Tick 1: not running, textContent.length > 500, but final innerText.length <= 500 -> keep polling
  // Tick 2: not running, textContent.length > 500, final innerText.length > 500 -> finish
  let tick = 0;
  let totalInnerTextReadsDuringPolls = 0;
  let txtTransferCount = 0;
  const pollPayloads = [];
  const logs = [];
  const sleeps = [];

  const ev = async (expr) => {
    const isFinalFetch = expr.includes("location.href");
    let domSpec;
    if (tick === 0) {
      domSpec = {
        buttons: [{ id: "stop", ariaLabel: "Stop", width: 24 }],
        turns: [
          { role: "User", textContent: "prompt", innerText: "prompt" },
          { role: "Model", textContent: "thinking...", innerText: "thinking..." },
        ],
        bodyTextContent: "Agentic",
        bodyInnerText: "Agentic",
      };
    } else if (tick === 1) {
      domSpec = {
        buttons: [{ id: "run", textContent: "Run", width: 64 }],
        turns: [
          { role: "User", textContent: "prompt", innerText: "prompt" },
          { role: "Model", textContent: hiddenInflatedText, innerText: "Short" },
        ],
        bodyTextContent: "Agentic",
        bodyInnerText: "Agentic",
      };
    } else {
      domSpec = {
        buttons: [{ id: "run", textContent: "Run", width: 64 }],
        turns: [
          { role: "User", textContent: "prompt", innerText: "prompt" },
          { role: "Model", textContent: finalRenderedText, innerText: finalRenderedText },
        ],
        bodyTextContent: "Agentic Agentic",
        bodyInnerText: "Agentic Agentic",
        href: "https://aistudio.google.com/prompts/final-url",
      };
    }

    const { stats, evalExpr } = createMockDom(domSpec);
    const value = evalExpr(expr);

    if (!isFinalFetch) {
      totalInnerTextReadsDuringPolls += stats.innerTextReads + stats.bodyInnerTextReads;
      pollPayloads.push(value);
    } else if (value.txt && value.txt.length > 500) {
      txtTransferCount++;
    }
    if (isFinalFetch || tick === 0) {
      tick++;
    }
    return value;
  };

  const finalData = await pollForCompletion({
    ev,
    sleepFn: async (ms) => { sleeps.push(ms); },
    log: (msg) => { logs.push(msg); },
    maxIterations: 10,
    pollIntervalMs: 3000,
    settleDelayMs: 3500,
  });

  assert.equal(totalInnerTextReadsDuringPolls, 0);
  assert.equal(pollPayloads.length, 3);
  for (const p of pollPayloads) {
    assert.equal("txt" in p, false);
  }
  assert.equal(txtTransferCount, 1);

  assert.deepEqual(Object.keys(finalData).sort(), [
    "agCount",
    "head",
    "running",
    "turnsCount",
    "txt",
    "txtLen",
    "url",
  ]);
  assert.equal(finalData.running, false);
  assert.equal(finalData.url, "https://aistudio.google.com/prompts/final-url");
  assert.equal(finalData.agCount, 2);
  assert.equal(finalData.turnsCount, 2);
  assert.equal(finalData.txt, finalRenderedText);
  assert.equal(finalData.txtLen, finalRenderedText.length);
  assert.equal(finalData.head, finalRenderedText.slice(0, 120).replace(/\n/g, " | "));

  // Log tick fired on i = 0 with exact expected format
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^\[JUDGE\] t=3s running=true turns=2 ag=1 len=11 head="thinking\.\.\."$/);
  // Sleeps: 3000 (i=0), 3000 (i=1), 3500 (settle), 3000 (i=2), 3500 (settle)
  assert.deepEqual(sleeps, [3000, 3000, 3500, 3000, 3500]);
});

test("static check: buildPollExpression contains zero innerText reads and omits txt property", () => {
  const src = fs.readFileSync(judgePath, "utf8");
  const pollExprNormal = buildPollExpression(false);
  const pollExprLog = buildPollExpression(true);
  const finalExpr = buildFinalFetchExpression();

  assert.equal(pollExprNormal.includes("innerText"), false);
  assert.equal(pollExprLog.includes("innerText"), false);
  assert.equal(/\btxt\s*[,}]/.test(pollExprNormal), false);
  assert.equal(/\btxt\s*[,}]/.test(pollExprLog), false);
  assert.equal(finalExpr.includes("innerText"), true);
  assert.equal(/\btxt\s*}/.test(finalExpr), true);

  // Ensure upload polling loop (around "Edit video options") was left intact
  assert.equal(src.includes("button[aria-label='Edit video options']"), true);
});
