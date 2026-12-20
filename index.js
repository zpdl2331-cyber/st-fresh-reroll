import { extension_settings } from "../../../extensions.js";
import {
  saveSettingsDebounced,
  getRequestHeaders,
  eventSource,
  event_types,
} from "../../../../script.js";

const MODULE_NAME = "fresh_reroll";

const DEFAULT_SETTINGS = {
  mode: "reroll", // reroll | always | off
  position: "front", // front | both
  boostTemp: false,
  showToast: true,
};

let pendingMainBreak = null; // { type, expiresAt }
let lastQuietAt = 0;
let forceNextOnce = false;
let appliedCount = 0;
let lastStatusText = "대기 중 — 리롤할 때 자동으로 서버 캐시를 우회합니다.";

function getSettings() {
  if (!extension_settings[MODULE_NAME]) {
    extension_settings[MODULE_NAME] = { ...DEFAULT_SETTINGS };
  }
  const s = extension_settings[MODULE_NAME];
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    if (s[k] === undefined) s[k] = v;
  }
  return s;
}

function makeNonce() {
  const rand = Math.random().toString(36).slice(2, 6);
  const ts = Date.now().toString(36).slice(-3);
  return `${ts}${rand}`;
}

function isRerollType(type) {
  return type === "swipe" || type === "regenerate";
}

function shouldBreakCache(chatLen = 0) {
  const s = getSettings();
  if (forceNextOnce) return true;
  if (s.mode === "off") return false;
  // 직전 0.5초 이내에 quiet 백그라운드 호출이 시작됐고 메시지가 2개 이하인 확장 요청이면 스킵
  if (Date.now() - lastQuietAt < 600 && chatLen > 0 && chatLen <= 2) return false;
  if (pendingMainBreak && Date.now() <= pendingMainBreak.expiresAt) {
    if (s.mode === "always") return true;
    return isRerollType(pendingMainBreak.type);
  }
  return false;
}

function appendTagToMessage(msg, tag) {
  if (!msg) return false;
  if (typeof msg.content === "string") {
    msg.content = msg.content ? `${msg.content}\n${tag}` : tag;
    return true;
  }
  if (Array.isArray(msg.content)) {
    const textPart = msg.content.find((p) => p && p.type === "text" && typeof p.text === "string");
    if (textPart) {
      textPart.text = textPart.text ? `${textPart.text}\n${tag}` : tag;
      return true;
    }
    msg.content.push({ type: "text", text: tag });
    return true;
  }
  return false;
}

function updateStatusUI() {
  const pill = document.getElementById("fr_status_pill");
  if (pill) {
    pill.textContent = lastStatusText;
  }
  const forceBtn = document.getElementById("fr_force_next_btn");
  if (forceBtn) {
    forceBtn.textContent = forceNextOnce
      ? "✅ 다음 1턴 새 시드 예약됨 (누르면 취소)"
      : "⚡ 다음 1턴 무조건 새 시드로 보내기";
  }
}

function recordApplied(nonce, boosted) {
  pendingMainBreak = null;
  forceNextOnce = false;
  appliedCount += 1;
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  const tempMsg = boosted ? " · 다양성+" : "";
  lastStatusText = `✨ 적용 완료 (${hh}:${mm}:${ss}) · 시드 #${nonce}${tempMsg} · 누적 ${appliedCount}회`;
  updateStatusUI();
  if (getSettings().showToast) {
    toastr?.info?.(`✨ 서버 캐시 우회 리롤 (#${nonce}${tempMsg})`, "", { timeOut: 1800 });
  }
}

function onGenerationStarted(type, _options, dryRun) {
  console.log("[fresh-reroll] GENERATION_STARTED", { type, dryRun });
  if (dryRun) return;
  const t = String(type || "normal");
  if (t === "quiet") {
    lastQuietAt = Date.now();
    return;
  }
  pendingMainBreak = { type: t, expiresAt: Date.now() + 20000 };
}

function onChatCompletionPromptReady(data) {
  try {
    console.log("[fresh-reroll] PROMPT_READY", {
      dryRun: data?.dryRun,
      chatLen: data?.chat?.length,
      msgLen: data?.messages?.length,
      pendingMainBreak,
      forceNextOnce,
    });
    if (!data || data.dryRun === true) return;
    const chatArr = Array.isArray(data.chat)
      ? data.chat
      : Array.isArray(data.messages)
        ? data.messages
        : null;
    if (!chatArr || chatArr.length === 0) return;
    if (!shouldBreakCache(chatArr.length)) return;

    const s = getSettings();
    const nonce = makeNonce();
    let targetIdx = chatArr.findIndex((m) => m && typeof m.content === "string" && m.content.trim().length > 0);
    if (targetIdx < 0) targetIdx = 0;
    const okFront = appendTagToMessage(chatArr[targetIdx], `<!-- fr:${nonce} -->`);
    console.log("[fresh-reroll] APPLIED", {
      targetIdx,
      nonce,
      tail: String(chatArr[targetIdx]?.content || "").slice(-45),
    });

    if (s.position === "both" && chatArr.length > 1) {
      appendTagToMessage(chatArr[chatArr.length - 1], `<!-- fr:${makeNonce()} -->`);
    }

    let boosted = false;
    if (s.boostTemp && typeof data.temperature === "number" && Number.isFinite(data.temperature)) {
      data.temperature = Math.min(2.0, Number((data.temperature + 0.08).toFixed(2)));
      boosted = true;
    }

    if (okFront) {
      recordApplied(nonce, boosted);
    }
  } catch (err) {
    console.warn("[fresh-reroll] CHAT_COMPLETION_PROMPT_READY error:", err);
  }
}

function onAfterCombinePrompts(data) {
  try {
    if (!shouldBreakCache(10)) return;
    const nonce = makeNonce();
    const tag = `<!-- fr:${nonce} -->`;
    if (typeof data === "string") {
      return;
    }
    if (data && typeof data.prompt === "string") {
      data.prompt = `${tag}\n${data.prompt}`;
      recordApplied(nonce, false);
    }
  } catch (err) {
    console.warn("[fresh-reroll] GENERATE_AFTER_COMBINE_PROMPTS error:", err);
  }
}

async function initSettingsUI() {
  const container = document.getElementById("extensions_settings2") || document.getElementById("extensions_settings");
  if (!container || document.getElementById("fresh_reroll_settings")) return;

  const html = await fetch(new URL("./settings.html", import.meta.url)).then((r) => r.text());
  container.insertAdjacentHTML("beforeend", html);

  const s = getSettings();
  const modeEl = document.getElementById("fr_mode_select");
  const posEl = document.getElementById("fr_position_select");
  const tempEl = document.getElementById("fr_boost_temp");
  const toastEl = document.getElementById("fr_show_toast");
  const forceBtn = document.getElementById("fr_force_next_btn");

  if (modeEl) {
    modeEl.value = s.mode;
    modeEl.onchange = () => {
      s.mode = modeEl.value;
      saveSettingsDebounced();
    };
  }
  if (posEl) {
    posEl.value = s.position;
    posEl.onchange = () => {
      s.position = posEl.value;
      saveSettingsDebounced();
    };
  }
  if (tempEl) {
    tempEl.checked = Boolean(s.boostTemp);
    tempEl.onchange = () => {
      s.boostTemp = tempEl.checked;
      saveSettingsDebounced();
    };
  }
  if (toastEl) {
    toastEl.checked = Boolean(s.showToast);
    toastEl.onchange = () => {
      s.showToast = toastEl.checked;
      saveSettingsDebounced();
    };
  }
  if (forceBtn) {
    forceBtn.onclick = () => {
      forceNextOnce = !forceNextOnce;
      updateStatusUI();
      if (forceNextOnce) {
        toastr?.info?.("다음 1회 전송은 무조건 새 시드로 보냅니다.", "", { timeOut: 1600 });
      }
    };
  }

  const updBtn = document.getElementById("fr_update_btn");
  const updStatus = document.getElementById("fr_update_status");
  if (updBtn) {
    updBtn.onclick = async () => {
      if (updStatus) updStatus.textContent = "⏳ 업데이트 확인 중...";
      const headers = getRequestHeaders();
      const tryReq = async (global) => {
        const res = await fetch("/api/extensions/update", {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ extensionName: "st-fresh-reroll", global }),
        });
        if (!res.ok) throw new Error(await res.text());
        return res.json();
      };
      try {
        let data;
        try { data = await tryReq(false); } catch { data = await tryReq(true); }
        const msg = data?.isUpToDate
          ? "✅ 이미 최신 버전입니다!"
          : "✅ 업데이트 완료! Ctrl+F5(강력 새로고침)를 눌러주세요.";
        if (updStatus) updStatus.textContent = msg;
        toastr?.success?.(msg);
      } catch (err) {
        const msg = `업데이트 실패: ${err?.message || "오류"}`;
        if (updStatus) updStatus.textContent = msg;
        toastr?.error?.(msg);
      }
    };
  }
  updateStatusUI();
}

jQuery(async () => {
  console.log("[fresh-reroll] loaded v1.0.2");
  getSettings();
  await initSettingsUI();

  if (event_types.MESSAGE_SWIPED) {
    eventSource.on(event_types.MESSAGE_SWIPED, () => {
      pendingMainBreak = { type: "swipe", expiresAt: Date.now() + 20000 };
    });
  }
  if (event_types.GENERATION_STARTED) {
    eventSource.on(event_types.GENERATION_STARTED, onGenerationStarted);
  }
  if (event_types.CHAT_COMPLETION_PROMPT_READY) {
    eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, onChatCompletionPromptReady);
  }
  if (event_types.GENERATE_AFTER_COMBINE_PROMPTS) {
    eventSource.on(event_types.GENERATE_AFTER_COMBINE_PROMPTS, onAfterCombinePrompts);
  }
});
