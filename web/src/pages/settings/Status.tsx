import { Activity, BellRing, RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Spinner, useAsync, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { formatTime } from '../../lib/format';
import { useApp } from '../../lib/store';
import { Group, Row } from './shared';

interface ServiceState {
  id: string;
  label: string;
  ok: boolean;
  skipped?: boolean;
  latencyMs: number | null;
  checkedAt: number;
  error: string | null;
  detail?: string;
  fails: number;
  since: number;
  alerted: boolean;
  lastAlertAt: number | null;
}

interface StatusData {
  checkedAt: number;
  services: ServiceState[];
  alert: { from: string | null; to: string | null };
  policy: { intervalMinutes: number; alertAfter: number; cooldownHours: number };
}

function latency(value: number | null): string {
  return value === null ? '—' : `${value} ms`;
}

export function ServiceStatus() {
  const toast = useToast();
  const { user } = useApp();
  const { data, reload } = useAsync(() => api.get<StatusData>('/settings/status'), []);
  const [checking, setChecking] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => reload(), 30_000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function runCheck() {
    setChecking(true);
    try {
      await api.post('/settings/status/check');
      reload();
      toast('检查完成', 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setChecking(false);
    }
  }

  async function sendTestAlert() {
    if (!confirm('发送一封测试告警到管理员邮箱？邮件会标注「测试」，不影响真实 AI 请求。')) return;
    setSendingTest(true);
    try {
      await api.post('/settings/status/test-alert');
      toast('测试告警已发送', 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setSendingTest(false);
    }
  }

  if (!data) {
    return (
      <div className="flex justify-center p-10">
        <Spinner />
      </div>
    );
  }

  const active = data.services.filter((s) => !s.skipped);
  const down = active.filter((s) => !s.ok);
  const allOk = down.length === 0;
  const lastAlert = data.services.reduce((max, s) => Math.max(max, s.lastAlertAt || 0), 0);

  return (
    <>
      <div className={`card mb-6 rounded-2xl p-4 ${allOk ? '' : '!border-danger/40'}`}>
        <div className="flex flex-wrap items-start gap-3">
          <span className={`mt-1.5 h-2.5 w-2.5 flex-none rounded-full ${allOk ? 'bg-success' : 'bg-danger'}`} />
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-medium">{allOk ? '所有核心服务正常' : `${down.length} 项服务异常`}</div>
            <div className="t-footnote mt-0.5 text-fg-2">
              每 {data.policy.intervalMinutes} 分钟自动检查一次
              {data.checkedAt ? ` · 最后检查 ${formatTime(data.checkedAt)}` : ' · 等待首次检查'}
            </div>
          </div>
          {user?.role === 'admin' && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button className="btn btn-secondary !h-8" onClick={sendTestAlert} disabled={sendingTest}>
                {sendingTest ? <Spinner size={13} /> : <BellRing size={13} />} 测试告警
              </button>
              <button className="btn btn-secondary !h-8" onClick={runCheck} disabled={checking}>
                {checking ? <Spinner size={13} /> : <RefreshCw size={13} />} 立即检测
              </button>
            </div>
          )}
        </div>
      </div>

      <Group title="核心服务" desc="状态、延迟与最后检查时间；异常时自动给管理员发邮件">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-2 sm:grid-cols-[minmax(0,1fr)_64px_80px_124px]">
          <span className="t-caption text-fg-3">服务</span>
          <span className="t-caption hidden text-fg-3 sm:block">状态</span>
          <span className="t-caption hidden text-right text-fg-3 sm:block">延迟</span>
          <span className="t-caption hidden text-right text-fg-3 sm:block">最后检查</span>
        </div>
        {data.services.map((service) => {
          const state = service.skipped ? '未启用' : service.ok ? '正常' : '异常';
          const badge = service.skipped ? '!text-fg-3' : service.ok ? '!text-success' : '!text-danger';
          return (
            <div
              key={service.id}
              className="hairline-t grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_64px_80px_124px]"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-[13.5px]">
                  <span className="truncate">{service.label}</span>
                  {!service.ok && service.fails > 0 && <span className="badge !text-danger">连续 {service.fails} 次失败</span>}
                </div>
                <div className="t-caption truncate text-fg-3" title={service.error || service.detail}>
                  {service.error || service.detail || (service.checkedAt ? '' : '尚未检查')}
                </div>
              </div>
              <span className={`badge ${badge} justify-self-start sm:justify-self-auto`}>{state}</span>
              <span className="col-start-1 font-mono text-[12px] text-fg-2 sm:col-start-auto sm:text-right">{latency(service.latencyMs)}</span>
              <span className="text-[11px] text-fg-3 sm:text-right">{service.checkedAt ? formatTime(service.checkedAt) : '—'}</span>
            </div>
          );
        })}
      </Group>

      <Group title="异常通知" desc="服务异常时自动发送邮件，恢复后再发一封；不需要人工维护模板">
        <Row first label="发件账号" hint="首次告警时自动创建，账号不可登录，只用于发送监控邮件">
          <code className="text-[12.5px]">{data.alert.from || '等待域名配置'}</code>
        </Row>
        <Row label="收件人" hint="Worker 环境变量 ADMIN_EMAIL，未设置时取第一个启用的管理员账号">
          <code className="text-[12.5px]">{data.alert.to || '未配置'}</code>
        </Row>
        <Row label="触发条件" hint="连续失败达到阈值才发信，避免网络抖动误报；故障未恢复时定时重发">
          <span className="t-footnote text-fg-2">
            连续 {data.policy.alertAfter} 次失败 · {data.policy.cooldownHours} 小时内不重复
          </span>
        </Row>
        <Row label="邮件模板" hint="内置 service-alert-v1：包含服务列表、状态、延迟、最后检查与错误原因">
          <span className="t-footnote text-fg-2">{lastAlert ? `上次告警 ${formatTime(lastAlert)}` : '尚未触发过告警'}</span>
        </Row>
      </Group>

      <div className="card rounded-2xl p-4 text-[12.5px] text-fg-2">
        <div className="mb-1 flex items-center gap-1.5 font-medium">
          <Activity size={13} /> 检查项说明
        </div>
        D1 用一次查询测延迟；R2 读一个固定对象名验证桶可用；MX 通过 Cloudflare DNS over HTTPS 查询主域名；IMAP 网关连 993 端口读问候语；发信渠道调用 Resend 的域名接口；AI 用每个已启用渠道的模型列表接口探测，至少一个渠道可用才算正常。任一项超时按失败计。
      </div>
    </>
  );
}
