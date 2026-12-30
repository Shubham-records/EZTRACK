import { useRef, useCallback } from 'react';

const DEFAULT_ALIASES = {
  paidMissing: 'paidAmount',
};

/**
 * Registers View refs by field key and scrolls to the highest invalid field.
 */
export default function useScrollToField(scrollRef, offset = 24) {
  const fieldRefs = useRef({});
  const refCallbacks = useRef({});

  const registerField = useCallback((key) => {
    if (!refCallbacks.current[key]) {
      refCallbacks.current[key] = (node) => {
        if (node) {
          fieldRefs.current[key] = node;
        } else {
          delete fieldRefs.current[key];
        }
      };
    }
    return refCallbacks.current[key];
  }, []);

  const scrollToFirstError = useCallback(
    (errs, onPicked) => {
      if (!errs || typeof errs !== 'object') return false;
      const keys = Object.keys(errs).filter((k) => Boolean(errs[k]));
      if (keys.length === 0) return false;

      const fallbackMessage = errs[keys[0]];
      const scrollNode = scrollRef?.current;
      const innerRef = scrollNode?.getInnerViewRef?.();

      if (!scrollNode || !innerRef) {
        onPicked?.(keys[0], fallbackMessage);
        return true;
      }

      const candidates = keys
        .map((key, index) => {
          const refKey = DEFAULT_ALIASES[key] || key;
          const node = fieldRefs.current[refKey];
          return { key, message: errs[key], index, node };
        })
        .filter((item) => item.node && typeof item.node.measureLayout === 'function');

      if (candidates.length === 0) {
        onPicked?.(keys[0], fallbackMessage);
        return true;
      }

      let remaining = candidates.length;
      const measured = [];

      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (measured.length === 0) {
          // Measure failed: skip scroll and show the first error message.
          onPicked?.(keys[0], fallbackMessage);
          return;
        }
        measured.sort((a, b) => {
          if (Math.abs(a.y - b.y) > 2) return a.y - b.y;
          if (Math.abs(a.x - b.x) > 2) return a.x - b.x;
          return a.index - b.index;
        });
        const best = measured[0];
        scrollNode.scrollTo?.({ y: Math.max(0, best.y - offset), animated: true });
        onPicked?.(best.key, best.message);
      };

      // The message must show even if a measure never answers.
      setTimeout(finish, 300);

      candidates.forEach((item) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          remaining -= 1;
          if (remaining === 0) {
            finish();
          }
        };
        try {
          item.node.measureLayout(
            innerRef,
            (x, y) => {
              if (Number.isFinite(y)) {
                measured.push({ ...item, x: Number.isFinite(x) ? x : 0, y });
              }
              done();
            },
            () => {
              done();
            }
          );
        } catch {
          done();
        }
      });

      return true;
    },
    [scrollRef, offset]
  );

  return { registerField, scrollToFirstError };
}
