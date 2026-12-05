import { escapeHtmlAttribute } from '@/domain/forum/html';
import { isLinuxDoPacketCover, LINUX_DO_PACKET_ORIGIN } from '@/domain/forum/linuxDoPacket';

export interface DisplayedPacketCover {
  cover: string;
  readPng(signal: AbortSignal): Promise<string>;
}

export const MAX_PACKET_PNG_CHARACTERS = 24 * 1024 * 1024;

// Chromium owns the credentials. Native callers only receive display or identity status.
const sessionScript = `
const report=(status)=>window.ReactNativeWebView.postMessage(status);
async function readWithTimeout(url, options, milliseconds, read){
  const abort=new AbortController();
  const timer=setTimeout(()=>abort.abort(),milliseconds);
  try{
    const response=await fetch(url,{...options,cache:'no-store',redirect:'error',signal:abort.signal});
    if(!response.ok)throw Error('http:'+response.status);
    return await read(response);
  }
  finally{clearTimeout(timer);}
}
async function packetIdentity(viewer){
  const session=await readWithTimeout('/api/session',{credentials:'same-origin'},5000,response=>response.json());
  if(session.user===null)return 'anonymous';
  const username=session.user?.username;
  return viewer && typeof username==='string' && username.toLowerCase()===viewer.toLowerCase()?'matching':'mismatch';
}`;

export function packetSessionDocument(username: string) {
  return {
    baseUrl: LINUX_DO_PACKET_ORIGIN + '/.wz-packet-session',
    html: `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'self'; script-src 'nonce-wzPacketCover'; base-uri 'none'; form-action 'none'">
<body data-viewer="${escapeHtmlAttribute(username)}"><script nonce="wzPacketCover">${sessionScript}
packetIdentity(document.body.dataset.viewer).then(report,error=>report(/^http:[45][0-9]{2}$/.test(error.message)?error.message:'error'));
</script></body>`
  };
}

// The session stays in Chromium. A requested save exports only pixels of the displayed image.
export function packetCoverDocument(cover: string, username: string) {
  if (!isLinuxDoPacketCover(cover)) throw new Error('红包封面地址无效');
  return {
    baseUrl: LINUX_DO_PACKET_ORIGIN + '/',
    html: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' blob:; connect-src 'self'; style-src 'unsafe-inline'; script-src 'nonce-wzPacketCover'; frame-src 'none'; base-uri 'none'; form-action 'none'">
<style>html,body,img{margin:0;width:100%;height:100%;overflow:hidden}img:not([hidden]){display:block;object-fit:contain}</style></head>
<body><img hidden alt="红包封面" data-cover="${escapeHtmlAttribute(cover)}" data-viewer="${escapeHtmlAttribute(username)}">
<script nonce="wzPacketCover">
${sessionScript}
let image=document.querySelector('img');
const {cover,viewer}=image.dataset;
let generation=0, displayedBlob, displayedPersonal=false;
// Use the site's own reduced-motion styles when replacing a cover already on screen.
async function withoutReplay(svg){
  const source=await svg.text();
  const doc=new DOMParser().parseFromString(source,'image/svg+xml');
  if(doc.documentElement.localName!=='svg')return svg;
  let changed=false;
  for(const style of doc.getElementsByTagNameNS('http://www.w3.org/2000/svg','style')){
    const css=style.textContent;
    const quiet=css.replace(/@media\\s*\\(\\s*prefers-reduced-motion\\s*:\\s*reduce\\s*\\)(?=\\s*\\{)/g,'@media all');
    if(quiet===css)continue;
    style.textContent=quiet;
    changed=true;
  }
  return changed?new Blob([new XMLSerializer().serializeToString(doc)],{type:'image/svg+xml'}):svg;
}
async function showCover(){
  const version=++generation;
  let personal=false;
  if(viewer){
    try{personal=await packetIdentity(viewer)==='matching';}catch{}
  }
  if(version!==generation)return;
  if(displayedPersonal && !personal)image.hidden=true;
  const replaceVisible=!image.hidden && displayedPersonal===personal;
  const next=version===1?image:document.createElement('img');
  next.alt='红包封面';
  let blob;
  const failed=()=>{if(blob)URL.revokeObjectURL(blob);if(version===generation && image.hidden)report('error');};
  next.onerror=failed;
  next.onload=()=>{
    if(version!==generation){if(blob)URL.revokeObjectURL(blob);return;}
    next.hidden=false;
    if(next!==image)image.replaceWith(next);
    image=next;
    if(displayedBlob)URL.revokeObjectURL(displayedBlob);
    displayedBlob=blob;
    displayedPersonal=personal;
    report('displayed');
  };
  if(personal && version===1){next.src=cover;return;}
  try{
    const svg=await readWithTimeout(cover,{credentials:personal?'same-origin':'omit',headers:{Accept:'image/svg+xml,image/*;q=0.8'}},10000,async response=>{
      if(response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='image/svg+xml')throw Error();
      const received=await response.blob();
      return replaceVisible?withoutReplay(received):received;
    });
    if(version===generation)next.src=blob=URL.createObjectURL(svg);
  }catch{failed();}
}
document.addEventListener('message',event=>{
  const command=event.data;
  if(command==='refresh'){void showCover();return;}
  if(typeof command!=='string' || !/^packet-save-[0-9]+$/.test(command))return;
  try{
    if(image.hidden || !image.complete || !image.naturalWidth || !image.naturalHeight)throw Error();
    const width=image.naturalWidth,height=image.naturalHeight;
    const scale=Math.min(1,4096/width,4096/height,Math.sqrt(4194304/(width*height)));
    const canvas=document.createElement('canvas');
    canvas.width=Math.max(1,Math.floor(width*scale));
    canvas.height=Math.max(1,Math.floor(height*scale));
    canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height);
    const png=canvas.toDataURL('image/png');
    if(png.length>${MAX_PACKET_PNG_CHARACTERS} || !png.startsWith('data:image/png;base64,'))throw Error();
    report(command+':'+png);
  }catch{report(command+':error');}
});
showCover();
</script></body></html>`
  };
}
