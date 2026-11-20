// LLM 客户端：Anthropic Messages API、OpenAI 兼容 chat/completions、OpenAI Responses API 三协议。
import type { Attachment } from "./attachments";

export type Provider = "anthropic" | "openai" | "openai-responses";

export interface LLMConfig {
  provider: Provider;
  baseURL: string;
  apiKey: string;
  model: string;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  ts?: number;
  attachments?: Attachment[];
}

export function chat(cfg: LLMConfig, system: string, messages: ChatMessage[], maxTokens = 4096): Promise<string> {
  if (!cfg.apiKey) return Promise.reject(new Error("未配置 API Key（设置 → Newton）"));
  if (cfg.provider === "anthropic") return anthropicChat(cfg, system, messages, maxTokens);
  if (cfg.provider === "openai-responses") return openaiResponsesChat(cfg, system, messages, maxTokens);
  return openaiChat(cfg, system, messages, maxTokens);
}

/** 消息 → 各协议的多模态 content（无附件时返回纯 string，保持旧格式省字节）。
 *  窗口外/持久化后只剩 meta 的附件 → 文本占位；PDF 在 chat/completions 无原生
 *  通道 → 追加降级说明让模型如实告知。文本附件始终内联（<attachment> 包裹，
 *  名字标注便于模型引用且与用户输入隔离）。 */
export function buildContent(m: ChatMessage, provider: Provider): string | Array<Record<string, unknown>> {
  const atts = m.attachments ?? [];
  let text = m.content;
  const blocks: Array<Record<string, unknown>> = [];
  for (const a of atts) {
    if (a.kind === "text" && a.text) {
      text += `\n\n<attachment name="${a.name}">\n${a.text}\n</attachment>`;
    } else if (!a.dataUrl) {
      text += `\n[附件已省略: ${a.name}]`;
    } else if (a.kind === "pdf" && provider === "openai") {
      text += `\n[PDF 附件 ${a.name} 在 chat/completions 协议下不可读——请如实告知用户，换 Anthropic 或 Responses 协议可读]`;
    }
  }
  for (const a of atts) {
    if (!a.dataUrl) continue;
    const data = a.dataUrl.slice(a.dataUrl.indexOf(",") + 1);
    if (a.kind === "image") {
      if (provider === "anthropic") {
        blocks.push({ type: "image", source: { type: "base64", media_type: a.mime || "image/png", data } });
      } else if (provider === "openai-responses") {
        blocks.push({ type: "input_image", image_url: a.dataUrl });
      } else {
        blocks.push({ type: "image_url", image_url: { url: a.dataUrl } });
      }
    } else if (a.kind === "pdf") {
      if (provider === "anthropic") {
        blocks.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data } });
      } else if (provider === "openai-responses") {
        blocks.push({ type: "input_file", file_data: a.dataUrl, filename: a.name });
      }
    }
  }
  if (!blocks.length) return text;
  const textType = provider === "openai-responses" ? "input_text" : "text";
  return [{ type: textType, text }, ...blocks];
}

async function anthropicChat(cfg: LLMConfig, system: string, messages: ChatMessage[], maxTokens: number): Promise<string> {
  const base = (cfg.baseURL || "https://api.anthropic.com").replace(/\/+$/, "");
  const res = await requestUrlFetch(`${base}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": cfg.apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: cfg.model,
      system,
      messages: messages.map((m) => ({ role: m.role, content: buildContent(m, "anthropic") })),
      max_tokens: maxTokens,
    }),
  });
  const data = JSON.parse(res);
  const text = (data.content ?? []).map((b: { text?: string }) => b.text ?? "").join("");
  if (!text) throw new Error(`Anthropic 响应异常: ${res.slice(0, 300)}`);
  return text;
}

async function openaiChat(cfg: LLMConfig, system: string, messages: ChatMessage[], maxTokens: number): Promise<string> {
  const base = (cfg.baseURL || "https://api.openai.com/v1").replace(/\/+$/, "");
  const res = await requestUrlFetch(`${base}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      messages: [
        { role: "system", content: system },
        ...messages.map((m) => ({ role: m.role, content: buildContent(m, "openai") })),
      ],
      max_tokens: maxTokens,
    }),
  });
  const data = JSON.parse(res);
  const text = data.choices?.[0]?.message?.content;
  if (typeof text !== "string") throw new Error(`OpenAI 兼容响应异常: ${res.slice(0, 300)}`);
  return text;
}

/** Responses 响应正文抽取（纯函数，供测试）：兼容 output_text 字段、message/content[].output_text、
 * text 型 content、字符串 content、role=assistant 兜底——推理模型偶发返回 completed 但零正文，
 * 抽取宁可宽容；抽不出空串由调用方重试/报诊断错误。 */
export function extractResponsesText(data: unknown): string {
  if (!data || typeof data !== "object") return "";
  const j = data as {
    output_text?: unknown;
    output?: Array<{ type?: unknown; role?: unknown; content?: unknown }>;
  };
  if (typeof j.output_text === "string" && j.output_text.trim()) return j.output_text;
  const items = Array.isArray(j.output) ? j.output : [];
  return items
    .filter((o) => o && (o.type === "message" || o.role === "assistant"))
    .flatMap((o) => {
      if (typeof o.content === "string") return [{ type: "text", text: o.content }];
      return Array.isArray(o.content) ? o.content : [];
    })
    .filter((c) => {
      const item = c as { type?: unknown; text?: unknown };
      return (item.type === "output_text" || item.type === "text") && typeof item.text === "string";
    })
    .map((c) => (c as { text: string }).text)
    .join("")
    .trim();
}

/** Responses API：{model, instructions, input[], max_output_tokens}；文本在 output[].content[].output_text。DeepSeek Responses（裸域名 base）同样兼容。 */
async function openaiResponsesChat(cfg: LLMConfig, system: string, messages: ChatMessage[], maxTokens: number): Promise<string> {
  const base = (cfg.baseURL || "https://api.openai.com/v1").replace(/\/+$/, "");
  const call = () =>
    requestUrlFetch(`${base}/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        instructions: system,
        input: messages.map((m) => ({ role: m.role, content: buildContent(m, "openai-responses") })),
        max_output_tokens: maxTokens,
      }),
    }).then((r) => JSON.parse(r) as Record<string, unknown>);

  let data = await call();
  let text = extractResponsesText(data);
  if (!text) {
    // 实测瞬时形态：status=completed 但无正文（推理模型偶发）——原样重试一次再放弃
    data = await call();
    text = extractResponsesText(data);
  }
  if (!text) {
    const brief = {
      status: data.status,
      incomplete_details: data.incomplete_details ?? null,
      output: Array.isArray(data.output) ? (data.output as Array<{ type?: unknown }>).map((o) => o?.type) : null,
      usage: data.usage ?? null,
    };
    throw new Error(`Responses 响应无正文（重试 1 次后仍空）: ${JSON.stringify(brief)}`);
  }
  return text;
}

/** 统一用 Obsidian requestUrl（绕 CORS，桌面+移动可用）。requestUrl 不可中止，
 * 弱网悬挂时靠超时释放调用方——否则池槽 / busy / 沉淀 running 标志会被永久占用。 */
const FETCH_TIMEOUT_MS = 120_000;

function requestUrlFetch(url: string, init: { method: string; headers: Record<string, string>; body: string | ArrayBuffer }): Promise<string> {
  // 延迟 require，避免打包分析期依赖
  const obsidian = require("obsidian") as { requestUrl: (r: unknown) => Promise<{ status: number; json: unknown; text: string }> };
  const p = obsidian
    .requestUrl({ url, method: init.method, headers: init.headers, body: init.body, throw: false })
    .then((r) => {
      if (r.status >= 400) throw new Error(`HTTP ${r.status}: ${String(r.text).slice(0, 300)}`);
      return typeof r.json === "object" && r.json !== null ? JSON.stringify(r.json) : String(r.text);
    });
  return Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`请求超时（${Math.round(FETCH_TIMEOUT_MS / 1000)}s）: ${url}`)), FETCH_TIMEOUT_MS)
    ),
  ]);
}

export function extractJson<T>(text: string): T {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fenced ? fenced[1] : text;
  const start = raw.search(/[[{]/);
  if (start < 0) throw new Error("响应中无 JSON");
  const open = raw[start];
  const close = open === "[" ? "]" : "}";
  const end = raw.lastIndexOf(close);
  if (end <= start) throw new Error("JSON 未闭合");
  return JSON.parse(raw.slice(start, end + 1)) as T;
}

export type SttStyle = "openai" | "deepseek";

export interface SttConfig {
  baseURL: string;
  apiKey: string;
  model: string;
  style?: SttStyle;
}

/** 录音转文字，两种接口风格：
 *  openai —— /audio/transcriptions，multipart model+language+file（whisper 系）；
 *  deepseek —— /v1/tools/asr，multipart 仅 file（16 位 PCM WAV / Ogg Opus），
 *  无 model/language 字段，语种自动检测，响应 {text}。 */
export async function transcribe(stt: SttConfig, audio: ArrayBuffer, mime: string, lang = "zh"): Promise<string> {
  if (!stt.apiKey) throw new Error("未配置语音转写");
  const style = stt.style ?? "openai";
  const boundary = "----bullai" + Date.now();
  let url: string;
  let fields: Array<[string, string]> = [];
  let fileName: string;
  if (style === "deepseek") {
    const base = (stt.baseURL || "https://api.deepseek.com").replace(/\/+$/, "").replace(/\/v1$/, "");
    url = `${base}/v1/tools/asr`;
    fileName = "audio.wav";
    mime = "audio/wav";
  } else {
    const base = (stt.baseURL || "https://api.openai.com/v1").replace(/\/+$/, "");
    url = `${base}/audio/transcriptions`;
    fields = [
      ["model", stt.model || "whisper-1"],
      ["language", lang],
    ];
    const ext = mime.includes("mp4") ? "mp4" : mime.includes("ogg") ? "ogg" : mime.includes("wav") ? "wav" : "webm";
    fileName = `audio.${ext}`;
  }
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const [k, v] of fields) {
    chunks.push(enc.encode(`--${boundary}\r\ncontent-disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  chunks.push(enc.encode(`--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${fileName}"\r\ncontent-type: ${mime}\r\n\r\n`));
  chunks.push(new Uint8Array(audio));
  chunks.push(enc.encode(`\r\n--${boundary}--\r\n`));
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const body = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    body.set(c, off);
    off += c.byteLength;
  }
  const obsidian = require("obsidian") as {
    requestUrl: (r: unknown) => Promise<{ status: number; text: string }>;
  };
  const r = await obsidian.requestUrl({
    url,
    method: "POST",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}`, authorization: `Bearer ${stt.apiKey}` },
    body: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
    throw: false,
  });
  if (r.status >= 400) {
    const hint = r.status === 404 ? `（端点 ${url} 不存在——检查 baseURL 与接口风格「${style}」是否匹配，DeepSeek 转写须选 deepseek 风格）` : "";
    throw new Error(`转写失败 HTTP ${r.status}${hint}: ${String(r.text).slice(0, 200)}`);
  }
  let text = "";
  try {
    text = (JSON.parse(r.text) as { text?: string }).text ?? "";
  } catch {
    text = r.text;
  }
  if (!text) throw new Error("转写返回空");
  return text.trim();
}
