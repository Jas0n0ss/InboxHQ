import { describe, expect, it } from 'vitest';
import { ALERT_AFTER, mergeServiceState, renderServiceAlert, type ServiceState } from '../src/lib/health';

function state(overrides: Partial<ServiceState> = {}): ServiceState {
  return {
    id: 'database',
    label: '数据库 D1',
    ok: true,
    latencyMs: 5,
    checkedAt: 1000,
    error: null,
    fails: 0,
    since: 1000,
    alerted: false,
    lastAlertAt: null,
    ...overrides,
  };
}

describe('服务状态合并', () => {
  it('第一次失败从 1 开始计数，并记录故障起点', () => {
    const next = mergeServiceState(state(), { ok: false, latencyMs: 30, error: 'timeout' }, 2000);
    expect(next).toMatchObject({ ok: false, fails: 1, since: 2000, error: 'timeout', alerted: false });
  });

  it('连续失败累加，不清掉已有告警标记', () => {
    const next = mergeServiceState(state({ ok: false, fails: 2, since: 1500, alerted: true, lastAlertAt: 1600 }), { ok: false, latencyMs: 20, error: 'boom' }, 3000);
    expect(next).toMatchObject({ fails: 3, since: 1500, alerted: true, lastAlertAt: 1600 });
  });

  it('恢复后清零失败次数并解除告警标记', () => {
    const next = mergeServiceState(state({ ok: false, fails: 4, since: 1200, alerted: true, lastAlertAt: 1300 }), { ok: true, latencyMs: 4, error: null }, 4000);
    expect(next).toMatchObject({ ok: true, fails: 0, since: 4000, alerted: false, lastAlertAt: null });
  });

  it('未部署的检查项保持正常且不累计失败', () => {
    const next = mergeServiceState(state({ ok: false, fails: 2 }), { ok: true, latencyMs: null, error: null, skipped: true, detail: '未部署' }, 5000);
    expect(next).toMatchObject({ ok: true, skipped: true, fails: 0, detail: '未部署' });
  });
});

describe('告警邮件模板', () => {
  const down = state({ ok: false, fails: ALERT_AFTER, error: '<script>alert(1)</script>', since: 1000 });
  const ok = state({ id: 'storage', label: '对象存储 R2', ok: true, latencyMs: 7 });

  it('异常邮件的主题、正文与 HTML 都包含服务信息', () => {
    const mail = renderServiceAlert({
      appName: 'InboxHQ',
      at: 2000,
      services: [down, ok],
      down: [down],
      recovered: [],
      from: 'alert@msfts.org',
      to: 'admin@msfts.org',
    });
    expect(mail.subject).toContain('服务异常');
    expect(mail.subject).toContain('数据库 D1');
    expect(mail.text).toContain('连续 3 次失败');
    expect(mail.text).toContain('alert@msfts.org');
    expect(mail.html).toContain('service-alert-v1');
    // 错误信息必须转义，不能把脚本带进邮件
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).toContain('&lt;script&gt;');
  });

  it('恢复邮件使用恢复主题', () => {
    const mail = renderServiceAlert({
      appName: 'InboxHQ',
      at: 3000,
      services: [ok],
      down: [],
      recovered: [ok],
      from: 'alert@msfts.org',
      to: 'admin@msfts.org',
    });
    expect(mail.subject).toContain('服务恢复');
    expect(mail.text).toContain('已恢复');
  });
});
