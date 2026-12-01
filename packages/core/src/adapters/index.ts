import type { AgentId } from '../model.js';
import { antigravityAdapter } from './antigravity.js';
import { claudeAdapter } from './claude.js';
import { codexAdapter } from './codex.js';
import { geminiAdapter } from './gemini.js';
import type { AgentAdapter } from './types.js';

export function adapters(): Record<AgentId, AgentAdapter> {
  return { claude: claudeAdapter, antigravity: antigravityAdapter, codex: codexAdapter, gemini: geminiAdapter };
}
