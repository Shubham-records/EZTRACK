// Tiny pub/sub so the API layer can tell AccessBanner to refresh (e.g. after a 423 READ_ONLY).
const listeners = new Set();

export const onAccessChanged = (cb) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

export const emitAccessChanged = () => {
  listeners.forEach((cb) => {
    try {
      cb();
    } catch (_) {}
  });
};
