# C2 路 (P2 小组管理与帖文库分类) 交给总协调的需求

> C2 只改了 `src/renderer/Management.jsx`、`src/renderer/Forms.jsx`、
> `src/renderer/Publishing.jsx`（仅 LibraryView）、`src/renderer/styles.css`
> （仅追加 `/* v8111-c2 */` 段）、新增 `src/renderer/groups-library.mjs`
> 与 `tests/v8111-groups-library.test.cjs`。以下主进程接线 C2 未动，
> 请总协调 / C1 路合入。不要把任何 Token / 密码 / 私钥 / 会话令牌写进
> 代码或文档。

## 1. 对 C1 路的依赖（C1 在 `src/main/domain.cjs` 提供，截至 2026-11-29 晚 C2 动工时尚未落地）

C2 已按以下约定使用，渲染层不再自写解析：

- 小组行字段 `memberCount`：数值 | `null`（未知为 `null`，绝不是 0）。
- 小组行字段 `memberCountUpdatedAt`：ISO 时间戳字符串 | `''`（未知时为空）。
- 纯函数 `parseMemberCount(text) -> number | null`，由 `domain.cjs` 导出：
  解析常见千位分隔符（`6,898` / `6 898` / `6.898`）及缩写（`6.9k` /
  `6.9K` / `1.2M` / `6,9 万`等 C1 约定的格式）；解析不出返回 `null`，
  绝不返回 0。渲染层 `groups-library.mjs` 的 `memberCountValue` 只接受
  “已经是数值（或纯数字字符串）”的值，不做任何文本格式解析。

C1 落地后请确认：`prepareEntity('groups', …)` 保留 `memberCount` /
`memberCountUpdatedAt`（新值写入时更新时间戳；导入行未提供人数时保留
旧值与旧时间戳，不清零、不覆盖）；`normalizeLegacyState` 对旧行补
`memberCount: null` / `memberCountUpdatedAt: ''`（不编造）。

## 2. 需要总协调加的一行设置键（否则 C2 的持久化走 localStorage 兜底）

- `src/main/domain.cjs` 的 `SETTINGS` 集合加 `'groupsViewMode'`。
- 渲染层 `Management.jsx` 的 `setGroupViewMode` 已调
  `perform('settings:save', {patch: {groupsViewMode: 'card' | 'list'}})`；
  在该键接线前，`settings:save` 会抛“不支持的设置项”，C2 已 catch 并
  回退到 `localStorage['muse.groupsViewMode']`，重启仍保持。接线后两处
  一致（设置优先，localStorage 仅作缓存）。

## 3. 导入模板与别名（`src/main/imports.cjs`，C1 或总协调接线）

- `templates.groups.headers` 追加 `'小组总人数'`，`fields` 追加
  `'memberCount'`；`aliases.groups.memberCount` 增加：
  `['小组总人数', '总人数', '小组人数', '成员数', 'memberCount', 'members']`。
- `parseImport('groups', …)` 对该列调用 C1 的 `parseMemberCount`，解析
  出数值才写入 `memberCount`（并写 `memberCountUpdatedAt = now()`）；
  解析不出 / 为空时该行 `memberCount` 为 `null`（未知），并在
  `errors` 里记一行提示，不静默当 0。
- `commitImport` / `importEntities` 已按小组 ID 匹配更新（`upsert` 按
  `id` 索引），请确认：同一 ID 再次导入不重复建组；新行有人数则更新
  人数与时间戳，新行无人数则保留旧人数与旧时间戳。
- 渲染层已做：`Forms.jsx` 的 `importHeaders.groups` 已加 `'小组总人数'`
  （表头一键复制按钮沿用现有做法）；`EntityEditor` 小组表单已加
  “小组总人数”数字输入（空 = 未知），随 `entity:save` 提交
  `memberCount`（数值 | `null`）与 `memberCountUpdatedAt`（ISO 或 `''`）。

## 4. C2 不需要新 IPC

复用已有通道：`entity:save` / `entity:delete` / `import:sheet` /
`import:preview` / `import:commit` / `import:choose` / `avatars:sync` /
`pool:set` / `settings:save` / `jobs:create` / `media:sync`。无新增方法。

## 5. SchedulePostModal patch（归 C1 路的文件，总协调合入 — C2 未直接改）

文件：`src/renderer/Publishing.jsx`，函数 `SchedulePostModal`。
目标：右侧小组列表每行显示头像、名称、总人数、已发布次数、是否已安排
该帖文、是否可以发布；支持按人数排序与按名称搜索。
示例行：`Domaće Na Najbolji Način / 6,898 人｜已发布 2 次`。

### 5.1 导入（锚点）

```js
import { comparePosts, libraryCounts, sortRows, filterByImportedDate } from './sort.mjs';
```
改为：
```js
import { comparePosts, libraryCounts, sortRows, filterByImportedDate } from './sort.mjs';
import { formatMemberCount, compareGroups, groupStats } from './groups-library.mjs';
```
（`groups-library.mjs` 是 C2 新增的纯函数模块；`groupStats(state)` 返回
`{pageNames, publishedCount, lastPublishedAt}`，`publishedCount` 的键是
小组 ID；`formatMemberCount(g)` 未知返回 `'未知'`，`compareGroups`
人数未知在两个方向都排最后。）

### 5.2 状态（锚点，放在 `const [showAvailableOnly,setShowAvailableOnly]=useState(false);` 之后）

```jsx
const [groupSort,setGroupSort]=useState('member-desc');
const stats=groupStats(state);
```

### 5.3 可见小组列表排序（锚点）

```js
const visibleGroups=groupPositions.filter(t=>matchGroup(t,groupQuery)&&(!showSelectedOnly||targets.includes(t.id))&&(!showAvailableOnly||statusOf(t.id).kind==='free'));
```
改为：
```js
const visibleGroups=[...groupPositions.filter(t=>matchGroup(t,groupQuery)&&(!showSelectedOnly||targets.includes(t.id))&&(!showAvailableOnly||statusOf(t.id).kind==='free'))].sort((a,b)=>compareGroups(a,b,groupSort,stats));
```

### 5.4 排序选择器（锚点，放在小组搜索 Field 之后、`可发布小组` Field 之前）

```jsx
<Field label="小组排序"><select value={groupSort} onChange={e=>setGroupSort(e.target.value)}><option value="member-desc">人数从多到少</option><option value="member-asc">人数从少到多</option><option value="name">按名称</option><option value="published-desc">已发布次数多在前</option></select><small className="muted">人数未知排最后。</small></Field>
```

### 5.5 行内显示（锚点：`positionRow` 函数内的 `<span style={{minWidth:0,flex:1}}>` 块）

原：
```jsx
<span style={{minWidth:0,flex:1}}><strong>{target.name}</strong><small>{target.id==='@page'?'以专页身份发到主页':target.tag||'专页小组池'}{st.job&&['scheduled','running','review','failed'].includes(st.kind)?` · 计划 ${displayDate(st.job.time,state.settings.timezone)}`:''}{st.job?.error&&st.kind==='failed'?` · ${st.job.error}`:''}</small>{st.record?.link&&<small className="break-all">{st.record.link}</small>}</span>
```
改为（只改小组行，`@page` 行保持原样；`st.kind` 已由 `positionStatus`
给出：`published` = 已发布、`scheduled`/`running`/`review`/`failed` =
已安排、`free` = 可以发布）：
```jsx
<span style={{minWidth:0,flex:1}}><strong>{target.name}</strong><small>{target.id==='@page'?'以专页身份发到主页':target.tag||'专页小组池'}{st.job&&['scheduled','running','review','failed'].includes(st.kind)?` · 计划 ${displayDate(st.job.time,state.settings.timezone)}`:''}{st.job?.error&&st.kind==='failed'?` · ${st.job.error}`:''}</small>{target.id!=='@page'&&<small>{formatMemberCount(target)}｜已发布 {stats.publishedCount.get(target.id)||0} 次{st.kind==='published'?' · 本帖文已发布':st.kind==='free'?' · 可以发布':' · 已安排，不可重复排帖'}</small>}{st.record?.link&&<small className="break-all">{st.record.link}</small>}</span>
```
行文示例：`Domaće Na Najbolji Način / 6,898 人｜已发布 2 次 · 可以发布`；
人数未知时显示 `未知｜已发布 0 次 · 可以发布`。搜索框已支持按小组
名称搜索（现有 `groupQuery` + `matchGroup`，不用改）。

## 6. 已知缺失（C2 未编造，请总协调知悉）

- 视频时长：现有媒体记录（`state.media` 行：`{id, file, name, mime, size, created}`）
  与帖文行均无时长字段。帖文库视频卡片与视频预览里时长一律显示
  “未知”。如需真实时长，需主进程新增时长采集（ffprobe / 浏览器解码，
  不在 C2 范围），届时 `videoMetaForPost` 的 `durationText` 再接真实值。
- 彩色背景三部分独立结构未动；未改任何数据结构、未删数据库与发布历史。
