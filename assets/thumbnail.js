'use strict';
window.makeVideoThumbnail=src=>new Promise((resolve,reject)=>{
  const safeSrc=String(src||'');
  if(!/^muse:\/\/media\/[a-f0-9]{64}$/.test(safeSrc)){reject(Error('视频资源地址无效'));return;}
  const video=document.createElement('video');video.crossOrigin='anonymous';video.muted=true;video.preload='auto';
  let done=false;
  const finish=(fn,value)=>{if(done)return;done=true;clearTimeout(timer);video.onerror=video.onloadeddata=video.onseeked=null;video.removeAttribute('src');video.load();video.remove();fn(value);};
  const timer=setTimeout(()=>finish(reject,Error('视频解码超时，素材已保留')),20000);
  const draw=()=>{if(!video.videoWidth||!video.videoHeight)return;const canvas=document.createElement('canvas'),scale=Math.min(1,900/video.videoWidth,900/video.videoHeight);canvas.width=Math.max(1,Math.round(video.videoWidth*scale));canvas.height=Math.max(1,Math.round(video.videoHeight*scale));canvas.getContext('2d').drawImage(video,0,0,canvas.width,canvas.height);try{finish(resolve,canvas.toDataURL('image/jpeg',0.85));}catch(e){finish(reject,e);}};
  video.onerror=()=>finish(reject,Error('当前视频编码无法生成预览，可使用 Drive 缩略图或转换成 MP4'));
  video.onloadeddata=()=>{if(Number.isFinite(video.duration)&&video.duration>1){video.onseeked=draw;video.currentTime=Math.min(1,video.duration*0.1);}else draw();};
  document.body.append(video);video.src=safeSrc;
});
