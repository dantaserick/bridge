import type { UsageAgent, UsageLimitWindow } from '@bridge/shared';
import { useT } from '../../i18n.js';
import { displayText, limitCards, limitGroups, limitsFor, noLimitsLabel, noLimitsNote, type LimitCardModel } from '../../usageModel.js';

/**
 * Os medidores de limite do painel: UM cartão por janela do array, nunca dois
 * fixos. O payload do Claude Code pode ganhar `seven_day_opus` amanhã, e a
 * janela nova tem que aparecer com a chave crua como rótulo (`.limit-label
 * .raw`) em vez de sumir.
 *
 * Lista vazia é resposta legítima (conta de API key não recebe `rate_limits`):
 * o lugar da grade vira um cartão chato dizendo por quê, e não duas barras
 * zeradas, que leriam como cota intacta.
 *
 * `limits` chega com as janelas dos DOIS agentes (é o que o core guarda); o
 * filtro por `agent` é daqui. No Antigravity a cota é por grupo de modelos, e
 * cada grupo ganha um título acima dos cartões dele — "Limite de 5 horas" três
 * vezes sem dizer de quê seria ilegível.
 */
export function LimitCards({
  limits,
  now,
  agent = 'claude',
}: {
  limits: readonly UsageLimitWindow[];
  now: number;
  agent?: UsageAgent;
}): JSX.Element {
  const { t, lang } = useT();
  const own = limitsFor(limits, agent);
  if (own.length === 0) {
    return (
      <div className="usage-limits">
        <div className="limit-card flat">
          {agent === 'antigravity' ? (
            <span className="limit-flat-label">{t('uso.agy.semLimites')}</span>
          ) : (
            <>
              <span className="limit-flat-label">{noLimitsLabel(lang)}</span>
              <p className="limit-flat-note">{noLimitsNote(lang)}</p>
            </>
          )}
        </div>
      </div>
    );
  }

  if (agent === 'antigravity') {
    return (
      <div className="usage-limits">
        {limitGroups(own).flatMap(({ group, windows }) => {
          const name = group ? displayText(group, 60) : undefined;
          return [
            ...(name
              ? [
                  <div className="usage-section-title usage-limit-group" key={`g:${group}`}>
                    {name}
                  </div>,
                ]
              : []),
            ...limitCards(windows, lang, now).map((card) => <LimitCard key={card.window} card={card} group={name} />),
          ];
        })}
      </div>
    );
  }

  return (
    <div className="usage-limits">
      {limitCards(own, lang, now).map((card) => (
        <LimitCard key={card.window} card={card} />
      ))}
    </div>
  );
}

function LimitCard({ card, group }: { card: LimitCardModel; group?: string }): JSX.Element {
  // No Antigravity o rótulo sozinho ("Limite de 5 horas") não diz de QUAL
  // grupo: o leitor de tela não vê o título acima do cartão.
  const name = group ? `${group} · ${card.label}` : card.label;
  return (
    <div className="limit-card">
      <div className="limit-head">
        <span className={card.raw ? 'limit-label raw mono' : 'limit-label'}>{card.label}</span>
      </div>
      <div className="limit-figure">
        <span className={`limit-pct mono ${card.level}`}>{card.pct}</span>
        {card.reset && <span className="limit-reset">{card.reset}</span>}
      </div>
      {/*
        `role="meter"` com `aria-valuenow/min/max`: isto É um medidor, e o
        papel certo faz o leitor de tela anunciar "23 de 100" além do
        rótulo — com `role="img"` a barra era só uma figura com legenda, e
        quem navega por medidores não a encontrava.

        O `aria-label` continua junto porque o número sozinho não diz de
        QUAL janela é; e o valor é o mesmo `fill` que desenha a barra (já
        preso em 0–100), pra que o que se ouve e o que se vê nunca
        divirjam.
      */}
      <div
        className="limit-bar"
        role="meter"
        aria-label={`${name}: ${card.pct}`}
        aria-valuenow={card.fill}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span className={`limit-fill ${card.level}`} style={{ width: `${card.fill}%` }} />
      </div>
    </div>
  );
}
