#!/usr/bin/env node
/**
 * Closed-Loop Google AI Studio Agentic Video Judge v3 (gemini-4-neon + Extra High + Agentic)
 * Zero focus stealing on Chrome Canary CDP 127.0.0.1:9222.
 * Usage: node aistudio_judge.mjs <video_path> <prompt_file> <out_json_path>
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const NEW_CHAT_URL = "https://aistudio.google.com/prompts/new_chat";
const NEW_CHAT_RE = /\/prompts\/new_chat(?:[?#]|$)/;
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

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error("Aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function waitForCondition(
  fn,
  {
    timeoutMs = 10_000,
    initialDelayMs = 50,
    maxDelayMs = 500,
    backoffFactor = 1.5,
    signal,
    label = "condition",
  } = {}
) {
  const deadline = Date.now() + timeoutMs;
  let currentDelay = initialDelayMs;

  while (true) {
    if (signal?.aborted) {
      throw signal.reason || new Error(`Aborted waiting for ${label}`);
    }
    const result = await fn();
    if (result) return result;

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
    }
    await delay(Math.min(currentDelay, remaining), signal);
    currentDelay = Math.min(Math.ceil(currentDelay * backoffFactor), maxDelayMs);
  }
}

export function waitForEvent(ws, method, timeoutMs = 10_000, { predicate, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error(`Aborted waiting for CDP event ${method}`));
      return;
    }

    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("close", onClose);
      ws.removeEventListener("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };

    const onMessage = (e) => {
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (msg.method !== method) return;
      if (predicate) {
        try {
          if (!predicate(msg.params)) return;
        } catch (err) {
          if (!settled) {
            settled = true;
            cleanup();
            reject(err);
          }
          return;
        }
      }
      if (!settled) {
        settled = true;
        cleanup();
        resolve(msg.params ?? {});
      }
    };

    const onClose = () => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error(`WebSocket closed while waiting for CDP event ${method}`));
      }
    };

    const onError = (err) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(`WebSocket error while waiting for CDP event ${method}`));
      }
    };

    const onAbort = () => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(signal.reason || new Error(`Aborted waiting for CDP event ${method}`));
      }
    };

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error(`Timed out waiting for CDP event ${method} after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onClose);
    ws.addEventListener("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function buildWaitForDomExpression(predicateExpr, timeoutMs, { rootSelector } = {}) {
  return `(() => new Promise((resolve, reject) => {
    const check = () => (${predicateExpr});
    let initial;
    try {
      initial = check();
    } catch (err) {
      reject(err);
      return;
    }
    if (initial) {
      resolve(initial);
      return;
    }
    const rootSelector = ${JSON.stringify(rootSelector || null)};
    const target = (rootSelector && document.querySelector(rootSelector)) || document.documentElement || document;
    let settled = false;
    let observer = null;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (observer) observer.disconnect();
      fn(val);
    };
    const timer = setTimeout(() => {
      finish(reject, new Error("waitForDom timed out after ${Math.max(0, Math.floor(timeoutMs))}ms"));
    }, ${Math.max(0, Math.floor(timeoutMs))});
    observer = new MutationObserver(() => {
      try {
        const res = check();
        if (res) finish(resolve, res);
      } catch (err) {
        finish(reject, err);
      }
    });
    observer.observe(target, { childList: true, subtree: true, attributes: true, characterData: true });
  }))()`;
}

export async function waitForDom(ev, predicateExpr, timeoutMs = 10_000, options = {}) {
  return ev(buildWaitForDomExpression(predicateExpr, timeoutMs, options));
}

export function createCdpSender(ws) {
  let seq = 0;
  return (method, params = {}) =>
    new Promise((res, rej) => {
      const id = ++seq;
      const cleanup = () => {
        ws.removeEventListener("message", onMsg);
        ws.removeEventListener("close", onClose);
        ws.removeEventListener("error", onError);
      };
      const onMsg = (e) => {
        let m;
        try {
          m = JSON.parse(e.data);
        } catch {
          return;
        }
        if (m.id === id) {
          cleanup();
          m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
        }
      };
      const onClose = () => {
        cleanup();
        rej(new Error(`WebSocket closed during CDP call ${method}`));
      };
      const onError = (err) => {
        cleanup();
        rej(err instanceof Error ? err : new Error(`WebSocket error during CDP call ${method}`));
      };
      ws.addEventListener("message", onMsg);
      ws.addEventListener("close", onClose);
      ws.addEventListener("error", onError);
      ws.send(JSON.stringify({ id, method, params }));
    });
}

async function openWebSocket(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    const onOpen = () => {
      ws.removeEventListener("error", onError);
      resolve();
    };
    const onError = (err) => {
      ws.removeEventListener("open", onOpen);
      reject(err instanceof Error ? err : new Error(`Failed to open WebSocket ${url}`));
    };
    ws.addEventListener("open", onOpen, { once: true });
    ws.addEventListener("error", onError, { once: true });
  });
  return ws;
}

export async function runJudge({
  videoPath,
  promptText,
  outJsonPath,
  cdpBaseUrl = "http://127.0.0.1:9222",
  timeouts = {},
  logger = console,
}) {
  const cfg = {
    tabDiscoveryMs: timeouts.tabDiscoveryMs ?? 5_000,
    pageLoadMs: timeouts.pageLoadMs ?? 30_000,
    shellReadyMs: timeouts.shellReadyMs ?? 30_000,
    thinkingMenuMs: timeouts.thinkingMenuMs ?? 5_000,
    thinkingApplyMs: timeouts.thinkingApplyMs ?? 5_000,
    uploadTotalMs: timeouts.uploadTotalMs ?? 60_000,
    uploadSliceMs: timeouts.uploadSliceMs ?? 10_000,
    modalOpenMs: timeouts.modalOpenMs ?? 5_000,
    agenticSelectMs: timeouts.agenticSelectMs ?? 1_500,
    modalCloseMs: timeouts.modalCloseMs ?? 3_000,
    modalRetryCloseMs: timeouts.modalRetryCloseMs ?? 2_000,
    runButtonMs: timeouts.runButtonMs ?? 5_000,
    runTurnMs: timeouts.runTurnMs ?? 3_000,
    completionTimeoutMs: timeouts.completionTimeoutMs ?? 420_000,
    completionLogIntervalMs: timeouts.completionLogIntervalMs ?? 15_000,
    completionPollInitialMs: timeouts.completionPollInitialMs ?? 250,
    completionPollMaxMs: timeouts.completionPollMaxMs ?? 1_500,
    urlSettleMs: timeouts.urlSettleMs ?? 3_500,
  };

  const ver = await (await fetch(`${cdpBaseUrl}/json/version`)).json();
  const bws = await openWebSocket(ver.webSocketDebuggerUrl);
  const bsend = createCdpSender(bws);

  const { targetId } = await bsend("Target.createTarget", {
    url: "about:blank",
    background: true,
  });
  logger.log("[JUDGE] Created background tab:", targetId);

  let ws = null;
  let onWithinDocNav = null;
  try {
    let tab = null;
    try {
      tab = await waitForCondition(
        async () => {
          const list = await (await fetch(`${cdpBaseUrl}/json/list`)).json();
          return list.find((t) => t.id === targetId) || null;
        },
        {
          timeoutMs: cfg.tabDiscoveryMs,
          initialDelayMs: 25,
          maxDelayMs: 200,
          label: "background tab target",
        }
      );
    } catch {
      throw new Error("Background tab not found");
    }

    ws = await openWebSocket(tab.webSocketDebuggerUrl);
    const send = createCdpSender(ws);
    const ev = async (expr) => {
      const r = await send("Runtime.evaluate", {
        expression: expr,
        returnByValue: true,
        awaitPromise: true,
      });
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
      return r.result?.value;
    };
    const cdpClick = async (x, y) => {
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    };

    await send("Page.enable");

    let latestNavigatedUrl = null;
    onWithinDocNav = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.method === "Page.navigatedWithinDocument" && msg.params?.url) {
          latestNavigatedUrl = msg.params.url;
        }
      } catch {
        // Ignore non-JSON frames
      }
    };
    ws.addEventListener("message", onWithinDocNav);

    const loadAbort = new AbortController();
    const loadFired = waitForEvent(ws, "Page.loadEventFired", cfg.pageLoadMs, {
      signal: loadAbort.signal,
    });
    loadFired.catch(() => {});
    try {
      await send("Page.navigate", { url: NEW_CHAT_URL });
      await loadFired;
    } finally {
      loadAbort.abort();
    }

    await waitForDom(
      ev,
      `Boolean(document.querySelector("input[type='file']") && (document.querySelector("mat-select[aria-label='Thinking Level']") || document.querySelector("textarea[aria-label='Enter a prompt'], ms-autosize-textarea textarea, textarea")))`,
      cfg.shellReadyMs
    );

    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await send("Emulation.setDeviceMetricsOverride", {
      width: 1600,
      height: 1600,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await ev(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);

    // 1. Check model & set Thinking Level -> Extra High
    const modelInfo = await ev(`(() => ({
      model: document.body.innerText.match(/gemini-4-neon|Gemini 4 Neon/i)?.[0] || "unknown",
      tl: document.querySelector("mat-select[aria-label='Thinking Level']")?.innerText?.trim() || "unknown"
    }))()`);
    logger.log("[JUDGE] Model/Thinking:", JSON.stringify(modelInfo));
    if (modelInfo.tl !== "Extra High") {
      const tlRect = await ev(
        `document.querySelector("mat-select[aria-label='Thinking Level']")?.getBoundingClientRect()?.toJSON()`
      );
      if (tlRect) {
        await cdpClick(tlRect.left + tlRect.width / 2, tlRect.top + tlRect.height / 2);
        const ehRect = await waitForDom(
          ev,
          `(() => {
            const opt = [...document.querySelectorAll("mat-option")].find(o => /extra high/i.test(o.innerText));
            if (!opt) return null;
            const r = opt.getBoundingClientRect();
            return r.width > 0 ? r.toJSON() : null;
          })()`,
          cfg.thinkingMenuMs,
          { rootSelector: ".cdk-overlay-container" }
        ).catch(() => null);
        if (ehRect) {
          await cdpClick(ehRect.left + ehRect.width / 2, ehRect.top + ehRect.height / 2);
          await waitForDom(
            ev,
            `/extra high/i.test(document.querySelector("mat-select[aria-label='Thinking Level']")?.innerText?.trim() || "")`,
            cfg.thinkingApplyMs
          );
        }
      }
    }

    // 2. Upload video file via DOM.setFileInputFiles
    await send("DOM.enable");
    const doc = await send("DOM.getDocument", { depth: -1 });
    const inp = await send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "input[type='file']" });
    if (!inp.nodeId) throw new Error("File input not found");
    await send("DOM.setFileInputFiles", { nodeId: inp.nodeId, files: [videoPath] });
    logger.log("[JUDGE] Uploaded file:", videoPath);

    // Wait for upload to complete AND Edit video options button to be visible + clickable
    let toggled = false;
    const uploadDeadline = Date.now() + cfg.uploadTotalMs;
    for (let attempt = 0; Date.now() < uploadDeadline; attempt++) {
      const remainingMs = uploadDeadline - Date.now();
      if (remainingMs <= 0) break;

      const editRect = await waitForDom(
        ev,
        `(() => {
          const b = document.querySelector("button[aria-label='Edit video options']");
          if (!b || b.disabled) return null;
          const r = b.getBoundingClientRect();
          return r.width > 0 ? r.toJSON() : null;
        })()`,
        Math.min(cfg.uploadSliceMs, remainingMs)
      ).catch(() => null);

      if (!editRect) {
        const dbg = await ev(`(() => ({
          hasEditBtn: !!document.querySelector("button[aria-label='Edit video options']"),
          chips: [...document.querySelectorAll("ms-prompt-media, .file-chip, mat-chip, [class*='chunk']")].map(e => e.innerText.slice(0, 60)).slice(0, 5),
          hasAgenticChip: [...document.querySelectorAll("ms-prompt-input-wrapper, footer, ms-chunk-editor")].some(e => /\\bAgentic\\b/.test(e.innerText))
        }))()`);
        logger.log("[JUDGE] Upload poll attempt=" + attempt, JSON.stringify(dbg));
        continue;
      }

      await cdpClick(editRect.left + editRect.width / 2, editRect.top + editRect.height / 2);

      const modalControls = await waitForDom(
        ev,
        `(() => {
          const ov = document.querySelector(".cdk-overlay-container");
          if (!ov) return null;
          const items = [...ov.querySelectorAll("button, mat-radio-button, [role=radio]")].map(el => ({
            txt: (el.innerText || "").replace(/\\s+/g, " ").trim(),
            rect: el.getBoundingClientRect().toJSON()
          })).filter(x => x.rect.width > 0 && x.txt.length > 0);
          const agBtn = items.find(x => /^agentic$/i.test(x.txt) || /agentic/i.test(x.txt));
          const saveBtn = items.find(x => /^save$/i.test(x.txt));
          return agBtn && saveBtn ? { agBtn, saveBtn } : null;
        })()`,
        Math.min(cfg.modalOpenMs, Math.max(1, uploadDeadline - Date.now())),
        { rootSelector: ".cdk-overlay-container" }
      ).catch(() => null);

      if (modalControls) {
        const { agBtn, saveBtn } = modalControls;
        await cdpClick(agBtn.rect.left + agBtn.rect.width / 2, agBtn.rect.top + agBtn.rect.height / 2);
        await waitForDom(
          ev,
          `(() => {
            const ov = document.querySelector(".cdk-overlay-container");
            if (!ov) return false;
            const els = [...ov.querySelectorAll("button, mat-radio-button, [role=radio]")];
            return els.some(el => {
              const txt = (el.innerText || "").replace(/\\s+/g, " ").trim();
              if (!/agentic/i.test(txt)) return false;
              return (
                el.getAttribute("aria-checked") === "true" ||
                el.getAttribute("aria-pressed") === "true" ||
                el.getAttribute("aria-selected") === "true" ||
                el.classList.contains("mat-mdc-radio-checked") ||
                el.classList.contains("mdc-radio--selected") ||
                el.classList.contains("selected") ||
                el.classList.contains("active") ||
                Boolean(el.querySelector("input:checked"))
              );
            });
          })()`,
          cfg.agenticSelectMs,
          { rootSelector: ".cdk-overlay-container" }
        ).catch(() => null);

        await cdpClick(saveBtn.rect.left + saveBtn.rect.width / 2, saveBtn.rect.top + saveBtn.rect.height / 2);
        await waitForDom(
          ev,
          `(() => {
            const ov = document.querySelector(".cdk-overlay-container");
            if (!ov) return true;
            return ![...ov.querySelectorAll("button")].some(b => /^save$/i.test((b.innerText || "").trim()) && b.getBoundingClientRect().width > 0);
          })()`,
          cfg.modalCloseMs,
          { rootSelector: ".cdk-overlay-container" }
        ).catch(() => null);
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
      await waitForDom(
        ev,
        `(() => {
          const ov = document.querySelector(".cdk-overlay-container");
          if (!ov) return true;
          return ![...ov.querySelectorAll("button")].some(b => /^save$/i.test((b.innerText || "").trim()) && b.getBoundingClientRect().width > 0);
        })()`,
        cfg.modalRetryCloseMs,
        { rootSelector: ".cdk-overlay-container" }
      ).catch(() => null);
    }

    // 3. PRE-SEND GATE
    const preGate = await ev(`(() => ({
      tl: document.querySelector("mat-select[aria-label='Thinking Level']")?.innerText?.trim(),
      agenticCount: (document.body.innerText.match(/\\bAgentic\\b/g) || []).length
    }))()`);
    logger.log("[JUDGE] PRE-SEND GATE:", JSON.stringify(preGate));
    if (preGate.agenticCount < 1) throw new Error("PRE-SEND GATE FAILED: Agentic badge missing");

    // 4. Inject prompt & click Run via real CDP click
    await ev(`(() => {
      const ta = document.querySelector("textarea[aria-label='Enter a prompt'], ms-autosize-textarea textarea, textarea");
      ta.focus();
      ta.value = ${JSON.stringify(promptText)};
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      ta.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);

    const runRect = await waitForDom(
      ev,
      `(() => {
        const b = document.querySelector("button.ctrl-enter-submits, ms-run-button button") || [...document.querySelectorAll("button")].find(x => /^run(\\s|$)/i.test((x.innerText || "").trim()));
        if (!b || b.disabled) return null;
        const r = b.getBoundingClientRect();
        return r.width > 0 ? r.toJSON() : null;
      })()`,
      cfg.runButtonMs
    ).catch(() => null);
    if (!runRect) throw new Error("Run button not found or disabled");

    await cdpClick(runRect.left + runRect.width / 2, runRect.top + runRect.height / 2);
    const turnCreated = await waitForDom(
      ev,
      `document.querySelectorAll("ms-chat-turn").length >= 1`,
      cfg.runTurnMs
    ).catch(() => false);
    if (!turnCreated) {
      logger.log("[JUDGE] Retrying Run click...");
      await cdpClick(runRect.left + runRect.width / 2, runRect.top + runRect.height / 2);
    }
    logger.log("[JUDGE] Prompt sent! Waiting for gemini-4-neon Extra High Agentic...");

    // 5. Wait for completion (up to 7 minutes, logging status every 15s)
    const pollStart = Date.now();
    const pollDeadline = pollStart + cfg.completionTimeoutMs;
    let nextLogAt = pollStart;
    let pollDelay = cfg.completionPollInitialMs;
    let finalData = null;

    while (Date.now() <= pollDeadline) {
      const now = Date.now();
      const shouldLog = now >= nextLogAt;
      const st = await ev(buildPollExpression(shouldLog));

      if (shouldLog) {
        const elapsedSec = Math.max(0, Math.round((now - pollStart) / 1000));
        logger.log(
          `[JUDGE] t=${elapsedSec}s running=${st.running} turns=${st.turnsCount} ag=${st.agCount} len=${st.txtLen} head="${st.head}"`
        );
        while (nextLogAt <= now) {
          nextLogAt += cfg.completionLogIntervalMs;
        }
      }

      if (!st.running && st.turnsCount >= 2 && st.txtLen > 500) {
        const finalCandidate = await ev(buildFinalFetchExpression());
        if (!finalCandidate.running && finalCandidate.turnsCount >= 2 && finalCandidate.txt.length > 500) {
          if (NEW_CHAT_RE.test(finalCandidate.url)) {
            if (latestNavigatedUrl && !NEW_CHAT_RE.test(latestNavigatedUrl)) {
              finalCandidate.url = await ev(`location.href`);
            } else {
              const navAbort = new AbortController();
              const navEventPromise = waitForEvent(ws, "Page.navigatedWithinDocument", cfg.urlSettleMs, {
                predicate: (params) => Boolean(params?.url) && !NEW_CHAT_RE.test(params.url),
                signal: navAbort.signal,
              }).then((params) => params.url);
              const urlPollPromise = waitForCondition(
                async () => {
                  const href = await ev(`location.href`);
                  return href && !NEW_CHAT_RE.test(href) ? href : null;
                },
                {
                  timeoutMs: cfg.urlSettleMs,
                  initialDelayMs: 50,
                  maxDelayMs: 250,
                  signal: navAbort.signal,
                  label: "prompt URL navigation",
                }
              );
              navEventPromise.catch(() => {});
              urlPollPromise.catch(() => {});
              try {
                const settledUrl = await Promise.race([navEventPromise, urlPollPromise]);
                finalCandidate.url = settledUrl || (await ev(`location.href`));
              } catch {
                finalCandidate.url = await ev(`location.href`);
              } finally {
                navAbort.abort();
              }
            }
          }
          finalData = finalCandidate;
          break;
        }
      }

      const remainingMs = pollDeadline - Date.now();
      if (remainingMs <= 0) break;
      const untilNextLogMs = Math.max(1, nextLogAt - Date.now());
      await delay(Math.min(pollDelay, remainingMs, untilNextLogMs));
      pollDelay = Math.min(Math.ceil(pollDelay * 1.5), cfg.completionPollMaxMs);
    }

    if (!finalData) throw new Error("Timed out waiting for Judge Pass");
    const output = { preGate, ...finalData };
    fs.writeFileSync(outJsonPath, JSON.stringify(output, null, 2));
    logger.log("[JUDGE] DONE! URL:", finalData.url, "postAgenticCount:", finalData.agCount, "len:", finalData.txtLen);
    return output;
  } finally {
    if (ws) {
      if (onWithinDocNav) {
        try {
          ws.removeEventListener("message", onWithinDocNav);
        } catch {}
      }
      try {
        ws.close();
      } catch {}
    }
    try {
      await bsend("Target.closeTarget", { targetId });
    } catch {}
    bws.close();
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const [videoPathArg, promptFile, outJsonPath] = process.argv.slice(2);
  const videoPath = videoPathArg ? path.resolve(videoPathArg) : "";
  if (!videoPath || !promptFile || !outJsonPath) {
    console.error("Usage: node aistudio_judge.mjs <video_path> <prompt_file> <out_json_path>");
    process.exit(1);
  }
  const promptText = fs.readFileSync(promptFile, "utf8");
  await runJudge({ videoPath, promptText, outJsonPath });
}
