'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sniff } = require('./media.cjs');

const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const ALLOWED_VIDEO_EXTS = new Set(['.mp4', '.mov', '.m4v', '.webm']);
const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
const MAX_VIDEO_BYTES = 512 * 1024 * 1024;
const MAX_FILES_PER_IMPORT = 100;

function classifyLocalMediaPath(filePath) {
  const raw = String(filePath || '').trim();
  if (!raw) return { ok: false, reason: '文件路径为空' };
  if (/[\x00-\x1f]/.test(raw)) return { ok: false, reason: '文件路径包含非法字符' };
  if (/^(?:\\\\|\/\/)/.test(raw)) return { ok: false, reason: '不支持网络共享路径（UNC）' };
  if (!path.isAbsolute(raw)) return { ok: false, reason: '仅支持绝对文件路径' };
  const ext = path.extname(raw).toLowerCase();
  const kind = ALLOWED_IMAGE_EXTS.has(ext) ? 'image' : (ALLOWED_VIDEO_EXTS.has(ext) ? 'video' : '');
  if (!kind) return { ok: false, reason: `不支持的文件格式（${ext || '无扩展名'}），仅支持 JPG/PNG/WEBP/GIF 图片或 MP4/MOV/WEBM 视频` };
  let stat;
  try {
    stat = fs.statSync(raw);
  } catch {
    return { ok: false, reason: '文件不存在或无法读取' };
  }
  if (!stat.isFile()) return { ok: false, reason: '不是普通文件（请直接拖放图片或视频文件）' };
  if (stat.size <= 0) return { ok: false, reason: '文件为空' };
  const limit = kind === 'video' ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
  if (stat.size > limit) {
    return { ok: false, reason: `文件超过上限（${kind === 'video' ? '512 MB' : '40 MB'}）` };
  }
  return {
    ok: true,
    path: raw,
    name: path.basename(raw),
    size: stat.size,
    ext,
    kind,
  };
}

async function importLocalMediaFiles({
  filePaths = [],
  domain,
  media,
  group = '',
  foreign = '',
  zh = '',
  pinnedComment = '',
  mediaRepeatCount = 1,
  mode = 'separate', // 'separate' | 'combine'
  videoPublishMode = 'video', // 'video' | 'reels'
} = {}) {
  const list = Array.isArray(filePaths) ? filePaths.slice(0, MAX_FILES_PER_IMPORT) : [];
  if (!list.length) throw new Error('请先拖放或选择至少一个本地图片或视频文件。');

  const cleanGroup = String(group || '').trim().slice(0, 40);
  const cleanForeign = String(foreign || '');
  const cleanZh = String(zh || '');
  const cleanPinned = String(pinnedComment || '').replace(/\r\n/g, '\n').trim().slice(0, 4000);
  const repeatNum = Math.min(10, Math.max(1, Math.trunc(Number(mediaRepeatCount) || 1)));
  const vidMode = videoPublishMode === 'reels' ? 'reels' : 'video';

  const savedImages = [];
  const savedVideos = [];
  const skipped = [];

  for (const rawPath of list) {
    const info = classifyLocalMediaPath(rawPath);
    if (!info.ok) {
      skipped.push({ name: path.basename(String(rawPath || '') || '未知文件'), reason: info.reason });
      continue;
    }
    try {
      const bytes = fs.readFileSync(info.path);
      const detected = sniff(bytes);
      const isImg = detected.mime.startsWith('image/');
      const isVid = detected.mime.startsWith('video/');
      if (!isImg && !isVid) {
        skipped.push({ name: info.name, reason: '文件内容不是受支持的图片或视频' });
        continue;
      }
      const saved = media.saveBuffer(bytes, info.name, detected.mime);
      let thumbId = '';
      try {
        thumbId = await media.thumbnail(saved.id);
      } catch {
        thumbId = isImg ? saved.id : '';
      }
      const entry = {
        id: saved.id,
        mime: detected.mime,
        name: info.name,
        thumbId: thumbId || '',
      };
      if (isVid) savedVideos.push(entry);
      else savedImages.push(entry);
    } catch (err) {
      skipped.push({ name: info.name, reason: String(err?.message || err || '读取失败').slice(0, 120) });
    }
  }

  const rowsToCreate = [];
  if (mode === 'combine' && savedImages.length > 0) {
    const first = savedImages[0];
    const names = savedImages.map(x => x.name).join('、');
    rowsToCreate.push({
      group: cleanGroup,
      foreign: cleanForeign,
      zh: cleanZh,
      pinnedComment: cleanPinned,
      publishMode: cleanForeign.trim() ? 'text_image' : 'image',
      mediaId: first.id,
      mediaIds: savedImages.map(x => x.id),
      mediaMime: first.mime,
      mediaMimes: savedImages.map(x => x.mime),
      thumbMedia: first.thumbId || first.id,
      thumbSource: first.id,
      mediaRepeatCount: repeatNum,
      note: (`本地导入（${savedImages.length} 图）：` + names).slice(0, 300),
    });
  } else {
    for (const img of savedImages) {
      rowsToCreate.push({
        group: cleanGroup,
        foreign: cleanForeign,
        zh: cleanZh,
        pinnedComment: cleanPinned,
        publishMode: cleanForeign.trim() ? 'text_image' : 'image',
        mediaId: img.id,
        mediaIds: [img.id],
        mediaMime: img.mime,
        mediaMimes: [img.mime],
        thumbMedia: img.thumbId || img.id,
        thumbSource: img.id,
        mediaRepeatCount: repeatNum,
        note: ('本地导入：' + img.name).slice(0, 300),
      });
    }
  }

  for (const vid of savedVideos) {
    rowsToCreate.push({
      group: cleanGroup,
      foreign: cleanForeign,
      zh: cleanZh,
      pinnedComment: cleanPinned,
      publishMode: vidMode,
      mediaId: vid.id,
      mediaIds: [vid.id],
      mediaMime: vid.mime,
      mediaMimes: [vid.mime],
      thumbMedia: vid.thumbId || '',
      thumbSource: vid.thumbId ? vid.id : '',
      mediaRepeatCount: 1,
      note: ('本地导入视频：' + vid.name).slice(0, 300),
    });
  }

  if (!rowsToCreate.length) {
    const firstReason = skipped[0]?.reason || '没有受支持的图片或视频文件';
    throw new Error('未能导入任何文件：' + firstReason);
  }

  const created = domain.importEntities('posts', rowsToCreate);
  return {
    count: created.length,
    ids: created.map(x => x.id),
    group: cleanGroup,
    imageCount: savedImages.length,
    videoCount: savedVideos.length,
    skipped,
  };
}

module.exports = {
  ALLOWED_IMAGE_EXTS,
  ALLOWED_VIDEO_EXTS,
  MAX_IMAGE_BYTES,
  MAX_VIDEO_BYTES,
  MAX_FILES_PER_IMPORT,
  classifyLocalMediaPath,
  importLocalMediaFiles,
};
