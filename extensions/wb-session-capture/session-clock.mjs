// Only timing metadata is persisted. A capture is not proof of server import.
export const MAX_AGE_SECONDS = 3600;
const KEYS = ['version', 'captured_at', 'valid_until', 'deadline_kind'];
const CONTEXT = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const timestamp = n => typeof n === 'number' && Number.isFinite(n) && n > 0 && n < 1e12;
export function tokenExpiry(authorization) {
  if (typeof authorization !== 'string' || authorization.length > 8192) return null;
  const parts = authorization.replace(/^Bearer /, '').split('.');
  if (parts.length !== 3 || !parts.every(p => /^[A-Za-z0-9_-]+$/.test(p))) return null;
  try {
    const base = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(base + '='.repeat((4 - base.length % 4) % 4)), c => c.charCodeAt(0));
    const data = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
    return timestamp(data?.exp) ? data.exp : null;
  } catch { return null; }
}
export function makeStamp(snapshot, now = Date.now()) {
  const captured = snapshot?.captured_at;
  if (!Number.isFinite(now) || !timestamp(captured) || captured > now / 1000 + 30)
    throw new Error('WB_CAPTURE_TIME_INVALID');
  const policy = captured + MAX_AGE_SECONDS;
  const exp = tokenExpiry(snapshot.headers?.authorization);
  const until = exp === null ? policy : Math.min(policy, exp - 30);
  if (until <= now / 1000 || until <= captured) throw new Error('WB_CAPTURE_EXPIRED');
  return {version: 1, captured_at: captured, valid_until: until,
    deadline_kind: until < policy ? 'jwt_exp' : 'snapshot_policy'};
}
export function validStamp(s) {
  return s && typeof s === 'object' && !Array.isArray(s) &&
    Object.keys(s).length === KEYS.length && KEYS.every(k => Object.hasOwn(s, k)) &&
    s.version === 1 && timestamp(s.captured_at) && timestamp(s.valid_until) &&
    s.valid_until > s.captured_at && s.valid_until - s.captured_at <= MAX_AGE_SECONDS &&
    ['jwt_exp', 'snapshot_policy'].includes(s.deadline_kind);
}
export function clockState(s, now = Date.now()) {
  if (!validStamp(s) || !Number.isFinite(now)) return {state: 'unknown'};
  const current = now / 1000;
  if (s.captured_at > current + 30) return {state: 'clock_changed'};
  const left = Math.max(0, Math.ceil(s.valid_until - current));
  return {state: left === 0 ? 'expired' : left <= 300 ? 'expiring' : 'fresh',
    age_seconds: Math.max(0, Math.floor(current - s.captured_at)),
    remaining_seconds: left, deadline_kind: s.deadline_kind};
}
export function clockText(s, now = Date.now()) {
  const c = clockState(s, now);
  if (c.state === 'unknown') return 'Снимка для этого контекста нет. Запишите успешный запрос WB в DevTools → ResiCart WB.';
  if (c.state === 'clock_changed') return 'Системное время изменилось. Срок снимка нельзя оценить; проверьте часы и обновите сессию.';
  const age = Math.floor(c.age_seconds / 60);
  const basis = c.deadline_kind === 'jwt_exp' ? 'заявленный exp токена с запасом 30 секунд' : 'локальный лимит снимка 1 час';
  if (c.state === 'expired') return `Снимок создан ${age} мин назад. Срок истёк (${basis}); MCP отклонит этот снимок. Создайте и импортируйте новый.`;
  const min = Math.floor(c.remaining_seconds / 60), sec = String(c.remaining_seconds % 60).padStart(2, '0');
  return `Снимок создан ${age} мин назад. ${c.state === 'expiring' ? 'Скоро истечёт:' : 'Осталось'} ${min}:${sec} (${basis}). Импорт на сервер не подтверждён.`;
}
export function storageKey(context) {
  if (typeof context !== 'string' || !CONTEXT.test(context)) throw new Error('INVALID_CONTEXT');
  return `wb.captureClock.v1.${context}`;
}
export async function saveStamp(storage, context, stamp) {
  if (!validStamp(stamp)) throw new Error('WB_CLOCK_INVALID');
  // Never pass snapshot, cookies or headers to a storage API.
  const metadata = Object.fromEntries(KEYS.map(k => [k, stamp[k]]));
  await storage.set({[storageKey(context)]: metadata});
}
export async function readStamp(storage, context) {
  const key = storageKey(context), data = await storage.get(key);
  return validStamp(data?.[key]) ? data[key] : null;
}
