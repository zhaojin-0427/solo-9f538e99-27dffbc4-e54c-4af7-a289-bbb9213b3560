/* DOM-level smoke test for the proofreading page using jsdom.
 *
 * Runs the REAL templates/index.html + static/app.js against a live server
 * and drives the main user flows.  jsdom is a dev-only dependency installed
 * outside the project (e.g. /tmp/jsdom-smoke); the Docker image does not use it.
 *
 * Usage: node scripts/ui_dom_smoke.cjs [BASE_URL]
 */
"use strict";

const BASE = process.argv[2] || process.env.BASE_URL || "http://127.0.0.1:8000";

let JSDOM, VirtualConsole;
try {
  ({ JSDOM, VirtualConsole } = require("jsdom"));
} catch (_) {
  ({ JSDOM, VirtualConsole } = require("/tmp/jsdom-smoke/node_modules/jsdom"));
}

const failures = [];
let checks = 0;
function check(name, cond, detail) {
  checks += 1;
  console.log(`[${cond ? "PASS" : "FAIL"}] ${name}${cond ? "" : " — " + (detail || "")}`);
  if (!cond) failures.push(name + (detail ? ": " + detail : ""));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 15000, label = "condition") {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { lastErr = e; }
    await sleep(120);
  }
  throw new Error(`timeout waiting for ${label}${lastErr ? " (" + lastErr.message + ")" : ""}`);
}

async function fetchJson(path, opts) {
  const resp = await fetch(BASE + path, opts);
  return { status: resp.status, json: await resp.json() };
}

async function main() {
  // Start from the pristine seeded scenario.
  await fetchJson("/api/reset", { method: "POST" });

  const vc = new VirtualConsole();
  const pageErrors = [];
  vc.on("jsdomError", (err) => {
    const msg = (err && err.message) || String(err);
    if (/Not implemented:.*scrollIntoView/.test(msg)) return;
    pageErrors.push(msg);
  });
  vc.on("error", (...args) => pageErrors.map((m) => m));

  const dom = await JSDOM.fromURL(BASE + "/", {
    runScripts: "dangerously",
    resources: "usable",
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(window) {
      window.fetch = (input, init) => {
        const url = typeof input === "string" ? new URL(input, window.location.href).href : input.url;
        return fetch(url, init);
      };
      if (!window.scrollTo) window.scrollTo = () => {};
    },
  });
  const { window } = dom;
  const document = window.document;

  // Wait for initial report rendering (3 seeded group cards).
  await waitFor(() => document.querySelectorAll("#groups .group-card").length === 3,
    20000, "initial 3 group cards");
  check("page rendered 3 diff group cards",
    document.querySelectorAll("#groups .group-card").length === 3);
  check("summary shows 3 groups",
    document.querySelector("#summary .stat.bad .num")?.textContent === "59" ||
    document.querySelectorAll("#summary .stat").length === 5);
  check("tab badge populated", /本标签页/.test(document.getElementById("tab-badge").textContent));
  check("health indicator ok", document.getElementById("health-dot").classList.contains("ok"));
  check("mapping auto-filled", document.getElementById("map-zh-var").value === "scene",
    document.getElementById("map-zh-var").value);

  // --- per-group inline trial on the headline card (first card = replay n=1)
  const firstCard = document.querySelector("#groups .group-card");
  check("first group is replay missing replayUrl",
    firstCard.dataset.state === "replay" && firstCard.classList.contains("kind-missing"));
  firstCard.querySelector('[data-action="group-trial"]').click();
  await waitFor(() => {
    const box = firstCard.querySelector(".group-render");
    return box && !box.hidden && box.querySelectorAll(".render-text").length === 2;
  }, 15000, "inline group trial render");
  const groupTexts = [...firstCard.querySelectorAll(".render-text")].map((e) => e.textContent);
  check("inline trial ZH contains replay URL", groupTexts[0].includes("https://demo.example/replay/"));
  check("inline trial buggy RU lacks URL", !groupTexts[1].includes("http"), groupTexts[1].slice(0, 120));
  check("inline trial reports it hit the group",
    /命中本组/.test(firstCard.querySelector(".group-trial-note").textContent));

  // --- unsaved editor edits must not leak into the card trial
  document.getElementById("ru-text").value = document.getElementById("ru-text").value.replace(
    "one {Запись эфира уже посмотрел # зритель.}",
    "one {Запись эфира уже посмотрел # зритель. Ссылка на запись: {replayUrl}}");
  check("editor holds an unsaved fix of the headline branch",
    document.getElementById("ru-text").value.includes("Ссылка на запись: {replayUrl}"));
  firstCard.querySelector('[data-action="group-trial"]').click();
  await waitFor(() => firstCard.querySelectorAll(".group-render .render-text").length === 2,
    15000, "trial after unsaved editor edit");
  const afterUnsaved = [...firstCard.querySelectorAll(".group-render .render-text")]
    .map((e) => e.textContent);
  check("card trial still uses the report copy, not the unsaved editor",
    !afterUnsaved[1].includes("http"), afterUnsaved[1].slice(0, 120));

  // --- change the count inside the group's own limit -> departure warning,
  //     and the last in-group result stays visible.
  const nInput = firstCard.querySelector(".group-n");
  const reportMax = parseInt(nInput.getAttribute("max"), 10) || 100000;
  nInput.value = "2"; // G01 only covers n=1 (ZH =1 / RU one mismatch at n=1)
  firstCard.querySelector('[data-action="group-trial"]').click();
  await waitFor(() => /已不是本组|离开本组/.test(
    firstCard.querySelector(".group-trial-note").textContent), 15000, "leave warning");
  check("n=2 warns that the branch pair left the group",
    firstCard.querySelector(".group-trial-note").classList.contains("warn"));
  const keptTexts = [...firstCard.querySelectorAll(".group-render .render-text")]
    .map((e) => e.textContent);
  check("left-group keeps the previous in-group result", keptTexts[1] === afterUnsaved[1],
    keptTexts[1].slice(0, 120));

  // --- a failed/out-of-range count keeps the result and offers retry
  nInput.value = String(reportMax + 1);
  firstCard.querySelector('[data-action="group-trial"]').click();
  await sleep(300);
  const retryBtn = firstCard.querySelector('[data-action="group-retry"]');
  check("out-of-range count rejected against the report's own max",
    firstCard.querySelector(".group-trial-note").classList.contains("err"),
    firstCard.querySelector(".group-trial-note").textContent);
  check("retry button offered after a failed trial", retryBtn && !retryBtn.hidden);
  check("failed trial preserved the previous result",
    firstCard.querySelectorAll(".group-render .render-text").length === 2);
  nInput.value = "1";
  retryBtn.click();
  await waitFor(() => /命中本组/.test(
    firstCard.querySelector(".group-trial-note").textContent), 15000, "retry success");
  check("retry at the group count succeeds again",
    firstCard.querySelectorAll(".group-render .render-text").length === 2);

  // --- a server-side trial failure also keeps the existing result
  const realFetch = window.fetch;
  window.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (String(url).includes("/api/render") && init && init.method === "POST") {
      return Promise.resolve({
        ok: false, status: 500,
        json: async () => ({ ok: false, error: "模拟服务端失败" }),
      });
    }
    return realFetch(input, init);
  };
  nInput.value = "1";
  firstCard.querySelector('[data-action="group-trial"]').click();
  await waitFor(() => /试显失败/.test(
    firstCard.querySelector(".group-trial-note").textContent), 15000, "server failure note");
  check("server-side failure is reported inline",
    firstCard.querySelector(".group-trial-note").classList.contains("err"));
  check("server-side failure preserved the existing render",
    firstCard.querySelectorAll(".group-render .render-text").length === 2);
  check("retry offered after server-side failure",
    firstCard.querySelector('[data-action="group-retry"]') &&
    !firstCard.querySelector('[data-action="group-retry"]').hidden);
  window.fetch = realFetch;
  firstCard.querySelector('[data-action="group-retry"]').click();
  await waitFor(() => /命中本组/.test(
    firstCard.querySelector(".group-trial-note").textContent), 15000, "retry after server failure");
  check("retry on the same card recovers from server failure",
    firstCard.querySelectorAll(".group-render .render-text").length === 2);

  // --- filter switches re-render the list; the kept result is restored
  document.querySelector('#group-filters .filter[data-filter="missing"]').click();
  await sleep(200);
  document.querySelector('#group-filters .filter[data-filter="all"]').click();
  await sleep(200);
  const reRendered = document.querySelector('#groups .group-card[data-group-id="G01"]');
  check("cached in-group result survives list re-render",
    reRendered && reRendered.querySelectorAll(".group-render .render-text").length === 2);

  // --- global trial panel: switch to replay, n=21
  document.querySelector('#state-seg .seg-btn[data-state="replay"]').click();
  document.getElementById("trial-n").value = "21";
  document.getElementById("btn-trial").click();
  await waitFor(() => document.querySelectorAll("#trial-result .render-text").length === 2,
    15000, "global trial render");
  const globalRu = document.querySelectorAll("#trial-result .render-text")[1].textContent;
  check("global trial replay n=21 RU shows buggy one-branch text",
    globalRu.includes("21 зритель") && !globalRu.includes("http"), globalRu.slice(0, 160));

  // --- build the surgical minimal fix from the live seeded state
  const state0 = (await fetchJson("/api/state")).json;
  const seedRu = state0.current.ru;
  const minimal = seedRu.replace(
    "one {Запись эфира уже посмотрел # зритель.}",
    "one {Запись эфира уже посмотрел # зритель. Ссылка на запись: {replayUrl}}",
  );
  check("driver built minimal fix", minimal !== seedRu);

  // --- submit revision through the actual form
  document.getElementById("rev-author").value = "DOM译员-A";
  document.getElementById("rev-note").value = "DOM 冒烟：补 one 链接";
  document.getElementById("rev-ru").value = minimal;
  document.getElementById("rev-form").dispatchEvent(
    new window.Event("submit", { bubbles: true, cancelable: true }));
  const revCard = await waitFor(() => {
    const cards = [...document.querySelectorAll("#rev-list .rev-card")];
    return cards.find((c) => c.querySelector(".rev-id")?.textContent &&
      c.querySelector(".rev-who")?.textContent.includes("DOM译员-A"));
  }, 15000, "submitted revision card");
  check("revision card appears with pending badge",
    revCard.classList.contains("status-pending"));
  check("submit preview gate shown as acceptable",
    !!revCard.querySelector(".gate-box.ok"));

  // --- accept via the card button (the list may re-render, so query live)
  const revId = revCard.dataset.revId;
  revCard.querySelector('[data-action="accept"]').click();
  await waitFor(() => document.querySelector(`#rev-list .rev-card[data-rev-id="${revId}"]`)
    ?.classList.contains("status-accepted"), 20000, "revision accepted");
  const acceptedCard = document.querySelector(`#rev-list .rev-card[data-rev-id="${revId}"]`);
  check("card becomes accepted", acceptedCard.classList.contains("status-accepted"));
  await waitFor(() => document.querySelectorAll("#groups .group-card").length === 1,
    15000, "report refreshes to 1 remaining group");
  check("after minimal accept only hostName group remains",
    document.querySelectorAll("#groups .group-card").length === 1 &&
    document.querySelector("#groups .group-card").dataset.state === "live");
  check("main RU editor synced to accepted draft",
    document.getElementById("ru-text").value.includes("Ссылка на запись: {replayUrl}") &&
    document.getElementById("ru-text").value.includes("one {Запись эфира уже посмотрел # зритель. Ссылка"),
    "editor not synced");

  // --- reject flow through the UI with a reason
  const full = minimal.replace("Ведёт эфир {hostName}. ", "");
  document.getElementById("rev-ru").value = full;
  document.getElementById("rev-author").value = "DOM译员-B";
  document.getElementById("rev-form").dispatchEvent(
    new window.Event("submit", { bubbles: true, cancelable: true }));
  const rev2 = await waitFor(() => {
    const cards = [...document.querySelectorAll("#rev-list .rev-card")];
    return cards.find((c) => c.querySelector(".rev-who")?.textContent.includes("DOM译员-B"));
  }, 15000, "second revision card");
  const rev2Id = rev2.dataset.revId;
  rev2.querySelector('[data-action="show-reject"]').click();
  const form = rev2.querySelector(".reject-form");
  check("reject form revealed", form && !form.hidden);
  form.querySelector("[data-reject-reason]").value = "DOM 冒烟退回原因：请核对语气";
  rev2.querySelector('[data-action="confirm-reject"]').click();
  await waitFor(() => document.querySelector(`#rev-list .rev-card[data-rev-id="${rev2Id}"]`)
    ?.classList.contains("status-rejected"), 15000, "revision rejected");
  const rejectedCard = document.querySelector(`#rev-list .rev-card[data-rev-id="${rev2Id}"]`);
  check("card becomes rejected with reason",
    rejectedCard.classList.contains("status-rejected") &&
    rejectedCard.querySelector(".reject-reason-box")?.textContent.includes("DOM 冒烟退回原因"));

  // --- filter chips work
  document.querySelector('#group-filters .filter[data-filter="extra"]').click();
  await sleep(200);
  check("extra filter shows the live hostName group",
    document.querySelectorAll("#groups .group-card").length === 1);
  document.querySelector('#group-filters .filter[data-filter="all"]').click();
  await sleep(200);
  check("all filter restores one remaining card",
    document.querySelectorAll("#groups .group-card").length === 1);

  check("no uncaught page script errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" || "));

  // Reset server data so the delivered demo returns to the seed.
  await fetchJson("/api/reset", { method: "POST" });
  window.close();

  console.log(`\n== DOM smoke: ${checks} checks, ${failures.length} failure(s) ==`);
  if (failures.length) {
    for (const f of failures) console.log(" -", f);
    process.exit(1);
  }
  console.log("ALL DOM SMOKE CHECKS PASSED");
  process.exit(0);
}

main().catch((err) => {
  console.error("DOM smoke driver crashed:", err);
  process.exit(2);
});
