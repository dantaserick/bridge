/**
 * `bridge watch` — os eventos do `/ws` do core saindo no terminal, um por
 * linha, até `Ctrl+C`.
 *
 * Por que existe (BACKLOG, "Ideias"): o filtro `?events=` já existia no `/ws`
 * pro processo main do Electron, mas nada fora da UI conseguia olhar o
 * barramento. Um agente rodando dentro de um painel — ou o dono depurando um
 * hook que não dispara — não tinha como responder "o core está emitindo isso?"
 * sem abrir a janela.
 *
 * Zero dependência, como o resto da CLI: o `WebSocket` é global no Node 22+.
 * Ele não manda header custom no handshake, então o token vai por `?token=`,
 * que é o caminho que o `/ws` já aceita pelo mesmo motivo (ver `auth.ts` do
 * core). O token NÃO é impresso: a linha de status mostra só a porta.
 */
import { t, type Language } from '@bridge/shared';
import type { Flags } from './commands.js';
import { CliError, type Instance } from './client.js';

/** Prefixos de `type` aceitos pelo `?events=` — a mesma lista que o `/ws` filtra. */
function parseEvents(flags: Flags, lang: Language): string[] {
  // Mesma regra do resto da CLI: flag que o comando não declara é erro, não
  // silêncio — `--evets notification` não pode virar "assiste a tudo".
  for (const name of Object.keys(flags)) {
    if (name !== 'events') throw new CliError({ key: 'cli.erro.flagDesconhecida', params: { flag: name } });
  }
  const raw = flags.events;
  if (raw === undefined) return [];
  if (typeof raw !== 'string') throw new CliError({ key: 'cli.uso.watch' });
  return raw
    .split(',')
    .map((prefix) => prefix.trim())
    .filter((prefix) => prefix !== '');
}

/** `12:03:41` — carimbo local, que é o que serve pra casar com o que se viu na tela. */
function stamp(): string {
  return new Date().toTimeString().slice(0, 8);
}

/**
 * Linha humana de um evento: hora, `type` e o identificador que ele carrega
 * (`id`, `sessionId` ou `workspaceId`), que é o suficiente pra saber de quem
 * ele fala. O corpo inteiro sai com `--json`.
 */
function humanLine(msg: Record<string, unknown>, lang: Language): string {
  const type = typeof msg.type === 'string' ? msg.type : t(lang, 'cli.watch.semType');
  const who = [msg.id, msg.sessionId, msg.workspaceId, msg.tabId].find((v) => typeof v === 'string');
  return `${stamp()}  ${type}${who ? `  ${String(who)}` : ''}`;
}

export interface WatchIo {
  out: (line: string) => void;
  status: (line: string) => void;
}

const DEFAULT_IO: WatchIo = { out: (line) => console.log(line), status: (line) => console.error(line) };

/**
 * O que muda quando quem liga o socket NÃO é o `bridge watch`, e sim outro
 * comando que precisa acompanhar o barramento até uma condição (hoje o
 * `bridge ask`, esperando o `script.finished` do roteiro dele).
 */
export interface WatchOpts {
  /**
   * Fim do acompanhamento: `true` fecha o socket e o `cmdWatch` resolve `0`,
   * como se o `Ctrl+C` tivesse sido dado. Sem isto o comando ficaria ligado
   * pra sempre, que é o certo pro `watch` e errado pra quem só quer ver um
   * trabalho terminar.
   */
  until?: (msg: Record<string, unknown>) => boolean;
  /**
   * Roda quando a inscrição está PROVADA de pé — o `hello` (o snapshot que
   * abre toda conexão do `/ws`) chegou —, antes de qualquer evento
   * interessante. É onde quem usa o `cmdWatch` como acompanhamento dispara o
   * trabalho que vai GERAR os eventos: o `bridge ask` POSTa o roteiro aqui,
   * porque POSTar antes do socket perderia o primeiro `script.step` (e, num
   * roteiro rápido, o `script.finished` inteiro — o comando ficaria pendurado
   * esperando um evento que já passou).
   *
   * `false`, ou um erro, fecha o socket na hora: o trabalho não começou, não
   * há o que acompanhar. Quem chamou é que sabe o que fazer com a falha, então
   * ela não sobe daqui.
   */
  onReady?: () => Promise<boolean>;
  /**
   * Formata E filtra o evento: `undefined` = "não é da minha conta", e aí nem
   * o `--json` o imprime — é o que mantém o `hello` (que ignora o `?events=`,
   * por ser o snapshot de abertura) fora do stream de quem pediu um filtro
   * estreito. Ausente = a linha de sempre do `bridge watch`.
   */
  line?: (msg: Record<string, unknown>) => string | undefined;
}

/**
 * Fica ligado até o socket fechar (o `Ctrl+C` fecha por `SIGINT`). Devolve o
 * código de saída: `0` quando o fim foi pedido daqui, `1` quando o core caiu
 * ou recusou a conexão — do mesmo jeito que os outros comandos.
 *
 * A linha de status vai pro STDERR de propósito: assim `bridge watch --json |
 * jq` recebe só os eventos, sem a saudação no meio.
 */
export function cmdWatch(
  instance: Instance,
  flags: Flags,
  json: boolean,
  lang: Language,
  io: WatchIo = DEFAULT_IO,
  opts: WatchOpts = {},
): Promise<number> {
  const events = parseEvents(flags, lang);
  const query = new URLSearchParams({ token: instance.token });
  if (events.length > 0) query.set('events', events.join(','));

  return new Promise<number>((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${instance.port}/ws?${query.toString()}`);
    let closedByUs = false;
    /** O `onReady` roda UMA vez — o `hello` é um só, mas a guarda é barata. */
    let pronto = false;

    /**
     * Tira os dois handlers de sinal. Roda no `close` (o caminho normal) E no
     * `catch` do `stop` — sem isso, um `socket.close()` que estourasse
     * resolvia a Promise mas deixava `SIGINT`/`SIGTERM` presos ao processo:
     * quem chamasse o `cmdWatch` de dentro de outro comando ficaria com um
     * listener morto por chamada, e o `Ctrl+C` seguinte cairia num socket que
     * já não existe.
     */
    const detach = (): void => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    };

    const stop = (): void => {
      closedByUs = true;
      try {
        socket.close(1000, 'bridge watch');
      } catch {
        // O `close` estourou: o `onclose` não vem, então a limpeza é aqui.
        detach();
        resolve(0);
      }
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);

    socket.onopen = () => {
      const filtro =
        events.length > 0
          ? t(lang, 'cli.watch.eventos', { eventos: events.join(', ') })
          : t(lang, 'cli.watch.todosEventos');
      io.status(t(lang, 'cli.watch.ligado', { porta: instance.port, filtro }));
    };
    socket.onmessage = (ev: MessageEvent) => {
      const text = typeof ev.data === 'string' ? ev.data : String(ev.data);
      let msg: Record<string, unknown> | undefined;
      try {
        msg = JSON.parse(text) as Record<string, unknown>;
      } catch {
        msg = undefined;
      }
      // Sem `opts.line` nada muda: o `--json` cospe o texto cru (mesmo o
      // ilegível, que é informação de que veio lixo) e o humano ignora o que
      // não for JSON. COM ele, quem decide se o evento sai é o chamador — nos
      // dois modos, pra que o `--json` continue sendo só o que ele pediu.
      const line = msg && opts.line ? opts.line(msg) : undefined;
      const interessa = opts.line ? line !== undefined : true;
      if (json) {
        if (interessa) io.out(text);
      } else if (msg && interessa) {
        io.out(line ?? humanLine(msg, lang));
      }
      if (msg && opts.until?.(msg)) stop();
      // Depois de imprimir o `hello`, e só então: daqui em diante todo evento
      // que o trabalho gerar já encontra este ouvinte de pé.
      if (!pronto && msg?.type === 'hello') {
        pronto = true;
        void (async () => {
          try {
            if ((await opts.onReady?.()) === false) stop();
          } catch {
            stop();
          }
        })();
      }
    };
    // O `error` do WebSocket não conta o motivo (o evento é anônimo por
    // especificação); quem sabe se foi fechamento pedido ou queda é o `close`.
    socket.onerror = () => undefined;
    socket.onclose = () => {
      detach();
      if (!closedByUs) io.status(t(lang, 'cli.watch.coreFechou'));
      resolve(closedByUs ? 0 : 1);
    };
  });
}
