import type { LLMConfig, SttConfig } from "./llm";

export interface NewtonLLM {
  cfg: LLMConfig;
  contextFiles: number;
  stt: SttConfig | null;
}
