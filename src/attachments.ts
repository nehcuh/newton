// 附件解析（移植自 cmspark 的纯前端链路）：
// 图片 → dataUrl（超大 canvas 降尺度）；PDF → dataUrl（Anthropic document block /
// Responses input_file 直读）；文本类 → 内容内联。base64 只留内存，持久化时剥离。
export interface Attachment {
  name: string;
  mime: string;
  kind: "image" | "pdf" | "text";
  /** 完整 dataUrl（image/pdf）。仅内存持有；持久化与窗口外发送时剥离 */
  dataUrl?: string;
  /** text 类附件正文（发送时内联） */
  text?: string;
  bytes: number;
  /** 来源标记："vault" = read_attachment 从库内读回（会话聚合时不得盖过用户贴入的同名文件） */
  source?: "vault";
}

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_PDF_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_CHARS = 50_000;
const MAX_EDGE = 2048;

export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

export function kindOf(mime: string, name: string): Attachment["kind"] | null {
  if (mime.startsWith("image/")) return "image";
  if (mime === "application/pdf" || name.toLowerCase().endsWith(".pdf")) return "pdf";
  if (
    mime.startsWith("text/") ||
    /\.(md|txt|csv|json|log|yml|yaml|ts|js|py|sh)$/i.test(name)
  )
    return "text";
  return null;
}

function readAsDataUrl(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error(`读取失败: ${f.name}`));
    r.readAsDataURL(f);
  });
}

function readAsText(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error(`读取失败: ${f.name}`));
    r.readAsText(f);
  });
}

/** 超大/超边图片 canvas 降尺度重编码（GIF 动图透传，压缩会丢帧）。
 *  返回 [dataUrl, mime]：重编码为 jpeg（先铺白底防透明区变黑），mime 随之更新。 */
async function shrinkImage(dataUrl: string): Promise<[string, string]> {
  if (dataUrl.startsWith("data:image/gif")) return [dataUrl, "image/gif"];
  const img = new Image();
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("图片解码失败"));
    img.src = dataUrl;
  });
  const tooBig = Math.max(img.width, img.height) > MAX_EDGE;
  const bytes = Math.ceil((dataUrl.length - dataUrl.indexOf(",")) * 0.75);
  if (!tooBig && bytes <= MAX_IMAGE_BYTES) return [dataUrl, ""];
  const scale = tooBig ? MAX_EDGE / Math.max(img.width, img.height) : 1;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("画布初始化失败");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return [canvas.toDataURL("image/jpeg", 0.85), "image/jpeg"];
}

export async function fileToAttachment(f: File): Promise<Attachment> {
  const kind = kindOf(f.type, f.name);
  if (!kind) throw new Error(`不支持的附件类型: ${f.name}（支持 图片 / PDF / 文本类）`);
  if (kind === "pdf" && f.size > MAX_PDF_BYTES) throw new Error(`PDF 超过 ${humanSize(MAX_PDF_BYTES)}: ${f.name}`);
  if (kind === "text") {
    const text = (await readAsText(f)).slice(0, MAX_TEXT_CHARS);
    return { name: f.name, mime: f.type || "text/plain", kind, text, bytes: f.size };
  }
  const raw = await readAsDataUrl(f);
  let dataUrl = raw;
  let mime = f.type;
  if (kind === "image") {
    [dataUrl, mime] = await shrinkImage(raw);
    if (!mime) mime = f.type;
  }
  return { name: f.name, mime, kind, dataUrl, bytes: f.size };
}

/** 持久化/窗口外剥离：只留 meta，防 data.json 与请求体膨胀。 */
export function stripAttachment(a: Attachment): Attachment {
  return { name: a.name, mime: a.mime, kind: a.kind, bytes: a.bytes };
}

/** dataUrl → 字节（vault.createBinary 需要 ArrayBuffer；atob 走二进制串防多字节字符错位）。 */
export function dataUrlToBytes(dataUrl: string): Uint8Array {
  const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 字节 → dataUrl（read_attachment 读库内文件回喂多模态输入）。 */
export function bytesToDataUrl(bytes: Uint8Array, mime: string): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return `data:${mime};base64,${btoa(bin)}`;
}

/** 按扩展名猜 mime（库内附件没有 mime 来源）。 */
export function guessMime(name: string): string {
  const ext = name.toLowerCase().replace(/^.*\./, "");
  if (["png", "image/png"].includes(ext)) return "image/png";
  if (["jpg", "jpeg"].includes(ext)) return "image/jpeg";
  if (ext === "gif") return "image/gif";
  if (ext === "webp") return "image/webp";
  if (ext === "svg") return "image/svg+xml";
  if (ext === "pdf") return "application/pdf";
  if (["txt", "md", "csv", "json", "log", "yml", "yaml", "ts", "js", "py", "sh"].includes(ext)) return "text/plain";
  return "application/octet-stream";
}
