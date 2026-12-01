import type { Session } from '@bridge/shared';
import { describe, expect, it } from 'vitest';
import { agentOf, sessionRowLabel } from '../src/sidebarModel.js';

/**
 * De qual agente é a marca desenhada antes do anel. O
 * critério é o mesmo do `sessionLabel` (`hosted?.agent` antes do `agent`), pra
 * a marca nunca contradizer o nome escrito ao lado dela.
 */
function session(extra: Partial<Session> = {}): Session {
  return {
    id: 's',
    paneId: 'p',
    workspaceId: 'ws',
    kind: 'agent',
    state: 'idle',
    startedAt: 0,
    stateSince: 0,
    consecutiveBlockedStops: 0,
    cwd: 'projetos/x',
    ...extra,
  };
}

describe('agentOf', () => {
  it('sessão de agente Claude → claude', () => {
    expect(agentOf(session({ agent: 'claude' }))).toBe('claude');
  });

  it('sessão de agente Antigravity → antigravity', () => {
    expect(agentOf(session({ agent: 'antigravity' }))).toBe('antigravity');
  });

  it('shell puro não tem marca', () => {
    expect(agentOf(session({ kind: 'shell' }))).toBeUndefined();
  });

  it('shell hospedando o agy mostra a marca do Antigravity', () => {
    expect(agentOf(session({ kind: 'shell', hosted: { agent: 'antigravity', since: 1 } }))).toBe('antigravity');
  });

  it('shell hospedando o claude mostra a marca do Claude', () => {
    expect(agentOf(session({ kind: 'shell', hosted: { agent: 'claude', since: 1 } }))).toBe('claude');
  });

  it('sessão de agente sem `agent` (banco antigo) → claude', () => {
    expect(agentOf(session({ agent: undefined }))).toBe('claude');
  });
});

/**
 * A marca é `aria-hidden`, então quando o rótulo é o título OSC
 * (o assunto da conversa) o nome do agente tem que entrar no `aria-label`,
 * senão o leitor de tela nunca sabe de qual agente é a linha.
 */
describe('sessionRowLabel com agente', () => {
  const base = { state: 'idle' as const, detail: 'pensando', focused: false };

  it('rótulo é o título: o nome do agente entra logo depois', () => {
    expect(sessionRowLabel({ ...base, label: 'refatorar login', agent: 'antigravity' }, 'pt-BR')).toBe(
      'Sessão refatorar login, Antigravity, ociosa, pensando',
    );
  });

  it('rótulo já é o agente: não repete', () => {
    expect(sessionRowLabel({ ...base, label: 'claude', agent: 'claude' }, 'pt-BR')).toBe(
      'Sessão claude, ociosa, pensando',
    );
  });

  it('shell puro (sem agente): igual a antes', () => {
    expect(sessionRowLabel({ ...base, label: 'shell' }, 'pt-BR')).toBe('Sessão shell, ociosa, pensando');
  });
});
