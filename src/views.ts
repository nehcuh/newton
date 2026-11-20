import { WorkspaceLeaf } from "obsidian";
import type NewtonPlugin from "./main";
import { ChatView, CHAT_VIEW_TYPE } from "./chat";
import type { NewtonLLM } from "./types";

export const CHAT_VIEW = {
  type: CHAT_VIEW_TYPE,
  factory: (leaf: WorkspaceLeaf, plugin: NewtonPlugin, llm: NewtonLLM) =>
    new ChatView(leaf, plugin, llm),
};

export async function activateChatView(plugin: NewtonPlugin): Promise<ChatView | null> {
  const { workspace } = plugin.app;
  let leaf: WorkspaceLeaf | null = null;
  const existing = workspace.getLeavesOfType(CHAT_VIEW_TYPE);
  if (existing.length) leaf = existing[0];
  else {
    leaf = workspace.getRightLeaf(false);
    await leaf?.setViewState({ type: CHAT_VIEW_TYPE, active: true });
  }
  if (!leaf) return null;
  workspace.revealLeaf(leaf);
  return leaf.view instanceof ChatView ? leaf.view : null;
}
