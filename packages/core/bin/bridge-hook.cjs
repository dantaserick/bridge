#!/usr/bin/env node
'use strict';

// Shim invocado pelo Claude Code (e pelo Antigravity) a cada hook/statusline.
// Roda dentro do processo do agente: NUNCA pode travar, nunca pode escrever
// lixo em stderr que confunda o agente, e nunca pode sair com código != 0 —
// por contrato, qualquer falha (rede, porta fechada, timeout, JSON quebrado)
// vira um `{}` silencioso (ou linha vazia no StatusLine) e `exit(0)`.

const http = require('node:http');

const MAX_STDIN_BYTES = 1024 * 1024;
// Orçamento de hook: o Claude Code fica bloqueado neste processo enquanto ele
// não sai, então o teto tem que ser curto — mas grande o bastante pra o core
// responder. Desde a ADR-012 não há processo externo nesse caminho (a
// statusline é montada em memória, em `src/quota.ts`), então 5 s é folga; se o
// shim desistisse antes do core, toda statusline lenta sairia vazia.
const TIMEOUT_MS = 5000;

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }

    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };

    process.stdin.on('data', (chunk) => {
      if (total >= MAX_STDIN_BYTES) return;
      const remaining = MAX_STDIN_BYTES - total;
      const piece = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      chunks.push(piece);
      total += piece.length;
    });
    process.stdin.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => finish(''));
  });
}

function main() {
  // `@env`: o agy lê UM `hooks.json` global, sem
  // `--settings` por invocação, então a linha gravada lá não pode carregar o
  // id da sessão — ela leva o token `@env`, e o id vem do `BRIDGE_SESSION`
  // que o agy herdou do PTY do Bridge. Num agy aberto num terminal comum a
  // variável não existe: cai no `if` abaixo e sai a resposta neutra na hora,
  // sem rede, e o agy do dono segue como se o hook nem existisse.
  const rawSessionId = process.argv[2];
  const sessionId = rawSessionId === '@env' ? process.env.BRIDGE_SESSION : rawSessionId;
  const event = process.argv[3];
  const isStatusLine = event === 'StatusLine';
  // Resposta neutra. No `PreToolUse` do Antigravity (`@env`) o `decision` é
  // OBRIGATÓRIO: medido em 21/10/2026 com o agy 1.4.2, `{}` vira "tool call
  // denied by pre-tool hook" — e o `hooks.json` é global, então isso travava
  // toda ferramenta de todo agy, dentro ou fora do Bridge. `ask` devolve a
  // decisão à política do próprio agy (o `read_file` passou sem pergunta,
  // medido); `allow` pularia a aprovação do dono, por isso nunca.
  const isAgyPreTool = rawSessionId === '@env' && event === 'PreToolUse';
  const neutral = isAgyPreTool ? '{"decision":"ask"}' : '{}';

  const exitOk = (out) => {
    if (out) process.stdout.write(out);
    process.exit(0);
  };
  const exitFail = () => exitOk(isStatusLine ? '' : neutral);

  const port = process.env.BRIDGE_PORT;
  const token = process.env.BRIDGE_TOKEN;
  if (!port || !token || !sessionId || !event) {
    exitFail();
    return;
  }

  readStdin()
    .then((stdin) => {
      const body = stdin && stdin.length > 0 ? stdin : '{}';
      const path = `/hooks/${encodeURIComponent(sessionId)}/${encodeURIComponent(event)}?token=${encodeURIComponent(token)}`;

      let settled = false;
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: Number(port),
          path,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body, 'utf8'),
          },
          timeout: TIMEOUT_MS,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            if (settled) return;
            settled = true;
            // 4xx/5xx (token errado, rota fora do ar): o corpo é um JSON de
            // erro do core, nunca a resposta que o hook espera. Ecoar isso
            // faria o agente ler `{"error":...}` como diretiva de hook —
            // trata como falha e devolve o `{}`/linha vazia do contrato.
            if (res.statusCode >= 400) {
              exitFail();
              return;
            }
            const text = Buffer.concat(chunks).toString('utf8');
            if (isStatusLine) {
              exitOk(text);
              return;
            }
            if (text) {
              try {
                const parsed = JSON.parse(text);
                // O core libera com `{}` (formato do Claude): no agy isso é deny.
                if (isAgyPreTool && !(parsed && typeof parsed.decision === 'string')) {
                  exitOk(neutral);
                  return;
                }
                exitOk(text);
                return;
              } catch {
                // corpo não é JSON válido — cai no {} abaixo.
              }
            }
            // Corpo vazio ou inválido: a resposta neutra (ver `neutral`).
            exitOk(neutral);
          });
        },
      );

      req.on('timeout', () => {
        if (settled) return;
        settled = true;
        req.destroy();
        exitFail();
      });
      req.on('error', () => {
        if (settled) return;
        settled = true;
        exitFail();
      });

      req.write(body);
      req.end();
    })
    .catch(() => exitFail());
}

try {
  main();
} catch {
  const ev = process.argv[3];
  process.stdout.write(ev === 'StatusLine' ? '' : process.argv[2] === '@env' && ev === 'PreToolUse' ? '{"decision":"ask"}' : '{}');
  process.exit(0);
}
