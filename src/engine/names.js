'use strict';
// 파일 이름 관련 규칙: 한글 인코딩 복원, 중복 이름 번호 붙이기, 분할/압축파일 판별
const path = require('path');
const fs = require('fs/promises');

const ARCHIVE_EXT = new Set(('zip 7z rar tar gz tgz bz2 tbz2 tbz xz txz zst tzst lzma z cab iso dmg lzh lha arj wim ' +
  'jar apk cbz cbr cb7 deb rpm cpio xar 001').split(' '));
const TAR_PIPE = /\.(tar\.(gz|bz2|xz|zst|lzma|z)|tgz|tbz2?|txz|tzst)$/i;

const extOf = (p) => path.extname(p).slice(1).toLowerCase();
const isTarPipe = (p) => TAR_PIPE.test(p);

/** 분할 압축의 두 번째 이후 조각인지 (첫 조각만 열면 나머지는 엔진이 이어 읽음) */
function isLaterVolume(p) {
  const n = path.basename(p).toLowerCase();
  let m;
  if ((m = n.match(/\.part(\d+)\.rar$/))) return Number(m[1]) > 1;
  if ((m = n.match(/\.(\d{3,})$/))) return Number(m[1]) > 1;
  return /\.(r|z)\d{2,}$/.test(n);
}
const isArchive = (p) => ARCHIVE_EXT.has(extOf(p)) && !isLaterVolume(p);

function archiveStem(p) {
  let n = path.basename(p).replace(/\.\d{3,}$/, '').replace(/\.part\d+\.rar$/i, '');
  if (TAR_PIPE.test(n)) return n.replace(TAR_PIPE, '');
  const ext = extOf(n);
  return ARCHIVE_EXT.has(ext) ? n.slice(0, -(ext.length + 1)) : n;
}

/**
 * 맥용 7-Zip은 UTF-8이 아닌 이름의 바이트 0x80~0xFF를 U+EF80~U+EFFF로 바꿔 내보낸다.
 * 이를 원래 바이트로 되돌린 뒤 한국어(CP949)로 해석해 깨진 한글을 복원한다.
 */
function decodeLegacy(name) {
  if (!/[\uEF80-\uEFFF]/.test(name)) return name;
  const bytes = [];
  for (const ch of name) {
    const c = ch.codePointAt(0);
    if (c >= 0xef80 && c <= 0xefff) bytes.push(c - 0xef00);
    else bytes.push(...Buffer.from(ch, 'utf8'));
  }
  try { return new TextDecoder('euc-kr', { fatal: true }).decode(Uint8Array.from(bytes)); } catch { return name; }
}

/** 표시·저장용 이름: 한글 복원 + 자소 분리(NFD) 결합 */
const cleanName = (name) => decodeLegacy(name).normalize('NFC');
/** 이름 비교용 키: 맥/윈도우 모두 대소문자를 구분하지 않으므로 소문자로 통일 */
const nameKey = (name) => name.replace(/\\/g, '/').normalize('NFC').toLowerCase();

/** photo.jpg, 2 -> photo_2.jpg (너무 긴 이름은 본문을 줄임) */
function numbered(name, n) {
  const { name: stem, ext } = path.parse(name);
  const tail = `_${n}${ext}`;
  return stem.slice(0, Math.max(1, 255 - tail.length)) + tail;
}

/**
 * 디스크가 거부하는 이름을 저장 가능한 이름으로 바꾼다.
 * 맥(APFS)은 유니코드에 배정되지 않은 문자와 255자를 넘는 이름을 거부한다.
 */
function safePath(rel) {
  return rel.split('/').map((c) => {
    const s = c.replace(/[\p{Cn}\p{Cs}\p{Cc}]/gu, '_');
    if (s.length <= 255) return s;
    const { name, ext } = path.parse(s);
    return name.slice(0, Math.max(1, 255 - ext.length)) + ext;
  }).join('/');
}

const isJunk = (rel) => /(^|\/)(__MACOSX(\/|$)|\.DS_Store$|Thumbs\.db$)/i.test(rel);

/**
 * 윈도우 전용: UTF-8 표시가 없는 zip의 이름이 실제로 UTF-8(맥에서 만든 것)인지
 * CP949(한국어 윈도우)인지 판별해 7z.exe에 알려줄 코드페이지를 돌려준다. 해당 없으면 null.
 */
async function sniffZipCodepage(file) {
  if (!/\.(zip|jar|cbz)$/i.test(file)) return null;
  const fh = await fs.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const read = async (len, pos) => {
      const b = Buffer.alloc(len);
      const { bytesRead } = await fh.read(b, 0, len, pos);
      return b.subarray(0, bytesRead);
    };
    const tailPos = Math.max(0, size - 65557);
    const tail = await read(size - tailPos, tailPos);
    const e = tail.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
    if (e < 0) return null;
    let cdSize = tail.readUInt32LE(e + 12);
    let cdPos = tail.readUInt32LE(e + 16);
    if ((cdPos === 0xffffffff || cdSize === 0xffffffff) && e >= 20) {
      const z64 = await read(56, Number(tail.readBigUInt64LE(e - 20 + 8)));
      cdSize = Number(z64.readBigUInt64LE(40));
      cdPos = Number(z64.readBigUInt64LE(48));
    }
    if (cdSize > 256 * 1024 * 1024) return null;
    const cd = await read(cdSize, cdPos);
    const utf8 = new TextDecoder('utf-8', { fatal: true });
    const cp949 = new TextDecoder('euc-kr', { fatal: true });
    const fits = (d, raw) => { try { d.decode(raw); return true; } catch { return false; } };
    let any = false;
    let isUtf8 = true;
    let isCp949 = true;
    for (let i = 0; i + 46 <= cd.length && cd.readUInt32LE(i) === 0x02014b50;) {
      const n = cd.readUInt16LE(i + 28);
      const raw = cd.subarray(i + 46, i + 46 + n);
      if (!(cd.readUInt16LE(i + 8) & 0x800) && raw.some((b) => b > 0x7f)) {
        any = true;
        isUtf8 &&= fits(utf8, raw);
        isCp949 &&= fits(cp949, raw);
      }
      i += 46 + n + cd.readUInt16LE(i + 30) + cd.readUInt16LE(i + 32);
    }
    if (!any) return null;
    return isUtf8 ? 65001 : isCp949 ? 949 : null;
  } catch { return null; } finally { await fh.close(); }
}

module.exports = { isArchive, isLaterVolume, isTarPipe, archiveStem, decodeLegacy, cleanName, nameKey, numbered, safePath, isJunk, sniffZipCodepage };
