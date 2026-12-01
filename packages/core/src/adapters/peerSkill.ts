import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Onde o agy lê a configuração global (`hooks.json`, `skills/`). A variável
 * existe pra suíte (e só pra ela): nenhum teste pode tocar o `~/.gemini` real
 * de quem roda — o `vitest.config.ts` a aponta pra uma pasta temporária.
 * Função, não constante: o teste troca a variável entre um caso e outro.
 */
export function geminiConfigDir(): string {
  return process.env.BRIDGE_GEMINI_CONFIG_DIR ?? join(homedir(), '.gemini', 'config');
}

/**
 * O `~/.claude` onde o Claude Code procura skills do usuário — mesma razão da
 * variável. Sem ela, o `CLAUDE_CONFIG_DIR` do próprio Claude Code:
 * quem mudou a pasta dele espera a skill lá. Mesma ordem do monitor de uso
 * (`claudeHome` em `usage/transcripts.ts`), e `resolve` pelo mesmo motivo —
 * uma variável relativa não pode depender do cwd do core.
 */
export function claudeConfigDir(): string {
  const override = process.env.BRIDGE_CLAUDE_CONFIG_DIR;
  if (override !== undefined) return override;
  const configDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  return configDir ? resolve(configDir) : join(homedir(), '.claude');
}

/**
 * A skill `bridge-peer-review`: ensina cada agente a pedir uma segunda opinião
 * ao OUTRO. Padrão oculto (`agy -p` / `claude -p`, sem painel); `bridge ask`
 * fica como opção explícita de painel. É o MESMO arquivo nos dois destinos —
 * cada agente lê o comando que aponta pro outro.
 *
 * Fora do catálogo de i18n de propósito: não é texto de tela do Bridge, é
 * instrução pro modelo, e o idioma dela não troca com o `ui.language`. O
 * `i18n-ignore` fica na linha em que o literal ABRE porque é ela que a guarda
 * de idioma confere num template de várias linhas.
 */
export const PEER_SKILL = /* i18n-ignore */ `---
name: bridge-peer-review
description: Ask the other agent (Antigravity or Claude Code) for a review or a second opinion, headless by default (\`agy -p\` / \`claude -p\`, no visible pane), or in a side pane with \`bridge ask\` only when asked / Peça revisão ou segunda opinião ao outro agente (chamar o Antigravity/agy, chamar o Claude), oculto por padrão (\`agy -p\` / \`claude -p\`), ou num painel com \`bridge ask\` só quando o usuário pedir.
---

# Revisão cruzada

Use quando o usuário pedir revisão, segunda opinião ou "chama o Claude" / "chama o Antigravity" / "pede pro agy revisar", ou quando uma decisão arriscada merecer outro par de olhos antes de você aplicar.

## Comando padrão: oculto (sem painel)

Chame sempre o OUTRO agente em modo print: um turno, sem interface, resposta no stdout. Rode em segundo plano e leia a saída quando terminar; não faça polling.

- De dentro do Claude Code: \`agy -p "<pedido>" --mode plan --add-dir "<pasta do que será revisado>" --print-timeout 600s\`
- De dentro do Antigravity: \`claude -p "<pedido>" --permission-mode plan --add-dir "<pasta do que será revisado>"\`

\`--mode plan\` / \`--permission-mode plan\` deixam o revisor só em leitura; diga também no pedido "NÃO edite nenhum arquivo". Rode com a pasta revisada como diretório atual. O modo oculto é o padrão; o painel só quando o usuário pedir.

## Só se o usuário pedir o painel: \`bridge ask\`

- De dentro do Claude Code: \`bridge ask --agent antigravity "<pedido>"\`
- De dentro do Antigravity: \`bridge ask --agent claude "<pedido>"\`

Só funciona dentro de uma sessão do Bridge (a variável \`BRIDGE_SESSION\` existe no ambiente). O outro agente abre num painel ao lado (o painel do revisor); o próximo \`bridge ask\` reaproveita esse painel quando ele está livre, e a conversa de trabalho do usuário nunca é usada. O comando espera o turno dele terminar e devolve a resposta final no stdout. \`--new\` força uma sessão nova; \`--json\` devolve \`{ sessionId, agent, state, text }\`.

## Tempo de espera

A revisão leva minutos. Nos dois modos, rode com timeout longo: no Claude Code a ferramenta Bash corta em 2 min por padrão, então passe \`timeout\` de 10 min (600000 ms) ou mais — ou rode em segundo plano e leia a saída quando terminar. \`Ctrl+C\` ou o timeout da ferramenta cancelam o turno do outro agente: a resposta não chega, e um novo pedido começa do zero.

## Como escrever o pedido

- Autocontido: o outro agente não viu esta conversa. Diga o que revisar (caminhos absolutos), o contexto mínimo (o objetivo, o que já foi reprovado e por quê) e o que você quer de volta (lista numerada, trocas concretas, limite de itens).
- Uma linha só: quebras de linha viram espaço.
- Peça crítica direta, sem elogio.

## Depois da resposta

É a opinião de outro modelo, não uma ordem: julgue cada ponto antes de aplicar e diga ao usuário o que você aceitou e o que recusou, com o porquê.
`;

/** Grava só se mudou: o `launch` roda a cada sessão, e regravar sem motivo é ruído no disco do dono. */
function writeIfChanged(file: string, content: string): void {
  try {
    if (readFileSync(file, 'utf8') === content) return;
  } catch {
    // Não existe (ou não deu pra ler): grava abaixo.
  }
  writeFileSync(file, content, 'utf8');
}

/**
 * Garante `skills/bridge-peer-review/SKILL.md` no Claude e no Antigravity.
 *
 * Nunca lança, e cada destino falha sozinho: a skill é conveniência, e um
 * `~/.claude` somente-leitura não pode derrubar o lançamento de um agente nem
 * impedir a cópia do outro.
 */
export function ensureBridgePeerSkills(): void {
  for (const root of [join(claudeConfigDir(), 'skills'), join(geminiConfigDir(), 'skills')]) {
    try {
      const dir = join(root, 'bridge-peer-review');
      mkdirSync(dir, { recursive: true });
      writeIfChanged(join(dir, 'SKILL.md'), PEER_SKILL);
    } catch {
      // Conveniência: o próximo `launch` tenta de novo.
    }
  }
}
