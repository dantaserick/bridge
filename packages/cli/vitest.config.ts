import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 30000,
    hookTimeout: 30000,
    /**
     * Os testes da CLI sobem o core de verdade no mesmo processo, e a
     * varredura de uso começa junto. Sem isto ela leria o `~/.claude` e o
     * `~/.gemini/antigravity-cli` (0.22.0) reais de quem roda a suíte — o
     * `--rescan` contava os transcripts do `agy` da máquina. As pastas
     * apontadas NÃO existem: a varredura devolve vazio sem criar nada.
     * Quem precisa de transcript passa `claudeHome` pro `createCore`.
     */
    env: {
      BRIDGE_CLAUDE_HOME: join(tmpdir(), 'bridge-sem-transcripts-do-teste'),
      // As pastas em que o core GRAVA (o `hooks.json` do agy e a skill
      // `bridge-peer-review`), as mesmas do `packages/core/vitest.config.ts`:
      // um teste que suba o adaptador real nunca mexe na configuração da máquina.
      BRIDGE_GEMINI_CONFIG_DIR: join(tmpdir(), 'bridge-sem-gemini-config-teste'),
      BRIDGE_CLAUDE_CONFIG_DIR: join(tmpdir(), 'bridge-sem-claude-config-teste'),
      BRIDGE_ANTIGRAVITY_HOME: join(tmpdir(), 'bridge-sem-antigravity-home-teste'),
      // Nunca o `agy` REAL da máquina: caminho que não existe = "não tem agy".
      BRIDGE_ANTIGRAVITY_BIN: join(tmpdir(), 'bridge-sem-agy-teste', 'agy.exe'),
    },
  },
});
