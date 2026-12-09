import { isIP } from 'node:net';

export function clientIp(req, trustProxy) {
  const forwarded = trustProxy ? req.headers['x-forwarded-for']?.split(',').at(-1).trim() : '';
  const address = isIP(forwarded) ? forwarded : req.socket.remoteAddress ?? '';
  return address.replace(/^::ffff:(?=\d+\.)/i, '');
}

export function counters(windowMs) {
  const entries = new Map();
  return {
    count(key, now) {
      for (const [oldKey, entry] of entries) {
        if (entry.expires > now) break;
        entries.delete(oldKey);
      }
      const entry = entries.get(key) ?? { count: 0, expires: now + windowMs };
      entries.set(key, entry);
      return entry.count++;
    },
    undo(key) {
      const entry = entries.get(key);
      if (entry) entry.count--;
    },
    clear(key) { entries.delete(key); },
  };
}
