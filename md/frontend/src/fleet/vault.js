// Bản xem online CÓ ĐĂNG NHẬP nhưng không có server (build với VITE_VAULT=1): toàn bộ dữ liệu
// đóng gói + link Google Sheet được build_cloud_zip.py mã hoá AES-256-GCM vào /vault.bin, khoá
// sinh từ tên đăng nhập + mật khẩu (PBKDF2-SHA256). Đăng nhập = giải mã được vault; sai thông
// tin thì không giải mã được — người không có mật khẩu chỉ tải về được dữ liệu đã mã hoá.
const SESSION_KEY = 'fleet_vault_session';
const WRONG_CREDENTIALS = 'Sai tên đăng nhập hoặc mật khẩu!';

const encoder = new TextEncoder();
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));

let vaultFiles = null;

function loadVaultFiles() {
  if (!vaultFiles) {
    vaultFiles = Promise.all([
      fetch('/vault.json', { cache: 'no-store' }).then((r) => r.json()),
      fetch('/vault.bin', { cache: 'no-store' }).then((r) => r.arrayBuffer()),
    ]);
    vaultFiles.catch(() => (vaultFiles = null));
  }
  return vaultFiles;
}

async function decryptWith(key) {
  const [meta, ciphertext] = await loadVaultFiles();
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(meta.iv) }, key, ciphertext);
  const stream = new Blob([plain]).stream().pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(stream).text());
}

/** Trả về { username, sheetUrl, snapshot } nếu đúng tài khoản, ngược lại ném lỗi. */
export async function unlockVault(username, password) {
  const [meta] = await loadVaultFiles();
  const salt = new Uint8Array([...fromB64(meta.salt), ...encoder.encode(username)]);
  const baseKey = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: meta.iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    true,
    ['decrypt'],
  );
  let data;
  try {
    data = await decryptWith(key);
  } catch {
    throw new Error(WRONG_CREDENTIALS);
  }
  // Giữ khoá trong sessionStorage (mất khi đóng tab) để F5 không phải đăng nhập lại.
  sessionStorage.setItem(SESSION_KEY, JSON.stringify({ username, key: toB64(await crypto.subtle.exportKey('raw', key)) }));
  return { username, ...data };
}

/** Khôi phục phiên trong tab hiện tại (sau F5); null nếu chưa đăng nhập. */
export async function restoreVault() {
  try {
    const stored = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
    if (!stored) return null;
    const key = await crypto.subtle.importKey('raw', fromB64(stored.key), 'AES-GCM', false, ['decrypt']);
    return { username: stored.username, ...(await decryptWith(key)) };
  } catch {
    sessionStorage.removeItem(SESSION_KEY);
    return null;
  }
}

export function forgetVault() {
  sessionStorage.removeItem(SESSION_KEY);
}
