// 语音输入三级降级：
// 1. 配置了 STT → HTTP 转写：openai 风格用 MediaRecorder(webm)+whisper；
//    deepseek 风格只收 16 位 PCM WAV / Ogg Opus，改走 AudioContext 直录 PCM + 前端编码 WAV
// 2. Mac 桌面未配置 → osascript 点击系统"开始听写…"菜单项（macOS 自动注入
//    每个应用的编辑菜单），文字经系统 IME 直接落进聚焦的输入框，零依赖零密钥；
//    需要 Obsidian 获得辅助功能权限
// 3. 其他环境（iPad WebView 无 SpeechRecognition）→ 系统听写指引
import { Platform } from "obsidian";
import { transcribe, type SttConfig } from "./llm";
import { downsample, encodeWav } from "./wav";

export interface Dictation {
  stop(): Promise<string>;
}

export const DICTATION_HINT =
  "系统听写启动失败：请在 系统设置 → 隐私与安全性 → 辅助功能 允许 Obsidian，或直接连按 fn 两下；iPad 用键盘麦克风键";

export function startDictation(stt: SttConfig | null, input: HTMLTextAreaElement | HTMLInputElement): Promise<Dictation> {
  if (stt) return (stt.style ?? "openai") === "deepseek" ? startWavDictation(stt) : startRecorderDictation(stt);
  if (Platform.isMacOS) return startSystemDictation(input);
  return startWebSpeechDictation();
}

async function startRecorderDictation(stt: SttConfig): Promise<Dictation> {
  const md = navigator.mediaDevices;
  if (!md || typeof MediaRecorder === "undefined") {
    throw new Error("此环境不支持录音——" + DICTATION_HINT);
  }
  const stream = await md.getUserMedia({ audio: true });
  const mime = MediaRecorder.isTypeSupported("audio/webm") ? "audio/webm" : "";
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };
  rec.start();
  let resolver: ((t: string) => void) | null = null;
  let rejecter: ((e: Error) => void) | null = null;
  const done = new Promise<string>((resolve, reject) => {
    resolver = resolve;
    rejecter = reject;
  });
  rec.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    try {
      const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
      const text = await transcribe(stt, await blob.arrayBuffer(), blob.type || "audio/webm");
      resolver?.(text);
    } catch (e) {
      rejecter?.(e as Error);
    }
  };
  rec.onerror = () => {
    stream.getTracks().forEach((t) => t.stop());
    rejecter?.(new Error("录音失败"));
  };
  return {
    stop: () => {
      rec.stop();
      return done;
    },
  };
}

// ---- DeepSeek 风格：AudioContext 直录 PCM → 16k 单声道 WAV ----

async function startWavDictation(stt: SttConfig): Promise<Dictation> {
  const md = navigator.mediaDevices;
  const AC = (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext);
  if (!md || !AC) throw new Error("此环境不支持录音——" + DICTATION_HINT);
  const stream = await md.getUserMedia({ audio: true });
  let ctx: AudioContext;
  try {
    ctx = new AC();
    // WKWebView 上 AudioContext 常以 suspended 启动且不自动恢复，不 resume 就采不到样
    if (ctx.state === "suspended") await ctx.resume();
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
    throw e;
  }
  const src = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  proc.onaudioprocess = (e: AudioProcessingEvent) => {
    chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
  };
  // ScriptProcessor 必须连到 destination 才触发采集；零增益防麦克风回放
  const sink = ctx.createGain();
  sink.gain.value = 0;
  src.connect(proc);
  proc.connect(sink);
  sink.connect(ctx.destination);
  return {
    stop: () =>
      new Promise<string>((resolve, reject) => {
        try {
          const rate = ctx.sampleRate;
          stream.getTracks().forEach((t) => t.stop());
          src.disconnect();
          proc.disconnect();
          sink.disconnect();
          void ctx.close();
          const total = chunks.reduce((n, c) => n + c.length, 0);
          if (!total) {
            reject(new Error("没有录到声音"));
            return;
          }
          const merged = new Float32Array(total);
          let off = 0;
          for (const c of chunks) {
            merged.set(c, off);
            off += c.length;
          }
          // 设备采样率可能低于 16k（蓝牙 HFP 8k）：目标取 min，头里写真实采样率，否则音高失真
          const target = Math.min(rate, 16000);
          const wav = encodeWav(downsample(merged, rate, target), target);
          const ab = wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength) as ArrayBuffer;
          transcribe(stt, ab, "audio/wav").then(resolve, reject);
        } catch (e) {
          reject(e as Error);
        }
      }),
  };
}

// ---- Mac 系统听写：菜单栏 UI 脚本 ----

// 在最前台应用的全部菜单里按前缀找菜单项（菜单项名随系统语言本地化，菜单栏
// 项名也一样，所以不按位置、按条目名前缀扫全部菜单最稳）。
const FIND_ITEM = `on findItem(prefixList)
  tell application "System Events"
    tell (first application process whose frontmost is true)
      repeat with mbi in menu bar items of menu bar 1
        try
          repeat with mi in menu items of (menu 1 of mbi)
            try
              set nm to name of mi
            on error
              set nm to ""
            end try
            repeat with pfx in prefixList
              if nm begins with pfx then return mi
            end repeat
          end repeat
        end try
      end repeat
    end tell
  end tell
  return missing value
end findItem`;

const START_SCRIPT = `on run
  set theItem to my findItem({"Start Dictation", "开始听写", "開始聽寫", "音声入力", "Diktat", "Dictée"})
  if theItem is not missing value then
    tell application "System Events" to click theItem
    return "started"
  end if
  -- 已在听写中（菜单项已变为停止）视为成功
  if (my findItem({"Stop Dictation", "停止听写", "停止聽寫", "Diktat beenden"})) is not missing value then return "already"
  error "dictation menu item not found"
end run
${FIND_ITEM}`;

const STOP_SCRIPT = `on run
  -- 用户可能已用 fn fn / Esc 停过：找不到停止项就静默收尾
  set theItem to my findItem({"Stop Dictation", "停止听写", "停止聽寫", "Diktat beenden"})
  if theItem is not missing value then
    tell application "System Events" to click theItem
  end if
  return ""
end run
${FIND_ITEM}`;

function runOsascript(script: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // 惰性 require：移动端无 Node 运行时，顶层引入会让整个插件加载失败
    const { execFile } = require("child_process") as typeof import("child_process");
    execFile("osascript", ["-e", script], { timeout: 10_000 }, (err, stdout) => {
      if (err) {
        const msg = String(err.message);
        // -1719/assistive access：辅助功能未授权；-1743/not authorized：Automation 被拒
        if (msg.includes("-1719") || msg.includes("assistive access") || msg.includes("-1743") || msg.includes("not authorized"))
          reject(new Error(DICTATION_HINT));
        else if (msg.includes("menu item not found"))
          reject(new Error("未找到听写菜单项（听写未开启，或系统语言未覆盖）——请在 系统设置 → 键盘 → 听写 中开启"));
        else reject(new Error("系统听写调用失败：" + msg.split("\n")[0]));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

async function startSystemDictation(input: HTMLTextAreaElement | HTMLInputElement): Promise<Dictation> {
  input.focus(); // 听写文字落在聚焦元素，先把光标放回输入框
  await runOsascript(START_SCRIPT);
  return {
    // 文字已由系统 IME 直接写进 textarea，无 transcript 可返回
    stop: () => runOsascript(STOP_SCRIPT),
  };
}

// ---- Web Speech（少数 WebView 可用，兜底尝试） ----

interface SREventLike {
  resultIndex: number;
  results: { [i: number]: { [j: number]: { transcript: string } } };
}
type SRConstructor = new () => {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: (e: SREventLike) => void;
  onend: () => void;
  onerror: () => void;
  start: () => void;
  stop: () => void;
};

function getSpeechRecognition(): SRConstructor | null {
  const w = window as unknown as { webkitSpeechRecognition?: unknown; SpeechRecognition?: unknown };
  return ((w.SpeechRecognition ?? w.webkitSpeechRecognition) as SRConstructor) ?? null;
}

function startWebSpeechDictation(): Promise<Dictation> {
  return new Promise((resolve, reject) => {
    const sr = getSpeechRecognition();
    if (!sr) {
      reject(new Error(DICTATION_HINT));
      return;
    }
    const rec = new sr();
    rec.lang = "zh-CN";
    rec.interimResults = false;
    rec.continuous = true;
    let buffer = "";
    let resolver: ((t: string) => void) | null = null;
    rec.onresult = (e) => {
      // continuous 模式下 e.results 是累积的，必须从 resultIndex 起遍历，否则重复拼接
      const results = e.results as unknown as ArrayLike<{ [j: number]: { transcript: string } }>;
      for (let i = e.resultIndex; i < results.length; i++) {
        const r = e.results[i] as unknown as ArrayLike<{ transcript: string }>;
        buffer += r[r.length - 1].transcript;
      }
    };
    rec.onerror = () => {
      resolver?.(buffer);
      resolver = null;
    };
    rec.onend = () => {
      resolver?.(buffer);
      resolver = null;
    };
    rec.start();
    resolve({
      stop: () =>
        new Promise<string>((res) => {
          resolver = res;
          rec.stop();
          setTimeout(() => {
            if (resolver) {
              res(buffer);
              resolver = null;
            }
          }, 3000);
        }),
    });
  });
}
