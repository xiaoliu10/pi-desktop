import { useEffect, useRef, useState } from 'react';
import { THINKING_LEVELS } from '../../../shared/composer';
import { isOrchestratorPair, ORCHESTRATOR_DEFAULT_REWORK_LIMIT, type OrchestratorModelRef, type OrchestratorPair } from '../../../shared/orchestrator';
import type { ProviderCardData } from '../contracts';
import { isAvailable } from './thinking-level-chips';

interface Props {
  pair?: OrchestratorPair;
  project?: string;
  providers: ProviderCardData[];
  onSave: (pair: OrchestratorPair | null) => Promise<void>;
}

export function OrchestratorPairSetting(props: Props) {
  const [open, setOpen] = useState(false);
  const { pair } = props;
  return <div className="pi-settingrow">
    <div className="pi-settingrow__text">
      <div className="pi-settingrow__title">{props.project ? '项目编排配对' : 'Orchestrator 双模型编排（全局）'}</div>
      {props.project && <div className="pi-settingrow__desc">{props.project}</div>}
      <div className="pi-settingrow__desc">{pair
        ? `${formatModel(pair.planner)} → ${formatModel(pair.executor)} · 最多返工 ${pair.reworkLimit} 次`
        : props.project ? '使用全局配对' : '尚未配置规划者和执行者'}</div>
    </div>
    <button type="button" className="pi-btn pi-btn--outline" onClick={() => setOpen(true)}>{props.project ? '配置项目配对' : '配置编排配对'}</button>
    {open && <PairEditor {...props} onClose={() => setOpen(false)} />}
  </div>;
}

function formatModel(ref: OrchestratorModelRef) { return `${ref.provider} / ${ref.modelId}`; }
function modelKey(ref: OrchestratorModelRef) { return JSON.stringify([ref.provider, ref.modelId]); }

function catalogOptions(providers: ProviderCardData[]) {
  return providers.filter(p => p.enabled && p.id.trim()).flatMap(p => p.models.filter(m => m.id.trim()).map(model => {
    const ref: OrchestratorModelRef = { provider: p.id, modelId: model.id };
    return { ref, key: modelKey(ref), levels: model.reasoning ? THINKING_LEVELS.filter(level => isAvailable(model.thinkingLevelMap ?? {}, level)) : [] };
  }));
}

function RoleFields({ label, options, value, onChange }: {
  label: string; options: ReturnType<typeof catalogOptions>; value?: OrchestratorModelRef;
  onChange: (ref?: OrchestratorModelRef) => void;
}) {
  const key = value ? modelKey(value) : '';
  const selected = options.find(option => option.key === key);
  const levels = selected?.levels ?? [];
  const staleLevel = value?.thinkingLevel && !levels.includes(value.thinkingLevel) ? value.thinkingLevel : undefined;
  return <>
    <label>{label}模型<select value={key} onChange={e => onChange(options.find(option => option.key === e.target.value)?.ref)}>
      <option value="">选择模型</option>
      {value && !selected && <option value={key} disabled>{formatModel(value)}（不可用）</option>}
      {options.map(option => <option key={option.key} value={option.key}>{formatModel(option.ref)}</option>)}
    </select></label>
    <label>{label}思考等级<select value={value?.thinkingLevel ?? ''} disabled={!selected || (!levels.length && !staleLevel)}
      onChange={e => {
        if (!selected) return;
        const thinkingLevel = levels.find(level => level === e.target.value);
        onChange(thinkingLevel ? { ...selected.ref, thinkingLevel } : selected.ref);
      }}>
      <option value="">模型默认</option>
      {staleLevel && <option value={staleLevel} disabled>{staleLevel}（不可用）</option>}
      {levels.map(level => <option key={level}>{level}</option>)}
    </select></label>
  </>;
}

function PairEditor({ pair, project, providers, onSave, onClose }: Props & { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [planner, setPlanner] = useState(pair?.planner);
  const [executor, setExecutor] = useState(pair?.executor);
  const [limit, setLimit] = useState(String(pair?.reworkLimit ?? ORCHESTRATOR_DEFAULT_REWORK_LIMIT));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const options = catalogOptions(providers);
  const draft = { planner, executor, reworkLimit: limit === '' ? NaN : Number(limit) };
  const selectable = (ref: OrchestratorModelRef) => options.some(option => option.key === modelKey(ref)
    && (!ref.thinkingLevel || option.levels.includes(ref.thinkingLevel)));
  const valid = isOrchestratorPair(draft) && selectable(draft.planner) && selectable(draft.executor);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  const persist = async (next: OrchestratorPair | null) => {
    setSaving(true);
    setError('');
    try { await onSave(next); onClose(); }
    catch (e) { setSaving(false); setError(e instanceof Error ? e.message : String(e)); }
  };
  return <dialog ref={dialog} className="pi-provider-dialog" aria-labelledby="pi-orchestrator-pair-title"
    onCancel={e => { e.preventDefault(); if (!saving) onClose(); }}>
    <header className="pi-provider-dialog__header"><h2 id="pi-orchestrator-pair-title">{project ? '项目编排配对' : '编排配对'}</h2></header>
    <form className="pi-providerform" onSubmit={e => { e.preventDefault(); if (!saving && valid) void persist(draft); }}>
      <fieldset disabled={saving}>
        {project && <p className="pi-providerform__hint">{project}</p>}
        {!options.length && <p className="pi-providerform__hint">目录中没有可用模型，请先配置提供商或刷新模型目录。</p>}
        <RoleFields label="规划者" options={options} value={planner} onChange={setPlanner} />
        <RoleFields label="执行者" options={options} value={executor} onChange={setExecutor} />
        {planner && executor && planner.provider !== executor.provider && <p className="pi-providerform__hint">同一会话的历史会发送给 {planner.provider} 和 {executor.provider}。</p>}
        <label>返工上限<input type="number" min="0" step="1" required value={limit} onChange={e => setLimit(e.target.value)} /></label>
      </fieldset>
      {error && <em className="pi-providerform__err" role="alert">{error}</em>}
      <div className="pi-providerform__actions">
        {pair && <button type="button" className="pi-btn pi-btn--danger" disabled={saving} onClick={() => void persist(null)}>{project ? '恢复使用全局配对' : '清除配对'}</button>}
        <button type="button" className="pi-btn pi-btn--outline" disabled={saving} onClick={onClose}>取消</button>
        <button type="submit" className="pi-btn pi-btn--primary" disabled={saving || !valid}>保存</button>
      </div>
    </form>
  </dialog>;
}
