import React, { useEffect, useMemo, useState } from 'react';
import { useMuse, SectionHead, Card, Button, Badge, Note, Empty } from './ui.jsx';
import { displayDateTime } from './time.mjs';

const BAD_ACCOUNT_STATUS = ['account_restricted', 'disabled', 'banned'];
const REGISTRY_HEADERS = ['专页名称', '专页ID', '专页链接', '权限账号（可发帖）', '账号链接', '账号登录名', '账号FacebookID', '建页时间', '批次'];
const STATUS = {
  queued: ['排队中', ''], running: ['创建中', 'blue'], succeeded: ['已建成', 'green'],
  paused: ['已暂停', 'orange'], failed: ['失败', 'red'], canceled: ['已取消', ''],
};

export function PageFactoryView({ query = '', navigate }) {
  const { state, call, run, notify } = useMuse();
  const auto = state.sheetAutomation || { settings: {}, pageCreateJobs: [], pausedAccounts: {} };
  const settings = auto.settings || {};
  const tz = state.settings?.timezone || 'Europe/Athens';

  const [names, setNames] = useState('');
  const [category, setCategory] = useState('');
  const [bio, setBio] = useState('');
  const [avatarUrl, setAvatarUrl] = useState('');
  const [coverUrl, setCoverUrl] = useState('');
  const [tag, setTag] = useState('');
  const [picked, setPicked] = useState(null); // null = 全部可用账号
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [daily, setDaily] = useState(settings.pageCreateDailyLimitPerAccount ?? 2);
  const [gap, setGap] = useState(settings.pageCreateIntervalMinutes ?? 30);
  const [filter, setFilter] = useState('all');
  const registryUrl = settings.registrySheetUrl || '';
  const [registryInput, setRegistryInput] = useState(registryUrl);
  useEffect(() => { setRegistryInput(registryUrl); }, [registryUrl]);
  const saveRegistry = async () => {
    try { await call('sheet-auto:settings:save', { patch: { registrySheetUrl: registryInput.trim() } }); notify(registryInput.trim() ? '登记表已保存，建好的专页会自动登记（以前建好的也会补登记）' : '已关闭登记表'); }
    catch (e) { notify(e.message || '保存失败', 'error'); }
  };
  useEffect(() => { setDaily(settings.pageCreateDailyLimitPerAccount ?? 2); setGap(settings.pageCreateIntervalMinutes ?? 30); }, [settings.pageCreateDailyLimitPerAccount, settings.pageCreateIntervalMinutes]);

  const usable = (state.accounts || []).filter(a => a.cooldown !== true && !BAD_ACCOUNT_STATUS.includes(String(a.status || '')));
  const selectedIds = picked ?? usable.map(a => a.id);
  const nameList = names.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const dailyN = Math.max(1, Number(daily) || 2);
  const estDays = nameList.length && selectedIds.length ? Math.ceil(nameList.length / selectedIds.length / dailyN) : 0;
  const toggle = id => setPicked(prev => { const base = prev ?? usable.map(a => a.id); return base.includes(id) ? base.filter(x => x !== id) : [...base, id]; });

  const jobs = useMemo(() => [...(auto.pageCreateJobs || [])].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))), [auto.pageCreateJobs]);
  const q = String(query || '').trim().toLowerCase();
  const shown = jobs.filter(j => (filter === 'all' || (filter === 'todo' ? ['queued', 'running'].includes(j.status) : filter === 'done' ? j.status === 'succeeded' : ['failed', 'paused'].includes(j.status)))
    && (!q || [j.name, j.accountLabel, j.pageId, j.batchTag, j.error].some(v => String(v || '').toLowerCase().includes(q))));
  const count = s => jobs.filter(j => s.includes(j.status)).length;
  const paused = Object.entries(auto.pausedAccounts || {}).map(([id, info]) => ({ id, name: state.accounts.find(a => a.id === id)?.name || id, ...info }));

  const submit = async () => {
    setBusy(true);
    try {
      const res = await call('sheet-auto:quick-create', { names: nameList, accountIds: picked ?? [], category, bio, avatarUrl, coverUrl, batchTag: tag });
      const skip = res.skipped?.length ? `，${res.skipped.length} 个同名已跳过` : '';
      notify(`已加入 ${res.added} 个专页（批次：${res.batchTag}）${skip}；预计约 ${res.estimateDays} 天建完。建好会自动绑定账号。`);
      setNames('');
    } catch (e) { notify(e.message || '加入建页队列失败', 'error'); }
    finally { setBusy(false); }
  };
  const savePace = async () => {
    try { await call('sheet-auto:settings:save', { patch: { pageCreateDailyLimitPerAccount: Number(daily) || 2, pageCreateIntervalMinutes: Number(gap) || 30 } }); notify('建页节奏已保存'); }
    catch (e) { notify(e.message || '保存失败', 'error'); }
  };

  return (
    <div className="stack" style={{ gap: 18 }}>
      <SectionHead eyebrow="PAGE FACTORY" title="批量建专页" description="粘贴专页名字，软件自动平均分给多个账号排队创建；建好会自动入库，并把「创建它的账号」绑定为该专页的发帖账号。发帖请到「帖文库 → 批量发帖」。"
        actions={<Button icon="page" onClick={() => navigate('pages')}>去专页管理看已建好的</Button>} />
      <Note tone="info">
        <strong>登录提示：</strong>账号第一次登录时，Facebook 如果要求真人验证，请在弹出的账号窗口里手动完成一次（软件最多等你 20 分钟，处理完自动继续）。登录状态会保存在该账号独立的浏览器里，以后不用重复登录。软件不会、也无法替你绕过验证。
      </Note>

      <Card title="① 粘贴专页名字" description="每行一个。建页太快容易被 Facebook 限制，所以按下面的节奏慢慢建（可以放着不管）。">
        <div className="stack" style={{ gap: 12 }}>
          <textarea className="input sa-textarea" rows={7} placeholder={'每行一个专页名称，例如：\nMorning Light Studio\nDaily Short Clips\nSunny Reels Hub'} value={names} onChange={e => setNames(e.target.value)} />
          <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
            <strong style={{ fontSize: 12 }}>用这些账号建（自动平均分）：</strong>
            <Button variant="small ghost" onClick={() => setPicked(null)}>全部可用（{usable.length}）</Button>
            <Button variant="small ghost" onClick={() => setPicked([])}>清空</Button>
          </div>
          <div className="sa-chip-list">
            {usable.length === 0 && <span className="muted">还没有可用账号，请先到「账号管理」登录。</span>}
            {usable.map(a => (
              <label key={a.id} className={`sa-chip ${selectedIds.includes(a.id) ? 'on' : ''}`}>
                <input type="checkbox" checked={selectedIds.includes(a.id)} onChange={() => toggle(a.id)} /><span>{a.name || a.email || a.id}</span>
              </label>
            ))}
          </div>
          <Button variant="small ghost" onClick={() => setMore(v => !v)}>{more ? '收起可选资料' : '展开可选资料（类别 / 简介 / 头像 / 封面 / 批次名）'}</Button>
          {more && (
            <div className="sa-policy-grid">
              <label className="field"><span>专页类别（留空=数字创作者）</span><input value={category} onChange={e => setCategory(e.target.value)} placeholder="数字创作者" /></label>
              <label className="field"><span>批次名（发帖时可按批次选专页）</span><input value={tag} onChange={e => setTag(e.target.value)} placeholder="例如 12月测试批" /></label>
              <label className="field"><span>头像链接（Google Drive，可选，共用）</span><input value={avatarUrl} onChange={e => setAvatarUrl(e.target.value)} placeholder="https://drive.google.com/file/d/..." /></label>
              <label className="field"><span>封面链接（Google Drive，可选）</span><input value={coverUrl} onChange={e => setCoverUrl(e.target.value)} placeholder="https://drive.google.com/file/d/..." /></label>
              <label className="field" style={{ gridColumn: '1 / -1' }}><span>简介（可选）</span><input value={bio} onChange={e => setBio(e.target.value)} placeholder="一句话介绍" /></label>
            </div>
          )}
          <div className="row wrap" style={{ justifyContent: 'space-between', gap: 10 }}>
            <small className="muted">{nameList.length ? `共 ${nameList.length} 个专页 · ${selectedIds.length} 个账号 · 每号每天最多 ${dailyN} 个 → 预计约 ${estDays} 天建完` : '输入名称后这里会显示预计耗时'}</small>
            <Button variant="primary" icon="plus" disabled={busy || !nameList.length || !selectedIds.length} onClick={submit}>{busy ? '加入中…' : `加入建页队列（${nameList.length}）`}</Button>
          </div>
        </div>
      </Card>

      <Card title="📒 登记表（专页 ↔ 有权限的账号）" description="每建好一个专页，自动在这张 Google 表格末尾记一行：专页名称、专页ID/链接、有权限的账号、账号主页链接。"
        actions={<Button variant="small primary" onClick={saveRegistry}>保存登记表</Button>}>
        <div className="stack" style={{ gap: 8 }}>
          <input className="input" value={registryInput} onChange={e => setRegistryInput(e.target.value)} placeholder="粘贴 Google 表格的编辑链接（留空 = 不登记）" />
          <small className="muted">需要把这张表共享给服务账号邮箱（编辑者）。表头不用提前建，软件会自动补：{REGISTRY_HEADERS.join(' / ')}。保存后，以前已经建好的专页也会补登记。</small>
          <div className="row wrap" style={{ gap: 8 }}>
            <Button variant="small ghost" onClick={() => { navigator.clipboard?.writeText(REGISTRY_HEADERS.join('\t')); notify('表头已复制，可直接粘贴到表格第一行'); }}>复制表头</Button>
            {registryUrl && <Badge tone="green">已启用登记</Badge>}
          </div>
        </div>
      </Card>

      <Card title="建页节奏（防 Facebook 限制）" description="宁慢勿快：遇到「创建过多」或要验证时，只会暂停那一个账号，其他账号不受影响。"
        actions={<Button variant="small primary" onClick={savePace}>保存节奏</Button>}>
        <div className="sa-policy-grid">
          <label className="field"><span>每个账号每天最多建几个</span><input type="number" min={1} max={10} value={daily} onChange={e => setDaily(e.target.value)} /></label>
          <label className="field"><span>同一账号两次建页至少隔几分钟</span><input type="number" min={5} max={360} value={gap} onChange={e => setGap(e.target.value)} /></label>
        </div>
      </Card>

      {paused.length > 0 && (
        <Card title="⚠️ 已自动暂停建页的账号" description="Facebook 提示建页过多或要求验证，已只暂停这些账号。">
          <div className="stack" style={{ gap: 8 }}>
            {paused.map(p => (
              <div key={p.id} className="sa-paused-row">
                <div className="stack" style={{ gap: 2 }}><strong>{p.name}</strong><small className="muted">{p.reason}（{displayDateTime(p.at, tz)}）</small></div>
                <div className="row" style={{ gap: 8 }}>
                  <Button variant="small" icon="globe" onClick={() => run('accounts:open', { id: p.id, url: 'https://www.facebook.com/' })}>打开浏览器处理</Button>
                  <Button variant="small primary" icon="play" onClick={() => run('sheet-auto:resume-account', { accountId: p.id }, `已恢复「${p.name}」的建页`)}>处理好了 · 恢复</Button>
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}

      <Card title="建页队列与结果" actions={
        <div className="segmented">
          {[['all', `全部 ${jobs.length}`], ['todo', `排队/创建中 ${count(['queued', 'running'])}`], ['done', `已建成 ${count(['succeeded'])}`], ['bad', `异常 ${count(['failed', 'paused'])}`]].map(([id, text]) => <button key={id} type="button" className={filter === id ? 'active' : ''} onClick={() => setFilter(id)}>{text}</button>)}
        </div>}>
        {shown.length === 0 ? <Empty icon="page" title="队列是空的" description="在上面粘贴专页名字，点「加入建页队列」。" /> : (
          <div className="sa-table-wrap">
            <table className="sa-table">
              <thead><tr><th>专页名称</th><th>批次</th><th>建页账号</th><th>状态</th><th>专页 ID</th><th>操作</th></tr></thead>
              <tbody>
                {shown.slice(0, 300).map(j => {
                  const [label, tone] = STATUS[j.status] || [j.status, ''];
                  return (
                    <tr key={j.id}>
                      <td><strong>{j.name}</strong>{j.error && <div><small className="sa-err-text">{j.error}</small></div>}</td>
                      <td>{j.batchTag || (j.sheetUrl ? '表格导入' : '—')}</td>
                      <td>
                        {(() => {
                          const acc = (state.accounts || []).find(a => a.id === j.accountId);
                          const link = acc && /^\d{5,30}$/.test(String(acc.fbid || '')) ? `https://www.facebook.com/profile.php?id=${acc.fbid}` : '';
                          return (
                            <div className="stack" style={{ gap: 2 }}>
                              <span>{j.accountLabel || '—'}</span>
                              {link && <button type="button" className="sa-link-btn" onClick={() => run('external:open', { url: link })}>账号主页</button>}
                              {(j.failedAccounts || []).length > 0 && <small className="muted">🔁 已换号（{j.failedAccounts.length} 个账号被限制）</small>}
                            </div>
                          );
                        })()}
                      </td>
                      <td><Badge tone={tone}>{label}</Badge>{j.status === 'succeeded' && !j.sheetUrl && <div><small className={j.registryStatus === 'done' ? 'muted' : 'bp-short'}>{j.registryStatus === 'done' ? '✅ 已登记' : (registryUrl ? '⏳ 待登记到表格' : '未设置登记表')}</small>{j.registryError && <div><small className="sa-err-text">{j.registryError}</small></div>}</div>}</td>
                      <td>{j.pageId ? <div className="stack" style={{ gap: 2 }}><code>{j.pageId}</code>{j.pageUrl && <button type="button" className="sa-link-btn" onClick={() => run('external:open', { url: j.pageUrl })}>打开专页</button>}</div> : <span className="muted">—</span>}</td>
                      <td><div className="row wrap" style={{ gap: 6 }}>
                        {['failed', 'paused', 'canceled'].includes(j.status) && <Button variant="small" icon="refresh" onClick={() => run('sheet-auto:retry', { kind: 'pageCreate', id: j.id }, '已重新加入队列')}>重试</Button>}
                        {['queued', 'paused', 'failed'].includes(j.status) && <Button variant="small ghost" onClick={() => run('sheet-auto:cancel', { kind: 'pageCreate', id: j.id }, '已取消')}>取消</Button>}
                      </div></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {shown.length > 300 && <small className="muted">只显示最近 300 条，可用顶部搜索缩小范围。</small>}
      </Card>
    </div>
  );
}
