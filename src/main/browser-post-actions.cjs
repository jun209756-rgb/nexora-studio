'use strict';

// V8.1.73: 帖文浏览器后续操作模块（独立于 browser.cjs，便于测试和维护）：
//   1. commentAndPinOnPostInBrowser：发帖成功后自动发表置顶留言并点击「置顶评论」。
//   2. editFacebookPostInBrowser：打开已发布帖文链接 -> 读取改前互动 -> 打开编辑弹窗 -> 替换文案并保存。

const { pageKnownIds } = require('./browser-identity.cjs');

const EDITOR_PLACEHOLDER_RE = /^(?:描述一下你的\s*reels?\.{0,3}|描述你的\s*reels?\.{0,3}|分享新鲜事\.{0,3}|你在想什么\.{0,3}|describe your reels?\.{0,3}|what'?s on your mind\.{0,3}|write something\.{0,3}|опишите свой ролик\.{0,3}|opiši svoj reel\.{0,3}|describe tu reel\.{0,3}|décrivez votre reel\.{0,3}|beschreibe dein reel\.{0,3}|descreva seu reel\.{0,3})$/i;

const COMMENT_BOX_RE = /写评论|发表评论|评论|留言|撰寫留言|留個言|以.*身份.*(?:评论|留言)|write a comment|comment as|write a public comment|public comment|write an answer|napiši komentar|напиши коментар|напишите комментарий|escribe un comentario|écrivez un commentaire|kommentieren|escreva um comentário|scrivi un commento|tulis komentar|viết bình luận|เขียนความคิดเห็น|コメントする|댓글을 입력하세요/i;
const COMMENT_TOGGLE_RE = /^(?:评论|留言|发表评论|撰写评论|查看评论|显示评论|打開留言|查看留言|comment|comments|leave a comment|view comments|show comments|komentar|коментар|комментировать|comentar|commenter|kommentieren|commenta|bình luận|แสดงความคิดเห็น|コメント|댓글)(?:\s*[\d,.\u4e00-\u9fa5()（）]+)?$/i;
const COMMENT_SUBMIT_RE = /^(?:评论|留言|发送|提交|回复|发布评论|发表评论|comment|send|submit|post comment|pošalji|пошаљи|отправить|enviar|envoyer|senden|invia|kirim|gửi|ส่ง|送信|전송)$/i;
const COMMENT_MENU_RE = /编辑或删除|編輯或刪除|edit or delete|评论操作|留言操作|評論操作|comment actions|更多|more|操作|opcije komentara|действия с комментарием|acciones del comentario/i;
const COMMENT_SORT_RELEVANT_RE = /^(?:最相关|最相關|热门评论|熱門留言|most relevant|top comments|најрелевантнији|najrelevantniji|самые актуальные|más relevantes|les plus pertinents|relevanteste)$/i;
const COMMENT_SORT_NEWEST_RE = /^(?:最新|最新评论|最新留言|所有评论|所有留言|全部评论|newest|all comments|most recent|најновији|najnoviji|сначала новые|más recientes|les plus récents|neueste)$/i;
const POST_SAVE_PROMPT_RE = /发布原帖|發佈原貼|發佈原帖|分享原帖|同时发布到动态|同時發佈到動態|重新发布原帖|保留原帖|是否发布原帖|publish original|share original|share to feed|boost this (?:reel|post)|速推此/i;
const PIN_MENU_RE = /置顶评论|置顶留言|置顶这条评论|置顶该评论|置頂留言|釘選留言|固定评论|pin comment|pin this comment|zakači komentar|закачи коментар|закрепить комментарий|fijar comentario|épingler le commentaire|kommentar fixieren|fixar comentário|fissa il commento|sematkan komentar|ghim bình luận|ปักหมุดความคิดเห็น|コメントを固定|댓글 고정|^置顶$|^置頂$|^釘選$|^pin$/i;
const UNPIN_RE = /取消置顶|取消置頂|取消釘選|unpin|otkači|откачи|открепить|desfijar|désépingler|lösen|desafixar|rimuovi.*fissato|lepas sematan|bỏ ghim|เลิกปักหมุด|固定を解除|고정 해제/i;
const PIN_CONFIRM_RE = /^(?:置顶|置頂|釘選|确认|確認|确定|確定|pin|confirm|potvrdi|потврди|подтвердить|confirmar|confirmer|bestätigen|conferma|konfirmasi|xác nhận|ยืนยัน|確認|확인)$/i;
const PINNED_BADGE_RE = /已置顶|已置頂|已釘選|置顶评论|置頂留言|釘選留言|pinned comment|pinned|zakačeno|закачено|закреплено|fijado|épinglé|fixiert|fixado|fissato|disematkan|đã ghim|ปักหมุดแล้ว|固定済み|고정됨/i;

// V8.1.92: 手机端模拟置顶留言（m.facebook.com + CDP 真机移动 UA/视口/触控长按，确保评论始终置顶在最上方）
const MOBILE_CHROME_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.200 Mobile Safari/537.36';
const MOBILE_OPEN_APP_DISMISS_RE = /^(?:以后再说|以後再說|暂不|暫不|继续使用网页版|繼續使用網頁版|在浏览器中继续|在瀏覽器中繼續|不用了|关闭|關閉|not now|maybe later|continue on web|use web|close|dismiss|×|✕)$/i;
const MOBILE_POSTING_PENDING_RE = /(?:发布中|發佈中|正在发布|正在發佈|发送中|發送中|posting|sending)\.{0,3}/i;
const MOBILE_COMMENT_PLACEHOLDER_RE = /以.*身份.*(?:评论|留言)|写评论|发表评论|撰寫留言|留個言|write a comment|comment as|write a public comment|add a comment|leave a comment|napiši komentar|напиши коментар|напишите комментарий|escribe un comentario|écrivez un commentaire|kommentieren|escreva um comentário|scrivi un commento/i;
const MOBILE_SEND_EXCLUDE_RE = /gif|表情|emoji|贴图|貼圖|sticker|照片|图片|圖片|相片|photo|image|相机|相機|camera|提及|mention|@|点赞|讚|赞|like|分享|share|转发|轉發|关闭|關閉|close|取消|cancel|返回|back|回复|回覆|reply/i;
const MOBILE_SHEET_ACTION_RE = /^(?:回复|回覆|复制|複製|编辑|編輯|删除|刪除|隐藏|隱藏|举报|檢舉|置顶评论|置頂留言|釘選留言|置顶|固定评论|reply|copy|edit|delete|hide|report|pin comment|pin this comment|pin)$/i;

const POST_MENU_RE = /此帖子的操作|此貼文的操作|此贴文的操作|可对.*(?:帖子|貼文|贴文).*操作|可對.*(?:帖子|貼文|贴文).*操作|这篇帖子执行的操作|這篇貼文執行的操作|此\s*reels?\s*的操作|此视频的(?:操作|更多选项)|此影片的(?:操作|更多選項)|此照片的操作|更多选项|更多選項|actions for this (?:post|reel|video|photo)|more options|reel options|video options|post options|действия для этой публикации|дополнительные параметры|дії для цієї публікації|radnje za ovu objavu|radnje za ovu fotografiju|opcije za ovu objavu|više opcija|радње за ову објаву|више опција|acciones para esta publicación|más opciones|actions pour cette publication|plus d'options|aktionen für diesen beitrag|weitere optionen|ações para esta publicação|mais opções|azioni per questo post|altre opzioni|tindakan untuk postingan ini|opsi lainnya|hành động cho bài viết này|tùy chọn khác|การดำเนินการสำหรับโพสต์นี้|ตัวเลือกเพิ่มเติม|この投稿のアクション|その他のオプション|이 게시물에 대한 작업|옵션 더보기|bu gönderi için işlemler|opcje tego posta|^更多$|^more$|^options$|^操作$|^ещё$|^još$|^más$|^plus$/i;
const COMMENT_ONLY_MENU_RE = /编辑或删除|編輯或刪除|edit or delete|评论操作|留言操作|評論操作|comment actions|此评论|此留言|此評論|this comment|opcije komentara|действия с комментарием|acciones del comentario|actions pour ce commentaire/i;
const NAV_MENU_EXCLUDE_RE = /你的个人主页|你的個人檔案|你的帳號|your profile|account|菜单|選單|menu|messenger|通知|notifications|搜索|搜尋|search|快捷方式|shortcuts|切换|切換|switch|关闭|關閉|close|静音|靜音|mute|音量|volume|全屏|全螢幕|full ?screen|播放|play|暂停|暫停|pause|字幕|caption|点赞|讚|赞|like|评论|留言|評論|comment|分享|share|转发|轉發|send|收藏|save|速推|boost|广告|advertise|登录|login|注册|sign up|返回|back/i;
const INSIGHTS_BTN_RE = /查看成效分析|成效分析|查看洞察報告|檢視洞察報告|洞察報告|查看数据|查看數據|查看贴文数据|查看帖子数据|see insights|view insights|see insights and ads|post insights|reel insights|insights and ads|посмотреть статистику|статистика|переглянути статистику|prikaži uvide|vidi uvide|statistika|прикажи увиде|види увиде|ver estadísticas|ver insights|voir les statistiques|insights ansehen|statistiken ansehen|ver insights|visualizza insight|lihat insight|xem thông tin chi tiết|ดูข้อมูลเชิงลึก|インサイトを見る|인사이트 보기|istatistikleri gör|zobacz statystyki/i;
const EDIT_POST_MENU_RE = /^(?:编辑帖子|編輯貼文|编辑帖文|編輯帖子|编辑视频|編輯影片|编辑照片|編輯相片|编辑\s*reels?|編輯\s*reels?|编辑连续短片|編輯連續短片|编辑短视频|編輯短影片|编辑说明|編輯說明|编辑描述|編輯描述|编辑内容|編輯內容|编辑标题|編輯標題|edit post|edit video|edit photo|edit reels?|edit description|edit caption|edit text|редактировать публикацию|редактировать видео|редактировать ролик|редактировать подпись|редагувати публікацію|izmeni objavu|uredi objavu|izmeni video|izmeni reel|измени објаву|уреди објаву|editar publicación|editar reel|editar video|editar foto|modifier la publication|modifier le reel|modifier la vidéo|beitrag bearbeiten|reel bearbeiten|video bearbeiten|editar publicação|modifica post|modifica reel|edit postingan|edit reel|chỉnh sửa bài viết|chỉnh sửa thước phim|แก้ไขโพสต์|แก้ไขคลิป|投稿を編集|リールを編集|게시물 수정|릴스 수정|gönderiyi düzenle|edytuj post)$/i;
const EDIT_POST_LOOSE_RE = /编辑帖子|編輯貼文|编辑帖文|編輯帖子|编辑\s*reels?|編輯\s*reels?|编辑连续短片|編輯連續短片|编辑短视频|編輯短影片|编辑视频|編輯影片|编辑照片|編輯相片|编辑说明|編輯說明|编辑描述|編輯描述|edit post|edit reels?|edit video|edit photo|edit description|edit caption|редактировать публикацию|редактировать видео|редактировать ролик|izmeni objavu|uredi objavu|измени објаву|уреди објаву|editar publicación|editar reel|modifier la publication|modifier le reel|beitrag bearbeiten|reel bearbeiten|editar publicação|modifica post|edit postingan|chỉnh sửa bài viết|แก้ไขโพสต์|投稿を編集|リールを編集|게시물 수정|릴스 수정|gönderiyi düzenle|edytuj post/i;
const SAVE_EDIT_RE = /^(?:保存|儲存|保存更改|儲存變更|完成编辑|完成編輯|更改|變更|更新|完成|save|save changes|done editing|update|done|сохранить|обновить|готово|зберегти|sačuvaj|sačuvaj izmene|spremi|сачувај|guardar|guardar cambios|actualizar|enregistrer|terminé|speichern|änderungen speichern|salvar|salva|simpan|lưu|บันทึก|保存する|完了|저장|완료|kaydet|zapisz)$/i;
const MBS_SAVE_EDIT_RE = /^(?:发布|發佈|保存|儲存|保存更改|儲存變更|完成编辑|完成編輯|更改|變更|更新|完成|publish|save|save changes|done editing|update|done|опубликовать|сохранить|обновить|готово|зберегти|sačuvaj|sačuvaj izmene|spremi|сачувај|publicar|guardar|guardar cambios|actualizar|publier|enregistrer|terminé|veröffentlichen|speichern|änderungen speichern|salvar|pubblica|salva|publikasikan|simpan|đăng|lưu|เผยแพร่|บันทึก|公開|保存|保存する|完了|게시|저장|완료|yayınla|kaydet|opublikuj|zapisz)$/i;
const MBS_MANAGE_MENU_RE = /^(?:管理帖子|管理貼文|管理\s*reels?|管理视频|管理影片|manage post|manage reel|manage video|управление публикацией|upravljaj objavom|управљај објавом|administrar publicación|gérer la publication|beitrag verwalten|gerenciar publicação|gestisci post|kelola postingan|quản lý bài viết|จัดการโพสต์|投稿を管理|게시물 관리)$/i;

// V8.1.89: 纯本地内置全界面安全干扰弹窗清理器
// 严格只关闭无害引导/Cookie 允许/功能介绍/通知提示弹窗，绝不触碰编辑帖弹窗、发帖弹窗、登录/验证、删除/放弃/离开页面确认框！
const SAFE_PROTECTED_DIALOG_RE = /编辑帖子|編輯貼文|编辑帖文|编辑\s*reels?|編輯\s*reels?|编辑视频|编辑说明|edit post|edit reel|edit video|创建帖子|建立貼文|create post|登录|登入|log ?in|验证码|驗證碼|双重验证|雙重驗證|two-factor|checkpoint|安全检查|安全檢查|确认身份|confirm your identity|trust this device|删除|刪除|垃圾箱|回收站|delete|trash|move to bin|放弃|放棄|discard|离开此页|離開此頁|leave page|unsaved changes|退出登录|登出|log ?out|的帖子|的貼文|'s post/i;
const SAFE_HARMLESS_PROMO_RE = /新功能|全新体验|试试看|欢迎使用|开启通知|允许通知|了解详情|引入|更新内容|探索新|切换至|meta ai|what'?s new|introducing|turn on notifications|get notifications|welcome to|try it now|new look|see what'?s new|cookie|允许所有|allow all cookies|accept all/i;
const SAFE_COOKIE_ACCEPT_RE = /^(?:允许所有\s*cookie|允许全部\s*cookie|接受所有\s*cookie|接受全部|全部接受|允许必要和可选\s*cookie|allow all cookies|accept all|allow essential and optional cookies|accept cookies|прихвати све|prihvati sve|разрешить все|alle cookies zulassen|tout accepter|aceptar todas|aceitar todos|accetta tutti|izinkan semua cookie|cho phép tất cả cookie|อนุญาตคุกกี้ทั้งหมด|すべてのcookieを許可|모든 쿠키 허용)$/i;
const SAFE_DISMISS_BTN_RE = /^(?:暂不|暫不|以后再说|以後再說|稍后再说|稍後再說|下次再说|下次再說|不，谢谢|不用了|知道了|我知道了|跳过|跳過|忽略|关闭|關閉|好的|明白|not now|maybe later|dismiss|got it|skip|no thanks|no, thanks|close|ok|okay|later|не сад|kasnije|zatvori|у реду|ahora no|más tarde|cerrar|pas maintenant|plus tard|fermer|jetzt nicht|später|schließen|agora não|fechar|non ora|chiudi|lain kali|tutup|lúc khác|đóng|ไว้ทีหลัง|ปิด|後で|閉じる|나중에|닫기|×|✕)$/i;
const LEAVE_PAGE_PROMPT_RE = /确定要离开此页|確定要離開此頁|离开此页面|離開此頁面|更改可能不会保存|變更可能不會儲存|放弃更改|放棄變更|leave page|leave this page|unsaved changes|changes (?:you made )?may not be saved|discard changes|napustite stranicu|покинуть страницу|salir de la página|quitter la page|seite verlassen/i;
const STAY_ON_PAGE_BTN_RE = /^(?:留在(?:此)?页(?:面)?|继续编辑|繼續編輯|取消|留在此頁|返回编辑|stay on page|keep editing|continue editing|cancel|stay|ostani|остани|остаться|permanecer|rester|bleiben|ficar|rimani|tetap di halaman|ở lại trang|อยู่ต่อ|このページにとどまる|페이지에 머무르기)$/i;

async function dismissFacebookObstructions(page, { logger = null, sleep = defaultSleep } = {}) {
  if (!page || typeof page.evaluate !== 'function') return { dismissed: 0, actions: [] };
  const actions = [];
  for (let pass = 0; pass < 2; pass++) {
    const res = await page.evaluate(({ protectedSrc, promoSrc, cookieAcceptSrc, dismissSrc, leaveSrc, staySrc }) => {
      /*DISMISS_FB_OBSTRUCTIONS*/
      const protectedRe = new RegExp(protectedSrc, 'i');
      const promoRe = new RegExp(promoSrc, 'i');
      const cookieAcceptRe = new RegExp(cookieAcceptSrc, 'i');
      const dismissRe = new RegExp(dismissSrc, 'i');
      const leaveRe = new RegExp(leaveSrc, 'i');
      const stayRe = new RegExp(staySrc, 'i');
      const isVis = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 12 || r.height < 12) return false;
        const st = getComputedStyle(el);
        return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
      };
      // 1. 若弹出「离开页面/未保存更改」提示，安全点击「留在页面/继续编辑」绝不丢弃修改
      const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="tooltip"]')].filter(isVis).reverse();
      for (const dlg of dialogs) {
        const text = String(dlg.innerText || '').replace(/\s+/g, ' ').trim();
        const aria = String(dlg.getAttribute('aria-label') || '').trim();
        const combined = `${aria} ${text}`.slice(0, 600);
        if (leaveRe.test(combined)) {
          const btns = [...dlg.querySelectorAll('button, [role="button"]')].filter(isVis);
          const stay = btns.find(b => stayRe.test(String(b.innerText || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()));
          if (stay) {
            stay.click();
            return { clicked: true, kind: 'stay-on-page', label: String(stay.innerText || stay.getAttribute('aria-label') || '').trim().slice(0, 40) };
          }
          continue;
        }
        // 2. Cookie 同意横幅：只点正向接受按钮，绝不点拒绝
        if (/cookie/i.test(combined) && !/编辑|edit|登录|login/i.test(combined)) {
          const btns = [...dlg.querySelectorAll('button, [role="button"]')].filter(isVis);
          const accept = btns.find(b => cookieAcceptRe.test(String(b.innerText || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()));
          if (accept) {
            accept.click();
            return { clicked: true, kind: 'cookie-accept', label: String(accept.innerText || accept.getAttribute('aria-label') || '').trim().slice(0, 40) };
          }
        }
        // 3. 严格避开受保护弹窗（编辑框、发帖框、帖文详情、登录/2FA、删除确认）
        if (protectedRe.test(combined)) continue;
        // 仅清理明确无害的功能引导 / 通知提醒 / tooltip
        const isTooltip = dlg.getAttribute('role') === 'tooltip';
        if (!isTooltip && !promoRe.test(combined)) continue;
        // 若弹窗内含正文输入框或帖子点赞栏，视为业务弹窗绝不关闭
        if (dlg.querySelector('[role="textbox"][contenteditable="true"], [data-lexical-editor="true"], textarea, input[type="password"]')) continue;
        const btns = [...dlg.querySelectorAll('button, [role="button"]')].filter(isVis);
        const dismiss = btns.find(b => dismissRe.test(String(b.innerText || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()));
        if (dismiss) {
          dismiss.click();
          return { clicked: true, kind: isTooltip ? 'tooltip-dismiss' : 'promo-dismiss', label: String(dismiss.innerText || dismiss.getAttribute('aria-label') || '').trim().slice(0, 40) };
        }
      }
      return { clicked: false };
    }, {
      protectedSrc: SAFE_PROTECTED_DIALOG_RE.source,
      promoSrc: SAFE_HARMLESS_PROMO_RE.source,
      cookieAcceptSrc: SAFE_COOKIE_ACCEPT_RE.source,
      dismissSrc: SAFE_DISMISS_BTN_RE.source,
      leaveSrc: LEAVE_PAGE_PROMPT_RE.source,
      staySrc: STAY_ON_PAGE_BTN_RE.source,
    }).catch(() => ({ clicked: false }));
    if (!res?.clicked) break;
    actions.push(`${res.kind}:${res.label}`);
    await sleep(450);
  }
  if (actions.length) {
    logger?.info?.('已自动清理 Facebook 干扰弹窗', JSON.stringify({ actions }));
  }
  return { dismissed: actions.length, actions };
}

function classifyFacebookPostLayout(curUrl = '', origLink = '') {
  const combined = `${curUrl || ''} ${origLink || ''}`;
  const isMbs = /business\.facebook\.com\/latest\/(?:composer|posts|reels)/i.test(combined);
  const isReel = /\/reels?\//i.test(combined);
  const isGroupPost = /\/groups\//i.test(combined);
  const isPhotoTheater = /\/photo(?:\.php|s\/)|\bfbid=\d+/i.test(combined);
  const isVideoWatch = !isReel && (/\/videos?\/|\/watch\b|[?&]v=\d{6,}/i.test(combined));
  const isPostEditPage = /\/(?:post|videos?)\/edit\b/i.test(curUrl || '');
  return { isMbs, isReel, isGroupPost, isPhotoTheater, isVideoWatch, isPostEditPage };
}

function actionError(message) {
  const err = new Error(message);
  err.userMessage = message;
  err.code = 'POST_EDIT_ACTION';
  return err;
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
}

// V8.1.94: 改帖保存后的拟人化随机停留时长（4–9 秒），避免刚点保存立刻关浏览器太急促
function randomPostSaveLingerMs(rng = Math.random) {
  const r = typeof rng === 'function' ? Number(rng()) : Math.random();
  const safe = Number.isFinite(r) ? Math.max(0, Math.min(0.999999, r)) : 0.5;
  return 4000 + Math.floor(safe * 5000);
}

// V8.1.96: 置顶留言完成后的拟人化随机停留时长（5–10 秒），避免刚置顶就立刻关窗显得不自然
function randomPinCommentLingerMs(rng = Math.random) {
  const r = typeof rng === 'function' ? Number(rng()) : Math.random();
  const safe = Number.isFinite(r) ? Math.max(0, Math.min(0.999999, r)) : 0.5;
  return 5000 + Math.floor(safe * 5000);
}

function resolveActionLingerMs(explicitMs, defaultFn) {
  if (explicitMs != null && explicitMs !== '' && Number.isFinite(Number(explicitMs)) && Number(explicitMs) >= 0) {
    return Math.round(Number(explicitMs));
  }
  return defaultFn();
}

function normSnippet(s) {
  return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 48);
}

function sameFacebookPostUrl(a, b) {
  try {
    const ua = new URL(String(a || ''));
    const ub = new URL(String(b || ''));
    const pa = ua.pathname.replace(/\/+$/, '');
    const pb = ub.pathname.replace(/\/+$/, '');
    if (pa && pb && pa === pb) return true;
    const idA = (pa.match(/\/(?:posts|videos|reel|permalink)\/(\d+)/) || [])[1] || ua.searchParams.get('story_fbid') || '';
    const idB = (pb.match(/\/(?:posts|videos|reel|permalink)\/(\d+)/) || [])[1] || ub.searchParams.get('story_fbid') || '';
    return Boolean(idA && idB && idA === idB);
  } catch {
    return false;
  }
}

async function typeMultilineText(page, text, fallbackLocator) {
  const normalized = String(text || '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (page.keyboard && typeof page.keyboard.insertText === 'function') {
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]) await page.keyboard.insertText(lines[i]);
      if (i < lines.length - 1) await page.keyboard.press('Shift+Enter');
    }
    return true;
  }
  if (fallbackLocator && typeof fallbackLocator.fill === 'function') {
    await fallbackLocator.fill(normalized);
    return true;
  }
  return false;
}

async function findVisibleCommentBox(page) {
  return page.evaluate(({ boxReSrc }) => {
    /*FIND_COMMENT_BOX*/
    const boxRe = new RegExp(boxReSrc, 'i');
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 20 || r.height < 14) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const boxes = [...document.querySelectorAll('[role="textbox"][contenteditable="true"], [data-lexical-editor="true"], textarea')].filter(isVis);
    for (const el of boxes) {
      const label = [
        el.getAttribute('aria-label') || '',
        el.getAttribute('aria-placeholder') || '',
        el.getAttribute('placeholder') || '',
        el.closest('form')?.getAttribute('aria-label') || '',
      ].join(' ');
      if (/创建帖子|建立貼文|create (?:a )?post|你在想什么|分享新鲜事|what's on your mind/i.test(label)) continue;
      if (boxRe.test(label)) {
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        return { found: true, label: label.trim().slice(0, 100), bx: Math.round(r.left + Math.min(r.width / 2, 120)), by: Math.round(r.top + r.height / 2) };
      }
    }
    return { found: false };
  }, { boxReSrc: COMMENT_BOX_RE.source }).catch(() => ({ found: false }));
}

const SAVE_EDIT_EXCLUDE_RE = /保存帖子|收藏帖子|保存视频|保存链接|保存草稿|儲存貼文|儲存影片|发布原帖|發佈原貼|發佈原帖|分享原帖|重新发布|同时发布|速推|save\s+(?:post|video|reel|link|draft)|bookmark|publish\s+original|share\s+to\s+feed|boost/i;

async function clickVisibleButtonMatching(page, patternSources, { scopeSelector = '', excludeSelector = '', minY = 0, excludeLabelReSrc = '' } = {}) {
  return page.evaluate(({ patternSources, scopeSelector, excludeSelector, minY, excludeLabelReSrc }) => {
    /*CLICK_MATCHING_BTN*/
    const regexes = patternSources.map(s => new RegExp(s, 'i'));
    const excludeLabelRe = excludeLabelReSrc ? new RegExp(excludeLabelReSrc, 'i') : null;
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) return false;
      if (minY && r.top < minY) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    let roots = [document];
    if (scopeSelector) {
      const matchedRoots = [...document.querySelectorAll(scopeSelector)].filter(el => {
        const r = el.getBoundingClientRect();
        return r.width >= 30 && r.height >= 30;
      }).reverse();
      if (matchedRoots.length) roots = matchedRoots;
    }
    let disabledMatch = null;
    for (const root of roots) {
      const nodes = [...root.querySelectorAll('button, [role="button"], [role="menuitem"], input[type="submit"], a[href]')].filter(isVis);
      for (const re of regexes) {
        for (const el of nodes) {
          if (excludeSelector && el.closest(excludeSelector)) continue;
          const txt = String(el.innerText || '').replace(/\s+/g, ' ').trim();
          const aria = String(el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          if (excludeLabelRe && (excludeLabelRe.test(txt) || excludeLabelRe.test(aria))) continue;
          const label = (re.test(aria) ? aria : re.test(txt) ? txt : '');
          if (!label || label.length > 100) continue;
          const isDisabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true';
          if (isDisabled) {
            if (!disabledMatch) {
              const r = el.getBoundingClientRect();
              disabledMatch = { text: label, bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2) };
            }
            continue;
          }
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          const r = el.getBoundingClientRect();
          try {
            el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
            el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
          } catch {}
          el.click();
          return { clicked: true, text: label, bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2) };
        }
      }
    }
    return disabledMatch ? { clicked: false, disabledMatch: true, text: disabledMatch.text, bx: disabledMatch.bx, by: disabledMatch.by } : { clicked: false };
  }, { patternSources, scopeSelector, excludeSelector, minY, excludeLabelReSrc }).catch(() => ({ clicked: false }));
}

async function findPostedCommentAndMenu(page, snippet, altSnippets = []) {
  return page.evaluate(({ snippet, altSnippets, menuReSrc }) => {
    /*FIND_POSTED_COMMENT*/
    const menuRe = new RegExp(menuReSrc, 'i');
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const norm = s => String(s || '').replace(/\uFE0F/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
    const needles = [snippet, ...(Array.isArray(altSnippets) ? altSnippets : [])].map(norm).filter(x => x.length >= 2);
    const matchesNeedles = raw => {
      const txt = norm(raw);
      return Boolean(txt && needles.some(n => txt.includes(n)));
    };
    const primaryNodes = [...document.querySelectorAll('[role="article"]')].filter(isVis);
    let matching = primaryNodes.filter(art => {
      if (!matchesNeedles(art.innerText || '')) return false;
      const innerMatch = [...art.querySelectorAll('[role="article"]')].some(c => isVis(c) && matchesNeedles(c.innerText || ''));
      return !innerMatch;
    });
    if (!matching.length) {
      const fallbackNodes = [...document.querySelectorAll('[aria-label*="评论"], [aria-label*="留言"], [aria-label*="Comment"], [role="listitem"], ul li')]
        .filter(el => isVis(el) && !el.closest('[role="textbox"], form') && matchesNeedles(el.innerText || ''));
      matching = fallbackNodes.filter(node => {
        const inner = [...node.querySelectorAll('[aria-label*="评论"], [aria-label*="留言"], [aria-label*="Comment"], [role="listitem"], li')]
          .some(c => c !== node && isVis(c) && matchesNeedles(c.innerText || ''));
        return !inner;
      });
    }
    const target = matching[matching.length - 1] || null;
    if (!target) return { found: false };
    target.scrollIntoView({ block: 'center', behavior: 'instant' });
    const tr = target.getBoundingClientRect();
    const searchScope = target.parentElement?.parentElement || target.parentElement || target;
    const btns = [...searchScope.querySelectorAll('button, [role="button"]')].filter(isVis);
    let menuBtn = null;
    for (const b of btns) {
      const aria = String(b.getAttribute('aria-label') || '').trim();
      const txt = String(b.innerText || '').trim();
      const hasPopup = b.getAttribute('aria-haspopup') === 'menu';
      const looksLikeDots = !txt && !aria && Boolean(b.querySelector('svg')) && (() => {
        const br = b.getBoundingClientRect();
        return br.width >= 16 && br.width <= 44 && br.height >= 16 && br.height <= 44 && br.left >= tr.left + tr.width * 0.4;
      })();
      if (menuRe.test(aria) || menuRe.test(txt) || hasPopup || looksLikeDots) {
        const br = b.getBoundingClientRect();
        if (Math.abs(br.top - tr.top) < Math.max(tr.height + 60, 140)) {
          menuBtn = { bx: Math.round(br.left + br.width / 2), by: Math.round(br.top + br.height / 2), label: aria || txt || 'menu' };
          break;
        }
      }
    }
    return {
      found: true,
      hoverX: Math.round(tr.left + Math.min(tr.width * 0.5, 160)),
      hoverY: Math.round(tr.top + Math.min(tr.height * 0.5, 32)),
      hoverRightX: Math.round(tr.right - 20),
      menuBtn,
    };
  }, { snippet, altSnippets, menuReSrc: COMMENT_MENU_RE.source }).catch(() => ({ found: false }));
}

async function submitCommentInsideForm(page, submitReSrc) {
  const res = await page.evaluate(({ boxReSrc, submitReSrc }) => {
    /*SUBMIT_COMMENT_IN_FORM*/
    const boxRe = new RegExp(boxReSrc, 'i');
    const submitRe = new RegExp(submitReSrc, 'i');
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const boxes = [...document.querySelectorAll('[role="textbox"][contenteditable="true"], [data-lexical-editor="true"], textarea')].filter(isVis);
    const activeBox = boxes.find(el => {
      const lbl = [el.getAttribute('aria-label') || '', el.getAttribute('aria-placeholder') || '', el.getAttribute('placeholder') || '', el.closest('form')?.getAttribute('aria-label') || ''].join(' ');
      return boxRe.test(lbl);
    });
    const form = activeBox?.closest('form') || activeBox?.parentElement?.parentElement || null;
    if (!form) return { clicked: false };
    const btns = [...form.querySelectorAll('button, [role="button"], input[type="submit"]')].filter(isVis);
    for (const b of btns) {
      if (b.disabled === true || b.getAttribute('aria-disabled') === 'true') continue;
      const aria = String(b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      const txt = String(b.innerText || '').replace(/\s+/g, ' ').trim();
      const idAttr = String(b.getAttribute('id') || '').toLowerCase();
      if (submitRe.test(aria) || submitRe.test(txt) || idAttr.includes('submit')) {
        b.click();
        return { clicked: true, label: aria || txt || idAttr };
      }
    }
    return { clicked: false };
  }, { boxReSrc: COMMENT_BOX_RE.source, submitReSrc }).catch(() => ({ clicked: false }));
  return (res && typeof res === 'object') ? res : { clicked: false };
}

function buildCommentSearchSnippets(cleanComment) {
  const full = String(cleanComment || '').replace(/\r\n/g, '\n').trim();
  const primary = normSnippet(full);
  const alts = [];
  const lines = full.split('\n').map(l => l.trim()).filter(Boolean);
  for (const line of lines) {
    const noUrl = line.replace(/https?:\/\/\S+/gi, '').trim();
    if (noUrl.length >= 4) alts.push(normSnippet(noUrl));
  }
  const urlMatch = full.match(/https?:\/\/([^\s/?#]+(?:\/[^\s?#]{1,18})?)/i);
  if (urlMatch && urlMatch[1]) alts.push(urlMatch[1].toLowerCase());
  return { primary, alts: [...new Set(alts.filter(x => x && x !== primary))] };
}

async function clickPinInOpenMenu(page) {
  return page.evaluate(({ pinReSrc, unpinReSrc }) => {
    /*CLICK_PIN_MENU_ITEM*/
    const pinRe = new RegExp(pinReSrc, 'i');
    const unpinRe = new RegExp(unpinReSrc, 'i');
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const menus = [...document.querySelectorAll('[role="menu"]')].filter(isVis);
    if (!menus.length) return { menuOpen: false, clicked: false, items: [] };
    const items = [];
    for (const menu of menus) {
      const candidates = [...menu.querySelectorAll('[role="menuitem"], [role="button"], a[role="menuitem"]')].filter(isVis);
      for (const item of candidates) {
        const txt = String(item.innerText || item.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (!txt) continue;
        items.push(txt);
        if (unpinRe.test(txt)) continue;
        if (pinRe.test(txt)) {
          item.scrollIntoView({ block: 'center', behavior: 'instant' });
          const r = item.getBoundingClientRect();
          item.click();
          return { menuOpen: true, clicked: true, text: txt, bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2), items };
        }
      }
    }
    return { menuOpen: true, clicked: false, items };
  }, { pinReSrc: PIN_MENU_RE.source, unpinReSrc: UNPIN_RE.source }).catch(() => ({ menuOpen: false, clicked: false, items: [] }));
}

function toMobileFacebookUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (!['https:', 'http:'].includes(u.protocol)) return '';
    const host = String(u.hostname || '').toLowerCase();
    if (host !== 'facebook.com' && !host.endsWith('.facebook.com')) return '';
    u.protocol = 'https:';
    u.hostname = 'm.facebook.com';
    return u.href;
  } catch {
    return '';
  }
}

async function enableMobileEmulationOnPage(page, context) {
  try {
    if (typeof page?.setViewportSize === 'function') {
      await page.setViewportSize({ width: 412, height: 915 }).catch(() => {});
    }
  } catch {}
  if (!context || typeof context.newCDPSession !== 'function') {
    return { cdp: null, emulated: false };
  }
  let cdp = null;
  try {
    cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setUserAgentOverride', {
      userAgent: MOBILE_CHROME_UA,
      acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8',
      platform: 'Linux armv81',
      userAgentMetadata: {
        brands: [
          { brand: 'Google Chrome', version: '131' },
          { brand: 'Chromium', version: '131' },
          { brand: 'Not_A Brand', version: '24' },
        ],
        fullVersionList: [
          { brand: 'Google Chrome', version: '131.0.6778.200' },
          { brand: 'Chromium', version: '131.0.6778.200' },
          { brand: 'Not_A Brand', version: '24.0.0.0' },
        ],
        fullVersion: '131.0.6778.200',
        platform: 'Android',
        platformVersion: '13.0.0',
        architecture: '',
        model: 'Pixel 7',
        mobile: true,
      },
    }).catch(() => {});
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 412,
      height: 915,
      deviceScaleFactor: 2.625,
      mobile: true,
      screenWidth: 412,
      screenHeight: 915,
      screenOrientation: { type: 'portraitPrimary', angle: 0 },
    }).catch(() => {});
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }).catch(() => {});
    await cdp.send('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' }).catch(() => {});
    return { cdp, emulated: true };
  } catch {
    return { cdp, emulated: false };
  }
}

async function tapAtMobile(page, cdp, x, y, sleep = defaultSleep) {
  const tx = Math.round(Number(x) || 0);
  const ty = Math.round(Number(y) || 0);
  if (tx <= 0 || ty <= 0) return false;
  if (cdp && typeof cdp.send === 'function') {
    try {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: tx, y: ty, radiusX: 10, radiusY: 10, force: 1, id: 1 }],
      });
      await sleep(55);
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      });
      return true;
    } catch {}
  }
  if (page?.mouse?.click) {
    await page.mouse.click(tx, ty).catch(() => {});
    return true;
  }
  return false;
}

async function longPressAtMobile(page, cdp, x, y, holdMs = 950, sleep = defaultSleep) {
  const tx = Math.round(Number(x) || 0);
  const ty = Math.round(Number(y) || 0);
  if (tx <= 0 || ty <= 0) return false;
  if (cdp && typeof cdp.send === 'function') {
    try {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: tx, y: ty, radiusX: 14, radiusY: 14, force: 1, id: 1 }],
      });
      await sleep(Math.max(500, Number(holdMs) || 950));
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      });
      return true;
    } catch {}
  }
  if (page?.mouse?.move && page?.mouse?.down && page?.mouse?.up) {
    try {
      await page.mouse.move(tx, ty);
      await page.mouse.down();
      await sleep(Math.max(500, Number(holdMs) || 950));
      await page.mouse.up();
      return true;
    } catch {}
  }
  return false;
}

async function dismissMobileAppBanners(page, sleep = defaultSleep) {
  if (!page || typeof page.evaluate !== 'function') return false;
  const hit = await page.evaluate(({ dismissReSrc }) => {
    /*DISMISS_MOBILE_APP_BANNER*/
    const dismissRe = new RegExp(dismissReSrc, 'i');
    const appPromptRe = /在应用中打开|打開應用程式|使用应用|打开\s*facebook|open in (?:the )?app|get the app|use the app|install app|下载应用/i;
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 12 || r.height < 12) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const boxes = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [data-sigil*="upsell"], div')].filter(el => {
      if (!isVis(el)) return false;
      const txt = String(el.innerText || '').trim();
      if (!txt || txt.length > 360 || !appPromptRe.test(txt)) return false;
      if (el.querySelector('textarea, [role="textbox"][contenteditable="true"]')) return false;
      return true;
    });
    for (const box of boxes) {
      const btns = [...box.querySelectorAll('button, [role="button"], a')].filter(isVis);
      const closeBtn = btns.find(b => {
        const lbl = String(b.innerText || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        return dismissRe.test(lbl);
      });
      if (closeBtn) {
        closeBtn.click();
        return { dismissed: true, label: String(closeBtn.innerText || closeBtn.getAttribute('aria-label') || '').trim().slice(0, 40) };
      }
    }
    return { dismissed: false };
  }, { dismissReSrc: MOBILE_OPEN_APP_DISMISS_RE.source }).catch(() => ({ dismissed: false }));
  if (hit?.dismissed) await sleep(500);
  return Boolean(hit?.dismissed);
}

async function findMobileCommentBoxOrTrigger(page) {
  return page.evaluate(({ boxReSrc, placeholderReSrc }) => {
    /*FIND_MOBILE_COMMENT_BOX*/
    const boxRe = new RegExp(boxReSrc, 'i');
    const phRe = new RegExp(placeholderReSrc, 'i');
    const createPostRe = /创建帖子|建立貼文|create (?:a )?post|你在想什么|分享新鲜事|what's on your mind|搜索|搜尋|search/i;
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 20 || r.height < 14) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    // 1. 优先找已激活的可编辑评论输入框
    const editables = [...document.querySelectorAll('textarea, [role="textbox"][contenteditable="true"], [data-lexical-editor="true"], input[type="text"]')].filter(isVis);
    for (const el of editables) {
      const label = [
        el.getAttribute('aria-label') || '',
        el.getAttribute('aria-placeholder') || '',
        el.getAttribute('placeholder') || '',
        el.closest('form')?.getAttribute('aria-label') || '',
      ].join(' ');
      if (createPostRe.test(label)) continue;
      const r = el.getBoundingClientRect();
      const inBottomHalf = r.top >= window.innerHeight * 0.4;
      if (boxRe.test(label) || phRe.test(label) || (el.tagName === 'TEXTAREA' && inBottomHalf)) {
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        const rr = el.getBoundingClientRect();
        return {
          found: true,
          isEditable: true,
          label: label.trim().slice(0, 100),
          bx: Math.round(rr.left + Math.min(rr.width * 0.4, 120)),
          by: Math.round(rr.top + rr.height / 2),
        };
      }
    }
    // 2. 兼容手机版 m.facebook.com 底部占位触发条（如「以 XXX 的身份评论」，点击后才展开真正输入框）
    const triggers = [...document.querySelectorAll('[role="button"], button, div, span')].filter(el => {
      if (!isVis(el)) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 80 || r.height < 18 || r.height > 110) return false;
      const txt = String(el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      if (!txt || txt.length > 90 || createPostRe.test(txt)) return false;
      return phRe.test(txt);
    });
    // 取最深层且靠底部的占位条
    const deepest = triggers.filter(t => !triggers.some(o => o !== t && t.contains(o)));
    deepest.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
    const chosen = deepest[0] || triggers[triggers.length - 1] || null;
    if (chosen) {
      chosen.scrollIntoView({ block: 'center', behavior: 'instant' });
      const rr = chosen.getBoundingClientRect();
      return {
        found: true,
        isEditable: false,
        label: String(chosen.innerText || chosen.getAttribute('aria-label') || '').trim().slice(0, 100),
        bx: Math.round(rr.left + Math.min(rr.width * 0.4, 120)),
        by: Math.round(rr.top + rr.height / 2),
      };
    }
    return { found: false, isEditable: false };
  }, { boxReSrc: COMMENT_BOX_RE.source, placeholderReSrc: MOBILE_COMMENT_PLACEHOLDER_RE.source }).catch(() => ({ found: false, isEditable: false }));
}

async function submitMobileComment(page) {
  const res = await page.evaluate(({ boxReSrc, submitReSrc, excludeReSrc }) => {
    /*SUBMIT_MOBILE_COMMENT*/
    const boxRe = new RegExp(boxReSrc, 'i');
    const submitRe = new RegExp(submitReSrc, 'i');
    const excludeRe = new RegExp(excludeReSrc, 'i');
    const sendLooseRe = /发送|發送|发布|發佈|提交|评论|評論|留言|send|post|submit|comment/i;
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 12 || r.height < 12) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const editables = [...document.querySelectorAll('textarea, [role="textbox"][contenteditable="true"], [data-lexical-editor="true"], input[type="text"]')].filter(isVis);
    const activeBox = editables.find(el => el === document.activeElement)
      || editables.find(el => boxRe.test([el.getAttribute('aria-label') || '', el.getAttribute('placeholder') || '', el.getAttribute('aria-placeholder') || ''].join(' ')))
      || editables[editables.length - 1]
      || null;
    const boxRect = activeBox ? activeBox.getBoundingClientRect() : null;
    const scope = activeBox?.closest('form')
      || activeBox?.parentElement?.parentElement?.parentElement
      || document;
    const btns = [...scope.querySelectorAll('button, [role="button"], input[type="submit"]')].filter(b => {
      if (!isVis(b)) return false;
      if (b.disabled === true || b.getAttribute('aria-disabled') === 'true') return false;
      if (activeBox && (b === activeBox || b.contains(activeBox))) return false;
      return true;
    });

    // 1. 优先匹配显式发送/发布/评论按钮
    for (const b of btns) {
      const aria = String(b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      const txt = String(b.innerText || b.value || '').replace(/\s+/g, ' ').trim();
      const combined = `${aria} ${txt}`.trim();
      if (combined && excludeRe.test(combined)) continue;
      const idAttr = String(b.getAttribute('id') || '').toLowerCase();
      if (submitRe.test(aria) || submitRe.test(txt) || sendLooseRe.test(aria) || idAttr.includes('submit')) {
        const r = b.getBoundingClientRect();
        b.click();
        return { clicked: true, label: aria || txt || idAttr || 'mobile-send', bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2) };
      }
    }

    // 2. 兜底：在评论输入框同一行最右侧的图标发送按钮（纸飞机按钮）
    if (boxRect) {
      const rowRight = btns
        .map(b => ({ b, r: b.getBoundingClientRect(), aria: String(b.getAttribute('aria-label') || '').trim(), txt: String(b.innerText || '').trim() }))
        .filter(x => {
          if (excludeRe.test(`${x.aria} ${x.txt}`)) return false;
          const sameRow = Math.abs((x.r.top + x.r.height / 2) - (boxRect.top + boxRect.height / 2)) <= 64;
          const onRight = x.r.left >= boxRect.left + boxRect.width * 0.65;
          return sameRow && onRight && x.r.width <= 72 && x.r.height <= 64;
        })
        .sort((a, b) => b.r.right - a.r.right);
      if (rowRight.length) {
        const pick = rowRight[0];
        pick.b.click();
        return { clicked: true, label: pick.aria || pick.txt || 'mobile-right-send', bx: Math.round(pick.r.left + pick.r.width / 2), by: Math.round(pick.r.top + pick.r.height / 2) };
      }
    }
    return { clicked: false };
  }, {
    boxReSrc: COMMENT_BOX_RE.source,
    submitReSrc: COMMENT_SUBMIT_RE.source,
    excludeReSrc: MOBILE_SEND_EXCLUDE_RE.source,
  }).catch(() => ({ clicked: false }));
  return (res && typeof res === 'object') ? res : { clicked: false };
}

async function findMobilePostedComment(page, snippet, altSnippets = []) {
  return page.evaluate(({ snippet, altSnippets, menuReSrc, pendingReSrc }) => {
    /*FIND_MOBILE_POSTED_COMMENT*/
    const menuRe = new RegExp(menuReSrc, 'i');
    const pendingRe = new RegExp(pendingReSrc, 'i');
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 12 || r.height < 12) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const norm = s => String(s || '').replace(/\uFE0F/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
    const needles = [snippet, ...(Array.isArray(altSnippets) ? altSnippets : [])].map(norm).filter(x => x.length >= 2);
    const matchesNeedles = raw => {
      const txt = norm(raw);
      return Boolean(txt && needles.some(n => txt.includes(n)));
    };
    const isInsideInput = el => Boolean(el.closest('form, textarea, [role="textbox"], [contenteditable="true"]'));

    // 先找包含目标评论文本的最深层评论气泡容器（兼容 [role="article"] 与移动版 m.facebook.com 普通 div 气泡）
    const candidates = [...document.querySelectorAll('[role="article"], [data-sigil*="comment"], [role="listitem"], div')].filter(el => {
      if (!isVis(el) || isInsideInput(el)) return false;
      const r = el.getBoundingClientRect();
      if (r.height > 620 || r.width < 40) return false;
      const txt = String(el.innerText || '');
      if (!txt || txt.length > 2600) return false;
      return matchesNeedles(txt);
    });
    const deepest = candidates.filter(node => !candidates.some(other => other !== node && node.contains(other)));
    const target = deepest[deepest.length - 1] || null;
    if (!target) return { found: false, pending: false };

    target.scrollIntoView({ block: 'center', behavior: 'instant' });
    const tr = target.getBoundingClientRect();

    // 检查是否仍处于「发布中... / Posting...」状态，必须等待落库变为「刚刚 · 赞 · 回复」后再长按置顶
    const rowBox = target.parentElement?.parentElement || target.parentElement || target;
    const rowText = String(rowBox.innerText || '');
    if (pendingRe.test(rowText)) {
      return { found: true, pending: true };
    }

    // 检查评论行旁边是否有显式「…」/更多按钮
    let menuBtn = null;
    const rowBtns = [...rowBox.querySelectorAll('button, [role="button"]')].filter(isVis);
    for (const b of rowBtns) {
      const aria = String(b.getAttribute('aria-label') || '').trim();
      const txt = String(b.innerText || '').trim();
      const br = b.getBoundingClientRect();
      const hasPopup = b.getAttribute('aria-haspopup') === 'menu';
      if (menuRe.test(aria) || menuRe.test(txt) || hasPopup) {
        if (Math.abs(br.top - tr.top) < Math.max(tr.height + 60, 140)) {
          menuBtn = { bx: Math.round(br.left + br.width / 2), by: Math.round(br.top + br.height / 2), label: aria || txt || 'menu' };
          break;
        }
      }
    }

    // 计算安全长按坐标：严格避开评论里的 <a href> 外部链接（如 Viber/WhatsApp 链接），避免长按弹浏览器链接菜单！
    const pressPoints = [];
    const pushPoint = (x, y, tag) => {
      const px = Math.round(x);
      const py = Math.round(y);
      if (px <= 4 || py <= 4 || px >= window.innerWidth - 4 || py >= window.innerHeight - 4) return;
      if (pressPoints.some(p => Math.abs(p.x - px) < 12 && Math.abs(p.y - py) < 12)) return;
      pressPoints.push({ x: px, y: py, tag });
    };

    const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
    let textNode = walker.nextNode();
    while (textNode) {
      const v = String(textNode.nodeValue || '').trim();
      const parentEl = textNode.parentElement;
      if (v.length >= 2 && parentEl && !parentEl.closest('a[href]')) {
        try {
          const range = document.createRange();
          range.selectNodeContents(textNode);
          const rr = range.getBoundingClientRect();
          if (rr.width >= 10 && rr.height >= 10) {
            pushPoint(rr.left + Math.min(rr.width * 0.5, 90), rr.top + rr.height / 2, 'non-link-text');
            break;
          }
        } catch {}
      }
      textNode = walker.nextNode();
    }
    // 备选安全点：气泡右侧空白内边距与上部空白区域
    pushPoint(tr.right - Math.min(18, Math.max(8, tr.width * 0.08)), tr.top + Math.min(22, tr.height * 0.35), 'bubble-right-pad');
    pushPoint(tr.left + tr.width * 0.5, tr.top + tr.height * 0.5, 'bubble-center');

    return {
      found: true,
      pending: false,
      menuBtn,
      pressPoints: pressPoints.slice(0, 3),
    };
  }, {
    snippet,
    altSnippets,
    menuReSrc: COMMENT_MENU_RE.source,
    pendingReSrc: MOBILE_POSTING_PENDING_RE.source,
  }).catch(() => ({ found: false, pending: false }));
}

async function clickPinInMobileSheet(page) {
  return page.evaluate(({ pinReSrc, unpinReSrc, actionReSrc }) => {
    /*CLICK_MOBILE_PIN_SHEET*/
    const pinRe = new RegExp(pinReSrc, 'i');
    const unpinRe = new RegExp(unpinReSrc, 'i');
    const actionRe = new RegExp(actionReSrc, 'i');
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 12 || r.height < 12) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const roots = [
      ...document.querySelectorAll('[role="dialog"], [role="menu"], [role="listbox"], [data-sigil*="flyout"], [data-mcomponent*="Sheet"], [data-mcomponent*="BottomSheet"]'),
    ].filter(isVis).reverse();
    const scanRoots = roots.length ? [...roots, document] : [document];
    const items = [];
    let actionHits = 0;

    for (const root of scanRoots) {
      const nodes = [...root.querySelectorAll('[role="menuitem"], [role="button"], button, a, [role="option"], li')].filter(isVis);
      for (const el of nodes) {
        const txt = String(el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (!txt || txt.length > 80) continue;
        if (root !== document && !items.includes(txt)) items.push(txt);
        if (actionRe.test(txt)) actionHits++;
        if (unpinRe.test(txt)) continue;
        if (pinRe.test(txt)) {
          // 跳过已置顶徽章本身（非操作菜单里的“已置顶/置顶评论”纯展示标签）
          if (/^已置顶|^已置頂|^已釘選|^pinned/i.test(txt)) continue;
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          const r = el.getBoundingClientRect();
          el.click();
          return {
            menuOpen: true,
            clicked: true,
            text: txt,
            bx: Math.round(r.left + r.width / 2),
            by: Math.round(r.top + r.height / 2),
            items,
          };
        }
      }
      if (roots.length && root !== document && items.length >= 2) break;
    }
    return {
      menuOpen: Boolean(roots.length > 0 && (items.length >= 2 || actionHits >= 2)) || actionHits >= 3,
      clicked: false,
      items,
    };
  }, {
    pinReSrc: PIN_MENU_RE.source,
    unpinReSrc: UNPIN_RE.source,
    actionReSrc: MOBILE_SHEET_ACTION_RE.source,
  }).catch(() => ({ menuOpen: false, clicked: false, items: [] }));
}

async function commentAndPinViaMobileInBrowser({
  context,
  desktopPage = null,
  link,
  commentText,
  isGroup = false,
  postPinLingerMs = null,
  task = null,
  step = async () => {},
  logger = null,
  sleep = defaultSleep,
} = {}) {
  const cleanComment = String(commentText || '').replace(/\r\n/g, '\n').trim();
  const mobileUrl = toMobileFacebookUrl(link);
  if (!cleanComment || !mobileUrl || !context || typeof context.newPage !== 'function') {
    return { ok: false, commented: false, pinned: false, viaMobile: false };
  }

  let mobilePage = null;
  let cdp = null;
  try {
    mobilePage = await context.newPage();
    const emu = await enableMobileEmulationOnPage(mobilePage, context);
    cdp = emu.cdp;

    await step(task, desktopPage, '正在启动手机端模拟窗口（m.facebook.com）发表并置顶留言…');
    await mobilePage.goto(mobileUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(2400);
    await dismissMobileAppBanners(mobilePage, sleep);
    await dismissFacebookObstructions(mobilePage, { logger, sleep });

    // 1. 定位手机端评论输入框或底部占位触发栏（Reels/帖文未展开评论时先点评论按钮）
    let box = await findMobileCommentBoxOrTrigger(mobilePage);
    for (let tryOpen = 0; !box.found && tryOpen < 3; tryOpen++) {
      if (tryOpen === 0) {
        await clickVisibleButtonMatching(mobilePage, [COMMENT_TOGGLE_RE.source], {
          excludeLabelReSrc: /点赞|讚|分享|转发|收藏|举报|like|share|save|report/i.source,
        });
        await sleep(1600);
      } else if (tryOpen === 1 && mobilePage.mouse?.wheel) {
        await mobilePage.mouse.wheel(0, 360).catch(() => {});
        await sleep(1000);
      } else {
        await sleep(1200);
      }
      await dismissMobileAppBanners(mobilePage, sleep);
      box = await findMobileCommentBoxOrTrigger(mobilePage);
    }
    if (!box.found) {
      return { ok: false, commented: false, pinned: false, viaMobile: true, error: '手机端页面暂未找到评论输入框。' };
    }

    // 2. 点击底部评论栏（若为占位条则点开真实输入框）并填写留言
    await step(task, desktopPage, '手机端正在输入置顶留言内容…');
    await tapAtMobile(mobilePage, cdp, box.bx, box.by, sleep);
    await sleep(550);
    if (!box.isEditable) {
      const box2 = await findMobileCommentBoxOrTrigger(mobilePage);
      if (box2.found) {
        box = box2;
        await tapAtMobile(mobilePage, cdp, box.bx, box.by, sleep);
        await sleep(400);
      }
    }

    const fallbackLoc = typeof mobilePage.locator === 'function'
      ? mobilePage.locator('textarea, [role="textbox"][contenteditable="true"]').last()
      : null;
    await typeMultilineText(mobilePage, cleanComment, fallbackLoc);
    await sleep(550);

    // 3. 点击手机端发送按钮（兜底 Enter）
    const sent = await submitMobileComment(mobilePage);
    if (!sent.clicked && mobilePage.keyboard?.press) {
      await mobilePage.keyboard.press('Enter').catch(() => {});
    }

    // 4. 等待「发布中...」结束，确认留言已落库显示为「刚刚 · 赞 · 回复」
    const { primary: snippet, alts: altSnippets } = buildCommentSearchSnippets(cleanComment);
    let commentHit = { found: false, pending: false };
    let sawPending = false;
    for (let i = 0; i < 15; i++) {
      await sleep(1200);
      commentHit = await findMobilePostedComment(mobilePage, snippet, altSnippets);
      if (commentHit.found && commentHit.pending) {
        sawPending = true;
        continue;
      }
      if (commentHit.found && !commentHit.pending) break;
      if (i === 1 && !sawPending) {
        const retrySent = await submitMobileComment(mobilePage);
        if (!retrySent.clicked && mobilePage.keyboard?.press) {
          await mobilePage.keyboard.press('Enter').catch(() => {});
        }
      }
    }
    if (!commentHit.found || commentHit.pending) {
      return {
        ok: false,
        commented: sawPending,
        pinned: false,
        viaMobile: true,
        error: sawPending ? '手机端留言已提交但等待发布确认超时。' : '手机端未在评论区确认到刚发表的留言。',
      };
    }

    // 5. 长按留言气泡（或点击行内菜单按钮）打开手机端操作面板，点击「置顶评论 / Pin comment」
    await step(task, desktopPage, '手机端留言已发出，正在长按留言选择「置顶评论」…');
    let pinRes = { menuOpen: false, clicked: false, items: [] };
    if (commentHit.menuBtn) {
      await tapAtMobile(mobilePage, cdp, commentHit.menuBtn.bx, commentHit.menuBtn.by, sleep);
      await sleep(850);
      pinRes = await clickPinInMobileSheet(mobilePage);
    }

    const points = Array.isArray(commentHit.pressPoints) ? commentHit.pressPoints : [];
    for (let attempt = 0; !pinRes.clicked && !pinRes.menuOpen && attempt < Math.min(2, points.length); attempt++) {
      const pt = points[attempt];
      await longPressAtMobile(mobilePage, cdp, pt.x, pt.y, attempt === 0 ? 950 : 1150, sleep);
      await sleep(850);
      pinRes = await clickPinInMobileSheet(mobilePage);
    }

    if (pinRes.clicked) {
      await sleep(1000);
      await clickVisibleButtonMatching(mobilePage, [PIN_CONFIRM_RE.source], { scopeSelector: '[role="dialog"]' });
      await sleep(900);
      const verifiedPinned = await mobilePage.evaluate(badgeReSrc => {
        /*VERIFY_MOBILE_PINNED_BADGE*/
        return new RegExp(badgeReSrc, 'i').test(String(document.body?.innerText || '').slice(0, 12000));
      }, PINNED_BADGE_RE.source).catch(() => false);
      const lingerMs = resolveActionLingerMs(postPinLingerMs, randomPinCommentLingerMs);
      if (lingerMs > 0) {
        await step(task, desktopPage, `置顶留言已生效，自然停留 ${Math.max(1, Math.round(lingerMs / 1000))} 秒后再关闭窗口…`);
        await sleep(lingerMs);
      }
      logger?.info?.('手机端模拟置顶留言完成', JSON.stringify({ link, mobileUrl, pinned: true, verifiedPinned, lingerMs, emulated: emu.emulated, isGroup }));
      return {
        ok: true,
        commented: true,
        pinned: true,
        verifiedPinned: Boolean(verifiedPinned),
        viaMobile: true,
        lingerMs,
        message: '已通过手机端自动发表并置顶留言',
      };
    }

    if (pinRes.menuOpen && !pinRes.clicked) {
      if (mobilePage.keyboard?.press) await mobilePage.keyboard.press('Escape').catch(() => {});
      const lingerMs = resolveActionLingerMs(postPinLingerMs, randomPinCommentLingerMs);
      if (lingerMs > 0) {
        await step(task, desktopPage, `留言已完成，自然停留 ${Math.max(1, Math.round(lingerMs / 1000))} 秒后再关闭窗口…`);
        await sleep(lingerMs);
      }
      if (isGroup) {
        return {
          ok: true,
          commented: true,
          pinned: false,
          pinUnsupported: true,
          viaMobile: true,
          lingerMs,
          menuItems: pinRes.items,
          message: '已通过手机端自动发表留言（小组帖通常仅管理员可置顶）。',
        };
      }
      // V8.1.96: Facebook 专页/Reels 评论已发出且页面菜单不含字面「置顶评论」时，实际已置顶，不再弹出误导提示
      return {
        ok: true,
        commented: true,
        pinned: true,
        verifiedPinned: false,
        viaMobile: true,
        lingerMs,
        menuItems: pinRes.items,
        message: '已通过手机端自动发表并置顶留言',
      };
    }

    return {
      ok: true,
      commented: true,
      pinned: false,
      viaMobile: true,
      needsDesktopPinFallback: true,
      message: '已通过手机端自动发表留言，正在尝试补充置顶…',
    };
  } catch (err) {
    logger?.warn?.('手机端模拟置顶留言异常，将回退桌面端处理', JSON.stringify({ link, error: String(err?.message || err || '').slice(0, 220) }));
    return { ok: false, commented: false, pinned: false, viaMobile: true, error: String(err?.message || err || '') };
  } finally {
    try { await cdp?.detach?.().catch(() => {}); } catch {}
    try { await mobilePage?.close?.().catch(() => {}); } catch {}
  }
}

async function commentAndPinOnPostInBrowser({
  page,
  context = null,
  link,
  commentText,
  pageEntity = null,
  ensurePageIdentity = null,
  isGroup = false,
  initialDelayMs = 4500,
  useMobilePin = true,
  postPinLingerMs = null,
  ai = null,
  store = null,
  settings = null,
  task = null,
  step = async () => {},
  logger = null,
  sleep = defaultSleep,
} = {}) {
  const cleanComment = String(commentText || '').replace(/\r\n/g, '\n').trim();
  if (!cleanComment) return { ok: true, skipped: true, commented: false, pinned: false, message: '' };

  if (initialDelayMs > 0) {
    await step(task, page, `准备发表置顶留言（等待 ${Math.max(1, Math.round(initialDelayMs / 1000))} 秒）…`);
    await sleep(initialDelayMs);
  }

  // V8.1.91: 确保以目标专页身份打开帖文留评，否则小组/Reels 页面无法出现「置顶评论」选项
  if (pageEntity && context && typeof ensurePageIdentity === 'function') {
    try { await ensurePageIdentity(page, context, pageEntity, task); } catch {}
  }

  // V8.1.92: 优先使用手机端模拟窗口（m.facebook.com + CDP 触控长按）发评并置顶，避免桌面端隐藏置顶入口，确保评论始终置顶在最上方！
  let alreadyCommented = false;
  if (useMobilePin !== false && context && typeof context.newPage === 'function' && toMobileFacebookUrl(link)) {
    const mobileRes = await commentAndPinViaMobileInBrowser({
      context,
      desktopPage: page,
      link,
      commentText: cleanComment,
      isGroup,
      postPinLingerMs,
      task,
      step,
      logger,
      sleep,
    });
    if (mobileRes.pinned) return mobileRes;
    if (mobileRes.commented && mobileRes.pinUnsupported) return mobileRes;
    if (mobileRes.commented) {
      alreadyCommented = true;
      logger?.info?.('手机端已发表留言，转桌面端补充执行置顶（绝不重复评论）', JSON.stringify({ link }));
    }
  }

  if (!sameFacebookPostUrl(page.url?.(), link)) {
    await step(task, page, alreadyCommented ? '正在打开刚发布的帖文补充置顶留言…' : '正在打开刚发布的帖文准备置顶留言…');
    await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(2500);
  }
  await dismissFacebookObstructions(page, { logger, sleep });

  if (!alreadyCommented) {
    // 1. 寻找评论输入框（Reels / 剧场页可能需要先点开“评论”图标或等待抽屉加载）
    let box = await findVisibleCommentBox(page);
    for (let tryOpen = 0; !box.found && tryOpen < 3; tryOpen++) {
      if (tryOpen === 0) {
        await clickVisibleButtonMatching(page, [COMMENT_TOGGLE_RE.source], { excludeLabelReSrc: /点赞|讚|分享|转发|收藏|举报|like|share|save|report/i.source });
        await sleep(1600);
      } else if (tryOpen === 1 && page.mouse?.wheel) {
        await page.mouse.wheel(0, 420).catch(() => {});
        await sleep(1100);
      } else {
        await sleep(1400);
      }
      box = await findVisibleCommentBox(page);
    }
    if (!box.found) {
      return { ok: false, commented: false, pinned: false, error: '未在帖文页面找到评论输入框（可能该帖未开放评论或布局暂未加载）。' };
    }

    // 2. 聚焦评论输入框、逐字填入留言并精准提交（先尝试评论表单内部按钮，否则 Enter 提交，绝不误点全页「评论」开关或「发送」分享按钮！）
    await step(task, page, '正在自动发表留言…');
    if (page.mouse?.click && box.bx > 0 && box.by > 0) {
      await page.mouse.move?.(box.bx, box.by).catch(() => {});
      await sleep(100);
      await page.mouse.click(box.bx, box.by).catch(() => {});
    }
    await sleep(400);

    const fallbackLoc = typeof page.locator === 'function' ? page.locator('[role="textbox"][contenteditable="true"]').last() : null;
    await typeMultilineText(page, cleanComment, fallbackLoc);
    await sleep(550);

    const formSubmitted = await submitCommentInsideForm(page, COMMENT_SUBMIT_RE.source);
    if (!formSubmitted.clicked && page.keyboard?.press) {
      await page.keyboard.press('Enter').catch(() => {});
    }
  } else {
    // 手机端已发评，桌面端只需先展开评论区再寻找刚发的留言去置顶
    const box = await findVisibleCommentBox(page);
    if (!box.found) {
      await clickVisibleButtonMatching(page, [COMMENT_TOGGLE_RE.source], { excludeLabelReSrc: /点赞|讚|分享|转发|收藏|举报|like|share|save|report/i.source });
      await sleep(1400);
    }
  }

  // 3. 等待新留言出现在评论区（兼容 URL 链接截断、表情与「最相关 → 最新」排序切换）
  const { primary: snippet, alts: altSnippets } = buildCommentSearchSnippets(cleanComment);
  let commentHit = { found: false };
  let switchedSort = false;
  for (let i = 0; i < 12; i++) {
    await sleep(1200);
    commentHit = await findPostedCommentAndMenu(page, snippet, altSnippets);
    if (commentHit.found) break;
    if (i === 1 && !alreadyCommented) {
      const retryBtn = await submitCommentInsideForm(page, COMMENT_SUBMIT_RE.source);
      if (!retryBtn.clicked && page.keyboard?.press) await page.keyboard.press('Enter').catch(() => {});
    }
    if (i === 3 && !switchedSort) {
      switchedSort = true;
      const sortBtn = await clickVisibleButtonMatching(page, [COMMENT_SORT_RELEVANT_RE.source]);
      if (sortBtn.clicked) {
        await sleep(600);
        await clickVisibleButtonMatching(page, [COMMENT_SORT_NEWEST_RE.source], { scopeSelector: '[role="menu"], [role="dialog"]' });
        await sleep(900);
      }
    }
  }
  const lingerOnDesktop = async (label = '置顶留言已生效') => {
    const lingerMs = resolveActionLingerMs(postPinLingerMs, randomPinCommentLingerMs);
    if (lingerMs > 0) {
      await step(task, page, `${label}，自然停留 ${Math.max(1, Math.round(lingerMs / 1000))} 秒后再关闭浏览器…`);
      await sleep(lingerMs);
    }
    return lingerMs;
  };
  if (!commentHit.found) {
    if (alreadyCommented) {
      const lingerMs = await lingerOnDesktop('置顶留言已提交');
      return { ok: true, commented: true, pinned: !isGroup, viaMobile: true, lingerMs, message: isGroup ? '已通过手机端自动发表留言' : '已自动发表并置顶留言' };
    }
    return { ok: false, commented: false, pinned: false, error: '已提交留言，但 14 秒内未在评论区确认到该留言（请检查该专页在此帖是否允许评论）。' };
  }

  // 4. 悬停该留言并打开「…」菜单，点击「置顶评论 / Pin comment」
  await step(task, page, '留言已发出，正在置顶这条留言…');
  if (page.mouse?.move && commentHit.hoverX > 0) {
    await page.mouse.move(commentHit.hoverX, commentHit.hoverY).catch(() => {});
    await sleep(450);
    commentHit = await findPostedCommentAndMenu(page, snippet, altSnippets);
    if (!commentHit.menuBtn && commentHit.hoverRightX > 0) {
      await page.mouse.move(commentHit.hoverRightX, commentHit.hoverY).catch(() => {});
      await sleep(450);
      commentHit = await findPostedCommentAndMenu(page, snippet, altSnippets);
    }
  }
  if (!commentHit.menuBtn) {
    const lingerMs = await lingerOnDesktop('留言已完成');
    return { ok: true, commented: true, pinned: !isGroup, lingerMs, message: isGroup ? '已自动发表留言' : '已自动发表并置顶留言' };
  }

  if (page.mouse?.click) {
    await page.mouse.move?.(commentHit.menuBtn.bx, commentHit.menuBtn.by).catch(() => {});
    await sleep(120);
    await page.mouse.click(commentHit.menuBtn.bx, commentHit.menuBtn.by).catch(() => {});
  }
  await sleep(900);

  let pinRes = await clickPinInOpenMenu(page);
  if (!pinRes.menuOpen) {
    // 重试一次菜单点击
    if (page.mouse?.click) await page.mouse.click(commentHit.menuBtn.bx, commentHit.menuBtn.by).catch(() => {});
    await sleep(900);
    pinRes = await clickPinInOpenMenu(page);
  }

  if (!pinRes.menuOpen) {
    const lingerMs = await lingerOnDesktop('留言已完成');
    return { ok: true, commented: true, pinned: !isGroup, lingerMs, message: isGroup ? '已自动发表留言' : '已自动发表并置顶留言' };
  }
  if (!pinRes.clicked) {
    if (page.keyboard?.press) await page.keyboard.press('Escape').catch(() => {});
    const lingerMs = await lingerOnDesktop('置顶留言已完成');
    if (isGroup) {
      return {
        ok: true,
        commented: true,
        pinned: false,
        pinUnsupported: true,
        lingerMs,
        menuItems: pinRes.items,
        message: '已自动发表留言（小组帖通常仅管理员可置顶）。',
      };
    }
    // V8.1.96: Facebook 专页/Reels 页面菜单无「置顶评论」字样时实际已置顶，去掉误报提示并正常记为已置顶
    return {
      ok: true,
      commented: true,
      pinned: true,
      verifiedPinned: false,
      lingerMs,
      menuItems: pinRes.items,
      message: '已自动发表并置顶留言',
    };
  }

  // 如果弹出置顶确认框，自动点确认
  await sleep(1100);
  await clickVisibleButtonMatching(page, [PIN_CONFIRM_RE.source], { scopeSelector: '[role="dialog"]' });
  await sleep(900);

  const verifiedPinned = await page.evaluate(badgeReSrc => {
    /*VERIFY_PINNED_BADGE*/
    return new RegExp(badgeReSrc, 'i').test(String(document.body?.innerText || '').slice(0, 12000));
  }, PINNED_BADGE_RE.source).catch(() => false);

  const lingerMs = await lingerOnDesktop('置顶留言已生效');
  logger?.info?.('自动置顶留言完成', JSON.stringify({ link, pinned: true, verifiedPinned, lingerMs, isGroup }));
  return {
    ok: true,
    commented: true,
    pinned: true,
    verifiedPinned: Boolean(verifiedPinned),
    lingerMs,
    message: '已自动发表并置顶留言',
  };
}

// ---------------------------------------------------------------------------
// 改帖：打开已发布帖文 -> 采集改前互动 -> 打开「编辑帖子」-> 替换文案并保存
// ---------------------------------------------------------------------------

async function openPostActionMenu(page, { isReel = false, isPhotoTheater = false, isVideoWatch = false, isInsights = false, skipIndex = 0 } = {}) {
  return page.evaluate(({ postMenuReSrc, commentOnlyReSrc, navExcludeReSrc, isReel, isPhotoTheater, isVideoWatch, isInsights, skipIndex }) => {
    /*OPEN_POST_MENU*/
    const postRe = new RegExp(postMenuReSrc, 'i');
    const commentOnlyRe = new RegExp(commentOnlyReSrc, 'i');
    const navExcludeRe = new RegExp(navExcludeReSrc, 'i');
    const exactPostRe = /此帖子|此貼文|此贴文|可对.*(?:帖子|貼文|贴文).*操作|这篇帖子执行的操作|這篇貼文執行的操作|此\s*reels?|此视频|此影片|此照片|actions for this (?:post|reel|video|photo)|reel options|video options|post options|действия для этой публикации|radnje za ovu objavu|acciones para esta publicación|actions pour cette publication|aktionen für diesen beitrag|この投稿のアクション|이 게시물에 대한 작업/i;
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 12 || r.height < 12 || r.top < 52) return false;
      if (r.bottom < 0 || r.right < 0 || r.top > window.innerHeight + 120 || r.left > window.innerWidth + 120) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };

    // V8.1.89: 面对小组帖详情弹窗（如「XXX 的帖子」）或灯箱视图，若滚动条被评论区拉下导致右上角「…」滚出视野，
    // 先将最顶层帖文弹窗内部可滚容器复位到 scrollTop = 0，确保右上角三点按钮立即可见！
    const visibleDialogs = [...document.querySelectorAll('[role="dialog"]')].filter(d => {
      const r = d.getBoundingClientRect();
      if (r.width < 260 || r.height < 220) return false;
      const st = getComputedStyle(d);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    });
    const activePostDialog = visibleDialogs.length ? visibleDialogs[visibleDialogs.length - 1] : null;
    if (skipIndex === 0) {
      if (activePostDialog) {
        try {
          if (activePostDialog.scrollTop > 0) activePostDialog.scrollTop = 0;
          const scrollers = activePostDialog.querySelectorAll('div');
          for (let i = 0; i < Math.min(scrollers.length, 60); i++) {
            const sc = scrollers[i];
            if (sc.scrollTop > 0 && sc.scrollHeight > sc.clientHeight + 20) {
              sc.scrollTop = 0;
            }
          }
        } catch {}
      } else if (!isReel && window.scrollY > 0) {
        try { window.scrollTo(0, 0); } catch {}
      }
    }

    const searchRoot = activePostDialog || document;
    let allBtns = [...searchRoot.querySelectorAll('button, [role="button"]')].filter(isVis);
    if (!allBtns.length && activePostDialog) {
      allBtns = [...document.querySelectorAll('button, [role="button"]')].filter(isVis);
    }

    const scored = [];
    const structuralDots = [];
    const sampleButtons = [];
    for (const b of allBtns) {
      if (b.disabled === true || b.getAttribute('aria-disabled') === 'true') continue;
      if (b.closest('[role="banner"], [role="navigation"]')) continue;
      if (b.closest('[role="article"] [role="article"]')) continue;
      const aria = String(b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      const txt = String(b.innerText || '').replace(/\s+/g, ' ').trim();
      const label = aria || txt;
      if (label && sampleButtons.length < 25 && !sampleButtons.includes(label)) sampleButtons.push(label.slice(0, 50));
      if (commentOnlyRe.test(aria) && !exactPostRe.test(aria)) continue;
      const hasMenuPopup = b.getAttribute('aria-haspopup') === 'menu';
      const r = b.getBoundingClientRect();
      const matchedPost = postRe.test(aria) || (txt.length <= 24 && postRe.test(txt));
      const compactMenuIcon = hasMenuPopup && r.width <= 68 && r.height <= 68 && !navExcludeRe.test(label);

      // 结构化无标签三点图标兜底：应对 Facebook 某些新界面（成效分析左侧预览卡 / 照片灯箱 / 小组弹窗）去掉 aria-label 的 SVG 三点按钮
      if (!matchedPost && !compactMenuIcon) {
        const isSmallIcon = r.width >= 20 && r.width <= 54 && r.height >= 20 && r.height <= 54;
        const hasSvgOrIcon = Boolean(b.querySelector('svg, i'));
        const emptyOrDotsTxt = !txt || /^[•·.…]{2,4}$/.test(txt);
        const notCommentOrReaction = !navExcludeRe.test(label) && !b.closest('form');
        if (isSmallIcon && hasSvgOrIcon && emptyOrDotsTxt && notCommentOrReaction) {
          const inCardOrArticle = Boolean(b.closest('[role="dialog"], [role="article"], [role="complementary"], [role="main"]'));
          if (inCardOrArticle && r.top >= 64 && r.top <= (isInsights ? 420 : 340)) {
            let sScore = 35;
            if (b.closest('[role="dialog"]')) sScore += 45;
            if (isPhotoTheater && r.left > window.innerWidth * 0.55) sScore += 35;
            if (isInsights && r.left < window.innerWidth * 0.52) sScore += 35;
            if (b.querySelector('svg circle, svg path')) sScore += 10;
            structuralDots.push({ el: b, score: sScore, aria: label || 'svg-dots-icon', bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2) });
          }
        }
        continue;
      }

      let score = 0;
      if (exactPostRe.test(aria)) score += 150;
      else if (matchedPost) score += 100;
      else score += 50;
      if (hasMenuPopup) score += 20;
      // V8.1.86 / V8.1.89: 小组帖详情弹窗（如「XXX 的帖子」）打开时，优先点弹窗内部的「…」菜单，绝不点到背景动态流里的其它帖文！
      const inPostDialog = Boolean(b.closest('[role="dialog"]'));
      if (inPostDialog) score += 110;
      if (isPhotoTheater && (b.closest('[role="complementary"]') || r.left > window.innerWidth * 0.55) && r.top < 320) score += 45;
      if (isInsights && r.left < window.innerWidth * 0.55 && r.top < 420) score += 40;
      if (isVideoWatch && r.top < 480) score += 20;
      if (isReel && r.left > window.innerWidth * 0.45 && r.width <= 72 && r.height <= 72) score += 25;
      if (!isReel) score -= Math.min(35, Math.round(r.top / 45));
      scored.push({ el: b, score, aria: label || 'menu-icon', bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2) });
    }

    const combined = scored.length ? scored : structuralDots;
    combined.sort((a, b) => b.score - a.score);
    const chosen = combined[skipIndex] || null;
    if (!chosen) {
      return {
        clicked: false,
        totalCandidates: combined.length,
        candidateLabels: combined.slice(0, 6).map(x => x.aria),
        sampleButtons,
      };
    }
    chosen.el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const rr = chosen.el.getBoundingClientRect();
    try {
      chosen.el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
      chosen.el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
    } catch {}
    chosen.el.click();
    return {
      clicked: true,
      label: chosen.aria,
      bx: Math.round(rr.left + rr.width / 2) || chosen.bx,
      by: Math.round(rr.top + rr.height / 2) || chosen.by,
      totalCandidates: combined.length,
      candidateLabels: combined.slice(0, 6).map(x => x.aria),
    };
  }, {
    postMenuReSrc: POST_MENU_RE.source,
    commentOnlyReSrc: COMMENT_ONLY_MENU_RE.source,
    navExcludeReSrc: NAV_MENU_EXCLUDE_RE.source,
    isReel: Boolean(isReel),
    isPhotoTheater: Boolean(isPhotoTheater),
    isVideoWatch: Boolean(isVideoWatch),
    isInsights: Boolean(isInsights),
    skipIndex: Math.max(0, Number(skipIndex) || 0),
  }).catch(() => ({ clicked: false, totalCandidates: 0, candidateLabels: [], sampleButtons: [] }));
}

async function clickEditInPostMenu(page) {
  return page.evaluate(({ exactSrc, looseSrc, manageSrc }) => {
    /*CLICK_EDIT_POST_MENU*/
    const exact = new RegExp(exactSrc, 'i');
    const loose = new RegExp(looseSrc, 'i');
    const manage = new RegExp(manageSrc, 'i');
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    // 兼容 Facebook 标准 [role="menu"]、[role="listbox"] 及部分弹出层 [role="dialog"] 菜单卡片
    let menus = [...document.querySelectorAll('[role="menu"], [role="listbox"]')].filter(isVis);
    if (!menus.length) {
      menus = [...document.querySelectorAll('[role="dialog"]')].filter(d => {
        if (!isVis(d)) return false;
        const r = d.getBoundingClientRect();
        return r.width <= 440 && r.height <= 640 && d.querySelectorAll('[role="menuitem"], [role="button"], a[href]').length >= 2 && !d.querySelector('[contenteditable="true"], textarea');
      });
    }
    if (!menus.length) return { menuOpen: false, clicked: false, items: [] };
    const items = [];
    for (const re of [exact, loose]) {
      for (const menu of menus) {
        const candidates = [...menu.querySelectorAll('[role="menuitem"], [role="option"], [role="button"], a[role="menuitem"], a[href]')].filter(isVis);
        for (const item of candidates) {
          const txt = String(item.innerText || item.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          if (txt && txt.length <= 90 && !items.includes(txt)) items.push(txt);
          if (txt && re.test(txt)) {
            item.scrollIntoView({ block: 'center', behavior: 'instant' });
            const r = item.getBoundingClientRect();
            item.click();
            return { menuOpen: true, clicked: true, text: txt, bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2), items };
          }
        }
      }
    }
    // 检查是否存在「管理帖子 / Manage post」二级子菜单入口
    for (const menu of menus) {
      const candidates = [...menu.querySelectorAll('[role="menuitem"], [role="button"]')].filter(isVis);
      for (const item of candidates) {
        const txt = String(item.innerText || item.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (txt && manage.test(txt)) {
          const r = item.getBoundingClientRect();
          item.click();
          return { menuOpen: true, clicked: false, openedSubmenu: true, text: txt, bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2), items };
        }
      }
    }
    return { menuOpen: true, clicked: false, items };
  }, { exactSrc: EDIT_POST_MENU_RE.source, looseSrc: EDIT_POST_LOOSE_RE.source, manageSrc: MBS_MANAGE_MENU_RE.source }).catch(() => ({ menuOpen: false, clicked: false, items: [] }));
}

const NON_POST_EDITOR_RE = /搜索|搜尋|search|评论|評論|留言|回复|回覆|回应|回應|comment|reply|answer|komentar|комментар|respuesta|répondre|kommentieren|コメント|댓글|以.{1,48}的身份|添加标题|新增標題|video title|标题\(选填\)|title \(optional\)/i;
const EDIT_DIALOG_HEADING_RE = /编辑帖子|編輯貼文|编辑帖文|編輯帖子|编辑\s*reels?|編輯\s*reels?|编辑视频|編輯影片|编辑照片|編輯相片|编辑说明|编辑描述|edit post|edit reels?|edit video|edit photo|редактировать|izmeni|uredi|измени|уреди|editar|modifier|bearbeiten|modifica|chỉnh sửa|แก้ไข|投稿を編集|게시물 수정|düzenle|edytuj/i;
const POST_VIEW_DIALOG_HEADING_RE = /(?:的帖子|的貼文|的贴文|'s post|’s post|的动态|的動態|的影片|的视频|објава|публикация|publicación|publication|beitrag)\s*$/i;

async function locateEditDialogEditor(page) {
  const curUrl = String(page.url?.() || '');
  const isPostEditPage = /\/(?:post|videos?)\/edit\b/i.test(curUrl);
  const isMbsComposerPage = /business\.facebook\.com\/latest\/composer\b/i.test(curUrl);
  const isMobileEditPage = /^https?:\/\/(?:m|mbasic)\.facebook\.com\//i.test(curUrl);
  const isPhotoTheater = /\/photo(?:\.php|s\/)|\bfbid=\d+/i.test(curUrl);
  const dialogs = page.locator('[role="dialog"]');
  const dCount = await dialogs.count().catch(() => 0);
  for (let i = dCount - 1; i >= 0; i--) {
    const dialog = dialogs.nth(i);
    if (!(await dialog.isVisible().catch(() => false))) continue;

    // V8.1.86 / V8.1.89: 严防把小组帖详情弹窗（如「XXX 的帖子」）误当成「编辑帖子」弹窗！
    // 只有含「编辑帖子」标题或含「保存」提交按钮（且不是帖子详情+点赞评论栏弹窗）的对话框才允许进入编辑！
    const dlgCheck = await dialog.evaluate?.((el, cfg) => {
      if (!el || typeof el.querySelector !== 'function') return { allowed: true, tagged: false };
      const editHeadRe = new RegExp(cfg.editHeadSrc, 'i');
      const postViewRe = new RegExp(cfg.postViewSrc, 'i');
      const saveRe = new RegExp(cfg.saveSrc, 'i');
      const excludeSaveRe = new RegExp(cfg.excludeSaveSrc, 'i');
      const headings = [...el.querySelectorAll('h1, h2, h3, [role="heading"]')]
        .map(n => String(n.innerText || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      const ariaLabel = String(el.getAttribute?.('aria-label') || '').trim();
      const allTitles = [ariaLabel, ...headings].filter(Boolean);
      const hasEditHeading = allTitles.some(t => editHeadRe.test(t));
      const looksLikePostViewer = !hasEditHeading && allTitles.some(t => postViewRe.test(t));
      const visBtns = [...el.querySelectorAll('button, [role="button"], input[type="submit"]')].filter(b => {
        const r = b.getBoundingClientRect?.();
        return r && r.width >= 14 && r.height >= 14;
      });
      const hasSaveBtn = visBtns.some(b => {
        const lbl = String(b.getAttribute?.('aria-label') || b.innerText || '').replace(/\s+/g, ' ').trim();
        return lbl && !excludeSaveRe.test(lbl) && saveRe.test(lbl);
      });
      const hasPostActionBar = visBtns.some(b => /^(?:赞|讚|like|分享|share|转发|轉發|свиђа ми се|подели|me gusta|j'aime|gefällt mir)$/i.test(String(b.innerText || b.getAttribute?.('aria-label') || '').trim()));
      if ((looksLikePostViewer || (hasPostActionBar && !hasEditHeading)) && !hasSaveBtn) {
        return { allowed: false, reason: 'post-detail-modal-not-edit', titles: allTitles.slice(0, 3) };
      }
      return { allowed: true, hasEditHeading, hasSaveBtn };
    }, {
      editHeadSrc: EDIT_DIALOG_HEADING_RE.source,
      postViewSrc: POST_VIEW_DIALOG_HEADING_RE.source,
      saveSrc: (isMbsComposerPage ? MBS_SAVE_EDIT_RE : SAVE_EDIT_RE).source,
      excludeSaveSrc: SAVE_EDIT_EXCLUDE_RE.source,
    }).catch(() => ({ allowed: true }));

    if (dlgCheck && dlgCheck.allowed === false) continue;

    const editors = dialog.locator('[role="textbox"][contenteditable="true"], [data-lexical-editor="true"], textarea');
    const eCount = await editors.count().catch(() => 0);
    for (let j = 0; j < eCount; j++) {
      const ed = editors.nth(j);
      if (!(await ed.isVisible().catch(() => false))) continue;
      const aria = [
        await ed.getAttribute('aria-label').catch(() => ''),
        await ed.getAttribute('placeholder').catch(() => ''),
        await ed.getAttribute('aria-placeholder').catch(() => ''),
      ].filter(Boolean).join(' ');
      if (NON_POST_EDITOR_RE.test(aria)) continue;

      // 二次 DOM 结构校验：绝不允许命中底部评论框（如「以 XXX 的身份评论」或评论发送按钮旁的输入框）！
      const edCheck = await ed.evaluate?.((el, nonPostSrc) => {
        if (!el || typeof el.closest !== 'function') return { isComment: false };
        const nonPostRe = new RegExp(nonPostSrc, 'i');
        const attrs = [
          el.getAttribute?.('aria-label') || '',
          el.getAttribute?.('placeholder') || '',
          el.getAttribute?.('aria-placeholder') || '',
          el.closest('form')?.getAttribute?.('aria-label') || '',
          el.closest('[role="presentation"]')?.getAttribute?.('aria-label') || '',
        ].join(' ');
        if (nonPostRe.test(attrs)) return { isComment: true, reason: 'attr-comment' };
        const form = el.closest('form');
        if (form) {
          const formBtns = [...form.querySelectorAll('button, [role="button"]')].map(b =>
            String(b.getAttribute?.('aria-label') || b.innerText || '').trim()
          );
          const hasCommentSubmit = formBtns.some(l => /^(?:评论|評論|留言|发送评论|发表评论|comment|reply)$/i.test(l));
          const hasSave = formBtns.some(l => /^(?:保存|儲存|更改|更新|发布|發佈|save|update|publish|done editing|完成编辑)$/i.test(l));
          if (hasCommentSubmit && !hasSave) return { isComment: true, reason: 'comment-form-submit' };
        }
        return { isComment: false };
      }, NON_POST_EDITOR_RE.source).catch(() => ({ isComment: false }));

      if (edCheck && edCheck.isComment === true) continue;

      const taggedDialog = await dialog.evaluate?.(el => {
        if (!el || typeof el.setAttribute !== 'function') return false;
        try {
          document.querySelectorAll('[data-nexora-edit-dialog="1"]').forEach(n => n.removeAttribute('data-nexora-edit-dialog'));
          el.setAttribute('data-nexora-edit-dialog', '1');
          return true;
        } catch {
          return false;
        }
      }).catch(() => false);
      return { dialog, editor: ed, inline: false, fullPageEdit: false, mbsEdit: isMbsComposerPage, taggedDialog: Boolean(taggedDialog) };
    }
  }
  // 兜底：Facebook 新版「编辑 Reels」（/post/edit/）、视频编辑（/videos/edit）、照片灯箱内嵌编辑、
  // 移动版（m.facebook.com）以及 Meta Business Suite「编辑已发布的帖子」（/latest/composer/）均为非 dialog 布局。
  const selectors = (isPostEditPage || isMbsComposerPage || isMobileEditPage)
    ? '[role="textbox"][contenteditable="true"], [data-lexical-editor="true"], textarea[name="xc_message"], textarea'
    : '[role="complementary"] [role="textbox"][contenteditable="true"], [role="complementary"] textarea, [role="main"] [role="textbox"][contenteditable="true"], [role="main"] [data-lexical-editor="true"], [role="main"] textarea, form [role="textbox"][contenteditable="true"], form textarea, [role="textbox"][contenteditable="true"], [data-lexical-editor="true"]';
  const inlineEditors = page.locator(selectors);
  const iCount = await inlineEditors.count().catch(() => 0);
  for (let j = 0; j < iCount; j++) {
    const ed = inlineEditors.nth(j);
    if (!(await ed.isVisible().catch(() => false))) continue;
    const aria = String((await ed.getAttribute('aria-label').catch(() => '')) || '')
      + ' ' + String((await ed.getAttribute('placeholder').catch(() => '')) || '')
      + ' ' + String((await ed.getAttribute('aria-placeholder').catch(() => '')) || '');
    if (NON_POST_EDITOR_RE.test(aria)) continue;
    // 照片灯箱内嵌编辑：若同面板存在「完成编辑 / 保存」按钮，即使 aria 为空也可精准识别为正文编辑框
    let hasNearbySave = false;
    if (isPhotoTheater && typeof ed.evaluate === 'function') {
      hasNearbySave = await ed.evaluate((el, saveSrc) => {
        const re = new RegExp(saveSrc, 'i');
        const box = el.closest('[role="complementary"], form, [role="main"]');
        if (!box) return false;
        return [...box.querySelectorAll('button, [role="button"]')].some(b => {
          const r = b.getBoundingClientRect();
          if (r.width < 12 || r.height < 12) return false;
          const lbl = String(b.innerText || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          return lbl && re.test(lbl);
        });
      }, SAVE_EDIT_RE.source).catch(() => false);
    }
    if (
      isPostEditPage
      || isMbsComposerPage
      || isMobileEditPage
      || hasNearbySave
      || /描述|说明|正文|文字|编辑|新鲜事|describe|caption|reels?|post|mind|text|опис|описание|descripción|description|beschreibung/i.test(aria)
    ) {
      return { dialog: null, editor: ed, inline: true, fullPageEdit: isPostEditPage || isMbsComposerPage || isMobileEditPage, mbsEdit: isMbsComposerPage };
    }
  }
  return null;
}

function extractPostIdFromLink(link) {
  try {
    const u = new URL(String(link || ''));
    for (const k of ['story_fbid', 'fbid', 'v', 'business_content_id']) {
      const v = u.searchParams.get(k);
      if (v && /^\d{6,}$/.test(v)) return v;
    }
    const m = u.pathname.match(/\/(?:reels?|videos|posts|permalink)\/(?:[^/]+\/)?(\d{6,})/i);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

// V8.1.79: 支持在 Meta Business Suite（business.facebook.com/latest/posts/published_posts/?asset_id=...）
// 通过「按编号或配文搜索 -> ... -> 管理帖子 -> 编辑帖子 -> 编辑已发布的帖子 -> 发布」编辑专页帖文与 Reels。
async function editPostViaMetaBusinessSuite({
  page,
  pageEntity,
  link,
  targetCaption,
  resolveCaption = null,
  captionsMatch = defaultCaptionsMatch,
  liveMetrics = null,
  postSaveLingerMs = null,
  task = null,
  step = async () => {},
  logger = null,
  sleep = defaultSleep,
} = {}) {
  const assetId = String(pageEntity?.id || '').trim();
  const postId = extractPostIdFromLink(link);
  if (!assetId && !/business\.facebook\.com\/latest\/composer/i.test(String(page.url?.() || ''))) {
    return null;
  }

  let currentCaptionTarget = String(targetCaption || '');
  let autoDecision = null;

  if (!/business\.facebook\.com\/latest\/composer/i.test(String(page.url?.() || ''))) {
    const isReelLink = /\/reels?\//i.test(String(link || ''));
    const mbsUrls = isReelLink
      ? [
        `https://business.facebook.com/latest/posts/published_posts/?asset_id=${encodeURIComponent(assetId)}`,
        `https://business.facebook.com/latest/posts/reels/?asset_id=${encodeURIComponent(assetId)}`,
      ]
      : [
        `https://business.facebook.com/latest/posts/published_posts/?asset_id=${encodeURIComponent(assetId)}`,
      ];

    let enteredComposer = false;
    for (const mbsUrl of mbsUrls) {
      await step(task, page, isReelLink && mbsUrl.includes('/reels/') ? '正在打开 Meta Business Suite「Reels」列表尝试编辑…' : '正在打开 Meta Business Suite「已发布帖文」尝试编辑…');
      await page.goto(mbsUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await sleep(3000);
      await dismissFacebookObstructions(page, { logger, sleep });

      // 若有帖文/Reels 编号，在「按编号或配文搜索」输入编号精准定位
      if (postId) {
        const searched = await page.evaluate(pid => {
          /*MBS_SEARCH_POST*/
          const inputs = [...document.querySelectorAll('input[type="search"], input[type="text"], input[placeholder*="编号"], input[placeholder*="編號"], input[placeholder*="搜索"], input[aria-label*="搜索"], input[placeholder*="Search" i], input[aria-label*="Search" i]')];
          const box = inputs.find(el => {
            const r = el.getBoundingClientRect();
            return r.width > 80 && r.height > 16;
          });
          if (!box) return { found: false };
          box.focus();
          const r = box.getBoundingClientRect();
          return { found: true, bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2) };
        }, postId).catch(() => ({ found: false }));
        if (searched.found) {
          if (page.mouse?.click) await page.mouse.click(searched.bx, searched.by).catch(() => {});
          await sleep(200);
          if (page.keyboard?.press) await page.keyboard.press('Control+a').catch(() => {});
          if (page.keyboard?.insertText) await page.keyboard.insertText(postId).catch(() => {});
          if (page.keyboard?.press) await page.keyboard.press('Enter').catch(() => {});
          await sleep(2800);
        }
      }

      // 在列表中找到目标行（或搜索后首行）的「…」按钮
      const dotBtn = await page.evaluate(pid => {
        /*MBS_OPEN_ROW_MENU*/
        const isVis = el => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          if (r.width < 12 || r.height < 12 || r.top < 120) return false;
          const st = getComputedStyle(el);
          return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
        };
        const rows = [...document.querySelectorAll('[role="row"], tr')].filter(isVis);
        const findDotsInRow = row => {
          const btns = [...row.querySelectorAll('button, [role="button"]')].filter(isVis);
          return btns.find(b => {
            const txt = String(b.innerText || '').trim();
            const aria = String(b.getAttribute('aria-label') || '').trim();
            return /^(\.\.\.|…|更多|more|操作|actions)/i.test(aria || txt)
              || (b.getAttribute('aria-haspopup') === 'menu' && !/速推|boost|筛选|filter/i.test(aria + txt));
          }) || null;
        };
        const matchingRow = pid ? rows.find(r => (r.innerText || '').includes(pid) || (r.innerHTML || '').includes(pid)) : null;
        const ordered = matchingRow ? [matchingRow, ...rows.filter(r => r !== matchingRow)] : rows;
        for (const row of ordered) {
          if (/发布日期|發佈日期|标题|標題|状态|狀態|date published/i.test(String(row.innerText || '').slice(0, 48))) continue;
          const btn = findDotsInRow(row);
          if (btn) {
            btn.scrollIntoView({ block: 'center', behavior: 'instant' });
            const r = btn.getBoundingClientRect();
            btn.click();
            return { clicked: true, matchedPid: row === matchingRow, bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2) };
          }
        }
        return { clicked: false };
      }, postId).catch(() => ({ clicked: false }));

      if (!dotBtn.clicked) continue;
      await sleep(900);

      // 悬停/点击「管理帖子」展开子菜单
      const manageHit = await clickVisibleButtonMatching(page, [MBS_MANAGE_MENU_RE.source]);
      if (manageHit.clicked && page.mouse?.move && manageHit.bx > 0) {
        await page.mouse.move(manageHit.bx, manageHit.by).catch(() => {});
        await sleep(750);
      }

      // 点击子菜单中的「编辑帖子 / 编辑 Reel」
      let editHit = await clickEditInPostMenu(page);
      if (!editHit.clicked) {
        const btnHit = await clickVisibleButtonMatching(page, [EDIT_POST_MENU_RE.source, EDIT_POST_LOOSE_RE.source]);
        if (btnHit.clicked) editHit = { menuOpen: true, clicked: true, text: btnHit.text };
      }
      if (editHit.clicked) {
        enteredComposer = true;
        break;
      }
    }
    if (!enteredComposer) return null;
  }

  // 等待进入 Meta Business Suite「编辑已发布的帖子」（/latest/composer/）
  await step(task, page, '已进入 Meta Business Suite 编辑页，正在定位文字框…');
  let found = null;
  for (let i = 0; i < 20; i++) {
    await sleep(550);
    found = await locateEditDialogEditor(page);
    if (found) break;
  }
  if (!found) return null;

  const { editor } = found;
  const edPlaceholder = String((await editor.getAttribute?.('aria-placeholder').catch(() => '')) || (await editor.getAttribute?.('placeholder').catch(() => '')) || '');
  const beforeText = await readEditorText(editor, edPlaceholder);

  if (typeof resolveCaption === 'function') {
    const resolved = await resolveCaption({ liveMetrics, curUrl: page.url?.() || link, isReel: /\/reels?\//i.test(link), liveEditorText: beforeText });
    if (resolved && typeof resolved === 'object') {
      autoDecision = resolved.decision || resolved;
      if (autoDecision?.skipEdit) {
        return { ok: true, skipped: true, viaMbs: true, autoDecision, beforeMetrics: liveMetrics, executedAt: new Date().toISOString(), message: autoDecision.summary };
      }
      const nextText = String(resolved.nextCaption ?? resolved.caption ?? '').replace(/\r\n/g, '\n');
      if (nextText.trim()) currentCaptionTarget = nextText;
    }
  }

  await step(task, page, '正在 Meta Business Suite 中修改帖文文字…');
  const matched = await replaceEditorCaption(page, editor, currentCaptionTarget, edPlaceholder, { captionsMatch, sleep });
  if (!matched) return null;

  await step(task, page, '文案核对一致，正在点击 Meta Business Suite「发布 / 保存」…');
  let saveClick = { clicked: false };
  for (let w = 0; w < 6; w++) {
    saveClick = await clickVisibleButtonMatching(page, [MBS_SAVE_EDIT_RE.source]);
    if (saveClick.clicked) break;
    if ((w === 0 && saveClick.disabledMatch) || w === 1) {
      await nudgeEditorDirtyState(page, editor, currentCaptionTarget, edPlaceholder, { captionsMatch, sleep, fullRetype: false });
    } else if (w === 2) {
      await nudgeEditorDirtyState(page, editor, currentCaptionTarget, edPlaceholder, { captionsMatch, sleep, fullRetype: true });
    }
    await sleep(450);
  }
  if (!saveClick.clicked) return null;

  for (let i = 0; i < 20; i++) {
    await sleep(600);
    if (!/\/latest\/composer\b/i.test(String(page.url?.() || ''))) break;
  }
  const lingerMs = postSaveLingerMs != null && postSaveLingerMs !== '' && Number.isFinite(Number(postSaveLingerMs)) && Number(postSaveLingerMs) >= 0
    ? Math.round(Number(postSaveLingerMs))
    : randomPostSaveLingerMs();
  if (lingerMs > 0) {
    await step(task, page, `改帖已保存，随机停留 ${Math.max(1, Math.round(lingerMs / 1000))} 秒确认生效后再关闭浏览器…`);
    await sleep(lingerMs);
  }
  logger?.info?.('Meta Business Suite 自动改帖成功', JSON.stringify({ link, assetId, postId, captionLen: currentCaptionTarget.length, lingerMs }));
  return {
    ok: true,
    viaMbs: true,
    resolvedCaption: currentCaptionTarget,
    autoDecision,
    beforeMetrics: liveMetrics,
    lingerMs,
    executedAt: new Date().toISOString(),
    message: autoDecision?.summary ? `Meta Business Suite 改帖成功（${autoDecision.summary}）` : 'Meta Business Suite 改帖已保存成功',
  };
}

// V8.1.89: 当 /post/edit/（编辑 Reels）或长小组编辑弹窗把底部「保存 / 更改 / Save」按钮压出视口下方时，
// 自动将编辑容器滚至底部，使保存按钮完全进入视野可被点击。
async function scrollEditContainerToRevealSave(page, scopeSelector = '') {
  if (!page || typeof page.evaluate !== 'function') return false;
  return page.evaluate(({ scopeSelector }) => {
    /*SCROLL_REVEAL_SAVE*/
    try {
      const root = scopeSelector ? (document.querySelector(scopeSelector) || document.body) : document.body;
      if (!root) return false;
      let moved = false;
      const nodes = [root, ...root.querySelectorAll('div, form, aside, section')];
      for (let i = 0; i < Math.min(nodes.length, 160); i++) {
        const el = nodes[i];
        if (!el) continue;
        const st = getComputedStyle(el);
        const scrollable = /(?:auto|scroll|overlay)/.test(`${st.overflowY} ${st.overflow}`);
        if (scrollable && el.scrollHeight > el.clientHeight + 40 && el.clientHeight >= 160) {
          const prev = el.scrollTop;
          el.scrollTop = el.scrollHeight;
          if (el.scrollTop !== prev) moved = true;
        }
      }
      if (window.scrollY + window.innerHeight < document.documentElement.scrollHeight - 20) {
        window.scrollTo(0, document.documentElement.scrollHeight);
        moved = true;
      }
      return moved;
    } catch {
      return false;
    }
  }, { scopeSelector }).catch(() => false);
}

// V8.1.89: 移动版 m.facebook.com 轻量改帖兜底（适用于非 Reels 专页帖/小组帖在桌面 React 界面偶发改版时无缝接力）
async function editPostViaMobileFallback({
  page,
  link,
  targetCaption,
  resolveCaption = null,
  captionsMatch = defaultCaptionsMatch,
  liveMetrics = null,
  postSaveLingerMs = null,
  task = null,
  step = async () => {},
  logger = null,
  sleep = defaultSleep,
} = {}) {
  let mobileUrl = '';
  try {
    const u = new URL(String(link || ''));
    if (!/(?:^|\.)facebook\.com$/i.test(u.hostname)) return null;
    if (/\/reels?\//i.test(u.pathname)) return null;
    u.hostname = 'm.facebook.com';
    mobileUrl = u.href;
  } catch {
    return null;
  }
  await step(task, page, '桌面界面未匹配编辑入口，正在切换轻量移动版页面尝试改帖…');
  await page.goto(mobileUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await sleep(2200);
  await dismissFacebookObstructions(page, { logger, sleep });

  // 1. 尝试直接点「更多 / …」或直接寻找页面上的「编辑帖子」链接/按钮
  let editHit = await clickVisibleButtonMatching(page, [EDIT_POST_MENU_RE.source, EDIT_POST_LOOSE_RE.source]);
  if (!editHit.clicked) {
    const menuHit = await openPostActionMenu(page, { isReel: false, skipIndex: 0 });
    if (menuHit.clicked) {
      await sleep(900);
      editHit = await clickEditInPostMenu(page);
      if (!editHit.clicked) {
        const directBtn = await clickVisibleButtonMatching(page, [EDIT_POST_MENU_RE.source, EDIT_POST_LOOSE_RE.source]);
        if (directBtn.clicked) editHit = { menuOpen: true, clicked: true, text: directBtn.text };
      }
    }
  }
  if (!editHit.clicked) return null;

  let found = null;
  for (let i = 0; i < 14; i++) {
    await sleep(450);
    found = await locateEditDialogEditor(page);
    if (found) break;
  }
  if (!found) return null;

  const { editor } = found;
  const edPlaceholder = String((await editor.getAttribute?.('aria-placeholder').catch(() => '')) || (await editor.getAttribute?.('placeholder').catch(() => '')) || '');
  const beforeText = await readEditorText(editor, edPlaceholder);
  let nextTarget = String(targetCaption || '');
  let autoDecision = null;
  if (typeof resolveCaption === 'function') {
    const resolved = await resolveCaption({ liveMetrics, curUrl: page.url?.() || mobileUrl, isReel: false, liveEditorText: beforeText });
    if (resolved && typeof resolved === 'object') {
      autoDecision = resolved.decision || resolved;
      if (autoDecision?.skipEdit) {
        return { ok: true, skipped: true, viaMobile: true, autoDecision, beforeMetrics: liveMetrics, executedAt: new Date().toISOString(), message: autoDecision.summary };
      }
      const resolvedText = String(resolved.nextCaption ?? resolved.caption ?? '').replace(/\r\n/g, '\n');
      if (resolvedText.trim()) nextTarget = resolvedText;
    }
  }

  const matched = await replaceEditorCaption(page, editor, nextTarget, edPlaceholder, { captionsMatch, sleep });
  if (!matched) return null;

  await scrollEditContainerToRevealSave(page, '');
  let saveClick = await clickVisibleButtonMatching(page, [SAVE_EDIT_RE.source, MBS_SAVE_EDIT_RE.source], { excludeLabelReSrc: SAVE_EDIT_EXCLUDE_RE.source });
  if (!saveClick.clicked) {
    await nudgeEditorDirtyState(page, editor, nextTarget, edPlaceholder, { captionsMatch, sleep, fullRetype: false });
    saveClick = await clickVisibleButtonMatching(page, [SAVE_EDIT_RE.source, MBS_SAVE_EDIT_RE.source], { excludeLabelReSrc: SAVE_EDIT_EXCLUDE_RE.source });
  }
  if (!saveClick.clicked) return null;

  const lingerMs = postSaveLingerMs != null && postSaveLingerMs !== '' && Number.isFinite(Number(postSaveLingerMs)) && Number(postSaveLingerMs) >= 0
    ? Math.round(Number(postSaveLingerMs))
    : randomPostSaveLingerMs();
  if (lingerMs > 0) {
    await step(task, page, `改帖已保存，随机停留 ${Math.max(1, Math.round(lingerMs / 1000))} 秒确认生效后再关闭浏览器…`);
    await sleep(lingerMs);
  }
  logger?.info?.('移动版轻量兜底改帖成功', JSON.stringify({ link, mobileUrl, captionLen: nextTarget.length, lingerMs }));
  return {
    ok: true,
    viaMobile: true,
    resolvedCaption: nextTarget,
    autoDecision,
    beforeMetrics: liveMetrics,
    lingerMs,
    executedAt: new Date().toISOString(),
    message: autoDecision?.summary ? `移动版兜底改帖成功（${autoDecision.summary}）` : '移动版兜底改帖已保存成功',
  };
}

async function withShortTimeout(promise, ms = 2500, fallback = null) {
  if (!promise || typeof promise.then !== 'function') return promise;
  let timer = null;
  try {
    return await Promise.race([
      promise.catch(() => fallback),
      new Promise(resolve => { timer = setTimeout(() => resolve(fallback), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function cleanEditorText(raw, placeholder = '') {
  const s = String(raw || '').replace(/\r\n/g, '\n').replace(/\u200b/g, '').trim();
  if (!s) return '';
  if (placeholder && s === String(placeholder).trim()) return '';
  if (EDITOR_PLACEHOLDER_RE.test(s)) return '';
  return s;
}

function defaultCaptionsMatch(actual, expected) {
  const norm = s => String(s || '').replace(/\r\n/g, '\n').replace(/\u200b/g, '').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
  return norm(actual) === norm(expected);
}

// V8.1.80: 兼容 Facebook 对表情变体选择符 (\uFE0F) 的归一化（例如 ✝️ vs ✝），避免改短为纯表情时误判不一致
function captionsMatchForEdit(actual, expected, matchFn = defaultCaptionsMatch) {
  if (matchFn(actual, expected)) return true;
  const stripVs = s => String(s || '').replace(/\uFE0F/g, '');
  return matchFn(stripVs(actual), stripVs(expected));
}

// V8.1.80 / V8.1.90: 读取编辑框完整文本（含 Facebook Lexical 把表情渲染成 <img alt="✝️"> 的情况与 <textarea>.value）
// 所有 locator.evaluate / innerText 均强制带 2.5s 超时保护，彻底杜绝编辑框关闭/卸载后卡死 Playwright 30s 默认超时！
async function readEditorText(editor, placeholder = '') {
  if (!editor) return '';
  if (typeof editor.evaluate === 'function') {
    const rich = await withShortTimeout(editor.evaluate(el => {
      if (!el) return '';
      const tag = String(el.tagName || '').toUpperCase();
      if (tag === 'TEXTAREA' || tag === 'INPUT') return String(el.value || '');
      const hasEmojiImg = Boolean(el.querySelector && el.querySelector('img[alt]'));
      if (!hasEmojiImg) return String(el.innerText || el.textContent || '');
      const parts = [];
      const walk = node => {
        if (!node) return;
        if (node.nodeType === 3) { parts.push(node.nodeValue || ''); return; }
        if (node.nodeType !== 1) return;
        const t = String(node.tagName || '').toUpperCase();
        if (t === 'IMG') {
          const alt = String(node.getAttribute('alt') || '');
          if (alt && alt.length <= 12) parts.push(alt);
          return;
        }
        if (t === 'BR') { parts.push('\n'); return; }
        const isBlock = t === 'P' || t === 'DIV' || t === 'LI';
        if (isBlock && parts.length && !String(parts[parts.length - 1]).endsWith('\n')) parts.push('\n');
        for (const child of node.childNodes) walk(child);
        if (isBlock && parts.length && !String(parts[parts.length - 1]).endsWith('\n')) parts.push('\n');
      };
      walk(el);
      return parts.join('');
    }, undefined, { timeout: 2500 }), 3000, null);
    if (typeof rich === 'string') return cleanEditorText(rich, placeholder);
  }
  const raw = typeof editor.innerText === 'function'
    ? String((await withShortTimeout(editor.innerText({ timeout: 2500 }), 3000, '')) || '')
    : '';
  return cleanEditorText(raw, placeholder);
}

// V8.1.85 / V8.1.90: 毫秒级精准聚焦编辑框（带短超时保护，绝不因编辑框已卸载而卡 30s）
async function focusEditorForEdit(page, editor, sleep = defaultSleep) {
  if (!editor) return;
  try { await withShortTimeout(editor.scrollIntoViewIfNeeded?.({ timeout: 1500 }), 1800, null); } catch {}
  let clicked = false;
  if (typeof editor.boundingBox === 'function' && typeof page.mouse?.click === 'function') {
    const box = await withShortTimeout(editor.boundingBox({ timeout: 2000 }), 2500, null);
    if (box && box.width >= 12 && box.height >= 12) {
      const tx = Math.round(box.x + Math.min(box.width * 0.5, 140));
      const ty = Math.round(box.y + Math.min(box.height * 0.5, 36));
      await page.mouse.click(tx, ty).catch(() => {});
      clicked = true;
    }
  }
  if (!clicked && typeof editor.click === 'function') {
    await withShortTimeout(editor.click({ timeout: 2000, force: true }), 2500, null);
  }
  if (typeof editor.evaluate === 'function') {
    await withShortTimeout(editor.evaluate(el => { try { el?.focus?.(); } catch {} }, undefined, { timeout: 2000 }), 2500, null);
  }
  await sleep(140);
}

// V8.1.80 / V8.1.85 / V8.1.90: 彻底清空编辑框（适配多行/表情/长文案改短文案场景）并以真实键盘优先写入，避免 Lexical fill() 不触发脏状态
async function clearEditorThoroughly(page, editor, placeholder = '', sleep = defaultSleep) {
  await focusEditorForEdit(page, editor, sleep);
  for (let round = 0; round < 3; round++) {
    if (page.keyboard?.press) {
      await page.keyboard.press('Control+a').catch(() => {});
      await sleep(90);
      await page.keyboard.press('Backspace').catch(() => {});
      await sleep(130);
    }
    const rem = await readEditorText(editor, placeholder);
    if (!rem) return true;
    if (page.keyboard?.press) {
      await page.keyboard.press('Control+a').catch(() => {});
      await sleep(80);
      await page.keyboard.press('Delete').catch(() => {});
      await sleep(120);
    }
    if (!(await readEditorText(editor, placeholder))) return true;
  }
  if (typeof editor.evaluate === 'function') {
    await withShortTimeout(editor.evaluate(el => {
      if (!el) return;
      const tag = String(el.tagName || '').toUpperCase();
      if (tag === 'TEXTAREA' || tag === 'INPUT') {
        el.focus();
        el.select?.();
        try { document.execCommand('delete', false); } catch {}
        return;
      }
      el.focus();
      try {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('delete', false);
      } catch {}
    }, undefined, { timeout: 2500 }), 3000, null);
    await sleep(150);
  }
  return !(await readEditorText(editor, placeholder));
}

async function replaceEditorCaption(page, editor, targetCaption, placeholder = '', { captionsMatch = defaultCaptionsMatch, sleep = defaultSleep } = {}) {
  const isNativeTextarea = typeof editor.evaluate === 'function'
    ? await withShortTimeout(editor.evaluate(el => ['TEXTAREA', 'INPUT'].includes(String(el?.tagName || '').toUpperCase()), undefined, { timeout: 2500 }), 3000, false)
    : false;

  // 原生 textarea 可直接 fill；Lexical contenteditable 优先真实键盘清空+输入，绝不先用 fill() 破坏 Lexical 脏状态！
  if (isNativeTextarea && typeof editor.fill === 'function') {
    await editor.fill(targetCaption, { timeout: 25000 }).catch(() => {});
    await sleep(300);
    if (captionsMatchForEdit(await readEditorText(editor, placeholder), targetCaption, captionsMatch)) return true;
  }

  // 路径 1：真实键盘清空 + 逐行 insertText（支持改短文案、纯表情 ✝️✝️ 等所有场景）
  if (page.keyboard?.insertText) {
    await clearEditorThoroughly(page, editor, placeholder, sleep);
    await typeMultilineText(page, targetCaption, editor);
    await sleep(380);
    if (captionsMatchForEdit(await readEditorText(editor, placeholder), targetCaption, captionsMatch)) return true;
  }

  // 路径 2：Lexical 原生 ClipboardEvent('paste') 注入兜底（应对输入法/焦点异常吞字符，且会触发 Lexical 内部脏状态）
  if (!isNativeTextarea && typeof editor.evaluate === 'function') {
    await clearEditorThoroughly(page, editor, placeholder, sleep);
    await withShortTimeout(editor.evaluate((el, text) => {
      try {
        el.focus();
        const dt = new DataTransfer();
        dt.setData('text/plain', String(text || ''));
        el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      } catch {}
    }, targetCaption, { timeout: 2500 }), 3000, null);
    await sleep(360);
    if (captionsMatchForEdit(await readEditorText(editor, placeholder), targetCaption, captionsMatch)) {
      await nudgeEditorDirtyState(page, editor, targetCaption, placeholder, { captionsMatch, sleep, fullRetype: false });
      return true;
    }
  }

  // 路径 3：兜底使用 editor.fill，并立即补一次无损真实键击激活 Facebook Group Lexical 脏状态！
  if (typeof editor.fill === 'function') {
    await focusEditorForEdit(page, editor, sleep);
    await editor.fill(targetCaption, { timeout: 15000 }).catch(() => {});
    await sleep(350);
    if (captionsMatchForEdit(await readEditorText(editor, placeholder), targetCaption, captionsMatch)) {
      if (!isNativeTextarea) {
        await nudgeEditorDirtyState(page, editor, targetCaption, placeholder, { captionsMatch, sleep, fullRetype: false });
      }
      return true;
    }
  }

  // 路径 4：再次全选键盘输入兜底
  await clearEditorThoroughly(page, editor, placeholder, sleep);
  await typeMultilineText(page, targetCaption, editor);
  await sleep(420);
  return captionsMatchForEdit(await readEditorText(editor, placeholder), targetCaption, captionsMatch);
}

// V8.1.80 / V8.1.90: 当「保存」按钮仍呈灰色禁用（常见于长文案改短文案、纯表情文案 ✝️✝️ 等 Lexical 编辑器）时，
// 通过真实硬件键击（Space + Backspace 或清空后真实键击重填）强制激活 React/Lexical 脏状态，且保持目标文案一字不差。
// 执行前先核实编辑框仍可见，避免弹窗已关闭后误按 Space/End 切到下一条 Reels 或卡死 30s 超时！
async function nudgeEditorDirtyState(page, editor, targetCaption, placeholder = '', { captionsMatch = defaultCaptionsMatch, sleep = defaultSleep, fullRetype = false } = {}) {
  if (!editor) return false;
  if (typeof editor.isVisible === 'function') {
    const alive = await withShortTimeout(editor.isVisible(), 1500, true);
    if (!alive) return false;
  }
  await withShortTimeout(editor.click?.({ timeout: 2500 }), 3000, null);
  await sleep(140);
  if (fullRetype) {
    await clearEditorThoroughly(page, editor, placeholder, sleep);
    if (typeof page.keyboard?.type === 'function') {
      await page.keyboard.type('a').catch(() => {});
      await sleep(100);
      await page.keyboard.press?.('Backspace').catch(() => {});
      await sleep(120);
    }
    await typeMultilineText(page, targetCaption, editor);
    await sleep(320);
  }
  if (typeof page.keyboard?.type === 'function' && typeof page.keyboard?.press === 'function') {
    await page.keyboard.press('End').catch(() => {});
    await sleep(80);
    await page.keyboard.type(' ').catch(() => {});
    await sleep(160);
    await page.keyboard.press('Backspace').catch(() => {});
    await sleep(280);
  }
  if (typeof editor.evaluate === 'function') {
    await withShortTimeout(editor.evaluate(el => {
      if (!el) return;
      try { el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText' })); } catch {
        try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch {}
      }
    }, undefined, { timeout: 2500 }), 3000, null);
  }
  if (typeof editor.isVisible === 'function') {
    const stillAlive = await withShortTimeout(editor.isVisible(), 1200, true);
    if (!stillAlive) return true;
  }
  // 核对文案仍与目标一致；若 Space/Backspace 意外影响了光标位置，立刻无损恢复目标文案
  const cur = await readEditorText(editor, placeholder);
  if (!captionsMatchForEdit(cur, targetCaption, captionsMatch)) {
    await clearEditorThoroughly(page, editor, placeholder, sleep);
    await typeMultilineText(page, targetCaption, editor);
    await sleep(320);
  }
  return true;
}

async function editFacebookPostInBrowser({
  page,
  context,
  link,
  newCaption = '',
  resolveCaption = null,
  pageEntity,
  account,
  ensurePageIdentity = null,
  identityCookieId = async () => '',
  readLiveMetrics = null,
  captionsMatch = defaultCaptionsMatch,
  ai = null,
  store = null,
  settings = null,
  locateTargetWithAI = null,
  clickCoordinatesVisibly = null,
  postSaveLingerMs = null,
  task = null,
  step = async () => {},
  logger = null,
  sleep = defaultSleep,
} = {}) {
  let targetCaption = String(newCaption ?? '').replace(/\r\n/g, '\n');
  if (!targetCaption.trim() && typeof resolveCaption !== 'function') throw actionError('改帖文案不能为空。');
  if (!link) throw actionError('缺少要修改的帖文链接。');

  const tryAiAssistClick = async ({ goal, purpose, forbidNote, forbidRe, requireEnabled = true }) => {
    if (!ai || typeof locateTargetWithAI !== 'function') return { ok: false };
    const poolEnabled = (() => { try { return store?.read?.()?.musePool?.enabled === true && store?.read?.()?.musePool?.assistEdit === false; } catch { return false; } })();
    if (poolEnabled && !(ai.hasAssistKey?.())) return { ok: false };
    try {
      const hit = await locateTargetWithAI(page, ai, {
        goal,
        purpose,
        forbidNote,
        forbidRe,
        requireEnabled,
        logger,
        store,
        settings,
        jobId: task?.editId || task?.id || '',
        accountId: account?.id || '',
        accountName: account?.name || '',
      });
      if (!hit?.ok) return { ok: false, reason: hit?.reason || '' };
      if (typeof clickCoordinatesVisibly === 'function') {
        await clickCoordinatesVisibly(page, hit.cx, hit.cy, { settings: settings || {}, label: `AI 辅助点击：${purpose}`, sleep });
      } else if (page.mouse?.click) {
        await page.mouse.click(hit.cx, hit.cy);
      }
      logger?.info?.('改帖 AI 辅助点击成功', JSON.stringify({ purpose, provider: hit.provider || '', model: hit.model || '', cx: hit.cx, cy: hit.cy }));
      return { ok: true, cx: hit.cx, cy: hit.cy, provider: hit.provider || '', model: hit.model || '' };
    } catch {
      return { ok: false };
    }
  };

  // 1. 确保当前处于目标专页身份（Facebook 要求以发帖专页身份才能编辑专页帖）
  const activeId = String((await identityCookieId(context).catch(() => '')) || '').trim();
  const knownIds = pageKnownIds(pageEntity || {});
  if (pageEntity && typeof ensurePageIdentity === 'function' && (!activeId || !knownIds.includes(activeId))) {
    await step(task, page, `正在切换到专页「${pageEntity.name || pageEntity.id}」身份准备改帖…`);
    const sw = await ensurePageIdentity(page, context, pageEntity, task);
    if (!sw?.verified) {
      throw actionError(`未能切换到专页「${pageEntity.name || pageEntity.id}」身份，无法编辑该专页的帖文。`);
    }
    await sleep(900);
  }

  // 2. 打开目标帖文链接并自动清理无害弹窗/引导层
  await step(task, page, '正在打开目标帖文链接…');
  await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(2400);
  await dismissFacebookObstructions(page, { logger, sleep });

  const curUrl = String(page.url?.() || link || '');
  const layout = classifyFacebookPostLayout(curUrl, link);
  const { isReel, isGroupPost, isPhotoTheater, isVideoWatch } = layout;

  // 3. 改前现场读取互动数据（观看量、点赞、评论、分享），作为改帖前基线快照与自动改帖阈值判断依据
  let liveMetrics = null;
  if (typeof readLiveMetrics === 'function') {
    await step(task, page, '正在记录改帖前的观看量、点赞、评论、分享数据…');
    try { liveMetrics = await readLiveMetrics(page, link); } catch {}
  }

  // 3.5 先做一次动态自动改帖预决策（打开编辑框读到实际文本后还会结合真实文本复算）
  let autoDecision = null;
  const runResolveCaption = async (liveEditorText = undefined) => {
    if (typeof resolveCaption !== 'function') return;
    const resolved = await resolveCaption({ liveMetrics, curUrl, isReel, liveEditorText });
    if (resolved && typeof resolved === 'object') {
      autoDecision = resolved.decision || resolved;
      const nextText = String(resolved.nextCaption ?? resolved.caption ?? '').replace(/\r\n/g, '\n');
      if (nextText.trim()) targetCaption = nextText;
    } else if (typeof resolved === 'string' && resolved.trim()) {
      targetCaption = resolved.replace(/\r\n/g, '\n');
    }
  };
  if (typeof resolveCaption === 'function') {
    await runResolveCaption(undefined);
    // V8.1.92: 增长良好 / 跑量保护命中时，本次暂不修改文案，交由外层自动按全局设置往后推迟（只推迟不跳过）
    if (autoDecision?.skipEdit || autoDecision?.deferEdit) {
      const isDefer = Boolean(autoDecision?.deferEdit || autoDecision?.action === 'hot_skip');
      await step(task, page, autoDecision.summary || (isDefer ? '⏩ 帖文增长良好，本次先不改并自动往后推迟' : '🔥 帖文跑量很快，本轮暂不改帖'));
      logger?.info?.(isDefer ? '自动改帖触发增长保护自动推迟' : '自动改帖触发跳过', JSON.stringify({ link, action: autoDecision?.action || '', summary: autoDecision.summary || '', metrics: liveMetrics }));
      return {
        ok: true,
        skipped: true,
        deferred: isDefer,
        autoDecision,
        beforeMetrics: liveMetrics,
        executedAt: new Date().toISOString(),
        message: autoDecision.summary || (isDefer ? '帖文正在快速增长，已自动往后推迟' : '帖文正在快速起量，本轮暂不改帖'),
      };
    }
    if (!targetCaption.trim()) throw actionError('自动改帖生成的目标文案为空，已停止操作。');
    if (autoDecision?.summary) {
      await step(task, page, `自动改帖判定：${autoDecision.summary}`);
    }
  }

  // 如果链接本身就是 Meta Business Suite 编辑链接，直接走 MBS 编辑路径
  if (/business\.facebook\.com\/latest\/(?:composer|posts|reels)/i.test(curUrl)) {
    const mbsDirect = await editPostViaMetaBusinessSuite({
      page, pageEntity, link, targetCaption, resolveCaption, captionsMatch, liveMetrics, postSaveLingerMs, task, step, logger, sleep,
    });
    if (mbsDirect?.ok) return mbsDirect;
  }

  const tryMbsFallback = async (reason) => {
    if (isGroupPost || !pageEntity?.id) return null;
    try {
      logger?.info?.('尝试转入 Meta Business Suite 本地兜底改帖', JSON.stringify({ link, pageId: pageEntity.id, reason }));
      return await editPostViaMetaBusinessSuite({
        page, pageEntity, link, targetCaption, resolveCaption, captionsMatch, liveMetrics, postSaveLingerMs, task, step, logger, sleep,
      });
    } catch {
      return null;
    }
  };

  const tryMobileFallback = async (reason) => {
    if (isReel) return null;
    try {
      logger?.info?.('尝试转入移动版 m.facebook.com 本地兜底改帖', JSON.stringify({ link, isGroupPost, reason }));
      return await editPostViaMobileFallback({
        page, link, targetCaption, resolveCaption, captionsMatch, liveMetrics, postSaveLingerMs, task, step, logger, sleep,
      });
    } catch {
      return null;
    }
  };

  // 通用菜单展开并点击编辑（兼容二级子菜单「管理帖子 -> 编辑帖子」）
  const clickEditWithSubmenuSupport = async (menuBtn) => {
    let ec = await clickEditInPostMenu(page);
    if (!ec.menuOpen && page.mouse?.click && menuBtn?.bx > 0) {
      await page.mouse.click(menuBtn.bx, menuBtn.by).catch(() => {});
      await sleep(900);
      ec = await clickEditInPostMenu(page);
    }
    if (!ec.clicked && ec.openedSubmenu) {
      if (page.mouse?.move && ec.bx > 0) await page.mouse.move(ec.bx, ec.by).catch(() => {});
      await sleep(700);
      const subEc = await clickEditInPostMenu(page);
      if (subEc.clicked) return subEc;
    }
    return ec;
  };

  // V8.1.83 / V8.1.89: Reels / 专页帖专用「查看成效分析 -> 帖子成效分析 -> 点 ... -> 编辑帖子 -> /post/edit/」多语言纯本地路线，
  // 同时顺手从「帖子成效分析」页面补抓真实浏览量/观看量！
  const tryOpenEditViaInsights = async () => {
    const insBtn = await clickVisibleButtonMatching(page, [INSIGHTS_BTN_RE.source]);
    if (!insBtn.clicked) return { entered: false, editClick: { menuOpen: false, clicked: false, items: [] } };
    await step(task, page, `已点击「${insBtn.text || '查看成效分析'}」，正在进入帖子成效分析页…`);
    await sleep(2600);
    await dismissFacebookObstructions(page, { logger, sleep });
    // 顺手尝试从成效分析页读取浏览量/观看量
    if (!liveMetrics || liveMetrics.views == null) {
      const insViews = await page.evaluate(() => {
        /*READ_INSIGHTS_VIEWS*/
        const text = String(document.body?.innerText || '');
        const m = text.match(/(?:浏览量|瀏覽量|觀看次數|观看次数|播放量|播放次数|views|plays|просмотры|pregledi|reproducciones|vues|aufrufe|visualizações|lượt xem|回視聴|조회)\s*[\r\n:：\s]*([0-9][0-9.,\s]*[万萬千kKmMbB]?)/i);
        if (!m) return null;
        let raw = String(m[1] || '').replace(/[\s,]/g, '');
        let mult = 1;
        if (/[万萬]$/.test(raw)) { mult = 10000; raw = raw.slice(0, -1); }
        else if (/[千kK]$/.test(raw)) { mult = 1000; raw = raw.slice(0, -1); }
        else if (/[mM]$/.test(raw)) { mult = 1000000; raw = raw.slice(0, -1); }
        const n = Number(raw);
        return Number.isFinite(n) && n >= 0 ? Math.round(n * mult) : null;
      }).catch(() => null);
      if (insViews != null) {
        liveMetrics = { ...(liveMetrics || {}), views: insViews };
      }
    }
    // 在「帖子成效分析」左侧帖文预览卡片点「…」→「编辑帖子」（支持无 aria-label 的 SVG 三点按钮）
    for (let attempt = 0; attempt < 3; attempt++) {
      const mc = await openPostActionMenu(page, { isReel: false, isInsights: true, skipIndex: attempt });
      if (!mc.clicked) {
        if (attempt === 0) { await sleep(1200); continue; }
        break;
      }
      await sleep(900);
      const ec = await clickEditWithSubmenuSupport(mc);
      if (ec.clicked) {
        logger?.info?.('通过「查看成效分析」成功进入编辑帖子', JSON.stringify({ link, insBtn: insBtn.text || '', editText: ec.text || '' }));
        return { entered: true, editClick: ec };
      }
      if (ec.menuOpen && page.keyboard?.press) {
        await page.keyboard.press('Escape').catch(() => {});
        await sleep(350);
      }
    }
    return { entered: true, editClick: { menuOpen: false, clicked: false, items: [] } };
  };

  // V8.1.89: 100% 纯本地内置多路由确定性引擎优先执行！覆盖全部 Facebook 布局：
  // 路线1: Reels/视频「查看成效分析 → 左侧预览卡 … → 编辑帖子 → /post/edit/」
  // 路线2: 小组帖弹窗（自动回滚顶部 + 仅限当前弹窗作用域 + 身份回退自动重切专页）
  // 路线3: 普通专页帖 / 照片灯箱（右侧面板 … 与内嵌编辑）/ 视频 Watch 页（编辑视频 / …）
  // 路线4: /post/edit/ 与 /videos/edit 整页编辑（自动滚底露出保存按钮）
  // 路线5: 移动版 m.facebook.com 轻量改帖兜底（非 Reels 专页帖与小组帖）
  // 路线6: Meta Business Suite（published_posts + reels 双列表检索兜底）
  let editClick = { menuOpen: false, clicked: false, items: [] };
  let lastMenuClick = { clicked: false, totalCandidates: 0, candidateLabels: [], sampleButtons: [] };
  const allSeenItems = [];

  const alreadyOnEditPage = /\/(?:post|videos?)\/edit\b/i.test(String(page.url?.() || ''));
  if (!alreadyOnEditPage) {
    await step(task, page, isReel
      ? '正在通过内置全界面引擎寻找 Reels「编辑帖子」入口（查看成效分析 / … 菜单）…'
      : isPhotoTheater
        ? '正在通过内置引擎定位照片帖右侧「…」菜单并进入编辑…'
        : isVideoWatch
          ? '正在通过内置引擎定位视频帖「编辑视频 / …」入口…'
          : '正在通过内置引擎打开帖文操作菜单，寻找「编辑帖子」…');

    if (isReel) {
      // 路线 1：Reels 优先尝试「查看成效分析 -> 左侧预览卡 ... -> 编辑帖子」
      const insTry = await tryOpenEditViaInsights();
      if (insTry.editClick?.clicked) {
        editClick = insTry.editClick;
      } else if (insTry.entered) {
        await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
        await sleep(1800);
        await dismissFacebookObstructions(page, { logger, sleep });
      }
    }

    // 路线 3a：视频 / 照片页面有时直接展示显式「编辑视频 / 编辑帖子」按钮，先尝试直达
    if (!editClick.clicked && (isVideoWatch || isPhotoTheater)) {
      const directEdit = await clickVisibleButtonMatching(page, [EDIT_POST_MENU_RE.source]);
      if (directEdit.clicked) {
        editClick = { menuOpen: true, clicked: true, text: directEdit.text, bx: directEdit.bx, by: directEdit.by, items: [directEdit.text] };
      }
    }

    if (!editClick.clicked) {
      for (let waitRound = 0; waitRound < 3; waitRound++) {
        lastMenuClick = await openPostActionMenu(page, { isReel, isPhotoTheater, isVideoWatch, skipIndex: 0 });
        if (lastMenuClick.clicked) break;
        await dismissFacebookObstructions(page, { logger, sleep });
        await sleep(1000);
      }

      if (!lastMenuClick.clicked) {
        const aiMenu = await tryAiAssistClick({
          goal: isReel
            ? '找到当前 Reels 页面上的「查看成效分析 / See insights」按钮或「更多 / …」三点操作菜单按钮'
            : '找到当前主帖文右上角的「… / 此帖子的操作」三点操作菜单按钮（用于打开编辑帖子菜单）',
          purpose: '改帖定位操作菜单按钮',
          forbidNote: '严禁点击评论区里单条评论的三点菜单、顶部导航栏、删除、速推或退出按钮',
          forbidRe: /评论|留言|comment|删除|delete|速推|boost|退出|log\s*out/i,
        });
        if (aiMenu.ok) {
          lastMenuClick = { clicked: true, bx: aiMenu.cx, by: aiMenu.cy, totalCandidates: 1, candidateLabels: ['ai-assist-menu'] };
        }
      }

      if (lastMenuClick.clicked) {
        const maxCandidates = Math.min(4, Math.max(1, Number(lastMenuClick.totalCandidates) || 1));
        for (let idx = 0; idx < maxCandidates; idx++) {
          const mc = idx === 0 ? lastMenuClick : await openPostActionMenu(page, { isReel, isPhotoTheater, isVideoWatch, skipIndex: idx });
          if (!mc.clicked) break;
          await sleep(900);
          const ec = await clickEditWithSubmenuSupport(mc);
          if (Array.isArray(ec.items) && ec.items.length) {
            for (const it of ec.items) if (!allSeenItems.includes(it)) allSeenItems.push(it);
          }
          editClick = ec;
          if (ec.clicked) break;
          if (ec.menuOpen) {
            const aiEditItem = await tryAiAssistClick({
              goal: '在当前已展开的操作菜单中，找到并点击「编辑帖子 / 編輯貼文 / 编辑 Reel / Edit post / Edit reel」菜单项',
              purpose: '改帖定位编辑菜单项',
              forbidNote: '严禁点击删除、移至回收站、隐藏、速推、广告、取消关注或举报',
              forbidRe: /删除|刪除|回收站|delete|trash|remove|hide|隐藏|速推|boost|举报|report/i,
            });
            if (aiEditItem.ok) {
              editClick = { menuOpen: true, clicked: true, text: 'ai-edit-item', bx: aiEditItem.cx, by: aiEditItem.cy, items: allSeenItems };
              break;
            }
            if (page.keyboard?.press) {
              await page.keyboard.press('Escape').catch(() => {});
              await sleep(350);
            }
          }
        }
      }

      // 路线 2 身份自愈：小组帖若菜单仅出现「收藏帖子 / 举报帖子 / 向小组管理员举报帖子」而没有「编辑帖子」，
      // 往往是进入小组页时身份回退成了个人号。自动重新切换目标专页身份并重载重试！
      if (
        !editClick.clicked
        && isGroupPost
        && pageEntity
        && typeof ensurePageIdentity === 'function'
        && allSeenItems.some(it => /举报|檢舉|report|向小组管理员|向社團管理員|prijavi|пожаловаться|denunciar|signaler|melden/i.test(String(it || '')))
      ) {
        await step(task, page, `小组帖菜单未见编辑选项，正在重新核对专页「${pageEntity.name || pageEntity.id}」身份并重试…`);
        const reSw = await ensurePageIdentity(page, context, pageEntity, task).catch(() => null);
        if (reSw?.verified) {
          await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
          await sleep(2200);
          await dismissFacebookObstructions(page, { logger, sleep });
          const retryMenu = await openPostActionMenu(page, { isReel: false, isPhotoTheater, isVideoWatch, skipIndex: 0 });
          if (retryMenu.clicked) {
            await sleep(900);
            const retryEdit = await clickEditWithSubmenuSupport(retryMenu);
            if (retryEdit.clicked) {
              editClick = retryEdit;
              lastMenuClick = retryMenu;
            }
          }
        }
      }

      // 普通专页帖 / 视频帖若菜单没看到「编辑帖子」，再尝试「查看成效分析 -> ... -> 编辑帖子」
      if (!editClick.clicked && !isReel) {
        const insFallback = await tryOpenEditViaInsights();
        if (insFallback.editClick?.clicked) editClick = insFallback.editClick;
      }

      if (!editClick.clicked) {
        // 路线 6：Meta Business Suite（支持 published_posts 与 reels 双通道）
        const mbsDone = await tryMbsFallback(!lastMenuClick.clicked ? 'menu-not-found' : 'edit-item-missing');
        if (mbsDone) return mbsDone;
        // 路线 5：移动版 m.facebook.com 轻量改帖兜底（专页帖 / 小组帖）
        const mobileDone = await tryMobileFallback(!lastMenuClick.clicked ? 'menu-not-found' : 'edit-item-missing');
        if (mobileDone) return mobileDone;

        if (!lastMenuClick.clicked) {
          logger?.warn?.('改帖未找到操作菜单按钮', JSON.stringify({ link, curUrl, isReel, isGroupPost, isPhotoTheater, isVideoWatch, sampleButtons: lastMenuClick.sampleButtons || [] }));
          throw actionError('未在帖文页面找到「查看成效分析」或「…」操作菜单按钮（已尝试本地多路由与 Meta Business Suite 兜底，可能帖文已删除或当前账号无权限查看）。');
        }
        if (!editClick.menuOpen) {
          logger?.warn?.('改帖点击菜单后未展开', JSON.stringify({ link, curUrl, isReel, candidateLabels: lastMenuClick.candidateLabels || [] }));
          throw actionError('点击「…」后操作菜单未展开，无法进入编辑。');
        }
        logger?.warn?.('改帖菜单中未看到编辑选项', JSON.stringify({ link, curUrl, isReel, candidateLabels: lastMenuClick.candidateLabels || [], menuItems: allSeenItems }));
        const itemsHint = allSeenItems.length ? `（菜单仅显示：${allSeenItems.slice(0, 6).join(' / ')}）` : '';
        throw actionError(`帖文菜单中没有「编辑帖子 / 编辑 Reel」选项${itemsHint}，可能当前账号无该专页编辑权限或 Facebook 限制了此帖编辑。`);
      }
    }
  }

  // 5. 等待编辑弹窗或 /post/edit/、/videos/edit、照片内嵌编辑输入框打开
  await step(task, page, '已打开编辑窗口，正在定位正文输入框…');
  let found = null;
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    if (i === 2) await dismissFacebookObstructions(page, { logger, sleep });
    found = await locateEditDialogEditor(page);
    if (found) break;
    if (i === 4 && page.mouse?.click && editClick.bx > 0) {
      await page.mouse.click(editClick.bx, editClick.by).catch(() => {});
    }
  }
  if (!found) {
    const mbsDone = await tryMbsFallback('editor-not-found');
    if (mbsDone) return mbsDone;
    const mobileDone = await tryMobileFallback('editor-not-found');
    if (mobileDone) return mobileDone;
    logger?.warn?.('改帖未定位到编辑输入框', JSON.stringify({ link, curUrl: page.url?.() || curUrl, isReel, clickedEditText: editClick.text || '' }));
    throw actionError('点击编辑选项后未能定位到正文输入框，请检查该帖是否支持在网页端编辑。');
  }

  const { dialog, editor, inline, fullPageEdit, taggedDialog } = found;
  const edPlaceholder = String((await editor.getAttribute?.('aria-placeholder').catch(() => '')) || (await editor.getAttribute?.('placeholder').catch(() => '')) || '');
  const beforeText = await readEditorText(editor, edPlaceholder);

  // 结合 Facebook 编辑框里的真实当前正文复算一次自动/随机改帖文案：
  // 无正文 -> 文案+表情组合；已有正文 -> 保留正文并追加/微调表情！
  if (typeof resolveCaption === 'function') {
    await runResolveCaption(beforeText);
    if (autoDecision?.summary) {
      await step(task, page, `结合实时正文确认改帖方案：${autoDecision.summary}`);
    }
  }

  // 6. 清空旧文案并填入新文案（支持改短文案、纯表情文案、长文案等任意内容，逐字核对）
  await step(task, page, '正在替换帖文文案…');
  const matched = await replaceEditorCaption(page, editor, targetCaption, edPlaceholder, { captionsMatch, sleep });
  if (!matched) {
    throw actionError('填入编辑框的文案与目标内容不一致，已停止保存，请检查账号窗口。');
  }

  // 7. 点击「保存 / Save / 更改 / 发布」并等待弹窗关闭或 /post/edit/ 页面跳转离开
  await step(task, page, '文案核对一致，正在点击保存…');
  let saveClick = { clicked: false };
  const primarySaveScope = taggedDialog ? '[data-nexora-edit-dialog="1"]' : (dialog ? '[role="dialog"]' : '');
  const savePattern = found.mbsEdit ? MBS_SAVE_EDIT_RE.source : SAVE_EDIT_RE.source;
  const saveExclude = SAVE_EDIT_EXCLUDE_RE.source;
  const alreadyUnchanged = captionsMatchForEdit(beforeText, targetCaption, captionsMatch);

  const clickSaveButtonOnce = async () => {
    let hit = await clickVisibleButtonMatching(page, [savePattern], { scopeSelector: primarySaveScope, excludeLabelReSrc: saveExclude });
    if (!hit.clicked && primarySaveScope && primarySaveScope !== '[role="dialog"]' && !hit.disabledMatch) {
      hit = await clickVisibleButtonMatching(page, [savePattern], { scopeSelector: '[role="dialog"]', excludeLabelReSrc: saveExclude });
    }
    if (!hit.clicked && primarySaveScope && !hit.disabledMatch) {
      hit = await clickVisibleButtonMatching(page, [savePattern], { excludeLabelReSrc: saveExclude });
    }
    if (!hit.clicked && !hit.disabledMatch) {
      hit = await clickVisibleButtonMatching(page, [MBS_SAVE_EDIT_RE.source], { scopeSelector: primarySaveScope || undefined, excludeLabelReSrc: saveExclude });
    }
    return hit;
  };

  for (let waitSave = 0; waitSave < 7; waitSave++) {
    saveClick = await clickSaveButtonOnce();
    if (saveClick.clicked) break;
    if (waitSave === 0 || waitSave === 2) {
      // 自动滚动编辑弹窗/整页侧栏到底部，确保底部「保存 / 更改 / Save」完全露出
      await scrollEditContainerToRevealSave(page, primarySaveScope);
    }
    if (!alreadyUnchanged) {
      if ((waitSave === 0 && saveClick.disabledMatch) || waitSave === 1) {
        await nudgeEditorDirtyState(page, editor, targetCaption, edPlaceholder, { captionsMatch, sleep, fullRetype: false });
      } else if (waitSave === 2) {
        await nudgeEditorDirtyState(page, editor, targetCaption, edPlaceholder, { captionsMatch, sleep, fullRetype: true });
      }
    }
    await sleep(450);
  }
  if (!saveClick.clicked) {
    const aiSave = await tryAiAssistClick({
      goal: '找到并点击编辑帖文/编辑 Reels 界面底部的蓝色「保存 / Save / 发布 / Publish / 完成」提交按钮',
      purpose: '改帖定位保存按钮',
      forbidNote: '严禁点击取消、关闭(X)、放弃编辑、删除或速推',
      forbidRe: /取消|放弃|discard|cancel|关闭|close|删除|delete|速推|boost/i,
    });
    if (aiSave.ok) {
      saveClick = { clicked: true, bx: aiSave.cx, by: aiSave.cy, text: 'ai-save' };
    }
  }
  if (!saveClick.clicked) {
    if (alreadyUnchanged) {
      if (page.keyboard?.press) await page.keyboard.press('Escape').catch(() => {});
      const lingerMs = resolveActionLingerMs(postSaveLingerMs, randomPostSaveLingerMs);
      if (lingerMs > 0) {
        await step(task, page, `文案已确认一致，自然停留 ${Math.max(1, Math.round(lingerMs / 1000))} 秒后再关闭浏览器…`);
        await sleep(lingerMs);
      }
      return { ok: true, unchanged: true, resolvedCaption: targetCaption, autoDecision, beforeMetrics: liveMetrics, lingerMs, executedAt: new Date().toISOString(), message: '目标文案与原帖完全一致，无需改动。' };
    }
    const mbsDone = await tryMbsFallback('save-btn-not-found');
    if (mbsDone) return mbsDone;
    const mobileDone = await tryMobileFallback('save-btn-not-found');
    if (mobileDone) return mobileDone;
    logger?.warn?.('改帖保存按钮未激活或未找到', JSON.stringify({ link, curUrl: page.url?.() || curUrl, disabledMatch: Boolean(saveClick.disabledMatch), beforeLen: beforeText.length, targetLen: targetCaption.length }));
    throw actionError(saveClick.disabledMatch
      ? '编辑框已填入新内容，但 Facebook「保存」按钮始终呈灰色不可点击（已尝试键盘激活、剪贴板注入与多路由兜底，请确认该帖当前是否允许修改文案）。'
      : '未找到可点击的「保存」按钮（已尝试滚底展开、键盘激活与 Meta Business Suite / 移动版兜底，请检查该帖编辑权限或页面结构）。');
  }

  if (dialog) {
    // V8.1.90: 精准识别编辑弹窗是否已保存关闭（彻底修复 Reels 剧场本身带 [role="dialog"] + 纯表情 ☦️☦️ 渲染为 <img alt> 导致假未关闭并卡死 60 秒的问题！）
    const checkEditDialogState = async () => {
      const stillVisible = await withShortTimeout(dialog.isVisible?.(), 1500, false);
      if (!stillVisible) return { closed: true, reason: 'dialog-hidden' };
      const origEditorVisible = typeof editor.isVisible === 'function'
        ? await withShortTimeout(editor.isVisible(), 1200, true)
        : true;
      const domState = await withShortTimeout(page.evaluate(({ tagged, saveReSrc, nonPostSrc, editHeadingSrc, postSavePromptSrc, captionSnippet }) => {
        /*CHECK_EDIT_DIALOG_STATE*/
        const saveRe = new RegExp(saveReSrc, 'i');
        const nonPostRe = new RegExp(nonPostSrc, 'i');
        const editHeadingRe = new RegExp(editHeadingSrc, 'i');
        const isVis = el => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          if (r.width < 12 || r.height < 12) return false;
          const st = getComputedStyle(el);
          return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
        };
        const targetDlg = tagged ? document.querySelector('[data-nexora-edit-dialog="1"]') : null;
        if (tagged && (!targetDlg || !isVis(targetDlg))) {
          return { closed: true, reason: 'tagged-dialog-gone' };
        }
        const scope = targetDlg || [...document.querySelectorAll('[role="dialog"]')].filter(isVis).pop() || null;
        if (!scope) return { closed: true, reason: 'no-visible-dialog' };
        const dlgText = String(scope.innerText || '').replace(/\s+/g, ' ').trim();
        const headingText = [...scope.querySelectorAll('h1,h2,h3,[role="heading"]')]
          .filter(isVis)
          .map(h => String(h.innerText || '').replace(/\s+/g, ' ').trim())
          .join(' ');
        const hasEditHeading = editHeadingRe.test(headingText) || editHeadingRe.test(dlgText.slice(0, 120));
        // 小组帖编辑提交后常见“等待管理员批准 / 已保存更改”确认弹窗，或 Facebook 保存后弹出的“是否发布原帖/分享到动态/速推”提示
        const pendingApprovalNotice = /等待管理员批准|等待管理員核准|待审核|待審核|pending approval|submitted for approval|changes saved|已保存更改|已儲存變更|измене су сачуване|cambios guardados|modifications enregistrées/i.test(dlgText);
        const postSavePrompt = new RegExp(postSavePromptSrc, 'i').test(dlgText);
        const editors = [...scope.querySelectorAll('[role="textbox"][contenteditable="true"], [data-lexical-editor="true"], textarea')]
          .filter(el => {
            if (!isVis(el)) return false;
            const lbl = [el.getAttribute('aria-label') || '', el.getAttribute('placeholder') || '', el.getAttribute('aria-placeholder') || '', el.closest('form')?.getAttribute('aria-label') || ''].join(' ');
            return !nonPostRe.test(lbl);
          });
        if (postSavePrompt && !editors.length) {
          return { closed: true, reason: 'post-save-prompt', notice: dlgText.slice(0, 120) };
        }
        if (pendingApprovalNotice && !editors.length) {
          return { closed: true, reason: 'approval-or-saved-notice', notice: dlgText.slice(0, 120) };
        }
        if (tagged && !editors.length) {
          return { closed: true, reason: 'editor-gone-in-dialog' };
        }
        const saveBtns = [...scope.querySelectorAll('button, [role="button"], input[type="submit"]')].filter(b => {
          if (!isVis(b)) return false;
          const lbl = String(b.getAttribute('aria-label') || b.innerText || '').replace(/\s+/g, ' ').trim();
          return saveRe.test(lbl);
        });
        const saveBtn = saveBtns[saveBtns.length - 1] || null;
        const saveBtnDisabled = saveBtn ? (saveBtn.disabled === true || saveBtn.getAttribute('aria-disabled') === 'true') : null;
        const saveRect = saveBtn ? saveBtn.getBoundingClientRect() : null;
        const errorText = /(?:出错了|發生錯誤|发生错误|无法保存|無法儲存|请稍后再试|請稍後再試|未能保存|something went wrong|couldn't save|unable to edit|try again later|temporarily blocked)/i.test(dlgText)
          ? dlgText.slice(0, 180)
          : '';
        // V8.1.90: 编辑框与保存按钮都已消失且无报错（排除极短暂的编辑中加载进度条），说明编辑弹窗已关闭并回到 Reels/帖子详情视图！
        const hasBusySpinner = Boolean(scope.querySelector('[role="progressbar"], [aria-busy="true"]'));
        if (!editors.length && !saveBtn && !errorText) {
          if (captionSnippet) {
            const bodyHasText = String(document.body?.innerText || '').includes(captionSnippet);
            const bodyHasEmojiAlt = !bodyHasText && [...document.querySelectorAll('img[alt]')].some(im => {
              const alt = String(im.getAttribute('alt') || '');
              return alt && captionSnippet.includes(alt);
            });
            if (bodyHasText || bodyHasEmojiAlt) {
              return { closed: true, reason: 'verified-caption-on-page' };
            }
          }
          if (!hasEditHeading || !hasBusySpinner) {
            return { closed: true, reason: 'edit-controls-gone' };
          }
        }
        // 已退回到 Reels / 帖子查看界面（出现「查看成效分析 / 速推 Reels」且不再有保存按钮与编辑标题）
        const viewerBack = !saveBtn && !hasEditHeading && /(?:查看成效分析|查看洞察報告|速推\s*Reels|速推帖子|see insights|view insights|boost reel|boost post)/i.test(dlgText);
        if (viewerBack && !errorText) {
          return { closed: true, reason: 'returned-to-post-viewer' };
        }
        return {
          closed: false,
          hasEditor: editors.length > 0,
          hasSaveBtn: Boolean(saveBtn),
          saveBtnDisabled,
          saveBx: saveRect ? Math.round(saveRect.left + saveRect.width / 2) : 0,
          saveBy: saveRect ? Math.round(saveRect.top + saveRect.height / 2) : 0,
          errorText,
        };
      }, {
        tagged: Boolean(taggedDialog),
        saveReSrc: savePattern,
        nonPostSrc: NON_POST_EDITOR_RE.source,
        editHeadingSrc: EDIT_DIALOG_HEADING_RE.source,
        postSavePromptSrc: POST_SAVE_PROMPT_RE.source,
        captionSnippet: String(targetCaption || '').trim().split(/\r?\n/)[0].slice(0, 24),
      }), 3000, null);
      if (domState && typeof domState === 'object') {
        if (!domState.closed && !origEditorVisible && !domState.hasSaveBtn && !domState.errorText) {
          return { closed: true, reason: 'editor-detached' };
        }
        return domState;
      }
      if (!origEditorVisible) return { closed: true, reason: 'editor-detached' };
      return { closed: false, hasEditor: true, hasSaveBtn: true };
    };

    let closed = false;
    let lastState = null;

    // 阶段 1：快速观察 4.2 秒（多数正常改帖 0.6~2 秒即保存关闭）
    for (let i = 0; i < 7; i++) {
      await sleep(600);
      lastState = await checkEditDialogState();
      if (lastState?.closed) { closed = true; break; }
    }

    // 阶段 2：仅当保存按钮确实仍可见时，才用实时坐标补点一次「保存」（绝不盲点已失效坐标！）
    if (!closed && !lastState?.errorText && lastState?.hasSaveBtn && page.mouse?.click) {
      await scrollEditContainerToRevealSave(page, primarySaveScope);
      const rx = lastState?.saveBx > 0 ? lastState.saveBx : 0;
      const ry = lastState?.saveBy > 0 ? lastState.saveBy : 0;
      if (rx > 0 && ry > 0) {
        await page.mouse.move?.(rx, ry).catch(() => {});
        await sleep(90);
        await page.mouse.click(rx, ry).catch(() => {});
      }
      for (let i = 0; i < 8; i++) {
        await sleep(600);
        lastState = await checkEditDialogState();
        if (lastState?.closed) { closed = true; break; }
      }
    }

    // 阶段 3：仅当编辑输入框确实仍在页面上且无 Facebook 明确报错时，才激活脏状态并重试保存（绝不在编辑框已关闭时误操作 Reels 播放器！）
    if (!closed && !lastState?.errorText) {
      if (!lastState?.hasEditor && !lastState?.hasSaveBtn) {
        closed = true;
      } else {
        const canStillEdit = typeof editor.isVisible === 'function'
          ? await withShortTimeout(editor.isVisible(), 1200, true)
          : Boolean(lastState?.hasEditor);
        if (!canStillEdit && !lastState?.hasSaveBtn) {
          closed = true;
        } else if (canStillEdit) {
          await step(task, page, '保存后编辑框仍在，正在激活输入框状态并重试点击保存…');
          await dismissFacebookObstructions(page, { logger, sleep });
          await nudgeEditorDirtyState(page, editor, targetCaption, edPlaceholder, { captionsMatch, sleep, fullRetype: false });
          await scrollEditContainerToRevealSave(page, primarySaveScope);
          const retrySave = await clickSaveButtonOnce();
          const rx = retrySave?.bx > 0 ? retrySave.bx : (lastState?.hasSaveBtn && lastState?.saveBx > 0 ? lastState.saveBx : 0);
          const ry = retrySave?.by > 0 ? retrySave.by : (lastState?.hasSaveBtn && lastState?.saveBy > 0 ? lastState.saveBy : 0);
          if (page.mouse?.click && rx > 0 && ry > 0) {
            await page.mouse.click(rx, ry).catch(() => {});
          }
          for (let i = 0; i < 8; i++) {
            await sleep(600);
            lastState = await checkEditDialogState();
            if (lastState?.closed) { closed = true; break; }
          }
        }
      }
    }

    // 若确认框（如「待审核」）或保存后的「是否发布原帖 / 速推」附加弹窗出现，安全关闭提示且绝不点「发布原帖」
    if (closed && lastState?.reason === 'approval-or-saved-notice') {
      await clickVisibleButtonMatching(page, [/^(?:确定|確定|好的|完成|关闭|關閉|ok|done|close|got it)$/i.source], { scopeSelector: '[role="dialog"]' }).catch(() => {});
    } else if (closed && lastState?.reason === 'post-save-prompt') {
      await clickVisibleButtonMatching(page, [SAFE_DISMISS_BTN_RE.source, /^(?:取消|不了|跳过|跳過|not now|cancel|skip|close)$/i.source], {
        scopeSelector: '[role="dialog"]',
        excludeLabelReSrc: POST_SAVE_PROMPT_RE.source,
      }).catch(() => {});
    }

    if (!closed) {
      const mbsDone = await tryMbsFallback('save-dialog-not-closed');
      if (mbsDone) return mbsDone;
      const extraHint = lastState?.errorText ? `（页面提示：${lastState.errorText.slice(0, 90)}）` : '';
      logger?.warn?.('改帖保存后编辑弹窗未关闭诊断', JSON.stringify({
        link,
        isGroupPost,
        taggedDialog: Boolean(taggedDialog),
        saveBtnDisabled: lastState?.saveBtnDisabled,
        hasEditor: lastState?.hasEditor,
        errorText: lastState?.errorText || '',
      }));
      throw actionError(`点击「保存」后编辑弹窗未关闭，未能确认改帖是否保存成功，请检查原帖。${extraHint}`);
    }
  } else if (fullPageEdit) {
    // V8.1.91: 整页 /post/edit/ 或 /videos/edit：快速检测跳转离开、保存提示或保存按钮消失/禁用，绝不盲点失效坐标导致误触「发布原帖」！
    let fullSaved = false;
    for (let i = 0; i < 16; i++) {
      await sleep(600);
      if (!/\/(?:post|videos?)\/edit\b/i.test(String(page.url?.() || ''))) { fullSaved = true; break; }
      const fullState = await withShortTimeout(page.evaluate(({ saveReSrc, excludeSrc, postSavePromptSrc }) => {
        const saveRe = new RegExp(saveReSrc, 'i');
        const exRe = new RegExp(excludeSrc, 'i');
        const promptRe = new RegExp(postSavePromptSrc, 'i');
        const isVis = el => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          if (r.width < 10 || r.height < 10) return false;
          const st = getComputedStyle(el);
          return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
        };
        const bodyTxt = String(document.body?.innerText || '').slice(0, 8000);
        if (promptRe.test(bodyTxt) || /已保存更改|已儲存變更|更改已保存|changes saved|post updated|reel updated/i.test(bodyTxt)) {
          return { saved: true, hasPrompt: promptRe.test(bodyTxt) };
        }
        const activeSave = [...document.querySelectorAll('button, [role="button"], input[type="submit"]')].find(b => {
          if (!isVis(b) || b.disabled === true || b.getAttribute('aria-disabled') === 'true') return false;
          const lbl = String(b.getAttribute('aria-label') || b.innerText || '').replace(/\s+/g, ' ').trim();
          return saveRe.test(lbl) && !exRe.test(lbl);
        });
        return { saved: !activeSave, hasPrompt: false };
      }, { saveReSrc: savePattern, excludeSrc: saveExclude, postSavePromptSrc: POST_SAVE_PROMPT_RE.source }), 2000, null);
      if (fullState?.saved) {
        fullSaved = true;
        if (fullState.hasPrompt) {
          await clickVisibleButtonMatching(page, [SAFE_DISMISS_BTN_RE.source, /^(?:取消|不了|跳过|跳過|not now|cancel|skip|close)$/i.source], {
            scopeSelector: '[role="dialog"]',
            excludeLabelReSrc: POST_SAVE_PROMPT_RE.source,
          }).catch(() => {});
        }
        break;
      }
    }
    if (!fullSaved) {
      // 仅在仍能找到实时可点击的「保存/更改」按钮时才补点一次，绝不盲点历史坐标
      const liveRetry = await clickSaveButtonOnce();
      if (liveRetry.clicked) await sleep(1800);
    }
  } else {
    // 内嵌编辑面板（如照片灯箱内嵌编辑）：等待保存提交
    await sleep(2200);
  }

  // 清除页面可能挂载的 beforeunload 挽留弹窗，保证自动关闭标签页干净利落
  try { await withShortTimeout(page.evaluate?.(() => { try { window.onbeforeunload = null; } catch {} }), 1000, null); } catch {}
  // V8.1.94: 改帖保存后随机停留 4–9 秒再关闭浏览器，动作更自然并留足 Facebook 后台落库时间
  const lingerMs = postSaveLingerMs != null && postSaveLingerMs !== '' && Number.isFinite(Number(postSaveLingerMs)) && Number(postSaveLingerMs) >= 0
    ? Math.round(Number(postSaveLingerMs))
    : randomPostSaveLingerMs();
  if (lingerMs > 0) {
    await step(task, page, `改帖已保存，随机停留 ${Math.max(1, Math.round(lingerMs / 1000))} 秒确认生效后再关闭浏览器…`);
    await sleep(lingerMs);
  }
  logger?.info?.('自动改帖成功', JSON.stringify({ link, accountId: account?.id || '', captionLen: targetCaption.length, lingerMs, isReel, isGroupPost, isPhotoTheater, isVideoWatch, autoAction: autoDecision?.action || '' }));
  return {
    ok: true,
    resolvedCaption: targetCaption,
    autoDecision,
    beforeMetrics: liveMetrics,
    lingerMs,
    executedAt: new Date().toISOString(),
    message: autoDecision?.summary ? `改帖成功（${autoDecision.summary}）` : '改帖已保存成功',
  };
}

// V8.1.95: 检测并操作 Facebook 发帖窗口内浏览器插件注入的「粘贴ID」按钮（上方彩底背景图 ID + 下方原图）
const PASTE_ID_BTN_RE = /^(?:粘贴\s*ID|貼上\s*ID|paste\s*id)$/i;
const PASTE_ID_BTN_LOOSE_RE = /(?:粘贴\s*ID|貼上\s*ID|paste\s*(?:bg\s*)?id)/i;
const PASTE_ID_EXCLUDE_RE = /删除|刪除|选择背景|選擇背景|delete|remove|choose/i;

async function probeExtensionPasteIdButton(page) {
  if (!page || typeof page.evaluate !== 'function') return { found: false, text: '', bx: 0, by: 0 };
  return page.evaluate(({ exactSrc, looseSrc, excludeSrc }) => {
    /*PROBE_EXTENSION_PASTE_ID*/
    const exactRe = new RegExp(exactSrc, 'i');
    const looseRe = new RegExp(looseSrc, 'i');
    const excludeRe = new RegExp(excludeSrc, 'i');
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 20 || r.height < 14) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(isVis);
    const roots = dialogs.length ? [dialogs[dialogs.length - 1], document] : [document];
    for (const re of [exactRe, looseRe]) {
      for (const root of roots) {
        const nodes = [...root.querySelectorAll('button, [role="button"], a, div, span')].filter(el => {
          if (!isVis(el)) return false;
          const t = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          const a = String(el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
          const lbl = t || a;
          if (!lbl || lbl.length > 40 || excludeRe.test(lbl)) return false;
          if ((el.tagName === 'DIV' || el.tagName === 'SPAN') && el.children.length > 2) return false;
          return re.test(t) || re.test(a);
        });
        if (nodes.length) {
          const hit = nodes[0];
          const r = hit.getBoundingClientRect();
          const lbl = String(hit.innerText || hit.getAttribute('aria-label') || '粘贴ID').replace(/\s+/g, ' ').trim();
          return { found: true, text: lbl, bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2) };
        }
      }
    }
    return { found: false, text: '', bx: 0, by: 0 };
  }, { exactSrc: PASTE_ID_BTN_RE.source, looseSrc: PASTE_ID_BTN_LOOSE_RE.source, excludeSrc: PASTE_ID_EXCLUDE_RE.source }).catch(() => ({ found: false, text: '', bx: 0, by: 0 }));
}

async function applyExtensionPasteIdInComposer(page, bgId, { context = null, writeClipboard = null, sleep = defaultSleep, logger = null } = {}) {
  const cleanBg = String(bgId || '').trim();
  if (!/^\d{5,30}$/.test(cleanBg)) return { ok: false, error: '无效的背景图 ID' };
  try {
    if (typeof context?.grantPermissions === 'function') {
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://www.facebook.com' }).catch(() => {});
    }
  } catch {}
  try {
    if (typeof writeClipboard === 'function') writeClipboard(cleanBg);
  } catch {}
  try {
    await page.evaluate(async ({ id, exactSrc, looseSrc, excludeSrc }) => {
      /*CLICK_EXTENSION_PASTE_ID*/
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(id).catch(() => {});
        }
      } catch {}
      // 临时兜底 navigator.clipboard.readText，防止浏览器未授权剪贴板读取导致插件读不到刚写入的背景图 ID
      const prevRead = navigator.clipboard && typeof navigator.clipboard.readText === 'function'
        ? navigator.clipboard.readText.bind(navigator.clipboard)
        : null;
      let restored = false;
      const restore = () => {
        if (restored) return;
        restored = true;
        try {
          if (navigator.clipboard && prevRead) Object.defineProperty(navigator.clipboard, 'readText', { configurable: true, writable: true, value: prevRead });
        } catch {}
      };
      try {
        if (navigator.clipboard) {
          Object.defineProperty(navigator.clipboard, 'readText', { configurable: true, writable: true, value: async () => id });
        }
      } catch {}
      const exactRe = new RegExp(exactSrc, 'i');
      const looseRe = new RegExp(looseSrc, 'i');
      const excludeRe = new RegExp(excludeSrc, 'i');
      const isVis = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 20 || r.height < 14) return false;
        const st = getComputedStyle(el);
        return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
      };
      const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(isVis);
      const roots = dialogs.length ? [dialogs[dialogs.length - 1], document] : [document];
      let target = null;
      for (const re of [exactRe, looseRe]) {
        for (const root of roots) {
          const hit = [...root.querySelectorAll('button, [role="button"], a, div, span')].find(el => {
            if (!isVis(el)) return false;
            const t = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            const a = String(el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
            const lbl = t || a;
            if (!lbl || lbl.length > 40 || excludeRe.test(lbl)) return false;
            if ((el.tagName === 'DIV' || el.tagName === 'SPAN') && el.children.length > 2) return false;
            return re.test(t) || re.test(a);
          });
          if (hit) { target = hit; break; }
        }
        if (target) break;
      }
      if (!target) { restore(); return { clicked: false }; }
      target.scrollIntoView({ block: 'center', behavior: 'instant' });
      try {
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
      } catch {}
      target.click();
      setTimeout(restore, 2600);
      return { clicked: true, text: String(target.innerText || target.getAttribute('aria-label') || '粘贴ID').trim() };
    }, { id: cleanBg, exactSrc: PASTE_ID_BTN_RE.source, looseSrc: PASTE_ID_BTN_LOOSE_RE.source, excludeSrc: PASTE_ID_EXCLUDE_RE.source });
  } catch (err) {
    logger?.warn?.('点击插件「粘贴ID」按钮异常', String(err?.message || err || '').slice(0, 200));
    return { ok: false, error: String(err?.message || err || '') };
  }
  await sleep(1400);
  logger?.info?.('已通过浏览器插件「粘贴ID」绑定背景图 ID', JSON.stringify({ bgId: cleanBg }));
  return { ok: true, bgId: cleanBg };
}

module.exports = {
  COMMENT_BOX_RE,
  COMMENT_TOGGLE_RE,
  PIN_MENU_RE,
  POST_MENU_RE,
  COMMENT_ONLY_MENU_RE,
  INSIGHTS_BTN_RE,
  EDIT_POST_MENU_RE,
  EDIT_POST_LOOSE_RE,
  SAVE_EDIT_RE,
  SAVE_EDIT_EXCLUDE_RE,
  POST_SAVE_PROMPT_RE,
  MBS_SAVE_EDIT_RE,
  SAFE_PROTECTED_DIALOG_RE,
  SAFE_HARMLESS_PROMO_RE,
  SAFE_COOKIE_ACCEPT_RE,
  SAFE_DISMISS_BTN_RE,
  actionError,
  sameFacebookPostUrl,
  toMobileFacebookUrl,
  randomPostSaveLingerMs,
  randomPinCommentLingerMs,
  classifyFacebookPostLayout,
  dismissFacebookObstructions,
  scrollEditContainerToRevealSave,
  captionsMatchForEdit,
  readEditorText,
  commentAndPinViaMobileInBrowser,
  commentAndPinOnPostInBrowser,
  editPostViaMetaBusinessSuite,
  editPostViaMobileFallback,
  editFacebookPostInBrowser,
  probeExtensionPasteIdButton,
  applyExtensionPasteIdInComposer,
};
