import crypto from 'node:crypto';

/** TOTP (RFC 6238) : HMAC-SHA1, pas de 30 s, 6 chiffres — compatible Google Authenticator, Authy, 1Password, Bitwarden… */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32(buf: Buffer): string {
  let bits = 0, value = 0, out = '';
  for (const b of buf) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function unbase32(s: string): Buffer {
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const c of s.replace(/=+$/, '').toUpperCase()) {
    const i = ALPHABET.indexOf(c);
    if (i < 0) throw new Error('Secret invalide');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

export const newSecret = () => base32(crypto.randomBytes(20));

export function codeAt(secret: string, step: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', unbase32(secret)).update(msg).digest();
  const o = h[h.length - 1]! & 15;
  const n = ((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!;
  return String(n % 1_000_000).padStart(6, '0');
}

/** Dernier pas accepté par utilisateur : un même code ne peut pas servir deux fois (rejeu). */
const lastStep = new Map<number, number>();

/** Retourne le pas validé (pour mémoriser le rejeu) ou null. Tolérance ±1 pas (±30 s) pour les horloges décalées. */
export function verifyTotp(userId: number, secret: string, code: string, now = Date.now()): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  const step = Math.floor(now / 30_000);
  for (const s of [step, step - 1, step + 1]) {
    const expected = codeAt(secret, s);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(code))) {
      if ((lastStep.get(userId) ?? -1) >= s) return false;
      lastStep.set(userId, s);
      return true;
    }
  }
  return false;
}

export const otpauthUri = (secret: string, account: string, issuer = 'Farbound Panel') =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;

// ---- Codes de secours : 10 codes à usage unique, stockés hachés ----
const sha = (s: string) => crypto.createHash('sha256').update(s.trim().toLowerCase()).digest('hex');
export function newRecoveryCodes(): { plain: string[]; hashed: string[] } {
  const plain = Array.from({ length: 10 }, () => { const h = crypto.randomBytes(5).toString('hex'); return `${h.slice(0, 5)}-${h.slice(5)}`; });
  return { plain, hashed: plain.map(sha) };
}
/** Si le code de secours est valide, retourne la liste sans lui ; sinon null. */
export function consumeRecovery(hashedList: string[], code: string): string[] | null {
  const h = sha(code);
  return hashedList.includes(h) ? hashedList.filter((x) => x !== h) : null;
}
