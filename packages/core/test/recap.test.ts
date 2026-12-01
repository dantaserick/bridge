/**
 * Dor verificada #3 — o detector do resume vazio e o extrator do resumo.
 *
 * Nada aqui lê o `~/.claude` de ninguém: os transcripts são fixtures escritas
 * num `tmpDir()`, com a MESMA forma de linha que o Claude Code grava (`type`,
 * `message.content` string ou array, `isSidechain`, `isMeta`).
 */
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EventBus } from '../src/events.js';
import { Sessions } from '../src/sessions.js';
import { tmpDir } from './tmp.js';
import {
  LAST_ASSISTANT_TAIL_BYTES,
  RECAP_ASSISTANT_COUNT,
  RECAP_ITEM_MAX,
  RECAP_MAX_CHARS,
  buildRecap,
  findAntigravityTranscript,
  findTranscript,
  lastAssistantTextOf,
  parseRecapLine,
  projectDirName,
  readRecap,
  resumeOutcomeOf,
  tailLines,
  transcriptPathFor,
} from '../src/recap.js';

const REQUESTED = 'aaaaaaaa-1111-2222-3333-444444444444';
const OTHER = 'bbbbbbbb-5555-6666-7777-888888888888';

function userLine(text: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: text }, ...extra });
}

function assistantLine(text: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    ...extra,
  });
}

/** Escreve um transcript na árvore que o Claude Code usaria pra `cwd`. */
function writeTranscript(home: string, cwd: string, id: string, lines: string[]): string {
  const path = transcriptPathFor(home, cwd, id);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8');
  return path;
}

describe('resumeOutcomeOf — o veredito do --resume', () => {
  it('id igual ao pedido → ok', () => {
    expect(resumeOutcomeOf(REQUESTED, { sessionId: REQUESTED })).toBe('ok');
  });

  it('id DIFERENTE do pedido → fresh (a dor verificada)', () => {
    expect(resumeOutcomeOf(REQUESTED, { sessionId: OTHER })).toBe('fresh');
  });

  it('source startup vence o id: o agente disse que começou do zero', () => {
    expect(resumeOutcomeOf(REQUESTED, { sessionId: REQUESTED, source: 'startup' })).toBe('fresh');
  });

  it('source resume com o mesmo id → ok', () => {
    expect(resumeOutcomeOf(REQUESTED, { sessionId: REQUESTED, source: 'resume' })).toBe('ok');
  });

  it('source resume com OUTRO id ainda é fresh', () => {
    expect(resumeOutcomeOf(REQUESTED, { sessionId: OTHER, source: 'resume' })).toBe('fresh');
  });

  it('sem id, mas com source resume → ok', () => {
    expect(resumeOutcomeOf(REQUESTED, { source: 'resume' })).toBe('ok');
  });

  it('sem id e sem source → sem veredito (não inventa alarme)', () => {
    expect(resumeOutcomeOf(REQUESTED, {})).toBeUndefined();
  });

  it('sessão que não pediu resume nenhum → sem veredito', () => {
    expect(resumeOutcomeOf(undefined, { sessionId: OTHER, source: 'startup' })).toBeUndefined();
  });
});

describe('projectDirName / transcriptPathFor', () => {
  it('codifica o cwd do jeito que o Claude Code codifica', () => {
    expect(projectDirName('D:\\Projetos\\meu-app')).toBe('D--Projetos-meu-app');
    expect(projectDirName('/home/alguem/projeto.x')).toBe('-home-alguem-projeto-x');
  });

  it('monta `<home>/projects/<cwd>/<id>.jsonl`', () => {
    const path = transcriptPathFor('/raiz', 'D:\\App', REQUESTED);
    expect(path.replace(/\\/g, '/')).toBe(`/raiz/projects/D--App/${REQUESTED}.jsonl`);
  });
});

describe('parseRecapLine — o que entra no resumo', () => {
  it('user com conteúdo string entra', () => {
    expect(parseRecapLine(userLine('conserta o poller de git'))).toEqual({
      role: 'user',
      text: 'conserta o poller de git',
    });
  });

  it('assistant com blocos de texto entra, sem os tool_use', () => {
    const line = JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'achei o problema' },
          { type: 'tool_use', name: 'Edit', input: { file_path: 'x.ts', new_string: 'segredo' } },
          { type: 'text', text: 'e consertei' },
        ],
      },
    });
    const turn = parseRecapLine(line);
    expect(turn?.role).toBe('assistant');
    expect(turn?.text).toBe('achei o problema e consertei');
    expect(turn?.text).not.toContain('segredo');
  });

  it('user carregando tool_result fica de fora (é ferramenta, não pedido)', () => {
    const line = JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', content: 'saída do comando' }] },
    });
    expect(parseRecapLine(line)).toBeUndefined();
  });

  it('subagente (isSidechain) e meta (isMeta) ficam de fora', () => {
    expect(parseRecapLine(userLine('do subagente', { isSidechain: true }))).toBeUndefined();
    expect(parseRecapLine(assistantLine('meta', { isMeta: true }))).toBeUndefined();
  });

  it('envelope de comando do Claude Code fica de fora', () => {
    expect(parseRecapLine(userLine('<command-name>/clear</command-name>'))).toBeUndefined();
  });

  // Backlog 0.11.0 — o filtro de envelope julgava o texto CONCATENADO: um
  // lembrete na frente engolia o pedido real, e um lembrete atrás vazava pro
  // resumo. O julgamento é por bloco.
  it('envelope num bloco não derruba o pedido real do bloco vizinho', () => {
    const line = JSON.stringify({
      type: 'user',
      message: {
        content: [
          { type: 'text', text: '<system-reminder>contexto injetado</system-reminder>' },
          { type: 'text', text: 'conserta o poller' },
        ],
      },
    });
    expect(parseRecapLine(line)).toEqual({ role: 'user', text: 'conserta o poller' });
  });

  it('envelope DEPOIS do pedido não vaza pro resumo', () => {
    const line = JSON.stringify({
      type: 'user',
      message: {
        content: [
          { type: 'text', text: 'conserta o poller' },
          { type: 'text', text: '<system-reminder>segredo do harness</system-reminder>' },
        ],
      },
    });
    expect(parseRecapLine(line)).toEqual({ role: 'user', text: 'conserta o poller' });
  });

  it('turno de user só com envelopes em blocos fica de fora', () => {
    const line = JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'text', text: '<system-reminder>a</system-reminder>' }, { type: 'text', text: '  <command-name>/x' }] },
    });
    expect(parseRecapLine(line)).toBeUndefined();
  });

  it('metadado, JSON quebrado e linha vazia ficam de fora', () => {
    expect(parseRecapLine(JSON.stringify({ type: 'cost-state', totalCostUSD: 1 }))).toBeUndefined();
    expect(parseRecapLine('{isso nao e json')).toBeUndefined();
    expect(parseRecapLine('')).toBeUndefined();
  });

  it('trecho gigante é truncado em RECAP_ITEM_MAX', () => {
    const turn = parseRecapLine(userLine('x'.repeat(5000)));
    expect(turn?.text.length).toBe(RECAP_ITEM_MAX);
  });

  it('ANSI e controle da conversa não sobrevivem (o texto vai pro terminal)', () => {
    const turn = parseRecapLine(userLine('antes \u001b[31mvermelho\u001b[0m\ndepois'));
    expect(turn?.text).toBe('antes vermelho depois');
    expect(turn?.text).not.toMatch(/[\u0000-\u001f]/);
  });
});

describe('buildRecap — o resumo determinístico', () => {
  const lines = [
    userLine('pedido antigo'),
    assistantLine('resposta 1'),
    assistantLine('resposta 2'),
    userLine('último pedido'),
    assistantLine('resposta 3'),
    assistantLine('resposta 4'),
    assistantLine('resposta 5'),
  ];

  it('pega o ÚLTIMO pedido do usuário e as últimas três respostas', () => {
    const recap = buildRecap(lines, 'pt-BR');
    expect(recap).toContain('último pedido');
    expect(recap).not.toContain('pedido antigo');
    expect(recap).toContain('resposta 3');
    expect(recap).toContain('resposta 5');
    expect(recap).not.toContain('resposta 2');
  });

  it('três respostas é o teto declarado', () => {
    const many = Array.from({ length: 10 }, (_, i) => assistantLine(`r${i}`));
    const recap = buildRecap(many, 'pt-BR');
    const kept = [...recap.matchAll(/r\d/g)].length;
    expect(kept).toBe(RECAP_ASSISTANT_COUNT);
  });

  it('é DETERMINÍSTICO: duas passadas dão a mesma string', () => {
    expect(buildRecap(lines, 'pt-BR')).toBe(buildRecap(lines, 'pt-BR'));
  });

  it('cabe em RECAP_MAX_CHARS mesmo com quatro trechos no teto', () => {
    const gordo = [
      userLine('u'.repeat(4000)),
      assistantLine('a'.repeat(4000)),
      assistantLine('b'.repeat(4000)),
      assistantLine('c'.repeat(4000)),
    ];
    expect(buildRecap(gordo, 'pt-BR').length).toBeLessThanOrEqual(RECAP_MAX_CHARS);
  });

  it('sai em UMA linha (um \\n viraria Enter no prompt do agente)', () => {
    expect(buildRecap([userLine('a\nb\nc'), assistantLine('d\ne')], 'pt-BR')).not.toContain('\n');
  });

  it('transcript só de ferramenta devolve vazio', () => {
    const so = [JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } })];
    expect(buildRecap(so, 'pt-BR')).toBe('');
  });
});

describe('tailLines — leitura pela cauda', () => {
  it('descarta a primeira linha PARCIAL quando a janela não pega o começo', async () => {
    const dir = tmpDir('bridge-recap-');
    const path = join(dir, 'x.jsonl');
    writeFileSync(path, ['linha-um', 'linha-dois', 'linha-tres'].join('\n'), 'utf8');
    // Janela pequena: a fatia começa no meio de `linha-dois`.
    const lines = await tailLines(path, 15);
    expect(lines).not.toContain('linha-um');
    expect(lines.at(-1)).toBe('linha-tres');
  });

  it('arquivo menor que a janela vem inteiro', async () => {
    const dir = tmpDir('bridge-recap-');
    const path = join(dir, 'y.jsonl');
    writeFileSync(path, 'a\nb\n', 'utf8');
    expect(await tailLines(path)).toEqual(['a', 'b']);
  });

  it('arquivo inexistente devolve lista vazia, sem lançar', async () => {
    expect(await tailLines(join(tmpDir('bridge-recap-'), 'nao-existe.jsonl'))).toEqual([]);
  });
});

describe('findTranscript / readRecap — do disco ao texto', () => {
  it('acha pelo cwd codificado e resume', async () => {
    const home = tmpDir('bridge-recap-');
    const cwd = tmpDir('bridge-recap-cwd-');
    writeTranscript(home, cwd, REQUESTED, [userLine('mexe no launcher'), assistantLine('mexi')]);
    const result = await readRecap({ home, cwd, agentSessionId: REQUESTED, lang: 'pt-BR' });
    expect(result.reason).toBeUndefined();
    expect(result.text).toContain('mexe no launcher');
    expect(result.text).toContain('mexi');
  });

  it('acha o transcript mesmo quando ele foi gravado sob OUTRO cwd', async () => {
    const home = tmpDir('bridge-recap-');
    const cwdReal = tmpDir('bridge-recap-cwd-');
    const cwdPedido = tmpDir('bridge-recap-outro-');
    writeTranscript(home, cwdReal, REQUESTED, [userLine('ainda acha')]);
    expect(await findTranscript(home, cwdPedido, REQUESTED)).toBeDefined();
  });

  // Backlog 0.11.0 — o fallback devolvia o primeiro hit na ordem do `readdir`.
  // Com o mesmo id em duas pastas, o resultado tem de ser o MAIS RECENTE,
  // independente de qual pasta o sistema de arquivos lista primeiro.
  it('fallback com o id em duas pastas devolve o transcript mais recente', async () => {
    const home = tmpDir('bridge-recap-');
    const cwdPedido = tmpDir('bridge-recap-outro-');
    const root = join(home, 'projects');
    const velho = join(root, 'a-primeiro-na-lista', `${REQUESTED}.jsonl`);
    const novo = join(root, 'z-ultimo-na-lista', `${REQUESTED}.jsonl`);
    for (const [path, when] of [
      [velho, new Date('2026-01-01T00:00:00Z')],
      [novo, new Date('2026-06-01T00:00:00Z')],
    ] as const) {
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, userLine('x'), 'utf8');
      utimesSync(path, when, when);
    }
    expect(await findTranscript(home, cwdPedido, REQUESTED)).toBe(novo);
  });

  it('readRecap não expõe o caminho de disco no resultado', async () => {
    const home = tmpDir('bridge-recap-');
    const cwd = tmpDir('bridge-recap-cwd-');
    writeTranscript(home, cwd, REQUESTED, [userLine('oi'), assistantLine('olá')]);
    const result = await readRecap({ home, cwd, agentSessionId: REQUESTED, lang: 'pt-BR' });
    expect(Object.keys(result)).toEqual(['text']);
  });

  it('sem id pedido → no-resume', async () => {
    const home = tmpDir('bridge-recap-');
    expect(await readRecap({ home, cwd: home, agentSessionId: undefined, lang: 'pt-BR' })).toEqual({ reason: 'no-resume' });
  });

  it('transcript que não existe → transcript-not-found', async () => {
    const home = tmpDir('bridge-recap-');
    mkdirSync(join(home, 'projects'), { recursive: true });
    const result = await readRecap({ home, cwd: home, agentSessionId: REQUESTED, lang: 'pt-BR' });
    expect(result.reason).toBe('transcript-not-found');
  });

  it('transcript sem texto aproveitável → recap-empty', async () => {
    const home = tmpDir('bridge-recap-');
    const cwd = tmpDir('bridge-recap-cwd-');
    writeTranscript(home, cwd, REQUESTED, [JSON.stringify({ type: 'cost-state', totalCostUSD: 2 })]);
    const result = await readRecap({ home, cwd, agentSessionId: REQUESTED, lang: 'pt-BR' });
    expect(result.reason).toBe('recap-empty');
  });

  it('id com travessia de caminho não sai da raiz de projects', async () => {
    const home = tmpDir('bridge-recap-');
    mkdirSync(join(home, 'projects'), { recursive: true });
    writeFileSync(join(home, 'segredo.jsonl'), userLine('nao devia sair'), 'utf8');
    expect(await findTranscript(home, home, '..\\..\\segredo')).toBeUndefined();
    expect(await findTranscript(home, home, '../../segredo')).toBeUndefined();
  });
});

/**
 * Fix round 1 — a janela do julgamento é o PRIMEIRO `SessionStart`, e não o
 * primeiro veredito; e o primeiro byte do PTY é o que libera a injeção
 * automática. As duas marcas moram na `Sessions`, fora do `Session`, porque
 * nenhuma delas é fato do domínio.
 */
describe('Sessions — as duas marcas da dor #3', () => {
  const CWD = ['C:', 'projetos', 'x'].join('\\');

  function agente() {
    const bus = new EventBus();
    const sessions = new Sessions(bus);
    const session = sessions.create({
      paneId: 'pane_1',
      workspaceId: 'ws_1',
      kind: 'agent',
      agent: 'claude',
      cwd: CWD,
      resumeRequested: REQUESTED,
    });
    return { sessions, id: session.id };
  }

  it('judgeResume grava o veredito e devolve a sessão UMA vez', () => {
    const { sessions, id } = agente();
    expect(sessions.judgeResume(id, 'fresh')?.resumeOutcome).toBe('fresh');
    expect(sessions.judgeResume(id, 'ok')).toBeUndefined();
    expect(sessions.get(id)?.resumeOutcome).toBe('fresh');
  });

  it('SessionStart MUDO fecha a janela: o veredito seguinte não entra', () => {
    const { sessions, id } = agente();
    // Payload sem id e sem source: `resumeOutcomeOf` devolve `undefined`.
    expect(sessions.judgeResume(id, undefined)).toBeUndefined();
    expect(sessions.get(id)?.resumeOutcome).toBeUndefined();
    // O `/clear` do dono, depois. Antes da fix round 1 isto virava 'fresh'.
    expect(sessions.judgeResume(id, 'fresh')).toBeUndefined();
    expect(sessions.get(id)?.resumeOutcome).toBeUndefined();
  });

  it('sessão de shell nunca é julgada', () => {
    const bus = new EventBus();
    const sessions = new Sessions(bus);
    const shell = sessions.create({ paneId: 'pane_1', workspaceId: 'ws_1', kind: 'shell', cwd: CWD });
    expect(sessions.judgeResume(shell.id, 'fresh')).toBeUndefined();
    expect(sessions.get(shell.id)?.resumeOutcome).toBeUndefined();
  });

  it('noteOutput marca sawOutput e devolve a sessão só no PRIMEIRO byte', () => {
    const { sessions, id } = agente();
    expect(sessions.get(id)?.sawOutput).toBeUndefined();
    expect(sessions.noteOutput(id)?.sawOutput).toBe(true);
    expect(sessions.get(id)?.sawOutput).toBe(true);
    // Chamada a cada chunk de PTY: da segunda em diante não há evento.
    expect(sessions.noteOutput(id)).toBeUndefined();
    expect(sessions.noteOutput(id)).toBeUndefined();
  });

  it('noteOutput em sessão que não existe é no-op', () => {
    const { sessions } = agente();
    expect(sessions.noteOutput('sess_fantasma')).toBeUndefined();
  });

  it('remove esquece as duas marcas (id novo nasce sem herança)', () => {
    const { sessions, id } = agente();
    sessions.judgeResume(id, 'fresh');
    sessions.noteOutput(id);
    sessions.remove(id);
    expect(sessions.get(id)).toBeUndefined();
    expect(sessions.noteOutput(id)).toBeUndefined();
    expect(sessions.judgeResume(id, 'fresh')).toBeUndefined();
  });
});

/**
 * A ÚLTIMA fala do agente no transcript (o `/reply` do `bridge ask`). O texto
 * vem inteiro, não cortado no teto do resumo: o fim de uma resposta longa é
 * justamente o que o corte pela cabeça comeria.
 */
describe('lastAssistantTextOf — a última fala do agente', () => {
  it('devolve a última mensagem do agente, inteira', async () => {
    const home = tmpDir('bridge-recap-');
    const cwd = tmpDir('bridge-recap-cwd-');
    const longa = `${'feito o item. '.repeat(80)}PLANO CONCLUÍDO`;
    expect(longa.length).toBeGreaterThan(RECAP_ITEM_MAX);
    writeTranscript(home, cwd, REQUESTED, [
      userLine('segue o plano'),
      assistantLine('primeira resposta'),
      userLine('continue'),
      assistantLine(longa),
      JSON.stringify({ type: 'cost-state', totalCostUSD: 1 }),
    ]);
    const text = await lastAssistantTextOf(home, { cwd, agentSessionId: REQUESTED });
    expect(text).toBe(longa);
  });

  it('sem agentSessionId usa o resumeRequested', async () => {
    const home = tmpDir('bridge-recap-');
    const cwd = tmpDir('bridge-recap-cwd-');
    writeTranscript(home, cwd, REQUESTED, [assistantLine('retomada')]);
    expect(await lastAssistantTextOf(home, { cwd, resumeRequested: REQUESTED })).toBe('retomada');
  });

  it('sem id ou sem transcript → undefined', async () => {
    const home = tmpDir('bridge-recap-');
    expect(await lastAssistantTextOf(home, { cwd: home })).toBeUndefined();
    expect(await lastAssistantTextOf(home, { cwd: home, agentSessionId: OTHER })).toBeUndefined();
  });
});

/**
 * O `transcript.jsonl` do agy tem OUTRO
 * formato: um passo por linha (`step_index`, `source`, `type`, `status`,
 * `created_at`, `content`). As linhas abaixo copiam a forma medida nos
 * transcripts reais do IDE (19/10), com texto inventado. O que se prova: o
 * pedido do dono sai de dentro do `<USER_REQUEST>`, a fala do modelo sai SÓ do
 * `content` (o `thinking` é monólogo e nunca vaza), e o resto é ignorado.
 */
const AGY_ID = 'cccccccc-1111-2222-3333-444444444444';

function agyLine(type: string, fields: Record<string, unknown> = {}, step = 0): string {
  return JSON.stringify({
    step_index: step,
    source: type === 'USER_INPUT' ? 'USER_EXPLICIT' : 'MODEL',
    type,
    status: 'DONE',
    created_at: '2026-10-19T12:00:00Z',
    ...fields,
  });
}

function agyUser(text: string): string {
  return agyLine('USER_INPUT', {
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-10-19\n</ADDITIONAL_METADATA>`,
  });
}

function agyPlanner(content: string, extra: Record<string, unknown> = {}): string {
  return agyLine('PLANNER_RESPONSE', {
    thinking: 'segredo do monólogo',
    content,
    tool_calls: [],
    input_tokens: 10,
    output_tokens: 5,
    cache_read_tokens: 0,
    ...extra,
  });
}

/** Escreve o transcript em `<raiz>/brain/<id>/.system_generated/logs/transcript.jsonl`. */
function writeAgyTranscript(root: string, id: string, lines: string[]): string {
  const path = join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8');
  return path;
}

const AGY_LINES = [
  agyUser('revise o arquivo X'),
  agyPlanner('', { tool_calls: [{ name: 'view_file', args: { AbsolutePath: 'X' } }] }),
  agyLine('GENERIC', { content: 'saída longa da ferramenta' }),
  agyPlanner('Revisão concluída.'),
  agyLine('CHECKPOINT'),
];

describe('parseRecapLine — formato do Antigravity', () => {
  it('USER_INPUT com envelope → só o miolo do <USER_REQUEST>', () => {
    expect(parseRecapLine(agyUser('revise o arquivo X'))).toEqual({ role: 'user', text: 'revise o arquivo X' });
  });

  it('USER_INPUT só com <SYSTEM_MESSAGE> (ou metadado) → undefined', () => {
    expect(parseRecapLine(agyLine('USER_INPUT', { content: '<SYSTEM_MESSAGE>\nsistema\n</SYSTEM_MESSAGE>' }))).toBeUndefined();
    expect(parseRecapLine(agyLine('USER_INPUT', { content: '<USER_SETTINGS_CHANGE>\nmodel\n</USER_SETTINGS_CHANGE>' }))).toBeUndefined();
  });

  it('USER_INPUT sem envelope nenhum → o content inteiro', () => {
    expect(parseRecapLine(agyLine('USER_INPUT', { content: 'pedido cru' }))).toEqual({ role: 'user', text: 'pedido cru' });
  });

  it('PLANNER_RESPONSE com thinking e content vazio → undefined (o thinking nunca vaza)', () => {
    expect(parseRecapLine(agyPlanner('', { thinking: 'segredo' }))).toBeUndefined();
    expect(parseRecapLine(agyPlanner('   ', { thinking: 'segredo' }))).toBeUndefined();
  });

  it('PLANNER_RESPONSE com content → assistant, sem thinking nem tool_calls', () => {
    const turn = parseRecapLine(agyPlanner('Revisão concluída.', { tool_calls: [{ name: 'run_command', args: {} }] }));
    expect(turn).toEqual({ role: 'assistant', text: 'Revisão concluída.' });
  });

  it('GENERIC, SYSTEM_MESSAGE e CHECKPOINT → undefined', () => {
    expect(parseRecapLine(agyLine('GENERIC', { content: 'saída' }))).toBeUndefined();
    expect(parseRecapLine(agyLine('SYSTEM_MESSAGE', { content: 'sistema' }))).toBeUndefined();
    expect(parseRecapLine(agyLine('CHECKPOINT', { content: 'cp' }))).toBeUndefined();
  });

  it('o corte em max vale igual', () => {
    const turn = parseRecapLine(agyPlanner('x'.repeat(RECAP_ITEM_MAX * 2)));
    expect(turn?.text.length).toBeLessThanOrEqual(RECAP_ITEM_MAX);
  });

  it('buildRecap sobre linhas do Antigravity monta o resumo com os rótulos', () => {
    const recap = buildRecap(AGY_LINES, 'pt-BR');
    expect(recap).toContain('revise o arquivo X');
    expect(recap).toContain('Revisão concluída.');
    expect(recap).not.toContain('segredo');
    expect(recap).not.toContain('saída longa');
    expect(recap).not.toContain('ADDITIONAL_METADATA');
    // Mesmos rótulos e mesmo separador do resumo do Claude.
    expect(recap).toBe(buildRecap([userLine('revise o arquivo X'), assistantLine('Revisão concluída.')], 'pt-BR'));
  });
});

describe('findAntigravityTranscript / lastAssistantTextOf / readRecap — Antigravity', () => {
  const saved = process.env.BRIDGE_ANTIGRAVITY_HOME;
  afterEach(() => {
    if (saved === undefined) delete process.env.BRIDGE_ANTIGRAVITY_HOME;
    else process.env.BRIDGE_ANTIGRAVITY_HOME = saved;
  });

  it('usa o session.transcriptPath quando o arquivo existe', async () => {
    const path = writeAgyTranscript(tmpDir('bridge-agy-recap-'), AGY_ID, AGY_LINES);
    expect(await findAntigravityTranscript({ transcriptPath: path, agentSessionId: 'outro-id' })).toBe(path);
    const cwd = tmpDir('bridge-recap-cwd-');
    const home = tmpDir('bridge-recap-');
    expect(await lastAssistantTextOf(home, { cwd, agent: 'antigravity', transcriptPath: path })).toBe('Revisão concluída.');
    const recap = await readRecap({ home, cwd, agentSessionId: AGY_ID, agent: 'antigravity', transcriptPath: path, lang: 'pt-BR' });
    expect(recap.text).toContain('revise o arquivo X');
    expect(recap.text).toContain('Revisão concluída.');
  });

  it('sem transcriptPath cai no BRIDGE_ANTIGRAVITY_HOME/brain/<id>', async () => {
    const root = tmpDir('bridge-agy-home-');
    process.env.BRIDGE_ANTIGRAVITY_HOME = root;
    const path = writeAgyTranscript(root, AGY_ID, AGY_LINES);
    expect(await findAntigravityTranscript({ agentSessionId: AGY_ID })).toBe(path);
    expect(await findAntigravityTranscript({ resumeRequested: AGY_ID })).toBe(path);
    const cwd = tmpDir('bridge-recap-cwd-');
    const home = tmpDir('bridge-recap-');
    expect(await lastAssistantTextOf(home, { cwd, agent: 'antigravity', agentSessionId: AGY_ID })).toBe('Revisão concluída.');
    const recap = await readRecap({ home, cwd, agentSessionId: AGY_ID, agent: 'antigravity', lang: 'pt-BR' });
    expect(recap.text).toContain('Revisão concluída.');
  });

  it('transcriptPath que não existe → fallback pelo id', async () => {
    const root = tmpDir('bridge-agy-home-');
    process.env.BRIDGE_ANTIGRAVITY_HOME = root;
    const path = writeAgyTranscript(root, AGY_ID, AGY_LINES);
    const sumido = join(tmpDir('bridge-agy-recap-'), 'nao-existe.jsonl');
    expect(await findAntigravityTranscript({ transcriptPath: sumido, agentSessionId: AGY_ID })).toBe(path);
  });

  it('id com travessia não sai da raiz brain', async () => {
    const root = tmpDir('bridge-agy-home-');
    process.env.BRIDGE_ANTIGRAVITY_HOME = root;
    // Um transcript plantado FORA de brain/, alcançável só por `..`.
    const fora = join(root, '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(join(fora, '..'), { recursive: true });
    writeFileSync(fora, agyPlanner('não devia sair'), 'utf8');
    mkdirSync(join(root, 'brain'), { recursive: true });
    expect(await findAntigravityTranscript({ agentSessionId: '..' })).toBeUndefined();
    expect(await findAntigravityTranscript({ agentSessionId: '..\\..' })).toBeUndefined();
    // Id ABSOLUTO: o `join` o pendura dentro de brain/, nunca na raiz do disco.
    // Um transcript de verdade no caminho absoluto prova que ele não é lido.
    const abs = tmpDir('bridge-agy-abs-');
    const plantado = join(abs, '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(join(plantado, '..'), { recursive: true });
    writeFileSync(plantado, agyPlanner('não devia sair'), 'utf8');
    expect(await findAntigravityTranscript({ agentSessionId: abs })).toBeUndefined();
    expect(await findAntigravityTranscript({ agentSessionId: 'C:\\x' })).toBeUndefined();
    expect(await findAntigravityTranscript({ agentSessionId: '/etc' })).toBeUndefined();
  });

  it('sem id nem transcript → undefined / transcript-not-found', async () => {
    process.env.BRIDGE_ANTIGRAVITY_HOME = tmpDir('bridge-agy-home-');
    const cwd = tmpDir('bridge-recap-cwd-');
    const home = tmpDir('bridge-recap-');
    expect(await lastAssistantTextOf(home, { cwd, agent: 'antigravity' })).toBeUndefined();
    expect(await lastAssistantTextOf(home, { cwd, agent: 'antigravity', agentSessionId: AGY_ID })).toBeUndefined();
    const recap = await readRecap({ home, cwd, agentSessionId: AGY_ID, agent: 'antigravity', lang: 'pt-BR' });
    expect(recap.reason).toBe('transcript-not-found');
  });

  it('sessão Claude não lê o transcriptPath (o caminho do Claude segue igual)', async () => {
    const path = writeAgyTranscript(tmpDir('bridge-agy-recap-'), AGY_ID, AGY_LINES);
    const home = tmpDir('bridge-recap-');
    const cwd = tmpDir('bridge-recap-cwd-');
    expect(await lastAssistantTextOf(home, { cwd, agent: 'claude', transcriptPath: path, agentSessionId: AGY_ID })).toBeUndefined();
  });
});

/**
 * A fala do turno atual e bordas. A última fala só vale se vier
 * DEPOIS do último pedido do dono: num turno que só chamou ferramenta (ou
 * deu erro), a fala do turno anterior é resposta de OUTRA pergunta, e o
 * `bridge ask` a entregaria como se fosse desta.
 */
describe('lastAssistantTextOf — só a fala do turno atual', () => {
  const saved = process.env.BRIDGE_ANTIGRAVITY_HOME;
  afterEach(() => {
    if (saved === undefined) delete process.env.BRIDGE_ANTIGRAVITY_HOME;
    else process.env.BRIDGE_ANTIGRAVITY_HOME = saved;
  });

  it('Claude: user → assistant → user sem resposta → undefined', async () => {
    const home = tmpDir('bridge-recap-');
    const cwd = tmpDir('bridge-recap-cwd-');
    writeTranscript(home, cwd, REQUESTED, [
      userLine('primeira pergunta'),
      assistantLine('resposta velha'),
      userLine('segunda pergunta'),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } }),
    ]);
    expect(await lastAssistantTextOf(home, { cwd, agentSessionId: REQUESTED })).toBeUndefined();
  });

  it('Claude: envelope e meta depois da fala não contam como pedido novo', async () => {
    const home = tmpDir('bridge-recap-');
    const cwd = tmpDir('bridge-recap-cwd-');
    writeTranscript(home, cwd, REQUESTED, [
      userLine('pergunta'),
      assistantLine('resposta atual'),
      userLine('<system-reminder>lembrete</system-reminder>'),
      userLine('injetado', { isMeta: true }),
    ]);
    expect(await lastAssistantTextOf(home, { cwd, agentSessionId: REQUESTED })).toBe('resposta atual');
  });

  it('Antigravity: USER_INPUT → PLANNER_RESPONSE → USER_INPUT → PLANNER_RESPONSE só com tool_calls → undefined', async () => {
    const path = writeAgyTranscript(tmpDir('bridge-agy-recap-'), AGY_ID, [
      agyUser('primeira pergunta'),
      agyPlanner('resposta velha'),
      agyUser('segunda pergunta'),
      agyPlanner('', { tool_calls: [{ name: 'run_command', args: {} }] }),
      agyLine('GENERIC', { content: 'erro da ferramenta' }),
    ]);
    const home = tmpDir('bridge-recap-');
    const cwd = tmpDir('bridge-recap-cwd-');
    expect(await lastAssistantTextOf(home, { cwd, agent: 'antigravity', transcriptPath: path })).toBeUndefined();
  });

  it('Antigravity: <SYSTEM_MESSAGE> depois da fala não é pedido novo', async () => {
    const path = writeAgyTranscript(tmpDir('bridge-agy-recap-'), AGY_ID, [
      agyUser('pergunta'),
      agyPlanner('resposta atual'),
      agyLine('USER_INPUT', { content: '<SYSTEM_MESSAGE>\nsistema\n</SYSTEM_MESSAGE>' }),
    ]);
    const home = tmpDir('bridge-recap-');
    const cwd = tmpDir('bridge-recap-cwd-');
    expect(await lastAssistantTextOf(home, { cwd, agent: 'antigravity', transcriptPath: path })).toBe('resposta atual');
  });

  it('Antigravity: GENERIC maior que a cauda antes da última fala → a fala ainda é achada', async () => {
    const enorme = agyLine('GENERIC', { content: 'y'.repeat(LAST_ASSISTANT_TAIL_BYTES + 1024) });
    const path = writeAgyTranscript(tmpDir('bridge-agy-recap-'), AGY_ID, [
      agyUser('pergunta'),
      enorme,
      agyPlanner('Revisão concluída.'),
    ]);
    const home = tmpDir('bridge-recap-');
    const cwd = tmpDir('bridge-recap-cwd-');
    expect(await lastAssistantTextOf(home, { cwd, agent: 'antigravity', transcriptPath: path })).toBe('Revisão concluída.');
  });
});

describe('bordas do formato Antigravity', () => {
  it('USER_INPUT com <SYSTEM_MESSAGE> ANTES do <USER_REQUEST> → só o pedido', () => {
    const line = agyLine('USER_INPUT', {
      content: '<SYSTEM_MESSAGE>\nsistema\n</SYSTEM_MESSAGE>\n<USER_REQUEST>\nrevise o arquivo X\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nmeta\n</ADDITIONAL_METADATA>',
    });
    expect(parseRecapLine(line)).toEqual({ role: 'user', text: 'revise o arquivo X' });
  });
});

/**
 * O `/reply` do `bridge ask` quer a fala com a FORMA: quebra de
 * linha, linha em branco e recuo (um diff, um bloco de código) chegam
 * intactos; só escape e controle saem, linha a linha. Sem `shape`, o achatado
 * de sempre.
 */
describe('lastAssistantTextOf({ shape: true }) — a fala com a forma', () => {
  const FALA = 'Achei 2 problemas:\n\n```diff\n+    return x\n```\n\x1b[31m  - recuado\x1b[0m';
  const FORMA = 'Achei 2 problemas:\n\n```diff\n+    return x\n```\n  - recuado';

  it('Claude: blocos `text` juntos com quebra de linha, linha a linha sanitizada', async () => {
    const home = tmpDir('bridge-recap-');
    const cwd = tmpDir('bridge-recap-cwd-');
    writeTranscript(home, cwd, REQUESTED, [
      userLine('pergunta'),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: FALA }, { type: 'tool_use', name: 'Bash' }, { type: 'text', text: 'fim' }] },
      }),
    ]);
    expect(await lastAssistantTextOf(home, { cwd, agentSessionId: REQUESTED }, { shape: true })).toBe(`${FORMA}\nfim`);
    // Sem `shape`, o achatado de sempre (uma linha só).
    expect(await lastAssistantTextOf(home, { cwd, agentSessionId: REQUESTED })).toBe(
      'Achei 2 problemas: ```diff + return x ``` - recuado fim',
    );
  });

  it('Antigravity: o `content` do PLANNER_RESPONSE com a forma', async () => {
    const path = writeAgyTranscript(tmpDir('bridge-agy-recap-'), AGY_ID, [agyUser('pergunta'), agyPlanner(`\n${FALA}\n\n`)]);
    const home = tmpDir('bridge-recap-');
    const cwd = tmpDir('bridge-recap-cwd-');
    expect(await lastAssistantTextOf(home, { cwd, agent: 'antigravity', transcriptPath: path }, { shape: true })).toBe(FORMA);
  });

  it('sem corte de RECAP_ITEM_MAX: fala longa chega inteira', async () => {
    const home = tmpDir('bridge-recap-');
    const cwd = tmpDir('bridge-recap-cwd-');
    const longa = Array.from({ length: 40 }, (_, i) => `linha ${i} ${'x'.repeat(40)}`).join('\n');
    writeTranscript(home, cwd, REQUESTED, [userLine('pergunta'), assistantLine(longa)]);
    expect(await lastAssistantTextOf(home, { cwd, agentSessionId: REQUESTED }, { shape: true })).toBe(longa);
  });
});
