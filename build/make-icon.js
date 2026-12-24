// 아이콘 PNG 생성: npm run icon
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');
// 겹친 두 장이 지퍼로 하나가 되는 모양
const teeth = Array.from({ length: 7 }, (_, i) => `<rect x="${i % 2 ? 512 : 456}" y="${250 + i * 44}" width="56" height="26" rx="6" fill="#fff"/>`).join('');
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
<rect x="100" y="100" width="824" height="824" rx="186" fill="#b3245a"/>
<rect x="250" y="226" width="430" height="500" rx="52" fill="#e58bac"/>
<rect x="318" y="226" width="456" height="572" rx="52" fill="#7d1239"/>
${teeth}
<rect x="452" y="566" width="120" height="150" rx="34" fill="#ffd37a"/><rect x="490" y="628" width="44" height="54" rx="16" fill="#7d1239"/>
</svg>`;
app.whenReady().then(async () => {
  const w = new BrowserWindow({ width: 1024, height: 1024, show: false, frame: false, transparent: true, webPreferences: { offscreen: true } });
  await w.loadURL('data:text/html,' + encodeURIComponent('<body style="margin:0;background:transparent"></body>'));
  const url = await w.webContents.executeJavaScript(`new Promise(r=>{const i=new Image();i.onload=()=>{const c=document.createElement('canvas');c.width=c.height=1024;c.getContext('2d').drawImage(i,0,0);r(c.toDataURL('image/png'))};i.src='data:image/svg+xml,'+encodeURIComponent(${JSON.stringify(svg)})})`);
  fs.writeFileSync(path.join(__dirname, 'icon.png'), Buffer.from(url.split(',')[1], 'base64'));
  app.quit();
});
