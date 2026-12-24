import { errorText } from '../../lib/error-text';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import {
  buildTokenUsageQuery,
  usageCoverage,
  categoryLabel,
  formatCacheHitRate,
  formatExactTokenCount,
  formatTokenCount,
  parseTokenBigInt,
  sharePercent,
  TOKEN_CATEGORY_LABELS,
  TOKEN_USAGE_RANGES,
  type TokenUsageCategory,
  type TokenUsageRange,
  type TokenUsageSummaryView,
  type TokenUsageTotalsView,
} from '../../token-usage';
import { AsyncBoundary, Button, Disclosure, DropdownMenu, Field, Select } from '../../ui';
import { useWrite } from './write-runner';
import '../../styles/token-usage.css';

function maxTotalOf(rows: ReadonlyArray<{ totalTokens: string }>): string {
  let best = 0n;
  for (const row of rows) {
    const value = parseTokenBigInt(row.totalTokens);
    if (value > best) best = value;
  }
  return best.toString();
}

const FAILURE_REASON_LABELS: Record<string, string> = {
  rate_limit: '请求限流',
  rate_limited: '请求限流',
  RATE_LIMITED: '请求限流',
  timeout: '请求超时',
  MODEL_TIMEOUT: '请求超时',
  aborted: '请求已取消',
  cancelled: '请求已取消',
  canceled: '请求已取消',
  network: '网络连接失败',
  NETWORK_ERROR: '网络连接失败',
  fetch_failed: '网络连接失败',
  auth: '认证失败',
  unauthorized: '认证失败',
  forbidden: '无访问权限',
  quota: '额度不足',
  insufficient_quota: '额度不足',
  server_error: '服务端异常',
  context_length_exceeded: '上下文超限',
  invalid_request: '请求参数无效',
  unknown: '未知原因',
};

function formatFailureReason(reason: string): string {
  if (FAILURE_REASON_LABELS[reason]) return FAILURE_REASON_LABELS[reason];
  const lower = reason.toLowerCase();
  if (lower.includes('429') || lower.includes('rate')) return '请求限流';
  if (lower.includes('timeout') || lower.includes('timed out')) return '请求超时';
  if (lower.includes('401') || lower.includes('403') || lower.includes('auth')) return '密钥或权限无效';
  if (lower.includes('quota') || lower.includes('billing')) return '额度不足';
  if (lower.includes('network') || lower.includes('econn') || lower.includes('enotfound') || lower.includes('fetch')) return '网络连接失败';
  if (lower.includes('500') || lower.includes('502') || lower.includes('503') || lower.includes('504')) return '服务端异常';
  if (lower.includes('cancel') || lower.includes('abort')) return '请求已取消';
  return reason;
}

function formatFeeAmount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value < 0.01) return value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  if (value < 1) return value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  return value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatFeeSummary(fees: { CNY: number; USD: number }): string {
  const parts: string[] = [];
  if (fees.CNY > 0) parts.push(`¥${formatFeeAmount(fees.CNY)}`);
  if (fees.USD > 0) parts.push(`$${formatFeeAmount(fees.USD)}`);
  return parts.length ? parts.join(' + ') : '¥0.00';
}

function Diagnostics({ totals, priceAction }: { totals: TokenUsageTotalsView; priceAction: ReactNode }) {
  const data = totals.diagnostics;
  if (!data) return null;
  const time = (value: number | null) => value === null ? '未知' : `${value.toLocaleString('zh-CN')} ms`;
  const failures = Object.entries(data.failures)
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => `${formatFailureReason(reason)} × ${count}`);
  const hasPriced = parseTokenBigInt(data.pricedCalls) > 0n;
  const hasUnpriced = parseTokenBigInt(data.pricedCalls) < parseTokenBigInt(totals.callCount);
  return <Disclosure title="调用诊断与性能指标" description={hasPriced ? `估算费用 ${formatFeeSummary(data.fees)}` : '延迟、限流与费用明细'}>
    <div className="nd-usage-diagnostics">
      <p className="nd-usage-caption">
        平均首字 {time(data.firstTextMs)}
        {data.reasoningMs !== null && <> · 平均推理耗时 {time(data.reasoningMs)}</>}
        {' '}· 平均总耗时 {time(data.elapsedMs)}
      </p>
      <p className="nd-usage-caption">
        限流 {data.rateLimited} 次
        {failures.length > 0 ? ` · ${failures.join(' · ')}` : ''}
      </p>
      <p className="nd-usage-caption">
        {hasPriced
          ? `${formatFeeSummary(data.fees)} · 已计价 ${formatExactTokenCount(data.pricedCalls)} / ${formatExactTokenCount(totals.callCount)} 次${parseTokenBigInt(data.estimates) > 0n ? `（其中估算 ${formatExactTokenCount(data.estimates)} 次）` : ''}`
          : '暂无费用数据，可为常用模型配置单价以估算费用。'}
      </p>
      {hasUnpriced && priceAction}
      <p className="nd-usage-caption">
        仅统计有记录的调用。{data.reasoningMs !== null ? '推理耗时从首个推理片段起算。' : ''}
      </p>
    </div>
  </Disclosure>;
}

function formatCallSummary(totals: TokenUsageTotalsView): string {
  const parts = [`已回报 ${formatTokenCount(totals.reportedCallCount)} 次`];
  if (totals.missingUsageCount !== '0') {
    parts.push(`未回报用量 ${formatTokenCount(totals.missingUsageCount)} 次`);
  }
  if (totals.failedCallCount !== '0') {
    parts.push(`失败 ${formatTokenCount(totals.failedCallCount)} 次`);
  }
  return parts.join(' · ');
}

function formatBreakdownMeta(totals: TokenUsageTotalsView): string {
  if (usageCoverage(totals) === 'unknown') return formatCallSummary(totals);
  const parts = [
    `输入 ${formatTokenCount(totals.inputTokens)}（缓存 ${formatCacheHitRate(totals.cachedTokens, totals.inputTokens)}）`,
    `输出 ${formatTokenCount(totals.outputTokens)}`,
    `${formatTokenCount(totals.callCount)} 次`,
  ];
  if (totals.missingUsageCount !== '0') {
    parts.push(`未回报 ${formatTokenCount(totals.missingUsageCount)}`);
  }
  return parts.join(' · ');
}

function ExactValue({ value, unknown = false }: { value: string; unknown?: boolean }) {
  if (unknown) return <span>未知</span>;
  const formatted = formatTokenCount(value);
  const exact = formatExactTokenCount(value);
  return <>
    <span>{formatted}</span>
    {formatted !== exact && <span className="sr-only">（精确值 {exact}）</span>}
  </>;
}

/** 全局设置「用量」分区：展示本机持久累计的 7 类 Token 消耗（只读，DL-183）。 */
export function TokenUsageSection({ active, onShowPrice }: { active: boolean; onShowPrice?: (id: string) => void }) {
  const { reportResult } = useWrite();
  const [range, setRange] = useState<TokenUsageRange>('7d');
  const [roleKey, setRoleKey] = useState('');
  const [category, setCategory] = useState('');
  const [modelKey, setModelKey] = useState('');
  const [summary, setSummary] = useState<TokenUsageSummaryView | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);
  const seqRef = useRef(0);
  const summaryRef = useRef<TokenUsageSummaryView | null>(null);
  const manualRefresh = useRef(0);
  summaryRef.current = summary;

  useEffect(() => {
    if (!active) {
      setRefreshing(false);
      return;
    }
    const seq = ++seqRef.current;
    const manual = manualRefresh.current === refreshTick && refreshTick > 0;
    manualRefresh.current = 0;
    const controller = new AbortController();
    if (summaryRef.current === null) {
      setLoading(true);
    } else {
      setRefreshing(true);
    }
    setError('');
    const url = buildTokenUsageQuery({
      range,
      roleKey: roleKey || null,
      category: (category || null) as TokenUsageCategory | null,
      modelKey: modelKey || null,
    });
    void api<TokenUsageSummaryView>(url, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        setSummary(data);
        setLoading(false);
        setRefreshing(false);
        if (manual) reportResult('用量统计已刷新');
      })
      .catch((reason) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        setLoading(false);
        setRefreshing(false);
        setError(errorText(reason));
      });
    return () => {
      controller.abort();
      setRefreshing(false);
    };
  }, [active, range, roleKey, category, modelKey, refreshTick, reportResult]);

  const triggerRefresh = useCallback(() => {
    if (manualRefresh.current) return;
    manualRefresh.current = refreshTick + 1;
    setRefreshing(true);
    setRefreshTick(refreshTick + 1);
  }, [refreshTick]);

  const hasFilters = Boolean(roleKey || category || modelKey);
  const clearFilters = () => {
    setRoleKey('');
    setCategory('');
    setModelKey('');
  };

  const roleOptions = useMemo(() => {
    const list = summary?.availableFilters.roles ?? [];
    if (!roleKey || list.some((item) => item.roleKey === roleKey)) return list;
    return [
      ...list,
      { roleKey, roleId: roleKey === '__global__' ? null : roleKey, roleName: '当前筛选角色', deleted: false },
    ];
  }, [summary, roleKey]);

  const modelOptions = useMemo(() => {
    const list = summary?.availableFilters.models ?? [];
    if (!modelKey || list.some((item) => item.modelKey === modelKey)) return list;
    return [
      ...list,
      { modelKey, resourceId: null, resourceName: '当前筛选', modelName: modelKey, deleted: false },
    ];
  }, [summary, modelKey]);

  const maxDaily = useMemo(() => (summary ? maxTotalOf(summary.daily) : '0'), [summary]);
  const maxCategory = useMemo(() => (summary ? maxTotalOf(summary.byCategory) : '0'), [summary]);
  const maxRole = useMemo(() => (summary ? maxTotalOf(summary.byRole) : '0'), [summary]);
  const maxModel = useMemo(() => (summary ? maxTotalOf(summary.byModel) : '0'), [summary]);

  const rangeDescription = summary
    ? summary.startDate === null
      ? `截至 ${summary.endDate}（全部本机记录）`
      : summary.startDate === summary.endDate
        ? `${summary.endDate}（今日）`
        : `${summary.startDate} 至 ${summary.endDate}`
    : '';

  const selectedModel = modelOptions.find(item => item.modelKey === modelKey);
  const activeFilterTags = [
    roleKey ? `角色：${roleOptions.find(item => item.roleKey === roleKey)?.roleName ?? roleKey}` : '',
    category ? `用途：${categoryLabel(category as TokenUsageCategory)}` : '',
    selectedModel ? `模型：${selectedModel.resourceName} · ${selectedModel.modelName}` : '',
  ].filter(Boolean);
  const conditions = [rangeDescription, ...activeFilterTags].filter(Boolean).join(' · ');
  const coverage = summary && usageCoverage(summary.totals);
  const unknown = coverage === 'unknown';
  const services = new Map<string, string>();
  for (const row of summary?.byModel ?? []) {
    if (row.resourceId && !row.deleted) services.set(row.resourceId, row.resourceName);
  }
  const priceItems = onShowPrice ? Array.from(services, ([id, label]) => ({ id, label, onSelect: () => onShowPrice(id) })) : [];
  const primaryUse = summary?.byCategory.length
    ? summary.byCategory.reduce((best, item) =>
      parseTokenBigInt(item.totalTokens) > parseTokenBigInt(best.totalTokens) ? item : best, summary.byCategory[0])
    : undefined;
  const totalCalls = summary ? parseTokenBigInt(summary.totals.callCount) : 0n;

  return (
    <div className="config-prose nd-usage-page">
      <header className="config-sec-head nd-usage-head">
        <h2 tabIndex={-1}>用量</h2>
        <div className="nd-usage-head-tools">
          <div className="nd-usage-ranges" role="group" aria-label="统计时间范围">
            {TOKEN_USAGE_RANGES.map((item) => (
              <button
                key={item.id}
                type="button"
                className="nd-usage-range-btn"
                aria-pressed={range === item.id}
                onClick={() => setRange(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <Button
            variant="ghost"
            size="sm"
            icon="refresh"
            busy={refreshing}
            disabled={loading}
            onClick={triggerRefresh}
          >
            刷新
          </Button>
        </div>
      </header>

      {(hasFilters || (coverage && coverage !== 'empty')) && <div className="nd-usage-filters">
        <Field label="角色">
          <Select
            aria-label="按角色筛选"
            value={roleKey}
            onChange={(event) => setRoleKey(event.target.value)}
          >
            <option value="">全部角色</option>
            {roleOptions.map((item) => (
              <option key={item.roleKey} value={item.roleKey}>
                {item.roleName}
                {item.deleted ? '（已删除）' : ''}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="用途">
          <Select
            aria-label="按用途筛选"
            value={category}
            onChange={(event) => setCategory(event.target.value)}
          >
            <option value="">全部用途</option>
            {Object.entries(TOKEN_CATEGORY_LABELS).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="模型">
          <Select truncateLabel
            aria-label="按模型筛选"
            value={modelKey}
            onChange={(event) => setModelKey(event.target.value)}
          >
            <option value="">全部模型</option>
            {modelOptions.map((item) => (
              <option key={item.modelKey} value={item.modelKey}>
                {item.resourceName} · {item.modelName}
                {item.deleted ? '（已删除）' : ''}
              </option>
            ))}
          </Select>
        </Field>
      </div>}
      {summary && <div className="nd-usage-conditions">
        <span title={conditions}>{conditions}</span>
        {hasFilters && <Button variant="ghost" size="sm" onClick={clearFilters}>清除筛选</Button>}
      </div>}

      <AsyncBoundary
        loading={loading}
        error={error}
        hasData={summary !== null}
        onRetry={triggerRefresh}
        loadingText="正在读取用量…"
      >
        {summary && (
          <>
            {totalCalls > 0n && <section
              className={`nd-usage-kpis${unknown ? ' nd-usage-kpis-compact' : ''}`}
              aria-label="Token 消耗总览"
            >
              <article className="nd-usage-kpi">
                <span className="nd-usage-kpi-label">{coverage === 'partial' ? '已统计用量' : unknown ? '用量' : '总消耗'}</span>
                <strong
                  className="nd-usage-kpi-value"
                  data-testid="usage-total-tokens"
                  title={unknown ? undefined : formatExactTokenCount(summary.totals.totalTokens)}
                >
                  <ExactValue value={summary.totals.totalTokens} unknown={unknown} />
                </strong>
                {!unknown && <small>
                  输入 {formatTokenCount(summary.totals.inputTokens)} · 输出 {formatTokenCount(summary.totals.outputTokens)}
                  {formatTokenCount(summary.totals.totalTokens) !== formatExactTokenCount(summary.totals.totalTokens) && (
                    <> · 精确 {formatExactTokenCount(summary.totals.totalTokens)}</>
                  )}
                </small>}
              </article>

              {!unknown && <>
                <article className="nd-usage-kpi">
                  <span className="nd-usage-kpi-label">输入与缓存</span>
                  <strong
                    className="nd-usage-kpi-value"
                    data-testid="usage-input-tokens"
                    title={formatExactTokenCount(summary.totals.inputTokens)}
                  >
                    <ExactValue value={summary.totals.inputTokens} />
                  </strong>
                  <small>
                    缓存命中 {formatTokenCount(summary.totals.cachedTokens)}（{formatCacheHitRate(summary.totals.cachedTokens, summary.totals.inputTokens)}）
                    {summary.totals.cacheCreationTokens !== '0'
                      ? ` · 写入 ${formatTokenCount(summary.totals.cacheCreationTokens)}`
                      : ''}
                  </small>
                </article>

                <article className="nd-usage-kpi">
                  <span className="nd-usage-kpi-label">输出</span>
                  <strong
                    className="nd-usage-kpi-value"
                    data-testid="usage-output-tokens"
                    title={formatExactTokenCount(summary.totals.outputTokens)}
                  >
                    <ExactValue value={summary.totals.outputTokens} />
                  </strong>
                  <small>累计生成输出 Token</small>
                </article>
              </>}

              <article className="nd-usage-kpi">
                <span className="nd-usage-kpi-label">模型调用</span>
                <strong
                  className="nd-usage-kpi-value"
                  data-testid="usage-call-count"
                  title={formatExactTokenCount(summary.totals.callCount)}
                >
                  <ExactValue value={summary.totals.callCount} /> 次
                </strong>
                <small>{formatCallSummary(summary.totals)}</small>
              </article>
            </section>}

            {coverage !== 'empty' && <p className="nd-usage-caption">
              {primaryUse && summary.totals.totalTokens !== '0' && <strong>主要用途为{categoryLabel(primaryUse.category)}，共 {formatTokenCount(primaryUse.totalTokens)} Token。 </strong>}
              按本机日期统计，删除角色或模型服务后仍保留记录。
            </p>}

            {totalCalls === 0n ? (
              <p className="nd-usage-empty">{hasFilters ? '没有符合条件的调用记录。' : '这段时间暂无记录。调用模型后会在这里显示。'}</p>
            ) : (
              <>
                <section className="nd-usage-section" aria-label="每日趋势">
                  <div className="nd-usage-section-head">
                    <h3>每日趋势</h3>
                    <span className="nd-usage-caption">只读汇总</span>
                  </div>
                  {summary.daily.length === 0 ? (
                    <p className="nd-usage-empty">还没有每日用量记录。</p>
                  ) : (
                    <ul className="nd-usage-daily-list">
                      {summary.daily.map((day) => {
                        const width = sharePercent(day.totalTokens, maxDaily);
                        const dayUnknown = usageCoverage(day) === 'unknown';
                        return (
                          <li key={day.date} className="nd-usage-daily-row">
                            <span className="nd-usage-daily-date">{day.date}</span>
                            <span className="nd-usage-bar-track" aria-hidden="true">
                              <span
                                className="nd-usage-bar-fill"
                                style={{ width: `${width}%` }}
                              />
                            </span>
                            <span
                              className="nd-usage-daily-val"
                              title={dayUnknown ? '未知' : formatExactTokenCount(day.totalTokens)}
                            >
                              <ExactValue value={day.totalTokens} unknown={dayUnknown} />
                            </span>
                            <small className="nd-usage-daily-sub">
                              {formatBreakdownMeta(day)}
                            </small>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>

                <div className="nd-usage-breakdowns">
                  <section className="nd-usage-section" aria-label="按用途统计">
                    <div className="nd-usage-section-head">
                      <h3>按用途</h3>
                      <span className="nd-usage-filter-hint">点击筛选</span>
                    </div>
                    <div className="nd-usage-rows">
                      {summary.byCategory.map((row) => {
                        const selected = category === row.category;
                        const width = sharePercent(row.totalTokens, maxCategory);
                        const rowUnknown = usageCoverage(row) === 'unknown';
                        return (
                          <button
                            key={row.category}
                            type="button"
                            className="nd-usage-row-btn"
                            aria-pressed={selected}
                            onClick={() =>
                              setCategory((prev) => (prev === row.category ? '' : row.category))
                            }
                          >
                            <div className="nd-usage-row-top">
                              <span className="nd-usage-row-name">
                                {categoryLabel(row.category)}
                                {selected && <span className="nd-usage-tag nd-usage-tag-active">已筛选</span>}
                              </span>
                              <strong
                                className="nd-usage-row-total"
                                title={rowUnknown ? '未知' : formatExactTokenCount(row.totalTokens)}
                              >
                                <ExactValue value={row.totalTokens} unknown={rowUnknown} />
                              </strong>
                            </div>
                            <span className="nd-usage-bar-track" aria-hidden="true">
                              <span
                                className="nd-usage-bar-fill"
                                style={{ width: `${width}%` }}
                              />
                            </span>
                            <small className="nd-usage-row-meta">{formatBreakdownMeta(row)}</small>
                          </button>
                        );
                      })}
                    </div>
                  </section>

                  <section className="nd-usage-section" aria-label="按角色统计">
                    <div className="nd-usage-section-head">
                      <h3>按角色</h3>
                      <span className="nd-usage-filter-hint">点击筛选</span>
                    </div>
                    <div className="nd-usage-rows">
                      {summary.byRole.map((row) => {
                        const selected = roleKey === row.roleKey;
                        const width = sharePercent(row.totalTokens, maxRole);
                        const rowUnknown = usageCoverage(row) === 'unknown';
                        return (
                          <button
                            key={row.roleKey}
                            type="button"
                            className="nd-usage-row-btn"
                            aria-pressed={selected}
                            onClick={() =>
                              setRoleKey((prev) => (prev === row.roleKey ? '' : row.roleKey))
                            }
                          >
                            <div className="nd-usage-row-top">
                              <span className="nd-usage-row-name">
                                <span>{row.roleName}</span>
                                {row.deleted && <span className="nd-usage-tag">已删除</span>}
                                {row.roleId === null && <span className="nd-usage-tag">全局</span>}
                                {selected && <span className="nd-usage-tag nd-usage-tag-active">已筛选</span>}
                              </span>
                              <strong
                                className="nd-usage-row-total"
                                title={rowUnknown ? '未知' : formatExactTokenCount(row.totalTokens)}
                              >
                                <ExactValue value={row.totalTokens} unknown={rowUnknown} />
                              </strong>
                            </div>
                            <span className="nd-usage-bar-track" aria-hidden="true">
                              <span
                                className="nd-usage-bar-fill"
                                style={{ width: `${width}%` }}
                              />
                            </span>
                            <small className="nd-usage-row-meta">{formatBreakdownMeta(row)}</small>
                          </button>
                        );
                      })}
                    </div>
                  </section>

                  <section className="nd-usage-section" aria-label="按模型与服务商统计">
                    <div className="nd-usage-section-head">
                      <h3>按模型与服务商</h3>
                      <span className="nd-usage-filter-hint">点击筛选</span>
                    </div>
                    <div className="nd-usage-rows">
                      {summary.byModel.map((row) => {
                        const selected = modelKey === row.modelKey;
                        const width = sharePercent(row.totalTokens, maxModel);
                        const rowUnknown = usageCoverage(row) === 'unknown';
                        return (
                          <button
                            key={row.modelKey}
                            type="button"
                            className="nd-usage-row-btn"
                            aria-pressed={selected}
                            onClick={() =>
                              setModelKey((prev) => (prev === row.modelKey ? '' : row.modelKey))
                            }
                          >
                            <div className="nd-usage-row-top">
                              <span className="nd-usage-row-name">
                                <span>{row.modelName}</span>
                                {row.deleted && <span className="nd-usage-tag">已删除</span>}
                                {selected && <span className="nd-usage-tag nd-usage-tag-active">已筛选</span>}
                              </span>
                              <strong
                                className="nd-usage-row-total"
                                title={rowUnknown ? '未知' : formatExactTokenCount(row.totalTokens)}
                              >
                                <ExactValue value={row.totalTokens} unknown={rowUnknown} />
                              </strong>
                            </div>
                            <small className="nd-usage-row-sub">
                              {row.resourceName}
                              {row.provider ? ` · ${row.provider}` : ''} · {row.protocol}
                            </small>
                            <span className="nd-usage-bar-track" aria-hidden="true">
                              <span
                                className="nd-usage-bar-fill"
                                style={{ width: `${width}%` }}
                              />
                            </span>
                            <small className="nd-usage-row-meta">{formatBreakdownMeta(row)}</small>
                          </button>
                        );
                      })}
                    </div>
                  </section>
                </div>

                <Diagnostics
                  totals={summary.totals}
                  priceAction={priceItems.length > 1
                    ? <DropdownMenu label="设置单价" items={priceItems}/>
                    : priceItems.length === 1 && <Button size="sm" variant="ghost" onClick={priceItems[0].onSelect}>设置单价</Button>}
                />
              </>
            )}
          </>
        )}
      </AsyncBoundary>
    </div>
  );
}
