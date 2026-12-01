import type { UsageAgent } from '@bridge/shared';
import { useT } from '../../i18n.js';

/**
 * `Claude | Antigravity` — de QUAL agente o painel fala. Mesma
 * cápsula e mesma semântica do `RangeToggle` (`role="group"` + `aria-pressed`):
 * é um controle de dois estados, não dois botões soltos. Quem decide se ele
 * aparece é o painel (`showAgentToggle`): sem `agy` instalado e sem janela dele,
 * não há o que escolher.
 */
export function AgentToggle({
  agent,
  onChange,
}: {
  agent: UsageAgent;
  onChange: (agent: UsageAgent) => void;
}): JSX.Element {
  const { t } = useT();
  const options: ReadonlyArray<{ value: UsageAgent; label: string }> = [
    { value: 'claude', label: t('uso.agente.claude') },
    { value: 'antigravity', label: t('uso.agente.antigravity') },
  ];
  return (
    <div className="usage-range" role="group" aria-label={t('uso.painel.agente')}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className={option.value === agent ? 'active' : undefined}
          aria-pressed={option.value === agent}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
