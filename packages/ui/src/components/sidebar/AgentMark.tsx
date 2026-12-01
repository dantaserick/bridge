import type { AgentId } from '@bridge/shared';
import { useT } from '../../i18n.js';
import { agentDisplayName } from '../../restore.js';

/**
 * A marca do agente, 12×12, desenhada ANTES do anel de estado
 * pra o dono ver de relance qual sessão é Claude Code e qual é Antigravity.
 * Desenho PRÓPRIO, que só lembra cada marca — nada de arquivo de logo:
 *
 * - Claude: faísca de 8 pontas (quatro traços cruzando o centro);
 * - Antigravity: arco em "A", dois traços curvos que se encontram em cima,
 *   como o banner `▄▀▀▄` do CLI.
 *
 * A cor vem do token (`--agent-claude`/`--agent-antigravity`) via
 * `currentColor`. `aria-hidden` porque o nome do agente já está no rótulo da
 * linha; o `<title>` fica pro tooltip de quem passa o mouse. Codex e Gemini
 * ainda são stubs: sem marca, em vez de um desenho inventado. `undefined` (o
 * `agentOf` de um shell puro) também não desenha nada — mas ocupa os mesmos
 * 12px vazios, senão o anel e o rótulo do shell saem da coluna dos agentes e
 * a varredura vertical da lista quebra.
 */
export function AgentMark({ agent }: { agent: AgentId | undefined }): JSX.Element {
  const { lang } = useT();
  if (agent !== 'claude' && agent !== 'antigravity') return <span className="agent-mark" aria-hidden />;
  return (
    <svg
      className={`agent-mark ${agent}`}
      width={12}
      height={12}
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      aria-hidden
    >
      <title>{agentDisplayName(lang, agent)}</title>
      {agent === 'claude' ? (
        <path strokeWidth={1.6} d="M6 1v10M1 6h10M2.5 2.5l7 7M2.5 9.5l7-7" />
      ) : (
        <path strokeWidth={1.8} d="M1.5 11C2.5 6.5 4.2 3 6 1.5C7.8 3 9.5 6.5 10.5 11" strokeLinejoin="round" />
      )}
    </svg>
  );
}
