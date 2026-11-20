// 工作区上下文（每轮注入系统提示）：打开的标签页 + 活动文件 + 开头摘录。
// 用户说「这篇笔记 / 当前文件」时模型直接对准目标，不必让用户贴路径。
export const WS_CTX_CAPS = { maxTabs: 10, excerpt: 600 } as const;

export interface WorkspaceSnapshot {
  /** 打开的 markdown 标签路径（按 leaf 顺序） */
  openPaths: string[];
  /** 活动文件路径 */
  activePath: string | null;
  /** 活动文件开头原文（含 frontmatter） */
  excerpt: string;
}

export function formatWorkspaceContext(s: WorkspaceSnapshot): string {
  if (!s.openPaths.length && !s.activePath) return "";
  const lines: string[] = ["当前工作区状态（每轮自动提供）："];
  if (s.openPaths.length) {
    lines.push(`打开的标签页（${s.openPaths.length}）:`);
    for (const p of s.openPaths.slice(0, WS_CTX_CAPS.maxTabs)) lines.push(`- ${p === s.activePath ? "【活动】" : ""}${p}`);
  }
  if (s.activePath) {
    lines.push(`活动文件：${s.activePath}`);
    const flat = s.excerpt.replace(/\s+/g, " ").trim();
    if (flat) lines.push(`活动文件开头摘录：${flat.slice(0, WS_CTX_CAPS.excerpt)}${flat.length > WS_CTX_CAPS.excerpt ? "…" : ""}`);
  }
  lines.push(`用户说「这篇笔记」「当前文件」即指活动文件。`);
  return lines.join("\n");
}
