#!/usr/bin/env node
/**
 * Closed-Loop Google AI Studio Agentic Video Judge v3 (gemini-4-neon + Extra High + Agentic)
 * Zero focus stealing on Chrome Canary CDP 127.0.0.1:9222.
 * Usage: node aistudio_judge.mjs <video_path> <prompt_file> <out_json_path>
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function buildPollExpression(includeLogFields = false) {
  const logFieldsCode = includeLogFields
    ? `
      const agCount = ((document.body?.textContent || "").match(/\\bAgentic\\b/g) || []).length;
      const head = txt.slice(0, 120).replace(/\\n/g, " | ");
      return { running, turnsCount: turns.length, txtLen: txt.length, agCount, head };`
    : `
      return { running, turnsCount: turns.length, txtLen: txt.length };`;
  return `(() => {
      const running = [...document.querySelectorAll("button")].some(b => (/stop/i.test(b.textContent || "") || /stop/i.test(b.getAttribute("aria-label") || "")) && b.getBoundingClientRect().width > 0);
      const turns = [...document.querySelectorAll("ms-chat-turn")];
      const modelTurns = turns.filter(t => t.querySelector("[data-turn-role='Model']") || /model/i.test(t.getAttribute("data-turn-role") || "") || /^more_vert\\s*Model/i.test((t.textContent || "").trim()));
      const last = modelTurns[modelTurns.length - 1] || turns[turns.length - 1];
      const txt = last ? (last.textContent || "") : "";${logFieldsCode}
    })()`;
}

export function buildFinalFetchExpression() {
  return `(() => {
      const running = [...document.querySelectorAll("button")].some(b => (/stop/i.test(b.innerText || "") || /stop/i.test(b.getAttribute("aria-label") || "")) && b.getBoundingClientRect().width > 0);
      const turns = [...document.querySelectorAll("ms-chat-turn")];
      const modelTurns = turns.filter(t => t.querySelector("[data-turn-role='Model']") || /model/i.test(t.getAttribute("data-turn-role") || "") || /^more_vert\\s*Model/i.test((t.innerText || "").trim()));
      const last = modelTurns[modelTurns.length - 1] || turns[turns.length - 1];
      const txt = last ? (last.innerText || "") : "";
      const agCount = ((document.body?.innerText || "").match(/\\bAgentic\\b/g) || []).length;
      return { running, url: location.href, agCount, turnsCount: turns.length, txtLen: txt.length, head: txt.slice(0, 120).replace(/\\n/g, " | "), txt };
    })()`;
}

export async function pollForCompletion({
  ev,
  sleepFn = sleep,
  log = console.log,
  maxIterations = 140,
  pollIntervalMs = 3000,
  settleDelayMs = 3500,
}) {
  let finalData = null;
  for (let i = 0; i < maxIterations; i++) {
    await sleepFn(pollIntervalMs);
    const isLogTick = i % 5 === 0;
    const st = await ev(buildPollExpression(isLogTick));
    if (isLogTick) {
      log(`[JUDGE] t=${(i + 1) * 3}s running=${st.running} turns=${st.turnsCount} ag=${st.agCount} len=${st.txtLen} head="${st.head}"`);
    }
    if (!st.running && st.turnsCount >= 2 && st.txtLen > 500) {
      await sleepFn(settleDelayMs);
      const finalCandidate = await ev(buildFinalFetchExpression());
      if (!finalCandidate.running && finalCandidate.turnsCount >= 2 && finalCandidate.txt.length > 500) {
        finalData = finalCandidate;
        break;
      }
    }
  }
  return finalData;
}

async function main() {
const [videoPathArg, promptFile, outJsonPath] = process.argv.slice(2);
const videoPath = videoPathArg ? path.resolve(videoPathArg) : "";
if (!videoPath || !promptFile || !outJsonPath) {
  console.error("Usage: node aistudio_judge.mjs <video_path> <prompt_file> <out_json_path>");
  process.exit(1);
}
const promptText = fs.readFileSync(promptFile, "utf8");

const ver = await (await fetch("http://127.0.0.1:9222/json/version")).json();
const bws = new WebSocket(ver.webSocketDebuggerUrl);
await new Promise((r, j) => { bws.onopen = r; bws.onerror = j; });
let bseq = 0;
const bsend = (method, params = {}) => new Promise((res, rej) => {
  const id = ++bseq;
  const onMsg = (e) => {
    const m = JSON.parse(e.data);
    if (m.id === id) {
      bws.removeEventListener("message", onMsg);
      m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
    }
  };
  bws.addEventListener("message", onMsg);
  bws.send(JSON.stringify({ id, method, params }));
});

const { targetId } = await bsend("Target.createTarget", {
  url: "https://aistudio.google.com/prompts/new_chat",
  background: true,
});
console.log("[JUDGE] Created background tab:", targetId);

let ws = null;
try {
  await sleep(5000);
  const list = await (await fetch("http://127.0.0.1:9222/json/list")).json();
  const tab = list.find((t) => t.id === targetId);
  if (!tab) throw new Error("Background tab not found");

  ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let seq = 0;
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq;
    const onMsg = (e) => {
      const m = JSON.parse(e.data);
      if (m.id === id) {
        ws.removeEventListener("message", onMsg);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      }
    };
    ws.addEventListener("message", onMsg);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const ev = async (expr) => {
    const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result?.value;
  };
  const cdpClick = async (x, y) => {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
    await sleep(45);
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await sleep(45);
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  };

  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 1600, deviceScaleFactor: 1, mobile: false });
  await sleep(1500);

  // 1. Check model & set Thinking Level -> Extra High
  const modelInfo = await ev(`(() => ({
    model: document.body.innerText.match(/gemini-4-neon|Gemini 4 Neon/i)?.[0] || "unknown",
    tl: document.querySelector("mat-select[aria-label='Thinking Level']")?.innerText?.trim() || "unknown"
  }))()`);
  console.log("[JUDGE] Model/Thinking:", JSON.stringify(modelInfo));
  if (modelInfo.tl !== "Extra High") {
    const tlRect = await ev(`document.querySelector("mat-select[aria-label='Thinking Level']")?.getBoundingClientRect()?.toJSON()`);
    if (tlRect) {
      await cdpClick(tlRect.left + tlRect.width / 2, tlRect.top + tlRect.height / 2);
      await sleep(700);
      const ehRect = await ev(`(() => {
        const opt = [...document.querySelectorAll("mat-option")].find(o => /extra high/i.test(o.innerText));
        return opt ? opt.getBoundingClientRect().toJSON() : null;
      })()`);
      if (ehRect) {
        await cdpClick(ehRect.left + ehRect.width / 2, ehRect.top + ehRect.height / 2);
        await sleep(600);
      }
    }
  }

  // 2. Upload video file via DOM.setFileInputFiles
  await send("DOM.enable");
  const doc = await send("DOM.getDocument", { depth: -1 });
  const inp = await send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "input[type='file']" });
  if (!inp.nodeId) throw new Error("File input not found");
  await send("DOM.setFileInputFiles", { nodeId: inp.nodeId, files: [videoPath] });
  console.log("[JUDGE] Uploaded file:", videoPath);

  // Wait for upload to complete AND Edit video options button to be visible + clickable
  let toggled = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    await sleep(2000);
    const editRect = await ev(`(() => {
      const b = document.querySelector("button[aria-label='Edit video options']");
      if (!b || b.disabled) return null;
      const r = b.getBoundingClientRect();
      return r.width > 0 ? r.toJSON() : null;
    })()`);
    if (attempt % 5 === 0) {
      const dbg = await ev(`(() => ({
        hasEditBtn: !!document.querySelector("button[aria-label='Edit video options']"),
        chips: [...document.querySelectorAll("ms-prompt-media, .file-chip, mat-chip, [class*='chunk']")].map(e => e.innerText.slice(0, 60)).slice(0, 5),
        hasAgenticChip: [...document.querySelectorAll("ms-prompt-input-wrapper, footer, ms-chunk-editor")].some(e => /\\bAgentic\\b/.test(e.innerText))
      }))()`);
      console.log("[JUDGE] Upload poll attempt=" + attempt, JSON.stringify(dbg));
    }
    if (!editRect) continue;
    await cdpClick(editRect.left + editRect.width / 2, editRect.top + editRect.height / 2);
    await sleep(1000);
    const items = await ev(`(() => {
      const ov = document.querySelector(".cdk-overlay-container");
      if (!ov) return [];
      return [...ov.querySelectorAll("button, mat-radio-button, [role=radio]")].map(el => ({
        txt: (el.innerText || "").replace(/\\s+/g, " ").trim(),
        rect: el.getBoundingClientRect().toJSON()
      })).filter(x => x.rect.width > 0 && x.txt.length > 0);
    })()`);
    const agBtn = items.find((x) => /^agentic$/i.test(x.txt) || /agentic/i.test(x.txt));
    const saveBtn = items.find((x) => /^save$/i.test(x.txt));
    if (agBtn && saveBtn) {
      await cdpClick(agBtn.rect.left + agBtn.rect.width / 2, agBtn.rect.top + agBtn.rect.height / 2);
      await sleep(500);
      await cdpClick(saveBtn.rect.left + saveBtn.rect.width / 2, saveBtn.rect.top + saveBtn.rect.height / 2);
      await sleep(1500);
      toggled = true;
      break;
    }
  }
  if (!toggled) throw new Error("Failed to toggle Agentic video options");

  // 3. Ensure Video settings modal is closed + PRE-SEND GATE
  for (let m = 0; m < 5; m++) {
    const hasSave = await ev(`(() => {
      const ov = document.querySelector(".cdk-overlay-container");
      if (!ov) return false;
      return [...ov.querySelectorAll("button")].some(b => /^save$/i.test((b.innerText || "").trim()) && b.getBoundingClientRect().width > 0);
    })()`);
    if (!hasSave) break;
    await ev(`(() => {
      const ov = document.querySelector(".cdk-overlay-container");
      const b = ov && [...ov.querySelectorAll("button")].find(x => /^save$/i.test((x.innerText || "").trim()));
      if (b) b.click();
    })()`);
    await sleep(1000);
  }
  // 3. PRE-SEND GATE
  const preGate = await ev(`(() => ({
    tl: document.querySelector("mat-select[aria-label='Thinking Level']")?.innerText?.trim(),
    agenticCount: (document.body.innerText.match(/\\bAgentic\\b/g) || []).length
  }))()`);
  console.log("[JUDGE] PRE-SEND GATE:", JSON.stringify(preGate));
  if (preGate.agenticCount < 1) throw new Error("PRE-SEND GATE FAILED: Agentic badge missing");

  // 4. Inject prompt & click Run via real CDP click
  await ev(`(() => {
    const ta = document.querySelector("textarea[aria-label='Enter a prompt'], ms-autosize-textarea textarea, textarea");
    ta.focus();
    ta.value = ${JSON.stringify(promptText)};
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    ta.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await sleep(600);
  const runRect = await ev(`(() => {
    const b = document.querySelector("button.ctrl-enter-submits, ms-run-button button") || [...document.querySelectorAll("button")].find(x => /^run(\s|$)/i.test((x.innerText || "").trim()));
    return b && !b.disabled ? b.getBoundingClientRect().toJSON() : null;
  })()`);
  if (!runRect) throw new Error("Run button not found or disabled");
  await cdpClick(runRect.left + runRect.width / 2, runRect.top + runRect.height / 2);
  await sleep(3000);
  if ((await ev(`document.querySelectorAll("ms-chat-turn").length`)) < 1) {
    console.log("[JUDGE] Retrying Run click...");
    await cdpClick(runRect.left + runRect.width / 2, runRect.top + runRect.height / 2);
  }
  console.log("[JUDGE] Prompt sent! Waiting for gemini-4-neon Extra High Agentic...");

  // 5. Wait for completion (up to 7 minutes, logging status every 15s)
  const finalData = await pollForCompletion({ ev, sleepFn: sleep, log: console.log });
  if (!finalData) throw new Error("Timed out waiting for Judge Pass");
  fs.writeFileSync(outJsonPath, JSON.stringify({ preGate, ...finalData }, null, 2));
  console.log("[JUDGE] DONE! URL:", finalData.url, "postAgenticCount:", finalData.agCount, "len:", finalData.txtLen);
} finally {
  if (ws) try { ws.close(); } catch {}
  try { await bsend("Target.closeTarget", { targetId }); } catch {}
  bws.close();
}
}

const isDirectRun = Boolean(
  process.argv[1] &&
  fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))
);
if (isDirectRun) {
  await main();
}
