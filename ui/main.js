// 串口调试工具前端逻辑
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

// 窗口尺寸自适应：若默认尺寸超过屏幕可用区域（高 DPI 缩放场景），自动缩小并居中
try {
  const availW = screen.availWidth;
  const availH = screen.availHeight;
  if (window.innerWidth > availW || window.innerHeight > availH) {
    const w = Math.max(760, Math.min(1000, Math.floor(availW * 0.92)));
    const h = Math.max(520, Math.min(680, Math.floor(availH * 0.9)));
    const win = window.__TAURI__.window.getCurrentWindow();
    win.setSize(new window.__TAURI__.dpi.LogicalSize(w, h));
    win.center();
  }
} catch (e) { console.error("窗口自适应失败", e); }

// ---------------------------------------------------------------- 元素引用
const $ = (id) => document.getElementById(id);
const sendInput = $("send-input");
const selKind = $("sel-kind");
const btnOpen = $("btn-open");
const connStatus = $("conn-status");
const udpPeer = $("udp-peer");
const recvPanes = $("recv-panes");

// ---------------------------------------------------------------- 多窗口状态
// 每个窗口拥有独立状态：连接、收发计数、接收数据、连接参数、发送选项、多条发送列表。
// 单份 DOM 控件（参数区/发送区/多条区）在切换窗口时保存当前状态并加载目标窗口状态。
const MAX_SLOTS = 4;
let viewCount = parseInt(localStorage.getItem("view_count") || "1", 10) || 1;
if (![1, 2, 4].includes(viewCount)) viewCount = 1;
let activeSlot = 0;
let mbWait = null; // Modbus「发送并等待响应」的等待状态（按窗口 slot 匹配接收数据）
// 多窗口分割比例（0.15~0.85）：col 控制左右列宽，row 控制上下行高
const splitRatio = { col: 0.5, row: 0.5 };
try {
  const savedRatio = JSON.parse(localStorage.getItem("pane_ratios") || "null");
  if (savedRatio) {
    if (typeof savedRatio.col === "number") splitRatio.col = Math.min(0.85, Math.max(0.15, savedRatio.col));
    if (typeof savedRatio.row === "number") splitRatio.row = Math.min(0.85, Math.max(0.15, savedRatio.row));
  }
} catch { /* 忽略损坏的持久化数据 */ }
function saveSplitRatio() { localStorage.setItem("pane_ratios", JSON.stringify(splitRatio)); }

function newSlotState() {
  return {
    opened: false,
    rxCount: 0,
    txCount: 0,
    recvLines: [],          // {tag, time, text}
    params: {},             // 连接参数（控件 id -> value）
    sendText: "",
    opts: {                 // 发送/接收选项
      hexSend: false, newline: false, newlineType: "lf", checksum: "none",
      periodic: false, periodicMs: "1000", stopDisplay: false, hexDisplay: false,
      showMeta: true, // 接收区显示时间戳与[标签]，默认开启
    },
    items: null,            // 多条发送列表（首次使用时从 localStorage 载入）
    selectedRow: -1,
    loopRunning: false,
    periodicTimer: null,
    desc: "",               // 已打开连接的描述
    udpPeer: "",
  };
}
const slots = Array.from({ length: MAX_SLOTS }, newSlotState);
// 恢复各窗口保存的发送/显示选项（按窗口独立；定时发送 periodic 不恢复，避免启动时自动发送）
try {
  const savedOpts = JSON.parse(localStorage.getItem("slot_opts") || "null");
  if (Array.isArray(savedOpts)) {
    savedOpts.slice(0, MAX_SLOTS).forEach((o, i) => {
      if (o && typeof o === "object") {
        Object.assign(slots[i].opts, o);
        slots[i].opts.periodic = false;
      }
    });
  }
} catch { /* 忽略损坏的持久化数据 */ }
function saveOpts() {
  localStorage.setItem("slot_opts", JSON.stringify(slots.map((s) => {
    const o = Object.assign({}, s.opts);
    o.periodic = false; // 定时发送不持久化
    return o;
  })));
}
const S = () => slots[activeSlot]; // 当前选中窗口状态（简写）

// 全局共享的初始化标志（避免切换窗口时重复初始化）
let multiInitialized = false;

const BAUDS = [300, 600, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, 1500000];

// ---------------------------------------------------------------- 工具
function b64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToHex(bytes) {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");
}

function bytesToText(bytes) {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes).replace(/\r/g, "");
}

function parseHexSend(str) {
  const cleaned = str.replace(/[\s,]/g, "");
  if (cleaned.length % 2 !== 0) throw new Error("HEX 字符数为奇数");
  const out = [];
  for (let i = 0; i < cleaned.length; i += 2) {
    const v = parseInt(cleaned.substr(i, 2), 16);
    if (Number.isNaN(v)) throw new Error(`第 ${i + 1} 处存在非法 HEX 字符`);
    out.push(v);
  }
  return out;
}

function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function appendLine(tag, time, text, slot = activeSlot) {
  const st = slots[slot];
  if (st.opts.stopDisplay && tag !== "err") return;
  const max = 5000;
  st.recvLines.push({ tag, time, text });
  if (st.recvLines.length > max) st.recvLines.splice(0, st.recvLines.length - max);
  renderRecvPane(slot);
}

// 渲染某个窗口的接收区（从 recvLines 重建）
function renderRecvPane(slot) {
  const pane = recvPanes.querySelector(`.recv-pane[data-slot="${slot}"]`);
  if (!pane) return;
  const area = pane.querySelector(".recv-area");
  const st = slots[slot];
  const hex = st.opts.hexDisplay;
  area.innerHTML = "";
  if (st.recvLines.length === 0) {
    area.innerHTML = `<span class="hint">（等待数据…… 串口/TCP/UDP 收到的数据会带时标显示在这里）</span>`;
  } else {
    const frag = document.createDocumentFragment();
    const showMeta = st.opts.showMeta !== false; // 缺省显示时标
    for (const line of st.recvLines) {
      const div = document.createElement("span");
      div.className = `line tag-${line.tag}`;
      const meta = showMeta ? `${line.time} [${tagLabel(line.tag)}] ` : "";
      div.textContent = meta + line.text + "\n";
      frag.appendChild(div);
    }
    area.appendChild(frag);
    area.scrollTop = area.scrollHeight;
  }
}

function tagLabel(tag) {
  return { rx: "接收", tx: "发送", info: "系统", err: "错误" }[tag] || tag;
}

function setStatus(text, cls) {
  connStatus.textContent = `● ${text}`;
  connStatus.className = `status ${cls}`;
}
// 清除某窗口的错误状态，并把状态栏恢复为该窗口的正常态（只在当前选中窗口时刷新显示）
function clearSlotError(slot) {
  const st = slots[slot];
  st.statusErr = "";
  if (slot === activeSlot) {
    if (st.opened) setStatus(`已打开 ${st.desc}`, "on");
    else setStatus("未连接", "off");
  }
}

function updateCounters(slot = activeSlot) {
  const pane = recvPanes.querySelector(`.recv-pane[data-slot="${slot}"]`);
  if (!pane) return;
  pane.querySelector(".rx-count").textContent = `接收: ${slots[slot].rxCount} 字节`;
  pane.querySelector(".tx-count").textContent = `发送: ${slots[slot].txCount} 字节`;
}

// ---------------------------------------------------------------- 后端事件（按 slot 分发到对应窗口）
listen("comm-data", (ev) => {
  const { slot, time, data } = ev.payload;
  if (slot >= MAX_SLOTS) return;
  const bytes = b64ToBytes(data);
  slots[slot].rxCount += bytes.length;
  updateCounters(slot);
  const hex = slots[slot].opts.hexDisplay;
  appendLine("rx", time, hex ? bytesToHex(bytes) : bytesToText(bytes), slot);
  if (mbWait && mbWait.slot === slot) mbOnResponseData(bytes); // Modbus 等待中的响应（按窗口匹配）
});

listen("comm-info", (ev) => {
  const { slot, time, level, text } = ev.payload;
  if (slot >= MAX_SLOTS) return;
  appendLine(level === "error" ? "err" : "info", time, text, slot);
  // 错误状态写入该窗口；若是当前选中窗口，刷新状态栏
  if (level === "error") {
    slots[slot].statusErr = text;
    if (slot === activeSlot) setStatus(text, "err");
  }
});

listen("comm-peer", (ev) => {
  const { slot, peer } = ev.payload;
  if (slot >= MAX_SLOTS) return;
  slots[slot].udpPeer = peer;
  if (slot === activeSlot) {
    udpPeer.hidden = false;
    udpPeer.textContent = `最近来源: ${peer}`;
  }
});

// ---------------------------------------------------------------- 连接
// 连接参数持久化（串口/TCP/UDP 全部参数 + 类型 + 定时间隔）
const CONN_PARAM_IDS = [
  "sel-kind", "sel-port", "sel-baud", "sel-parity", "sel-databits", "sel-stopbits",
  "in-remote-host", "in-remote-port",
  "sel-local-ip", "in-local-port",
  "sel-udp-local-ip", "in-udp-local-port", "in-udp-remote-host", "in-udp-remote-port",
  "periodic-ms",
];
// 从 localStorage 恢复每个窗口保存的参数（旧版单窗口 conn_params 迁移到窗口 0）
(function loadSlotParams() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem("slot_params") || "null"); } catch { /* ignore */ }
  if (Array.isArray(saved)) {
    for (let i = 0; i < MAX_SLOTS; i++) slots[i].params = saved[i] || {};
  } else {
    let old = {};
    try { old = JSON.parse(localStorage.getItem("conn_params") || "{}") || {}; } catch { /* ignore */ }
    slots[0].params = old;
  }
})();

function persistSlotParams() {
  localStorage.setItem("slot_params", JSON.stringify(slots.map((s) => s.params)));
}

// 把当前 DOM 控件值保存到指定窗口的参数对象
function captureParams(slot) {
  const data = {};
  for (const id of CONN_PARAM_IDS) {
    const el = document.getElementById(id);
    if (el) data[id] = el.value;
  }
  slots[slot].params = data;
  persistSlotParams();
}

// 把指定窗口保存的参数应用到 DOM 控件（异步下拉未填充的项跳过，填充后再补）
function applyParams(slot) {
  const data = slots[slot].params;
  for (const id of CONN_PARAM_IDS) {
    const el = document.getElementById(id);
    if (!el) continue;
    const v = data[id];
    if (v === undefined || v === null || v === "") continue;
    if (el.tagName === "SELECT" && ![...el.options].some((o) => o.value === String(v))) continue;
    el.value = v;
  }
}

function fillPorts(ports) {
  const sel = $("sel-port");
  sel.innerHTML = "";
  for (const p of ports) {
    const opt = document.createElement("option");
    opt.value = p;
    opt.textContent = p;
    sel.appendChild(opt);
  }
  // 恢复当前窗口保存的串口号（若端口列表中存在）
  const savedPort = slots[activeSlot].params["sel-port"];
  if (savedPort && [...sel.options].some((o) => o.value === savedPort)) sel.value = savedPort;
}

async function refreshPorts() {
  try {
    fillPorts(await invoke("list_ports"));
  } catch (e) {
    console.error(e);
  }
}

$("btn-refresh-ports").onclick = refreshPorts;

function currentParams() {
  const kind = selKind.value;
  const params = { kind };
  if (kind === "serial") {
    params.port = $("sel-port").value;
    params.baud = parseInt($("sel-baud").value, 10);
    params.parity = $("sel-parity").value;
    params.data_bits = parseInt($("sel-databits").value, 10);
    params.stop_bits = parseFloat($("sel-stopbits").value);
  } else if (kind === "tcp_client") {
    params.remote_host = $("in-remote-host").value.trim();
    params.remote_port = parseInt($("in-remote-port").value, 10);
  } else if (kind === "tcp_server") {
    params.local_host = $("sel-local-ip").value || "0.0.0.0";
    params.local_port = parseInt($("in-local-port").value, 10);
  } else if (kind === "udp") {
    params.local_host = $("sel-udp-local-ip").value || "0.0.0.0";
    params.local_port = parseInt($("in-udp-local-port").value, 10);
    params.remote_host = $("in-udp-remote-host").value.trim();
    params.remote_port = parseInt($("in-udp-remote-port").value, 10);
  }
  return params;
}

function validateParams(p) {
  if (p.kind === "serial" && !p.port) return "未检测到可用串口，请点击「刷新端口」";
  if (p.kind === "tcp_client") {
    if (!p.remote_host) return "远程IP/域名不能为空";
    if (!(p.remote_port > 0 && p.remote_port < 65536)) return "远程端口非法";
  }
  if ((p.kind === "tcp_server" || p.kind === "udp") && !(p.local_port > 0 && p.local_port < 65536)) return "本机端口非法";
  if (p.kind === "udp" && p.remote_host && !(p.remote_port > 0 && p.remote_port < 65536)) return "远程端口非法";
  return null;
}

async function openConn() {
  const slot = activeSlot;
  const params = currentParams();
  const err = validateParams(params);
  if (err) return setStatus(err, "err");
  try {
    const desc = await invoke("open", { slot, params });
    slots[slot].opened = true;
    slots[slot].desc = desc;
    slots[slot].statusErr = "";
    if (slot === activeSlot) refreshActiveUI();
    appendLine("info", nowStr(), `已打开 ${desc}`, slot);
  } catch (e) {
    if (slot === activeSlot) setStatus(String(e), "err");
    appendLine("err", nowStr(), String(e), slot);
  }
}

async function closeConn(slot = activeSlot) {
  try {
    await invoke("close", { slot });
  } catch (e) { /* ignore */ }
  slots[slot].opened = false;
  slots[slot].desc = "";
  slots[slot].udpPeer = "";
  slots[slot].statusErr = "";
  stopLoop(slot);
  if (slot === activeSlot) {
    refreshActiveUI();
    udpPeer.hidden = true;
    setStatus("已断开", "off");
  }
  appendLine("info", nowStr(), "已断开连接", slot);
}

function nowStr() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

btnOpen.onclick = () => (S().opened ? closeConn() : openConn());

const KIND_HINTS = {
  serial: "选择设备的 COM 口和波特率（常用 115200），点击「打开串口」即可收发数据",
  tcp_client: "填对方设备的 IP 和端口，点击「连接」，连接成功后即可收发数据",
  tcp_server: "选择监听IP（0.0.0.0=所有网卡）和端口，点击「连接」开始等待，客户端连上后会显示在接收区",
  udp: "填本机绑定端口和对方的 IP/端口，点击「连接」即可收发数据报",
};

function updateKindHint() {
  $("kind-hint").textContent = KIND_HINTS[selKind.value] || "";
}

selKind.onchange = () => {
  const kind = selKind.value;
  document.querySelectorAll(".kind-params").forEach((el) => (el.hidden = false));
  document.querySelector(".serial-params").hidden = kind !== "serial";
  document.querySelector(".tcpclient-params").hidden = kind !== "tcp_client";
  document.querySelector(".tcpserver-params").hidden = kind !== "tcp_server";
  document.querySelector(".udp-params").hidden = kind !== "udp";
  refreshOpenBtn();
  updateKindHint();
};

// ---------------------------------------------------------------- 校验值计算
// 返回要附加在数据末尾的字节数组
function checksumBytes(kind, d) {
  switch (kind) {
    case "add8": { // 8位累加和
      let s = 0;
      for (const b of d) s = (s + b) & 0xff;
      return [s];
    }
    case "add16": { // 16位累加和，低字节在前
      let s = 0;
      for (const b of d) s = (s + b) & 0xffff;
      return [s & 0xff, (s >> 8) & 0xff];
    }
    case "crc8": { // CRC-8 poly=0x07 init=0x00
      let c = 0;
      for (const b of d) {
        c ^= b;
        for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
      }
      return [c & 0xff];
    }
    case "modbus16": { // Modbus RTU: poly=0xA001 init=0xFFFF，低字节在前
      let c = 0xffff;
      for (const b of d) {
        c ^= b;
        for (let i = 0; i < 8; i++) c = c & 1 ? (c >> 1) ^ 0xa001 : c >> 1;
      }
      return [c & 0xff, (c >> 8) & 0xff];
    }
    case "cdit16": { // CDIT-CRC16: CCITT poly=0x1021 init=0xFFFF，高字节在前
      let c = 0xffff;
      for (const b of d) {
        c ^= b << 8;
        for (let i = 0; i < 8; i++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff;
      }
      return [(c >> 8) & 0xff, c & 0xff];
    }
    case "crc32": { // CRC-32/IEEE poly=0xEDB88320，低字节在前
      let c = 0xffffffff;
      for (const b of d) {
        c ^= b;
        for (let i = 0; i < 8; i++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
      }
      c = (c ^ 0xffffffff) >>> 0;
      return [c & 0xff, (c >>> 8) & 0xff, (c >>> 16) & 0xff, (c >>> 24) & 0xff];
    }
    default:
      return [];
  }
}

// ---------------------------------------------------------------- 发送
async function doSendText(raw, slot = activeSlot) {
  try {
    const st = slots[slot];
    const hex = st.opts.hexSend;
    const nl = st.opts.newline;
    const payload = nl ? raw + (st.opts.newlineType === "crlf" ? "\r\n" : "\n") : raw;
    let data = hex ? parseHexSend(payload) : Array.from(new TextEncoder().encode(payload));
    // 附加校验值
    const csKind = st.opts.checksum;
    if (csKind !== "none" && data.length > 0) {
      data = data.concat(checksumBytes(csKind, data));
    }
    const n = await invoke("send", { slot, data });
    st.txCount += n;
    updateCounters(slot);
    const disp = st.opts.hexDisplay
      ? bytesToHex(data)
      : new TextDecoder().decode(new Uint8Array(data)).replace(/\r/g, "");
    appendLine("tx", nowStr(), disp, slot);
    clearSlotError(slot); // 发送成功后清除该窗口的错误状态（如 hex 奇数），恢复状态栏正常态
    return true;
  } catch (e) {
    const msg = `发送失败: ${e}`;
    appendLine("err", nowStr(), msg, slot);
    slots[slot].statusErr = msg;
    if (slot === activeSlot) setStatus(msg, "err");
    return false;
  }
}

$("btn-send").onclick = () => doSendText(sendInput.value);
$("btn-clear-send").onclick = () => (sendInput.value = "");
$("btn-clear-recv").onclick = () => {
  S().recvLines = [];
  renderRecvPane(activeSlot);
};

// ---------------------------------------------------------------- 菜单栏：时钟 + 主题切换按钮（持久化）

// 时钟：年月日 时分秒，每秒刷新
const clockText = $("clock-text");
function updateClock() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  clockText.textContent = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
updateClock();
setInterval(updateClock, 1000);

// 主题按钮：图标随当前主题切换（暗黑=太阳，浅色=月亮），点击切换并持久化
const ICON_SUN = `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></svg>`;
const ICON_MOON = `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M20.5 14.2A8.5 8.5 0 1 1 9.8 3.5a6.8 6.8 0 0 0 10.7 10.7z" /></svg>`;
const btnTheme = $("btn-theme");
function applyTheme(dark) {
  document.body.classList.toggle("dark", dark);
  btnTheme.innerHTML = dark ? ICON_SUN : ICON_MOON;
  btnTheme.title = dark ? "切换到浅色模式" : "切换到暗黑模式";
}
btnTheme.onclick = () => {
  const dark = !document.body.classList.contains("dark");
  applyTheme(dark);
  localStorage.setItem("theme", dark ? "dark" : "light");
};
applyTheme(localStorage.getItem("theme") === "dark");

// ---------------------------------------------------------------- 帮助菜单（关于 / License）
const menuHelp = $("menu-help");
const helpMenu = $("help-menu");
menuHelp.addEventListener("click", (e) => {
  if (e.target.closest("#help-menu")) return;
  helpMenu.hidden = !helpMenu.hidden;
});
document.addEventListener("click", (e) => {
  if (!menuHelp.contains(e.target)) helpMenu.hidden = true;
});

// 通用弹窗
const modalMask = $("modal-mask");
const modalTitle = $("modal-title");
const modalBody = $("modal-body");
let modalMaskClosable = true; // Modbus 工具弹窗不允许点击遮罩关闭
function showModal(title, html, wide = false, maskClose = true) {
  modalTitle.textContent = title;
  modalBody.innerHTML = html;
  $("modal-box").classList.toggle("wide", wide); // 功能说明等内容较多的弹窗加宽
  $("modal-footer").hidden = false;
  modalMaskClosable = maskClose;
  modalMask.hidden = false;
}
$("modal-close").onclick = () => (modalMask.hidden = true);
modalMask.addEventListener("click", (e) => {
  if (e.target === modalMask && modalMaskClosable) modalMask.hidden = true; // 点击遮罩关闭（Modbus 工具除外）
});

// 屏蔽浏览器右键菜单（输入框内保留，便于复制/粘贴）
document.addEventListener("contextmenu", (e) => {
  if (!(e.target instanceof Element) || !e.target.closest("input, textarea")) e.preventDefault();
});

// ---------------------------------------------------------------- Modbus 报文生成工具
const MB_FUNCS = [
  { v: "1", label: "01 读线圈", kind: "read" },
  { v: "2", label: "02 读离散输入", kind: "read" },
  { v: "3", label: "03 读保持寄存器", kind: "read" },
  { v: "4", label: "04 读输入寄存器", kind: "read" },
  { v: "5", label: "05 写单个线圈", kind: "singleCoil" },
  { v: "6", label: "06 写单个寄存器", kind: "singleReg" },
  { v: "15", label: "0F 写多个线圈", kind: "multiCoil" },
  { v: "16", label: "10 写多个寄存器", kind: "multiReg" },
];

// 根据功能码生成动态输入区
function mbFieldsHTML(fc) {
  const f = MB_FUNCS.find((x) => x.v === fc) || MB_FUNCS[2];
  const label = f.kind === "singleCoil" ? "输出地址" : f.kind === "singleReg" ? "寄存器地址" : "起始地址";
  const addr = `<label class="mb-field"><span>${label}</span><input type="text" id="mb-addr" value="0" /></label>`;
  const qty = `<label class="mb-field"><span>数量</span><input type="text" id="mb-qty" value="10" /></label>`;
  if (f.kind === "read") {
    return addr + qty + `<div class="mb-note">01/02 数量 1-2000；03/04 数量 1-125（十进制输入）</div>`;
  }
  if (f.kind === "singleCoil") {
    return addr + `<label class="mb-field"><span>线圈值</span><select id="mb-val"><option value="1">ON (FF00)</option><option value="0">OFF (0000)</option></select></label>`;
  }
  if (f.kind === "singleReg") {
    return addr + `<label class="mb-field"><span>寄存器值(十进制)</span><input type="text" id="mb-val" value="100" /></label>`;
  }
  if (f.kind === "multiCoil") {
    return addr + qty + `<label class="mb-field"><span>线圈状态</span><input type="text" id="mb-bits" value="0101" placeholder="0/1 串，如 0101" /></label>` +
      `<div class="mb-note">0/1 从左到右对应各线圈，低位在前打包；长度须等于数量</div>`;
  }
  return addr + qty + `<label class="mb-field"><span>寄存器值(HEX)</span><input type="text" id="mb-bytes" value="00 01 00 02" placeholder="如 00 64 01 2C" /></label>` +
    `<div class="mb-note">HEX 字节串，可用空格/逗号分隔；字节数须 = 数量×2</div>`;
}

function mbNum(id, name, min, max) {
  const el = $(id);
  const raw = el ? el.value.trim() : "";
  if (!/^\d+$/.test(raw)) throw new Error(`${name}必须是十进制整数(0-${max})`);
  const v = parseInt(raw, 10);
  if (v < min || v > max) throw new Error(`${name}范围 ${min}-${max}`);
  return v;
}

// 组装 Modbus 帧，返回大写 HEX 字符串（字节间空格分隔）；参数非法时抛错
function buildModbusFrame() {
  const proto = document.querySelector('input[name="mb-proto"]:checked').value;
  const unit = mbNum("mb-unit", "从站地址", 1, 247);
  const fc = parseInt($("mb-fc").value, 10); // option 的 value 存十进制功能码（15=0x0F, 16=0x10）
  const f = MB_FUNCS.find((x) => x.v === String(fc));
  if (!f) throw new Error("不支持的功能码");
  const put16 = (v) => [(v >> 8) & 0xff, v & 0xff];
  let data = [];
  switch (f.kind) {
    case "read": {
      const maxQty = (fc === 3 || fc === 4) ? 125 : 2000;
      data = put16(mbNum("mb-addr", "起始地址", 0, 65535)).concat(put16(mbNum("mb-qty", "数量", 1, maxQty)));
      break;
    }
    case "singleCoil":
      data = put16(mbNum("mb-addr", "输出地址", 0, 65535)).concat($("mb-val").value === "1" ? [0xff, 0x00] : [0x00, 0x00]);
      break;
    case "singleReg":
      data = put16(mbNum("mb-addr", "寄存器地址", 0, 65535)).concat(put16(mbNum("mb-val", "寄存器值", 0, 65535)));
      break;
    case "multiCoil": {
      const n = mbNum("mb-qty", "数量", 1, 1968);
      const bits = $("mb-bits").value.replace(/[\s,]/g, "");
      if (!/^[01]+$/.test(bits)) throw new Error("线圈状态只能是 0/1 串");
      if (bits.length !== n) throw new Error(`线圈状态长度(${bits.length})须等于数量(${n})`);
      const coil = [];
      for (let i = 0; i < bits.length; i++) {
        const idx = i >> 3;
        if (coil[idx] === undefined) coil[idx] = 0;
        if (bits[i] === "1") coil[idx] |= 1 << (i % 8);
      }
      data = put16(mbNum("mb-addr", "起始地址", 0, 65535)).concat(put16(n), [coil.length], coil);
      break;
    }
    case "multiReg": {
      const n = mbNum("mb-qty", "数量", 1, 123);
      const vals = parseHexSend($("mb-bytes").value);
      if (vals.length !== n * 2) throw new Error(`寄存器值字节数(${vals.length})须等于 数量×2(${n * 2})`);
      data = put16(mbNum("mb-addr", "起始地址", 0, 65535)).concat(put16(n), [vals.length], vals);
      break;
    }
  }
  if (proto === "rtu") {
    const frame = [unit, fc, ...data];
    return bytesToHex(frame.concat(checksumBytes("modbus16", frame))); // CRC16 低字节在前
  }
  const tx = mbNum("mb-tx", "事务ID", 0, 65535);
  const len = 2 + data.length; // MBAP 长度 = 单元ID(1) + PDU(功能码1 + 数据)
  return bytesToHex([tx >> 8, tx & 0xff, 0, 0, len >> 8, len & 0xff, unit, fc, ...data]);
}

let mbLastHex = "";
function mbRefresh() {
  $("mb-tx").parentElement.hidden = document.querySelector('input[name="mb-proto"]:checked').value !== "tcp";
  try {
    mbLastHex = buildModbusFrame();
    $("mb-preview").textContent = mbLastHex;
    $("mb-preview").classList.remove("err");
    $("mb-apply").disabled = false;
  } catch (e) {
    mbLastHex = "";
    $("mb-preview").textContent = String(e.message || e);
    $("mb-preview").classList.add("err");
    $("mb-apply").disabled = true;
  }
}

// ---------------------------------------------------------------- 响应解析（等待响应 / 粘贴报文共用）
const MB_DTYPES = {
  u16: { label: "16位无符号整型", size: 2, get: (dv) => dv.getUint16(0, false) },
  i16: { label: "16位有符号整型", size: 2, get: (dv) => dv.getInt16(0, false) },
  u32: { label: "32位无符号整型", size: 4, get: (dv) => dv.getUint32(0, false) },
  i32: { label: "32位有符号整型", size: 4, get: (dv) => dv.getInt32(0, false) },
  u64: { label: "64位无符号整型", size: 8, get: (dv) => dv.getBigUint64(0, false).toString() },
  i64: { label: "64位有符号整型", size: 8, get: (dv) => dv.getBigInt64(0, false).toString() },
  f32: { label: "32位浮点(float)", size: 4, get: (dv) => Number(dv.getFloat32(0, false).toFixed(6)) },
  f64: { label: "64位浮点(double)", size: 8, get: (dv) => Number(dv.getFloat64(0, false).toFixed(6)) },
};

// 按字节序重排数据区：以单个数值的位宽 size 为一组分别处理（多个数值互不影响）
// ABCD=大端原样 / DCBA=小端整组反转 / BADC=16位字内字节交换 / CDAB=16位字交换
function mbReorder(bytes, order, size) {
  const out = [];
  for (let i = 0; i < bytes.length; i += size) {
    const g = bytes.slice(i, i + size);
    if (g.length < size) { out.push(...g); break; } // 末尾不足一个数值的字节原样保留
    if (order === "DCBA") { out.push(...g.slice().reverse()); continue; }
    if (order === "BADC") {
      for (let j = 0; j < g.length; j += 2) out.push(g[j + 1], g[j]); // 每16位字内两字节互换
      continue;
    }
    if (order === "CDAB") {
      for (let j = 0; j < g.length; j += 4) { // 每32位字内两个16位字互换
        const w = g.slice(j, j + 4);
        if (w.length === 4) out.push(w[2], w[3], w[0], w[1]);
        else out.push(...w);
      }
      continue;
    }
    out.push(...g); // ABCD 大端原样
  }
  return out;
}

let mbLastResponse = null; // 缓存最近一次响应，供切换解析格式时重新解析
function mbFormatData(dataBytes) {
  const dtype = MB_DTYPES[$("mb-dtype").value] || MB_DTYPES.u16;
  const order = $("mb-order").value;
  const offset = Math.max(0, parseInt($("mb-offset").value, 10) || 0);
  const chunk = mbReorder(dataBytes.slice(offset), order, dtype.size);
  const vals = [];
  for (let i = 0; i + dtype.size <= chunk.length; i += dtype.size) {
    const view = new DataView(Uint8Array.from(chunk.slice(i, i + dtype.size)).buffer);
    vals.push(String(dtype.get(view)));
  }
  return vals.length ? vals.join("  ") : "数据不足，无法解析";
}

// 字节序选项按数据位宽显示：16位只有 AB/BA 两种，32/64 位才有 BADC/CDAB 语义
function mbOrderHTML(size) {
  const opts = size === 2
    ? [["ABCD", "AB（高字节在前）"], ["DCBA", "BA（低字节在前）"]]
    : size === 8
      ? [["ABCD", "ABCDEFGH（大端）"], ["BADC", "BADC FEHG（字内交换）"], ["CDAB", "CDAB GHEF（字交换）"], ["DCBA", "HGFEDCBA（小端）"]]
      : [["ABCD", "ABCD（大端）"], ["BADC", "BADC（字内交换）"], ["CDAB", "CDAB（字交换）"], ["DCBA", "DCBA（小端）"]];
  return opts.map(([v, l]) => `<option value="${v}">${l}</option>`).join("");
}
function mbRebuildOrder() {
  const size = (MB_DTYPES[$("mb-dtype").value] || MB_DTYPES.u16).size;
  const sel = $("mb-order");
  const prev = sel.value;
  sel.innerHTML = mbOrderHTML(size);
  sel.value = [...sel.options].some((o) => o.value === prev) ? prev : "ABCD"; // 原选项不存在时回退大端
}

// 展示响应：自动识别 Modbus 帧并取出数据区；粘贴纯数据区时整体解析
function mbShowResponse(bytes, source, protoOpt, fcOpt) {
  mbLastResponse = { bytes: bytes.slice(), source, proto: protoOpt, fc: fcOpt };
  const proto = protoOpt || document.querySelector('input[name="mb-proto"]:checked').value;
  const fc = fcOpt !== undefined ? fcOpt : parseInt($("mb-fc").value, 10);
  // TCP 首字节是事务ID而非从站地址，需按协议分别识别帧结构
  const looksFrame = bytes.length >= 5 && (proto === "tcp"
    ? (bytes[2] === 0 && bytes[3] === 0 && bytes[6] >= 1 && bytes[6] <= 247 &&
       MB_FUNCS.some((f) => parseInt(f.v, 10) === (bytes[7] & 0x7f)))
    : (bytes[0] >= 1 && bytes[0] <= 247 &&
       MB_FUNCS.some((f) => parseInt(f.v, 10) === (bytes[1] & 0x7f))));
  const fcIdx = proto === "tcp" ? 7 : 1; // 功能码位置：TCP 在 MBAP 之后
  const isErr = looksFrame && bytes.length > fcIdx && (bytes[fcIdx] & 0x80) !== 0;
  // RTU 帧尾部 CRC 校验（poly=0xA001，低字节在前）；TCP 无 CRC
  let crcErr = "";
  if (looksFrame && proto === "rtu" && bytes.length >= 4) {
    const c = checksumBytes("modbus16", bytes.slice(0, bytes.length - 2));
    if (c[0] !== bytes[bytes.length - 2] || c[1] !== bytes[bytes.length - 1])
      crcErr = `CRC 校验失败：期望 ${bytesToHex(c)}，实际 ${bytesToHex(bytes.slice(-2))}（RTU CRC 低字节在前），报文可能被截断或损坏`;
  }
  let data = [];
  const frameFc = looksFrame ? (bytes[fcIdx] & 0x7f) : fc; // 粘贴的帧以帧内功能码为准
  if (looksFrame && [1, 2, 3, 4].includes(frameFc)) { // 读响应：字节数在 RTU[2]/TCP[8]
    const idx = proto === "rtu" ? 2 : 8;
    const cnt = bytes[idx] || 0;
    if (cnt > 0 && cnt <= bytes.length - idx - 1) data = bytes.slice(idx + 1, idx + 1 + cnt);
  } else if (!looksFrame) {
    data = bytes.slice(); // 粘贴的纯数据区
  }
  // 功能码 01/02（读线圈/读离散输入）：数据区是位打包，每字节低位在前，按 0/1 位串解析
  let bitsText = "";
  if (looksFrame && [1, 2].includes(frameFc) && data.length) {
    const groups = [];
    for (const b of data) {
      let s = "";
      for (let i = 0; i < 8; i++) s += (b >> i) & 1; // 低位在前
      groups.push(s);
    }
    bitsText = groups.join(" ");
  }
  const parsed = isErr || crcErr ? "" : (bitsText ? bitsText : mbFormatData(data));
  const dtype = MB_DTYPES[$("mb-dtype").value] || MB_DTYPES.u16;
  const orderLabel = $("mb-order").selectedOptions[0].textContent;
  $("mb-response").textContent = [
    `${source}（${bytes.length} 字节）`,
    `原始报文: ${bytesToHex(bytes)}`,
    crcErr ? `⚠ ${crcErr}` : "",
    isErr ? `异常响应，异常码: 0x${(bytes[fcIdx + 1] || 0).toString(16).padStart(2, "0").toUpperCase()}` :
      `数据区(${data.length}字节): ${data.length ? bytesToHex(data) : "无"}`,
    crcErr ? "已跳过数据解析（CRC 不通过的报文不可信）" :
      isErr ? "" : bitsText ? `解析(位串，每字节低位在前): ${parsed}` :
        `解析(${orderLabel} / ${dtype.label} / 偏移${$("mb-offset").value || 0}): ${parsed}`,
  ].filter(Boolean).join("\n");
}

let mbWaitToken = 0;
function mbCancelWait() {
  if (!mbWait) return;
  clearTimeout(mbWait.timer);
  mbWait = null;
}
function mbFinishWait(status, bytes) {
  if (!mbWait) return;
  clearTimeout(mbWait.timer);
  const w = mbWait;
  mbWait = null;
  $("mb-wait").disabled = false;
  $("mb-wait").textContent = "发送并等待响应";
  if (status === "timeout") $("mb-response").textContent = `窗口 ${w.slot + 1} 等待响应超时（${w.timeout}ms）\n已收到: ${bytes.length ? bytesToHex(bytes) : "无"}`;
  if (status === "sendfail") $("mb-response").textContent = "发送失败，未等待响应";
}

// comm-data 事件回调：等待中的响应数据按字节累积，满足完整帧长度后解析
function mbOnResponseData(bytes) {
  const w = mbWait;
  if (!w) return;
  w.buf.push(...bytes);
  const b = w.buf;
  if (b.length < 2) return;
  let need;
  if ((b[1] & 0x80) !== 0) need = w.proto === "rtu" ? 5 : 9; // 异常响应
  else if ([1, 2, 3, 4].includes(w.fc)) {
    const idx = w.proto === "rtu" ? 2 : 8;
    if (b.length <= idx) return;
    need = (w.proto === "rtu" ? 5 : 9) + b[idx]; // 字节数
  } else need = w.proto === "rtu" ? 8 : 13; // 写响应固定长度
  if (b.length < need) return;
  clearTimeout(w.timer);
  mbWait = null;
  $("mb-wait").disabled = false;
  $("mb-wait").textContent = "发送并等待响应";
  mbShowResponse(b.slice(0, need), `窗口 ${w.slot + 1} ${w.proto.toUpperCase()} 响应`, w.proto, w.fc);
}

async function mbSendAndWait() {
  if (mbWait || !mbLastHex) return;
  const proto = document.querySelector('input[name="mb-proto"]:checked').value;
  const fc = parseInt($("mb-fc").value, 10);
  const timeout = Math.min(60000, Math.max(50, parseInt($("mb-timeout").value, 10) || 1000));
  const token = ++mbWaitToken;
  const slot = activeSlot; // 多窗口时用当前选中窗口发送，响应也只认该窗口
  mbWait = { token, slot, proto, fc, buf: [], timer: null, timeout };
  $("mb-wait").disabled = true;
  $("mb-wait").textContent = "等待响应…";
  $("mb-response").textContent = `已发送到窗口 ${slot + 1}，等待响应（超时 ${timeout}ms）…`;
  const ok = await doSendText(mbLastHex, slot);
  if (!mbWait || mbWait.token !== token) return; // 期间弹窗已关闭
  if (!ok) { mbFinishWait("sendfail", []); return; }
  mbWait.timer = setTimeout(() => {
    if (mbWait && mbWait.token === token) mbFinishWait("timeout", mbWait.buf.slice());
  }, timeout);
}

$("btn-modbus").onclick = () => {
  showModal("Modbus 报文生成工具", `<div class="modbus-tool">
    <div class="mb-tabs">
      <label class="chk"><input type="radio" name="mb-proto" value="rtu" checked />Modbus RTU</label>
      <label class="chk"><input type="radio" name="mb-proto" value="tcp" />Modbus TCP</label>
    </div>
    <div class="mb-grid">
      <label class="mb-field"><span>从站地址/单元ID</span><input type="text" id="mb-unit" value="1" /></label>
      <label class="mb-field"><span>功能码</span><select id="mb-fc">${MB_FUNCS.map((f) => `<option value="${f.v}"${f.v === "3" ? " selected" : ""}>${f.label}</option>`).join("")}</select></label>
      <label class="mb-field"><span>事务ID(TCP)</span><input type="text" id="mb-tx" value="0" /></label>
    </div>
    <div id="mb-fields" class="mb-grid"></div>
    <div class="mb-preview-label">生成的报文（HEX）：</div>
    <div id="mb-preview" class="mb-preview"></div>
    <div class="mb-section-title">响应解析</div>
    <div class="mb-grid">
      <label class="mb-field"><span>字节序</span><select id="mb-order">
        <option value="ABCD">ABCD (大端)</option>
        <option value="BADC">BADC (字内交换)</option>
        <option value="CDAB">CDAB (字交换)</option>
        <option value="DCBA">DCBA (小端)</option>
      </select></label>
      <label class="mb-field"><span>数据类型</span><select id="mb-dtype">
        <option value="u16">16位无符号整型</option>
        <option value="i16">16位有符号整型</option>
        <option value="u32">32位无符号整型</option>
        <option value="i32">32位有符号整型</option>
        <option value="u64">64位无符号整型</option>
        <option value="i64">64位有符号整型</option>
        <option value="f32">32位浮点(float)</option>
        <option value="f64">64位浮点(double)</option>
      </select></label>
      <label class="mb-field"><span>起始偏移(字节)</span><input type="text" id="mb-offset" value="0" title="解析前跳过数据区前 N 字节。例如响应含 10 个寄存器、只想从第 3 个寄存器开始解析，则填 4；一般填 0" /></label>
      <label class="mb-field"><span>超时(ms)</span><input type="text" id="mb-timeout" value="1000" /></label>
    </div>
    <div class="mb-grid">
      <label class="mb-field mb-raw-field"><span>粘贴报文</span><input type="text" id="mb-raw" placeholder="粘贴响应HEX可单独解析" /></label>
      <button id="mb-parse" class="btn small">解析报文</button>
    </div>
    <div id="mb-response" class="mb-preview mb-response">（发送并等待响应，或粘贴报文后点「解析报文」）</div>
    <div class="mb-actions">
      <button id="mb-cancel" class="btn small">关闭</button>
      <button id="mb-wait" class="btn small">发送并等待响应</button>
      <button id="mb-apply" class="btn primary small">替换到发送区</button>
    </div>
  </div>`, true, false);
  $("modal-footer").hidden = true; // Modbus 工具用自带关闭按钮，隐藏通用页脚
  mbCancelWait();
  mbLastResponse = null;
  $("mb-cancel").onclick = () => { mbCancelWait(); modalMask.hidden = true; };
  const root = $("mb-fields").parentElement;
  root.addEventListener("input", mbRefresh);
  root.addEventListener("change", (e) => {
    if (e.target.id === "mb-fc") $("mb-fields").innerHTML = mbFieldsHTML(e.target.value);
    if (e.target.id === "mb-dtype") mbRebuildOrder(); // 字节序选项随数据位宽变化
    if (["mb-order", "mb-dtype", "mb-offset"].includes(e.target.id) && mbLastResponse) {
      mbShowResponse(mbLastResponse.bytes, mbLastResponse.source, mbLastResponse.proto, mbLastResponse.fc);
    }
    mbRefresh();
  });
  $("mb-wait").onclick = () => mbSendAndWait();
  $("mb-parse").onclick = () => {
    let bytes;
    try { bytes = parseHexSend($("mb-raw").value); }
    catch (e) { $("mb-response").textContent = "粘贴报文解析失败: " + e.message; return; }
    if (!bytes.length) { $("mb-response").textContent = "粘贴报文为空"; return; }
    mbShowResponse(bytes, "粘贴报文");
  };
  $("mb-apply").onclick = () => {
    if (!mbLastHex) return;
    if (sendInput.value.trim() && !confirm("发送区已有内容，替换后将清空原内容。是否继续？")) return;
    sendInput.value = mbLastHex;
    sendInput.dispatchEvent(new Event("input", { bubbles: true })); // 同步到当前窗口状态
    $("chk-hex-send").checked = true; // 生成的 HEX 内容按字节发送
    syncSendOpts(activeSlot);
    saveOpts();
    mbCancelWait();
    modalMask.hidden = true;
  };
  $("mb-fields").innerHTML = mbFieldsHTML($("mb-fc").value);
  mbRebuildOrder(); // 初始数据类型为 16 位，只显示 AB/BA 两种字节序
  mbRefresh();
};

const MIT_LICENSE = `MIT License

Copyright (c) 2026 心情 (xinhaojie@foxmail.com)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

$("menu-about").onclick = async () => {
  let ver = "?.?.?";
  try {
    ver = await invoke("app_version");
  } catch (e) { /* ignore */ }
  showModal("关于", `
    <p><b>串口调试工具</b>(作者:心情) v${ver}</p>
    <p>串口 / TCP客户端 / TCP服务端 / UDP 调试工具</p>
    <p style="margin-top:8px">作者：心情</p>
    <p>邮箱：xinhaojie@foxmail.com</p>
    <p>GitHub：<a href="https://github.com/xinhaojie/serial_tool" target="_blank" rel="noopener" style="color:var(--primary)">github.com/xinhaojie/serial_tool</a></p>
    <p style="margin-top:8px;color:var(--hint)">基于 Rust + Tauri 2 构建</p>
    <p style="color:var(--hint)">本软件以 MIT 协议开源（帮助 → License 查看全文）</p>
  `);
};

// 右下角状态栏显示版本号（读取自应用配置，无需手改两处）
(async () => {
  try {
    const v = await invoke("app_version");
    if (v) $("powered-by").textContent = `v${v} 作者:心情 PowerBy: xinhaojie@foxmail.com`;
  } catch { /* 浏览器调试环境无 Tauri */ }
})();
$("menu-license").onclick = () => {
  showModal("MIT License", `<pre>${MIT_LICENSE}</pre>`);
};

// 功能说明
const FEATURES_HTML = `
<div class="feat">
  <h4>连接类型（底部「类型」下拉选择，参数区随类型自动切换）</h4>
  <ul>
    <li><b>串口</b>：自动枚举 COM 口，可配波特率 / 校验位 / 数据位 / 停止位，插拔设备后点「刷新端口」。</li>
    <li><b>TCP 客户端</b>：填写远程 IP 或域名 + 端口，主动连接远端服务器。</li>
    <li><b>TCP 服务端</b>：选择监听网卡（0.0.0.0 所有网卡 / 127.0.0.1 仅本机 / 指定网卡 IP）与端口，支持多客户端同时接入，发送时广播给所有已连接客户端。</li>
    <li><b>UDP</b>：选择出口网卡（0.0.0.0 按路由表自动选路 / 指定 IP 强制从该网卡发出）、绑定端口、远程 IP 与端口，收发 UDP 数据报。</li>
  </ul>

  <h4>接收区</h4>
  <ul>
    <li>毫秒级时标显示，Rx 蓝色 / Tx 红色区分收发方向；<b>显示时标</b>可关闭时间戳与 [接收]/[发送] 等标签（默认开启）。</li>
    <li><b>Hex显示</b>：勾选后以十六进制展示二进制数据。</li>
    <li><b>停止显示</b>：暂停刷新（数据仍在接收，仅停止显示）。</li>
    <li><b>保存接收数据</b>：弹出系统另存为对话框，默认文件名 serial_tool_时间戳.txt。</li>
    <li>实时收/发字节计数，「计数清零」可重置。</li>
  </ul>

  <h4>发送区</h4>
  <ul>
    <li><b>Hex发送</b>：输入框按十六进制字节串解析（如 <code>01 03 00 00</code>）。</li>
    <li><b>附加换行</b>：勾选后在数据末尾追加换行符，可选 \\n (LF) 或 \\r\\n (CRLF)。</li>
    <li><b>加校验</b>：发送时自动在末尾附加校验值，支持 None / ModbusCRC16 / CDIT-CRC16 / CRC32 / ADD8 / CRC8 / ADD16。</li>
    <li><b>Modbus工具</b>：弹窗内组装 Modbus RTU / TCP 报文（01/02/03/04/05/06/0F/10 功能码），实时预览 HEX；「替换到发送区」会清空原内容并自动启用 Hex发送（有内容时先确认）；「发送并等待响应」用选中窗口发送、按超时等待并解析返回数据，也可粘贴返回报文单独解析，支持 ABCD/BADC/CDAB/DCBA 字节序与 16/32/64 位整型、32/64 位浮点。</li>
    <li><b>定时发送</b>：按设定间隔（ms）自动重复发送，再次点击「发送」或断开连接即停止。</li>
  </ul>

  <h4>多条字符串发送区（右侧面板）</h4>
  <ul>
    <li>每行含「内容 / 间隔ms / 注释」，勾选框决定该行是否参与批量 / 循环发送。</li>
    <li><b>批量发送</b>：按顺序发送所有勾选行，各行间隔使用自己的 ms 值。</li>
    <li><b>循环发送</b>：循环发送勾选行，运行期间锁定列表编辑，断开连接自动停止。</li>
    <li><b>加载 / 保存文件</b>：文本格式「内容 TAB 间隔ms TAB 注释」，以 # 开头的行视为注释。</li>
    <li>面板显隐由菜单栏最右「«»」按钮切换；面板宽度、接收区与发送区高度均可拖拽调整。</li>
  </ul>

  <h4>多界面（界面菜单）</h4>
  <ul>
    <li><b>单界面 / 双界面 / 四界面</b>：接收区切换为 1 / 2 / 4 个独立窗口，每个窗口可独立打开一个串口 / TCP / UDP 连接，同时调试多路通信。</li>
    <li>点击窗口标题栏选中该窗口（高亮边框），所有操作（打开/断开、发送、批量/循环、清空接收、计数清零、保存数据、多条发送列表）均作用于<b>当前选中窗口</b>。</li>
    <li>每个窗口拥有独立的状态：接收数据、收发计数、连接参数、发送内容与选项、多条发送列表，切换窗口时自动保存/恢复。</li>
  </ul>

  <h4>菜单与其他</h4>
  <ul>
    <li><b>界面</b>：单界面 / 双界面 / 四界面；<b>帮助</b>：功能说明 / 关于（版本号）/ MIT License。</li>
    <li>菜单栏右侧显示实时时钟与主题切换按钮，点击可切换明暗主题。</li>
    <li>所有连接参数、主题、面板显隐、多条发送列表均自动保存到浏览器本地存储，下次打开自动恢复。</li>
    <li>windows-gnu 版本首次运行若需迁移 WebView2Loader.dll 到 System32 会弹出 UAC 请求管理员权限；已迁移过或取消时均不弹窗。</li>
  </ul>
</div>
`;
$("menu-features").onclick = () => showModal("功能说明", FEATURES_HTML, true);



// 保存接收数据：弹出系统另存为对话框，把接收区当前显示内容写入用户选择的文件
$("btn-save-recv").onclick = async () => {
  const area = recvPanes.querySelector(`.recv-pane[data-slot="${activeSlot}"] .recv-area`);
  const text = (area ? area.innerText : "").replace(/\n+$/, "");
  if (!text.trim()) {
    setStatus("接收区为空，没有数据可保存", "err");
    return;
  }
  try {
    const path = await invoke("save_recv_file", { content: text });
    if (path) {
      setStatus(`已保存: ${path}`, "on");
      appendLine("info", nowStr(), `接收数据已保存到 ${path}`);
    }
  } catch (e) {
    setStatus(String(e), "err");
    appendLine("err", nowStr(), String(e));
  }
};

$("btn-zero-count").onclick = () => {
  S().rxCount = 0;
  S().txCount = 0;
  updateCounters();
};

// 定时发送
function stopPeriodic(slot) {
  if (slots[slot].periodicTimer) {
    clearInterval(slots[slot].periodicTimer);
    slots[slot].periodicTimer = null;
  }
  slots[slot].opts.periodic = false;
}
function startPeriodic(slot) {
  stopPeriodic(slot);
  const ms = Math.max(10, parseInt($("periodic-ms").value, 10) || 1000);
  slots[slot].opts.periodicMs = $("periodic-ms").value;
  slots[slot].opts.periodic = true;
  slots[slot].periodicTimer = setInterval(() => {
    const st = slots[slot];
    if (st.opened && st.sendText) doSendText(st.sendText, slot);
  }, ms);
}
$("chk-periodic").onchange = () => {
  if ($("chk-periodic").checked) startPeriodic(activeSlot);
  else stopPeriodic(activeSlot);
};

// ---------------------------------------------------------------- 多条字符串发送（每窗口独立列表）
function freshItems() {
  return [
    { content: "", ms: 1000, comment: "", checked: true },
    { content: "", ms: 1000, comment: "", checked: true },
  ];
}
// 从 localStorage 恢复每个窗口的列表（旧版单列表 multi_send_items 迁移到窗口 0）
(function loadSlotItems() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem("slot_items") || "null"); } catch { /* ignore */ }
  let perSlot = null;
  if (Array.isArray(saved) && saved.length === MAX_SLOTS) {
    perSlot = saved;
  } else {
    let old = null;
    try { old = JSON.parse(localStorage.getItem("multi_send_items") || "null"); } catch { /* ignore */ }
    perSlot = [old, ...Array(MAX_SLOTS - 1).fill(null)];
  }
  for (let i = 0; i < MAX_SLOTS; i++) {
    let list = Array.isArray(perSlot[i]) ? perSlot[i] : freshItems();
    for (const it of list) if (it.checked === undefined) it.checked = true; // 旧数据迁移
    slots[i].items = list;
  }
  multiInitialized = true;
})();

function saveItems(slot = activeSlot) {
  localStorage.setItem("slot_items", JSON.stringify(slots.map((s) => s.items)));
}

function renderMulti() {
  const list = $("multi-list");
  const st = S();
  const items = st.items;      // 当前窗口的列表
  const selectedRow = st.selectedRow;
  const locked = st.loopRunning; // 循环发送运行中：条目禁止编辑
  list.innerHTML = "";
  items.forEach((it, i) => {
    const row = document.createElement("div");
    row.className = "multi-row" + (selectedRow === i ? " selected" : "");

    const btnSend = document.createElement("button");
    btnSend.className = "btn small";
    btnSend.textContent = "发送";
    btnSend.disabled = locked;
    btnSend.onclick = (e) => {
      e.stopPropagation();
      selectRow(i);
      doSendText(it.content);
    };

    const dot = document.createElement("span");
    dot.className = "sel-dot";
    dot.textContent = selectedRow === i ? "●" : "○";
    dot.title = "选中";
    dot.onclick = (e) => {
      e.stopPropagation();
      selectRow(selectedRow === i ? -1 : i);
    };

    // 批量发送勾选框
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = it.checked !== false;
    chk.title = "勾选后参与批量/循环发送";
    chk.disabled = locked;
    chk.onclick = (e) => e.stopPropagation();
    chk.onchange = () => { it.checked = chk.checked; saveItems(); };

    const idx = document.createElement("span");
    idx.className = "idx";
    idx.textContent = String(i + 1).padStart(2, "0");

    const content = document.createElement("input");
    content.type = "text";
    content.className = "content";
    content.value = it.content;
    content.placeholder = "发送内容";
    content.disabled = locked;
    // 阻止冒泡：否则 row.onclick → renderMulti 重建 DOM 导致输入框瞬间失焦
    content.onclick = (e) => e.stopPropagation();
    content.oninput = () => { it.content = content.value; saveItems(); };

    const ms = document.createElement("input");
    ms.type = "text";
    ms.className = "ms";
    ms.value = it.ms;
    ms.title = "发送间隔(ms)";
    ms.disabled = locked;
    ms.onclick = (e) => e.stopPropagation();
    ms.oninput = () => { it.ms = parseInt(ms.value, 10) || 1000; saveItems(); };

    const comment = document.createElement("input");
    comment.type = "text";
    comment.className = "comment";
    comment.value = it.comment;
    comment.placeholder = "注释";
    comment.disabled = locked;
    comment.onclick = (e) => e.stopPropagation();
    comment.oninput = () => { it.comment = comment.value; saveItems(); };

    const del = document.createElement("button");
    del.className = "btn-del";
    del.textContent = "×";
    del.title = "删除";
    del.disabled = locked;
    del.onclick = (e) => {
      e.stopPropagation();
      items.splice(i, 1);
      if (st.selectedRow >= i) st.selectedRow--;
      saveItems();
      renderMulti();
    };

    row.append(btnSend, chk, dot, idx, content, ms, comment, del);
    row.onclick = () => selectRow(i);
    list.appendChild(row);
  });
}

function selectRow(i) {
  const st = S();
  if (st.selectedRow === i) return; // 选中未变化时不重渲染，避免打断输入框焦点
  st.selectedRow = i;
  renderMulti();
}

$("btn-multi-add").onclick = () => {
  const st = S();
  st.items.push({ content: "", ms: 1000, comment: "", checked: true });
  st.selectedRow = st.items.length - 1;
  saveItems();
  renderMulti();
};
$("btn-multi-del").onclick = () => {
  const st = S();
  const kept = st.items.filter((it) => it.checked === false);
  const removed = st.items.length - kept.length;
  if (removed === 0) {
    appendLine("err", nowStr(), "删除选中：没有勾选任何条目（勾选框打勾的行会被删除）");
    return;
  }
  st.items = kept;
  st.selectedRow = -1;
  saveItems();
  renderMulti();
};
$("btn-multi-clear").onclick = () => {
  const st = S();
  st.items = [];
  st.selectedRow = -1;
  stopLoop();
  saveItems();
  renderMulti();
};

$("btn-multi-load").onclick = () => $("multi-file").click();
$("multi-file").onchange = () => {
  const file = $("multi-file").files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const loaded = [];
    for (const raw of String(reader.result).split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const [content, ms, comment = ""] = line.split("\t");
      if (content) loaded.push({ content, ms: parseInt(ms, 10) || 1000, comment, checked: true });
    }
    if (loaded.length === 0) {
      appendLine("err", nowStr(), "加载失败：文件格式应为每行「内容<TAB>间隔ms<TAB>注释」");
    } else {
      const st = S();
      st.items = loaded;
      st.selectedRow = -1;
      saveItems();
      renderMulti();
      appendLine("info", nowStr(), `已加载 ${loaded.length} 条发送记录`);
    }
  };
  reader.readAsText(file, "utf-8");
  $("multi-file").value = "";
};

$("btn-multi-save").onclick = async () => {
  const text = S().items.map((it) => `${it.content}\t${it.ms}\t${it.comment}`).join("\n");
  try {
    const path = await invoke("save_recv_file", {
      content: text,
      defaultName: "send_list.txt",
      title: "保存发送列表",
    });
    if (path) appendLine("info", nowStr(), `发送列表已保存：${path}`);
  } catch (e) {
    appendLine("err", nowStr(), `保存失败：${e}`);
  }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 循环发送：只发勾选且有内容的行，每条发送后的延时 = 行内间隔ms
// 运行期间锁定多条发送区的其他按钮和条目编辑，仅「停止循环」可用
const MULTI_TOOLBAR_BTNS = ["btn-multi-add", "btn-multi-del", "btn-multi-clear", "btn-multi-load", "btn-multi-save", "btn-multi-batch"];

function setMultiLock(locked) {
  for (const id of MULTI_TOOLBAR_BTNS) $(id).disabled = locked;
  renderMulti();
}

async function loopSend(targets, slot) {
  let i = 0;
  while (slots[slot].loopRunning && targets.length > 0) {
    if (!slots[slot].opened) {
      appendLine("err", nowStr(), "连接已断开，循环发送停止", slot);
      stopLoop(slot);
      return;
    }
    if (i >= targets.length) i = 0;
    const ok = await doSendText(targets[i].content, slot);
    if (!ok) {
      stopLoop(slot);
      return;
    }
    const delay = targets[i].ms > 0 ? targets[i].ms : 1000;
    await sleep(Math.max(10, delay));
    i++;
  }
}

function stopLoop(slot = activeSlot) {
  slots[slot].loopRunning = false;
  if (slot === activeSlot) {
    $("btn-multi-loop").textContent = "循环发送";
    setMultiLock(false);
  }
}

$("btn-multi-loop").onclick = () => {
  const st = S();
  const slot = activeSlot;
  if (st.loopRunning) {
    stopLoop(slot);
    return;
  }
  const targets = st.items.filter((it) => it.checked !== false && it.content !== "");
  if (targets.length === 0) {
    appendLine("err", nowStr(), "循环发送：没有勾选任何有内容的条目", slot);
    return;
  }
  if (!st.opened) {
    appendLine("err", nowStr(), "请先打开连接再启动循环发送", slot);
    return;
  }
  st.loopRunning = true;
  $("btn-multi-loop").textContent = "停止循环";
  setMultiLock(true);
  appendLine("info", nowStr(), `循环发送已启动：${targets.length} 条，发送中其他条目已锁定`, slot);
  loopSend(targets, slot);
};

// 批量发送：按顺序发送所有勾选的行，行间隔 = 每条自己的间隔（作用于启动时选中的窗口）
let batchRunning = false;
async function batchSend() {
  const slot = activeSlot;
  const st = slots[slot];
  const targets = st.items.filter((it) => it.checked !== false && it.content !== "");
  if (targets.length === 0) {
    appendLine("err", nowStr(), "批量发送：没有勾选任何有内容的条目", slot);
    return;
  }
  if (!st.opened) {
    appendLine("err", nowStr(), "请先打开连接再批量发送", slot);
    return;
  }
  batchRunning = true;
  $("btn-multi-batch").textContent = "发送中…";
  appendLine("info", nowStr(), `批量发送 ${targets.length} 条`, slot);
  for (let i = 0; i < targets.length && batchRunning; i++) {
    const ok = await doSendText(targets[i].content, slot);
    if (!ok) break;
    if (i < targets.length - 1) {
      const delay = targets[i].ms > 0 ? targets[i].ms : 1000;
      await sleep(Math.max(10, delay));
    }
  }
  batchRunning = false;
  $("btn-multi-batch").textContent = "批量发送";
}
$("btn-multi-batch").onclick = () => {
  if (!batchRunning) batchSend();
};

// ---------------------------------------------------------------- 多窗口管理

// 创建单个接收窗格（含点击选中逻辑）
function makePane(i) {
  const pane = document.createElement("div");
  pane.className = "recv-pane" + (i === activeSlot ? " active" : "");
  pane.dataset.slot = String(i);
  pane.innerHTML = `
    <div class="pane-head">
      <span class="pane-name">窗口 ${i + 1}</span>
      <span class="pane-counts"><span class="counter rx rx-count">接收: 0 字节</span><span class="counter tx tx-count">发送: 0 字节</span></span>
      <span class="pane-state"></span>
    </div>
    <div class="recv-area"></div>`;
  // 点击窗格任意位置（含接收区）选中该窗口，含状态栏、参数区、发送区一并切换。
  // 用 click 而非 mousedown：在接收区拖拽选文本时 mousedown/mouseup 目标不同，不会触发 click，
  // 因此文本选择不受影响；已是选中窗口时 selectSlot 内部直接返回，也不会打断选择。
  pane.addEventListener("click", () => selectSlot(i));
  return pane;
}

// 创建分割条并绑定拖动。dir='v' 改列比例(col)，dir='h' 改行比例(row)
function makeSplitter(dir) {
  const sp = document.createElement("div");
  sp.className = "pane-splitter " + dir;
  sp.title = dir === "v" ? "拖动调整左右窗口宽度" : "拖动调整上下窗口高度";
  sp.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation(); // 避免触发窗格选中
    const key = dir === "v" ? "col" : "row";
    const startPos = dir === "v" ? e.clientX : e.clientY;
    const startRatio = splitRatio[key];
    const total = dir === "v" ? recvPanes.clientWidth : recvPanes.clientHeight;
    if (total <= 0) return;
    sp.classList.add("dragging");
    document.body.classList.add("pane-resizing", dir);

    const onMove = (ev) => {
      const cur = dir === "v" ? ev.clientX : ev.clientY;
      let r = startRatio + (cur - startPos) / total;
      r = Math.min(0.85, Math.max(0.15, r));
      splitRatio[key] = r;
      applySplitRatios();
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      sp.classList.remove("dragging");
      document.body.classList.remove("pane-resizing", "col", "row");
      saveSplitRatio();
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
  return sp;
}

// 把比例写入 grid 的 fr 变量
function applySplitRatios() {
  recvPanes.style.setProperty("--c0", splitRatio.col.toFixed(4) + "fr");
  recvPanes.style.setProperty("--c1", (1 - splitRatio.col).toFixed(4) + "fr");
  recvPanes.style.setProperty("--r0", splitRatio.row.toFixed(4) + "fr");
  recvPanes.style.setProperty("--r1", (1 - splitRatio.row).toFixed(4) + "fr");
}

// 生成 N 个接收窗格（N = viewCount）+ 可拖动分割条
function renderPanes() {
  recvPanes.innerHTML = "";
  recvPanes.className = "panes-" + viewCount;
  applySplitRatios();

  const place = (el, col, row) => {
    el.style.gridColumn = col;
    el.style.gridRow = row;
    recvPanes.appendChild(el);
  };
  if (viewCount === 1) {
    place(makePane(0), "1", "1");
  } else if (viewCount === 2) {
    place(makePane(0), "1", "1");
    place(makeSplitter("v"), "2", "1");
    place(makePane(1), "3", "1");
  } else { // 4 窗口：上排 0|1，下排 2|3，中间横分割条跨整行
    place(makePane(0), "1", "1");
    place(makeSplitter("v"), "2", "1");
    place(makePane(1), "3", "1");
    place(makeSplitter("h"), "1 / span 3", "2");
    place(makePane(2), "1", "3");
    place(makeSplitter("v"), "2", "3");
    place(makePane(3), "3", "3");
  }
  for (let i = 0; i < viewCount; i++) {
    renderRecvPane(i);
    updateCounters(i);
    updatePaneHead(i);
  }
}

function updatePaneHead(slot) {
  const pane = recvPanes.querySelector(`.recv-pane[data-slot="${slot}"]`);
  if (!pane) return;
  const st = slots[slot];
  const state = pane.querySelector(".pane-state");
  state.textContent = st.opened ? (st.desc || "已连接") : "未连接";
  state.className = "pane-state " + (st.opened ? "on" : "off");
  pane.classList.toggle("active", slot === activeSlot);
}

// 切换选中窗口：保存当前 DOM 状态 → 切换 activeSlot → 加载目标窗口状态到 DOM
function selectSlot(slot) {
  if (slot < 0 || slot >= viewCount || slot === activeSlot) return;
  captureActiveDOM();
  activeSlot = slot;
  localStorage.setItem("active_slot", String(slot));
  applySlotToDOM(slot);
  renderPanes();
  refreshActiveUI();
  renderMulti();
}

// 把发送区/显示区控件的当前 DOM 值实时同步到指定窗口状态（切换窗口与控件变动都调用）
function syncSendOpts(slot = activeSlot) {
  const st = slots[slot];
  const o = st.opts;
  st.sendText = sendInput.value;
  o.hexSend = $("chk-hex-send").checked;
  o.newline = $("chk-newline").checked;
  o.newlineType = $("sel-newline").value;
  o.checksum = $("sel-checksum").value;
  o.stopDisplay = $("chk-stop-display").checked;
  o.hexDisplay = $("chk-hex-display").checked;
  o.showMeta = $("chk-show-meta").checked;
  o.periodicMs = $("periodic-ms").value;
  // periodic 的启停由 chk-periodic.onchange 管理（写入 o.periodic 并操作 timer），这里不重复处理
}

// 把当前 DOM 控件值保存到当前窗口状态
function captureActiveDOM() {
  captureParams(activeSlot);
  syncSendOpts(activeSlot);
  saveOpts();
}

// 把某窗口保存的状态加载到 DOM 控件
function applySlotToDOM(slot) {
  const st = slots[slot];
  const o = st.opts;
  applyParams(slot);
  sendInput.value = st.sendText;
  $("chk-hex-send").checked = o.hexSend;
  $("chk-newline").checked = o.newline;
  $("sel-newline").value = o.newlineType;
  $("sel-checksum").value = o.checksum;
  $("chk-stop-display").checked = o.stopDisplay;
  $("chk-hex-display").checked = o.hexDisplay;
  $("chk-show-meta").checked = o.showMeta !== false;
  $("periodic-ms").value = o.periodicMs;
  // 参数组显隐跟随该窗口的类型
  const kind = st.params["sel-kind"] || selKind.value;
  showKindParams(kind);
}

function showKindParams(kind) {
  document.querySelectorAll(".kind-params").forEach((el) => (el.hidden = false));
  document.querySelector(".serial-params").hidden = kind !== "serial";
  document.querySelector(".tcpclient-params").hidden = kind !== "tcp_client";
  document.querySelector(".tcpserver-params").hidden = kind !== "tcp_server";
  document.querySelector(".udp-params").hidden = kind !== "udp";
  updateKindHint();
}

// 刷新当前选中窗口相关的 UI（按钮文案、状态栏、窗格标题）
function refreshOpenBtn() {
  const kind = selKind.value;
  btnOpen.textContent = S().opened ? (kind === "serial" ? "关闭串口" : "断开") : kind === "serial" ? "打开串口" : "连接";
  btnOpen.classList.toggle("open", S().opened);
}
function refreshActiveUI() {
  refreshOpenBtn();
  updatePaneHead(activeSlot);
  const st = S();
  if (st.opened) {
    setStatus(`已打开 ${st.desc}`, "on");
  } else if (st.statusErr) {
    setStatus(st.statusErr, "err");
  } else {
    setStatus("未连接", "off");
  }
  udpPeer.hidden = !st.udpPeer;
  if (st.udpPeer) udpPeer.textContent = `最近来源: ${st.udpPeer}`;
  $("btn-multi-loop").textContent = st.loopRunning ? "停止循环" : "循环发送";
  setMultiLock(st.loopRunning);
  $("chk-periodic").checked = st.opts.periodic;
}

// 界面菜单：设置 1/2/4 个窗口
function setViewCount(n) {
  if (![1, 2, 4].includes(n)) return;
  captureActiveDOM();
  viewCount = n;
  localStorage.setItem("view_count", String(n));
  if (activeSlot >= viewCount) {
    activeSlot = viewCount - 1;
    localStorage.setItem("active_slot", String(activeSlot));
    applySlotToDOM(activeSlot);
  }
  renderPanes();
  refreshActiveUI();
  renderMulti();
  $("menu-view").querySelectorAll(".menu-entry").forEach((el) => el.classList.toggle("checked", el.id === "view-" + n));
}
// 界面下拉菜单开关
const menuView = $("menu-view"), viewMenu = $("view-menu");
menuView.addEventListener("click", (e) => {
  if (e.target.closest("#view-menu")) return;
  viewMenu.hidden = !viewMenu.hidden;
});
document.addEventListener("click", (e) => {
  if (!menuView.contains(e.target)) viewMenu.hidden = true;
});
for (const n of [1, 2, 4]) $("view-" + n).onclick = () => { setViewCount(n); viewMenu.hidden = true; };

// ---------------------------------------------------------------- 初始化
for (const b of BAUDS) {
  const opt = document.createElement("option");
  opt.value = b;
  opt.textContent = b;
  if (b === 115200) opt.selected = true;
  $("sel-baud").appendChild(opt);
}
// 恢复当前窗口保存的参数（先恢复类型切换参数组显隐，再填其余字段）
applySlotToDOM(activeSlot);
showKindParams(selKind.value);
// 发送/显示选项变化时实时同步到当前窗口状态并持久化，避免状态对象停留在切换窗口时的旧快照
for (const id of ["chk-hex-send", "chk-newline", "sel-newline", "sel-checksum", "chk-stop-display", "chk-hex-display", "chk-show-meta", "periodic-ms"]) {
  $(id).addEventListener("change", () => {
    syncSendOpts(activeSlot);
    saveOpts();
    // 显示类选项切换时立即重渲染当前窗口接收区（时标/Hex 显示）
    if (id === "chk-show-meta" || id === "chk-hex-display") renderRecvPane(activeSlot);
  });
}
sendInput.addEventListener("input", () => { slots[activeSlot].sendText = sendInput.value; });
$("connbar").addEventListener("change", () => {
  captureParams(activeSlot);
  // 类型切换时同步参数组显隐与按钮文案
  showKindParams(selKind.value);
  refreshOpenBtn();
});
refreshPorts();
invoke("local_ips").then((ips) => {
  for (const selId of ["sel-local-ip", "sel-udp-local-ip"]) {
    const sel = $(selId);
    sel.innerHTML = "";
    const add = (v, t) => {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = t ?? v;
      sel.appendChild(o);
    };
    add("0.0.0.0", "0.0.0.0（自动/所有网卡）");
    add("127.0.0.1", "127.0.0.1（仅本机）");
    for (const ip of ips) add(ip, `${ip}（本机网卡）`);
    // 填充后恢复当前窗口保存的网卡选择
    const saved = slots[activeSlot].params[selId];
    if (saved && [...sel.options].some((o) => o.value === saved)) sel.value = saved;
  }
}).catch(() => {});
renderPanes();
renderMulti();
refreshActiveUI();
setViewCount(viewCount); // 设置菜单选中标记（内部会再次渲染，无副作用）

// ---------------------------------------------------------------- 多条发送面板：拖拽宽度 + 显示/隐藏
const rightPanel = $("right");
const resizer = document.createElement("div");
resizer.id = "right-resizer";
resizer.title = "拖动调整面板宽度";
rightPanel.appendChild(resizer);

const savedWidth = parseInt(localStorage.getItem("right_panel_width"), 10);
if (savedWidth >= 240 && savedWidth <= 640) rightPanel.style.width = savedWidth + "px";

let resizing = false;
resizer.addEventListener("mousedown", (e) => {
  resizing = true;
  resizer.classList.add("dragging");
  document.body.style.cursor = "col-resize";
  document.body.style.userSelect = "none";
  e.preventDefault();
});
document.addEventListener("mousemove", (e) => {
  if (!resizing) return;
  const w = Math.min(640, Math.max(240, window.innerWidth - e.clientX));
  rightPanel.style.width = w + "px";
});
document.addEventListener("mouseup", () => {
  if (!resizing) return;
  resizing = false;
  resizer.classList.remove("dragging");
  document.body.style.cursor = "";
  document.body.style.userSelect = "";
  localStorage.setItem("right_panel_width", String(rightPanel.offsetWidth));
});

const btnToggle = $("btn-toggle-right");
function setPanelHidden(hidden) {
  document.body.classList.toggle("right-hidden", hidden);
  btnToggle.textContent = "«»";
  btnToggle.title = hidden ? "显示多条字符串发送区" : "隐藏多条字符串发送区";
  btnToggle.classList.toggle("panel-off", hidden);
  localStorage.setItem("right_panel_hidden", hidden ? "1" : "0");
}
btnToggle.onclick = () => setPanelHidden(!document.body.classList.contains("right-hidden"));
setPanelHidden(localStorage.getItem("right_panel_hidden") === "1");

// ---------------------------------------------------------------- 发送区高度拖拽
const sendResizer = $("send-resizer");
let sendResizeStart = null;
sendResizer.addEventListener("mousedown", (e) => {
  sendResizeStart = { y: e.clientY, h: sendInput.offsetHeight };
  sendResizer.classList.add("dragging");
  document.body.style.cursor = "row-resize";
  document.body.style.userSelect = "none";
  e.preventDefault();
});
document.addEventListener("mousemove", (e) => {
  if (!sendResizeStart) return;
  const h = Math.max(40, Math.min(window.innerHeight - 320, sendResizeStart.h + (sendResizeStart.y - e.clientY)));
  sendInput.style.height = h + "px";
});
document.addEventListener("mouseup", () => {
  if (!sendResizeStart) return;
  sendResizeStart = null;
  sendResizer.classList.remove("dragging");
  document.body.style.cursor = "";
  document.body.style.userSelect = "";
  localStorage.setItem("send_input_height", String(sendInput.offsetHeight));
});
const savedSendH = parseInt(localStorage.getItem("send_input_height"), 10);
if (savedSendH >= 40 && savedSendH <= 800) sendInput.style.height = savedSendH + "px";

// 校验/换行选项已纳入按窗口持久化（slot_opts），不再使用旧的全局 send_checksum/send_newline
