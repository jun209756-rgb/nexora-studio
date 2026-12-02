// V8.1.11 C1 路: 渲染侧 re-export, 与 scheduler-panel.mjs 同一模式。
// 单一事实来源是 src/main/member-count.cjs (零依赖纯函数);
// 不要在这里再写一份解析逻辑。
import memberCount from '../main/member-count.cjs';

export const {
  parseMemberCount,
  formatMemberCount,
  isKnownMemberCount,
  MEMBER_COUNT_UNKNOWN_LABEL,
} = memberCount;
export default memberCount;
