// Browser-safe helpers for 个人号养号中心 (Account Nurture Studio)

export const DEFAULT_POST_WINDOWS = [
  {start: '07:00', end: '08:00'},
  {start: '12:00', end: '13:00'},
  {start: '19:00', end: '20:00'},
];

export const NURTURE_POST_IMPORT_HEADERS = [
  '分组（可选）',
  '引导语',
  '中文引导语（参考，不发布）',
  '引导语编号',
  '推广链接',
  '背景图ID',
  '封面（Reels/视频可选）',
  'Google Drive 素材链接',
  '帖文类型（可选）',
  '备注（可选）',
  '导入日志',
];

export const DEFAULT_NURTURE_SETTINGS = {
  scheduleWindows: [],
  nurtureWindows: [],
  postWindows: DEFAULT_POST_WINDOWS.map(w => ({...w})),
  runMode: 'nurture',
  actionMode: 'browse_like_post',
  frequencyMode: 'rounds',
  rounds: 3,
  durationMinutes: 5,
  maxConcurrentBrowsers: 3,
  personalIdentityOnly: true,
  browseHomeFeed: true,
  browseGroupPool: true,
  openPostsToRead: true,
  groupsPerRound: 2,
  allowLike: true,
  minLikeInteractions: 25,
  maxPostsPerAccount: 3,
  maxUsesPerPost: 5,
  postMode: 'both',
  randomDailyLimitPerAccount: 3,
  randomIncludeProfile: true,
  randomIncludeGroups: true,
  autoEnabled: false,
  autoCooldownMinutes: 45,
};

export const NURTURE_RUN_MODE_OPTIONS = [
  {id: 'nurture', title: '养号模式', desc: '按时间段真实浏览养号；如你手动排帖了，到时间段自动发帖，不会主动随机取帖'},
  {id: 'random_post', title: '随机发帖模式', desc: '养号同时在时间段内自动从养号专属帖文库随机取帖发布，严守单账号与单帖双上限'},
];

export const NURTURE_ACTION_MODE_OPTIONS = [
  {id: 'browse_only', title: '只浏览', desc: '纯浏览首页信息流与账号固定小组池，随机点进帖文阅读，不点赞、不发帖'},
  {id: 'browse_like', title: '浏览 + 点赞', desc: '真实浏览的同时，仅对互动数达到最低阈值的热门帖轻量点赞'},
  {id: 'browse_like_post', title: '浏览 + 点赞 + 发帖', desc: '完整活跃策略：真实浏览 + 高互动点赞 + 按时间段与上限自动发帖'},
];

export const NURTURE_JOB_STATUS_META = {
  armed: ['待发布', 'info'],
  running: ['发布中', 'accent'],
  posted: ['已发布', 'ok'],
  paused: ['已暂停', 'muted'],
  failed: ['失败', 'bad'],
  canceled: ['已取消', 'muted'],
};

export function formatWindowRange(w) {
  if (!w) return '';
  return `${w.start || '00:00'}:00 → ${w.end || '00:00'}:00`;
}

export function safeNurtureState(state) {
  const raw = state?.nurture && typeof state.nurture === 'object' ? state.nurture : {};
  const mergedSettings = {...DEFAULT_NURTURE_SETTINGS, ...(raw.settings || {})};
  if (!Array.isArray(mergedSettings.scheduleWindows)) {
    mergedSettings.scheduleWindows = Array.isArray(mergedSettings.nurtureWindows) ? mergedSettings.nurtureWindows : [];
  }
  return {
    settings: mergedSettings,
    accountPools: raw.accountPools && typeof raw.accountPools === 'object' ? raw.accountPools : {},
    accountGroups: raw.accountGroups && typeof raw.accountGroups === 'object' ? raw.accountGroups : {},
    customAccountGroups: Array.isArray(raw.customAccountGroups) ? raw.customAccountGroups : [],
    autoAccountIds: Array.isArray(raw.autoAccountIds) ? raw.autoAccountIds : [],
    customGroups: Array.isArray(raw.customGroups) ? raw.customGroups : [],
    posts: Array.isArray(raw.posts) ? raw.posts : [],
    jobs: Array.isArray(raw.jobs) ? raw.jobs : [],
    accountStats: raw.accountStats && typeof raw.accountStats === 'object' ? raw.accountStats : {},
  };
}
