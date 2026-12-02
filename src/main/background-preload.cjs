'use strict';
// Isolated preload for the third-party background picker window.
// Deliberately does NOT expose any IPC bridge to the page's main world:
// only real hardware user clicks (event.isTrusted === true) can report a
// selected background ID to the main process.
const {ipcRenderer}=require('electron');
let lastSentId='',lastSentAt=0;
function extractImageUrl(el){
  if(!el)return '';
  try{
    const imgs=el.querySelectorAll('img[src]');
    if(imgs.length===1&&/^https:\/\//i.test(imgs[0].src))return imgs[0].src;
    const bg=getComputedStyle(el).backgroundImage||'';
    const match=bg.match(/^url\(["']?(https:[^"')]+)["']?\)$/);
    if(match)return match[1];
  }catch{}
  return '';
}
function findBackgroundFromNode(node){
  if(!node||typeof node.closest!=='function')return null;
  const host=node.closest('[data-id],[data-background-id]');
  if(host){
    const id=String(host.getAttribute('data-id')||host.getAttribute('data-background-id')||'').trim();
    if(/^\d{5,30}$/.test(id))return {id,url:extractImageUrl(host)};
  }
  const btn=node.closest('button,a,[role="button"],[data-clipboard-text]');
  if(btn){
    const clip=String(btn.getAttribute('data-clipboard-text')||btn.dataset?.id||'').trim();
    if(/^\d{5,30}$/.test(clip))return {id:clip,url:extractImageUrl(btn.parentElement)};
  }
  return null;
}
window.addEventListener('DOMContentLoaded',()=>{
  document.addEventListener('click',event=>{
    if(!event||event.isTrusted!==true)return;
    const found=findBackgroundFromNode(event.target);
    if(!found)return;
    const now=Date.now();
    if(found.id===lastSentId&&now-lastSentAt<1200)return;
    lastSentId=found.id;lastSentAt=now;
    ipcRenderer.send('muse:background-selected',{id:found.id,url:found.url||''});
  },true);
},{once:true});
