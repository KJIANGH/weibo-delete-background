// ==UserScript==
// @name         微博批量删除（接口版，切到后台也能跑）
// @namespace    local.weibo.delete.api
// @version      3.0.0
// @description  不再模拟点击，直接调用微博网页版自己的删除接口；切换窗口/标签页后仍继续删除
// @match        https://weibo.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  "use strict";

  if (window.top !== window.self) return;          // 不在 iframe 里运行
  if (window.__wbDelApiLoaded) return;
  window.__wbDelApiLoaded = true;

  // ===== 可调参数 =====
  const DELAY_MS = 2500;          // 每删一条之间的间隔（太快容易被风控）
  const RATE_LIMIT_WAIT_MS = 60000; // 疑似被限流时暂停多久
  const MAX_FAIL_IN_A_ROW = 5;    // 连续失败多少次就自动停止

  let running = false;
  let deleted = 0;
  let limit = Infinity;
  const skipped = new Set();      // 删不掉的（比如某些快转），跳过不再重试
  const originalTitle = document.title;

  // ---------- 后台不被节流的 sleep ----------
  // 普通 setTimeout 在后台标签页里超过 5 分钟后会被 Chrome 限制到约 1 分钟一次，
  // Web Worker 里的定时器不受这个限制。Worker 建不起来时退回普通 setTimeout。
  let worker = null;
  const pending = new Map();
  let seq = 0;
  try {
    const src = "onmessage=e=>setTimeout(()=>postMessage(e.data.id),e.data.ms)";
    worker = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
    worker.onmessage = e => { const r = pending.get(e.data); pending.delete(e.data); r && r(); };
  } catch (_) { worker = null; }

  const sleep = ms => new Promise(resolve => {
    if (worker) { const id = ++seq; pending.set(id, resolve); worker.postMessage({ id, ms }); }
    else setTimeout(resolve, ms);
  });

  // ---------- 工具 ----------
  function getCookie(name) {
    const m = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
    return m ? decodeURIComponent(m[1]) : "";
  }

  function getUidFromUrl() {
    const m = location.pathname.match(/^\/u\/(\d+)/) || location.pathname.match(/^\/(\d+)(?:\/|$)/);
    return m ? m[1] : null;
  }

  function log(...args) { console.log("[微博删除]", ...args); }

  // ---------- 微博接口 ----------
  async function fetchPage(uid, page) {
    const res = await fetch(`/ajax/statuses/mymblog?uid=${uid}&page=${page}&feature=0`, {
      credentials: "include",
      headers: { "x-requested-with": "XMLHttpRequest" }
    });
    if (!res.ok) throw new Error("获取列表失败 HTTP " + res.status);
    const j = await res.json();
    return (j && j.data && j.data.list) || [];
  }

  async function destroy(id) {
    const res = await fetch("/ajax/statuses/destroy", {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/json;charset=UTF-8",
        "x-requested-with": "XMLHttpRequest",
        "x-xsrf-token": getCookie("XSRF-TOKEN")
      },
      body: JSON.stringify({ id: String(id) })
    });
    let j = null;
    try { j = await res.json(); } catch (_) {}
    return { httpStatus: res.status, ok: !!(j && j.ok === 1), body: j };
  }

  // ---------- 主循环 ----------
  async function run(uid) {
    let page = 1;
    let failsInRow = 0;
    log("开始，uid =", uid);

    while (running && deleted < limit) {
      let list;
      try {
        list = await fetchPage(uid, page);
      } catch (e) {
        log(e.message, "—— 暂停后重试");
        await sleep(RATE_LIMIT_WAIT_MS);
        continue;
      }

      if (!list.length) { log("列表已空，全部处理完毕。"); break; }

      const todo = list.filter(p => !skipped.has(p.idstr || String(p.id)));
      if (!todo.length) { page++; continue; }   // 本页只剩删不掉的，翻到下一页

      for (const post of todo) {
        if (!running || deleted >= limit) break;
        const id = post.idstr || String(post.id);
        const preview = (post.text_raw || "").slice(0, 30).replace(/\s+/g, " ");

        const r = await destroy(id);
        if (r.ok) {
          deleted++;
          failsInRow = 0;
          log(`已删除 ${deleted} 条：`, id, preview);
        } else {
          failsInRow++;
          log("删除失败：", id, preview, "HTTP", r.httpStatus, r.body);
          if (r.httpStatus === 418 || r.httpStatus === 429 || r.httpStatus >= 500) {
            log("疑似被限流，暂停", RATE_LIMIT_WAIT_MS / 1000, "秒");
            await sleep(RATE_LIMIT_WAIT_MS);
          } else {
            skipped.add(id);        // 其他原因删不掉的，跳过
          }
          if (failsInRow >= MAX_FAIL_IN_A_ROW) {
            log(`连续失败 ${failsInRow} 次，自动停止。`);
            running = false;
            break;
          }
        }
        updateUI();
        await sleep(DELAY_MS);
      }
    }

    running = false;
    updateUI();
    document.title = `删除结束（${deleted}）- ` + originalTitle;
    log(`结束：成功删除 ${deleted} 条，跳过 ${skipped.size} 条。`);
    if (skipped.size) log("跳过的 id：", [...skipped]);
  }

  // ---------- 按钮 ----------
  const button = document.createElement("button");
  Object.assign(button.style, {
    position: "fixed", right: "0", top: "50%", transform: "translateY(-50%)",
    zIndex: "99999999", color: "#fff", padding: "10px 16px", border: "none",
    borderRadius: "20px 0 0 20px", cursor: "pointer", fontSize: "14px"
  });

  function updateUI() {
    button.textContent = running ? `停止删除（已删 ${deleted}）` : "开始删除";
    button.style.background = running ? "#888" : "#ff8200";
    if (running) document.title = `[删除中 ${deleted}] ` + originalTitle;
  }

  button.addEventListener("click", () => {
    if (running) {
      running = false;
      log("已请求停止（当前这条处理完就停）");
      updateUI();
      return;
    }

    const uid = getUidFromUrl();
    if (!uid) { alert("请先打开你自己的主页（网址形如 weibo.com/u/你的数字ID）再点开始。"); return; }

    const input = prompt(
      "删除是不可恢复的。\n\n要删除多少条？（直接回车 = 全部删除）\n建议第一次先填 3 试一下。",
      ""
    );
    if (input === null) return;               // 点了取消
    const n = parseInt(input, 10);
    limit = Number.isFinite(n) && n > 0 ? n : Infinity;

    deleted = 0;
    skipped.clear();
    running = true;
    updateUI();
    run(uid);
  });

  document.body.appendChild(button);
  updateUI();
})();
