import { timingSafeEqual } from 'node:crypto';
export function equalSecret(a,b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !b) return false;
  const x=Buffer.from(a), y=Buffer.from(b);
  return x.length===y.length && timingSafeEqual(x,y);
}
export function normalizePhone(value) {
  if (typeof value !== 'string' && typeof value !== 'number') throw Error('Invalid phone number');
  const raw=String(value).trim();
  if (!/^\+?[\d\s()-]+$/.test(raw)) throw Error('Invalid phone number');
  let n=raw.replace(/\D/g,'');
  if (!raw.startsWith('+') && n.length===10) {
    if (!/^[6-9]/.test(n)) throw Error('Invalid Indian mobile number');
    n='91'+n;
  }
  if (!/^[1-9]\d{7,14}$/.test(n)) throw Error('Invalid phone number');
  return n;
}
export function parseMessage(body) {
  const phone=normalizePhone(body.phone ?? body.number);
  const message=body.message ?? '';
  if (typeof message!=='string' || message.length>16000) throw Error('Invalid message');
  if (!body.fileBase64) {
    if (!message.trim()) throw Error('Message or PDF required');
    return {phone,content:{text:message}};
  }
  if (typeof body.fileBase64!=='string') throw Error('Invalid PDF');
  const encoded=body.fileBase64.replace(/^data:application\/pdf;base64,/i,'').replace(/\s/g,'');
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length%4===1) throw Error('Invalid PDF base64');
  const document=Buffer.from(encoded,'base64');
  if (document.length>15*1024*1024 || document.subarray(0,5).toString()!=='%PDF-') throw Error('Invalid PDF or file exceeds 15 MB');
  const fileName=String(body.fileName || 'Fee_Receipt.pdf').replace(/[^\p{L}\p{N}._ -]/gu,'_').slice(0,120);
  return {phone,content:{document,mimetype:'application/pdf',fileName,caption:message}};
}
export function disconnectAction(code) {
  if ([401,403,411,440].includes(code)) return 'stop';
  return 'retry';
}
export function retryDelay(attempt) { return Math.min(60000, 3000*2**Math.min(attempt,5)); }
