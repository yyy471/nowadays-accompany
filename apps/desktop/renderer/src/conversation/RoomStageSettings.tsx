import { useEffect, useState } from 'react';
import { api } from '../api';
import { Button, Field, Modal, Select, useConfirm } from '../ui';
import { decisionPath, policyChange, stagePolicies, type RoomStageSettings, type StageEvidencePolicy,
  type StageSuggestion } from './room-stage-policy';

export function StagePolicyField({ value, change, disabled, label = '群聊经历如何影响单人剧情' }: {
  label?: string;
  value: StageEvidencePolicy; change: (policy: StageEvidencePolicy) => void; disabled: boolean;
}) {
  return <Field label={label} hint={stagePolicies[value].hint}>
    <Select name="stageEvidencePolicy" value={value} disabled={disabled}
      onChange={event => change(event.target.value as StageEvidencePolicy)}>
      {Object.entries(stagePolicies).map(([id, option]) => <option key={id} value={id}>{option.label}</option>)}
    </Select>
  </Field>;
}

const failure = (error: unknown) => error instanceof Error ? error.message : '无法读取主线阶段建议，请重试。';

export function RoomStageDialog({ roomId, name, close }: { roomId: string; name: string; close: () => void }) {
  const confirm = useConfirm();
  const path = '/v1/rooms/' + encodeURIComponent(roomId) + '/stage-evidence';
  const [snapshot, setSnapshot] = useState<RoomStageSettings>();
  const [draft, setDraft] = useState<StageEvidencePolicy>('isolated');
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [open, setOpen] = useState(true);
  const dirty = !!snapshot && draft !== snapshot.stageEvidencePolicy;

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setBusy('load');
    void api<RoomStageSettings>(path, { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted) return;
        setSnapshot(data);
        setDraft(data.stageEvidencePolicy);
      })
      .catch(reason => { if (!controller.signal.aborted) setError(failure(reason)); })
      .finally(() => { if (!controller.signal.aborted) setBusy(''); });
    return () => controller.abort();
  }, [path, refresh]);

  async function save() {
    if (!snapshot || !dirty || busy) return;
    setBusy('save');
    setError('');
    setNotice('');
    try {
      const saved = await api<RoomStageSettings>(path, { method: 'PUT', body: policyChange(snapshot, draft) });
      setSnapshot(saved);
      setDraft(saved.stageEvidencePolicy);
      setNotice('策略已保存。');
    } catch (reason) { setError(failure(reason)); }
    finally { setBusy(''); }
  }

  async function decide(item: StageSuggestion, action: 'approve' | 'reject') {
    if (dirty || busy) return;
    setBusy(item.candidateId + action);
    setNotice('');
    setError('');
    try {
      await api(decisionPath(item, action), { method: 'POST' });
      setNotice(action === 'approve' ? item.roleName + '的主线阶段已切换为「' + item.proposedStageTitle + '」。' : '已拒绝这条建议。');
      setRefresh(n => n + 1);
    } catch (reason) { setError(failure(reason)); }
    finally { setBusy(''); }
  }

  async function leave() {
    if (dirty && !await confirm({ title: '放弃更改？', description: '群聊对单人剧情的影响还未保存。', confirmLabel: '放弃更改', cancelLabel: '继续编辑' })) return;
    setOpen(false);
  }
  return <Modal open={open} title="群聊经历如何影响单人剧情" description={name} onExited={close}
    closeDisabled={!!busy && busy !== 'load'} onClose={() => void leave()}>
    <div className="room-options room-modal-content room-stage-settings">
      {snapshot && <StagePolicyField label="推进方式" value={draft} change={policy => { setDraft(policy); setNotice(''); }}
        disabled={!!busy}/>}
      <div className="room-stage-actions">
        {snapshot && <Button variant="primary" disabled={!dirty || !!busy} busy={busy === 'save'}
          onClick={() => void save()}>保存策略</Button>}
        <Button disabled={!!busy} busy={busy === 'load'} onClick={() => { setNotice(''); setRefresh(n => n + 1); }}>
          {dirty ? '放弃编辑并刷新' : '刷新建议'}
        </Button>
      </div>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {snapshot && (snapshot.stageEvidencePolicy === 'allow_main_review' || snapshot.suggestions.length > 0) &&
        <section className="room-history" aria-label="待确认建议">
          <strong>待确认建议 · {snapshot.suggestions.length}</strong>
          {!snapshot.suggestions.length && <p>目前没有需要确认的阶段变化。</p>}
          {snapshot.suggestions.map(item => <article key={item.candidateId}>
            <p><strong>{item.roleName}</strong>　{item.currentStageTitle} → {item.proposedStageTitle}</p>
            {item.sources.map(source => <p key={source.turnId}>
              第 {source.seq} 棒 · {source.speaker}（第 {source.revision} 版）<br/>{source.summary}
            </p>)}
            <div className="room-stage-actions">
              <Button size="sm" variant="primary" busy={busy === item.candidateId + 'approve'} disabled={!!busy || dirty}
                onClick={() => void decide(item, 'approve')}>确认推进</Button>
              <Button size="sm" disabled={!!busy || dirty} busy={busy === item.candidateId + 'reject'}
                onClick={() => void decide(item, 'reject')}>拒绝</Button>
            </div>
          </article>)}
        </section>}
    </div>
  </Modal>;
}
