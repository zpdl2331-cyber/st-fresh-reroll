import { extension_settings } from "../../../extensions.js";
import {
  saveSettingsDebounced,
  getRequestHeaders,
} from "../../../../script.js";

const MODULE_NAME = "fresh_reroll";

const DEFAULT_SETTINGS = {
  mode: "reroll", // reroll | always | off
  position: "front", // front | both
  boostTemp: false,
  showToast: true,
};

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
  if (pill) pill.textContent = lastStatusText;
  const forceBtn = document.getElementById("fr_force_next_btn");
  if (forceBtn) {
    forceBtn.textContent = forceNextOnce
      ? "✅ 다음 1턴 새 시드 예약됨 (누르면 취소)"
      : "⚡ 다음 1턴 무조건 새 시드로 보내기";
  }
}

function recordApplied(nonce, boosted) {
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

function installFetchInterceptor() {
  if (window.__frFetchPatched) return;
  window.__frFetchPatched = true;
  const origFetch = window.fetch.bind(window);

  window.fetch = async function (input, init) {
    try {
      const url = typeof input === "string" ? input : input?.url || "";
      const method = String(init?.method || input?.method || "GET").toUpperCase();
      if (
        method === "POST" &&
        typeof init?.body === "string" &&
        (url.includes("/api/backends/chat-completions/generate") || url.includes("/api/backends/text-completions/generate"))
      ) {
        const s = getSettings();
        if (s.mode !== "off" || forceNextOnce) {
          const body = JSON.parse(init.body);
          const reqType = String(body?.type || "");
          const isQuiet = reqType === "quiet";
          const isMainPrompt = Array.isArray(body?.messages) ? body.messages.length >= 3 : typeof body?.prompt === "string";
          const shouldApply =
            !isQuiet &&
            (forceNextOnce ||
              (s.mode === "always" && isMainPrompt) ||
              (s.mode === "reroll" && isRerollType(reqType)));

          if (shouldApply) {
            const nonce = makeNonce();
            let applied = false;
            let boosted = false;

            if (Array.isArray(body.messages) && body.messages.length > 0) {
              let idx = body.messages.findIndex((m) => m && typeof m.content === "string" && m.content.trim().length > 0);
              if (idx < 0) idx = 0;
              applied = appendTagToMessage(body.messages[idx], `<!-- fr:${nonce} -->`);
              if (s.position === "both" && body.messages.length > 1) {
                appendTagToMessage(body.messages[body.messages.length - 1], `<!-- fr:${makeNonce()} -->`);
              }
            } else if (typeof body.prompt === "string") {
              body.prompt = `<!-- fr:${nonce} -->\n${body.prompt}`;
              applied = true;
            }

            if (applied && s.boostTemp && typeof body.temperature === "number" && Number.isFinite(body.temperature)) {
              body.temperature = Math.min(2.0, Number((body.temperature + 0.08).toFixed(2)));
              boosted = true;
            }

            if (applied) {
              init = { ...init, body: JSON.stringify(body) };
              recordApplied(nonce, boosted);
            }
          }
        }
      }
    } catch (err) {
      console.warn("[fresh-reroll] fetch hook error:", err);
    }
    return origFetch(input, init);
  };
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
  const updBtn = document.getElementById("fr_update_btn");
  const updStatus = document.getElementById("fr_update_status");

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
  console.log("[fresh-reroll] loaded v1.1.0 (fetch hook)");
  getSettings();
  installFetchInterceptor();
  await initSettingsUI();
});
