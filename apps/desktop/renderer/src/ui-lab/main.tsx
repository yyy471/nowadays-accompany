import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Button, ConfirmProvider, Field, ModalLayerProvider, MotionPolicyProvider,
  Select, UiThemeScope, useMotionPolicy
} from '../ui';
import { EditorSample, FeedbackSample, ListDetailSample } from './samples';
import '../styles/legacy/base.css';
import '../styles/legacy/components.css';
import '../ui/theme.css';
import '../ui/fonts.css';
import '../ui/character-tokens.css';
import '../ui/motion-reduced.css';
import '../ui/character-theme.css';
import './lab.css';

const tabs = [
  { id: 'editor', label: '分组编辑', Sample: EditorSample },
  { id: 'feedback', label: '操作与反馈', Sample: FeedbackSample },
  { id: 'list', label: '清单详情', Sample: ListDetailSample }
] as const;

function Lab() {
  const [preset, setPreset] = useState<'daylight' | 'nightwave'>('daylight');
  const [reduced, setReduced] = useState(false);
  const [compact, setCompact] = useState(false);
  const [sample, setSample] = useState<(typeof tabs)[number]['id']>('editor');
  const selected = tabs.find(tab => tab.id === sample) ?? tabs[0];
  const CurrentSample = selected.Sample;
  return <MotionPolicyProvider preference={reduced ? 'reduced' : 'full'}>
    <ModalLayerProvider><ConfirmProvider>
      <LabTheme preset={preset}>
        <div className="lab-shell">
          <header className="lab-header">
            <div>
              <h1>组件与布局样例</h1>
              <p>本地开发预览 · 示例数据</p>
            </div>
            <div className="lab-preferences">
              <Field label="主题"><Select value={preset} onChange={event => setPreset(event.target.value === 'nightwave' ? 'nightwave' : 'daylight')}>
                <option value="daylight">白昼</option><option value="nightwave">晚风</option>
              </Select></Field>
              <Field label="动效"><Select value={reduced ? 'reduced' : 'full'} onChange={event => setReduced(event.target.value === 'reduced')}>
                <option value="full">完整</option><option value="reduced">减少</option>
              </Select></Field>
              <Field label="样例宽度"><Select value={compact ? 'compact' : 'wide'} onChange={event => setCompact(event.target.value === 'compact')}>
                <option value="wide">随窗口</option><option value="compact">窄容器</option>
              </Select></Field>
            </div>
          </header>
          <nav aria-label="样例分类" className="lab-actions">
            {tabs.map(tab => <Button key={tab.id} size="sm" variant={sample === tab.id ? 'primary' : 'default'}
              aria-pressed={sample === tab.id} onClick={() => setSample(tab.id)}>{tab.label}</Button>)}
          </nav>
          <main className="lab-preview" data-width={compact ? 'compact' : 'wide'}>
            <CurrentSample />
          </main>
        </div>
      </LabTheme>
    </ConfirmProvider></ModalLayerProvider>
  </MotionPolicyProvider>;
}

function LabTheme({ preset, children }: React.PropsWithChildren<{ preset: 'daylight' | 'nightwave' }>) {
  const { reduced } = useMotionPolicy();
  return <UiThemeScope theme="xiacheng" preset={preset} motion={reduced ? 'reduced' : 'full'} className="lab-theme">{children}</UiThemeScope>;
}

// 从文档获得样例默认值，避免动效 Provider 访问持久化偏好。
document.documentElement.dataset.motion = 'full';
createRoot(document.getElementById('root')!).render(<StrictMode><Lab /></StrictMode>);
