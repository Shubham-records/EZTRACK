import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
} from 'react';
import { AppState } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { useAuth } from './AuthContext';
import { useToast } from './ToastContext';
import {
  isBackendReachable,
  setBackendReachable,
  onReachabilityChange,
  probeBackendReachability,
} from '../services/httpClient';
import {
  list as listOutbox,
  counts as getOutboxCounts,
  flush as flushOutbox,
  retry as retryOutboxItem,
  updateAndRetry as updateAndRetryOutboxItem,
  discard as discardOutboxItem,
  clearForUser as clearOutboxForUser,
  subscribe as subscribeOutbox,
  subscribeEnqueue as subscribeOutboxEnqueue,
  normalizeOutboxScope,
  OUTBOX_STATUS,
} from '../services/outbox';

const SyncContext = createContext();

const EMPTY_COUNTS = {
  pending: 0,
  syncing: 0,
  done: 0,
  failed: 0,
  conflict: 0,
  needs_review: 0,
  attention: 0,
  waiting: 0,
};

export const SyncProvider = ({ children }) => {
  const { isAuthenticated, gymId, userId, refreshProfile, currentUser } = useAuth();
  const { showToast } = useToast();

  const [isOnline, setIsOnline] = useState(true);
  const [backendReachable, setBackendReachableState] = useState(() => isBackendReachable());
  const [isSyncing, setIsSyncing] = useState(false);
  const [items, setItems] = useState([]);
  const [outboxCounts, setOutboxCounts] = useState(EMPTY_COUNTS);
  const [lastSyncedAt, setLastSyncedAt] = useState(null);

  const scopeRef = useRef(null);
  const isOnlineRef = useRef(true);
  const wasOnlineRef = useRef(true);
  const retryTimerRef = useRef(null);
  const enqueueFlushTimerRef = useRef(null);
  const activeFlushCountRef = useRef(0);

  const currentScope = isAuthenticated
    ? normalizeOutboxScope({ gymId, userId })
    : null;
  scopeRef.current = currentScope;

  const flushRef = useRef(null);

  // Always arm a timer for the earliest next_retry_at among pending items,
  // independent of React render timing.
  const scheduleRetryTimer = useCallback((list) => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    if (!scopeRef.current) return;
    const now = Date.now();
    let earliest = null;
    for (const item of list || []) {
      if (item.status === OUTBOX_STATUS.PENDING && item.next_retry_at) {
        const t = new Date(item.next_retry_at).getTime();
        if (!Number.isNaN(t)) {
          const delay = Math.max(500, t - now);
          if (earliest === null || delay < earliest) earliest = delay;
        }
      }
    }
    if (earliest !== null) {
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null;
        flushRef.current?.({ ignoreBackoff: false, quiet: true })?.catch?.(() => {});
      }, earliest);
    }
  }, []);

  const refreshOutbox = useCallback(async () => {
    const scope = scopeRef.current;
    if (!scope) {
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      setItems([]);
      setOutboxCounts(EMPTY_COUNTS);
      return;
    }
    try {
      const [allItems, nextCounts] = await Promise.all([
        listOutbox(scope, { includeDone: true }),
        getOutboxCounts(scope),
      ]);
      setItems(allItems);
      setOutboxCounts(nextCounts);
      scheduleRetryTimer(allItems);
    } catch (err) {
      console.error('Failed to refresh outbox state:', err);
    }
  }, [scheduleRetryTimer]);

  const flush = useCallback(
    async ({ ignoreBackoff = false, quiet = false } = {}) => {
      const scope = scopeRef.current;
      if (!scope) return null;

      activeFlushCountRef.current += 1;
      setIsSyncing(true);
      try {
        const result = await flushOutbox(scope, { ignoreBackoff });
        await refreshOutbox();

        // Any resolved item (done/conflict/failed) means server state changed: refresh lists
        if (result?.succeeded > 0 || result?.failed > 0) {
          setLastSyncedAt(Date.now());
        }
        if (result?.succeeded > 0) {
          if (!quiet) {
            showToast(
              result.succeeded === 1
                ? 'Synced 1 offline change'
                : `Synced ${result.succeeded} offline changes`,
              'success'
            );
          }
        }
        if (result?.failed > 0 && !quiet) {
          showToast(
            `${result.failed} offline ${result.failed === 1 ? 'change needs' : 'changes need'} attention`,
            'warning'
          );
        }
        return result;
      } catch (err) {
        console.error('Outbox flush error:', err);
        return null;
      } finally {
        activeFlushCountRef.current = Math.max(0, activeFlushCountRef.current - 1);
        if (activeFlushCountRef.current === 0) {
          setIsSyncing(false);
        }
      }
    },
    [refreshOutbox, showToast]
  );
  flushRef.current = flush;

  useEffect(
    () => () => {
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    },
    []
  );

  // Subscribe to SQLite outbox mutations and new enqueues
  useEffect(() => {
    const unsubscribe = subscribeOutbox(() => {
      refreshOutbox();
    });
    const unsubscribeEnqueue = subscribeOutboxEnqueue((insertedItems = []) => {
      if (!scopeRef.current) return;
      const needsImmediateDebouncedFlush = insertedItems.some(
        (it) => !it?.next_retry_at
      );
      if (!needsImmediateDebouncedFlush) return;

      if (enqueueFlushTimerRef.current) {
        clearTimeout(enqueueFlushTimerRef.current);
      }
      enqueueFlushTimerRef.current = setTimeout(() => {
        enqueueFlushTimerRef.current = null;
        if (scopeRef.current) {
          flush({ ignoreBackoff: false, quiet: true }).catch(() => {});
        }
      }, 800);
    });

    return () => {
      unsubscribe();
      unsubscribeEnqueue();
      if (enqueueFlushTimerRef.current) {
        clearTimeout(enqueueFlushTimerRef.current);
        enqueueFlushTimerRef.current = null;
      }
    };
  }, [refreshOutbox, flush]);

  // NetInfo listener: track connectivity + flush on reconnect
  useEffect(() => {
    let active = true;

    const handleNetState = (state) => {
      if (!active) return;
      // isInternetReachable may be false/null even when the backend is reachable (LAN/adb reverse),
      // so dev builds use isConnected only. Release builds also treat "network but no internet" as offline.
      const online = __DEV__
        ? state.isConnected !== false
        : state.isConnected !== false && state.isInternetReachable !== false;
      const prevOnline = wasOnlineRef.current;
      isOnlineRef.current = online;
      wasOnlineRef.current = online;
      setIsOnline(online);

      if (online && !prevOnline) {
        setBackendReachable(true);
        if (scopeRef.current) {
          if (currentUser?.offlineSession && refreshProfile) {
            refreshProfile();
          }
          flush({ ignoreBackoff: true }).catch(() => {});
        }
      }
    };

    NetInfo.fetch().then(handleNetState).catch(() => {});
    const unsubscribe = NetInfo.addEventListener(handleNetState);
    const unsubReachability = onReachabilityChange((reachable) => {
      if (active) setBackendReachableState(reachable);
    });

    return () => {
      active = false;
      unsubscribe();
      unsubReachability();
    };
  }, [flush, currentUser?.offlineSession, refreshProfile]);

  // AppState listener: flush when app returns to foreground
  useEffect(() => {
    let lastAppState = AppState.currentState;
    const subscription = AppState.addEventListener('change', (nextState) => {
      const becameActive = lastAppState !== 'active' && nextState === 'active';
      lastAppState = nextState;
      if (becameActive && scopeRef.current) {
        // Timers can be suspended in background: retry immediately on foreground
        flush({ ignoreBackoff: true, quiet: true }).catch(() => {});
      }
    });
    return () => {
      subscription?.remove?.();
    };
  }, [flush]);

  // Load scoped outbox and flush immediately after login
  useEffect(() => {
    refreshOutbox();
    if (isAuthenticated && currentScope) {
      flush({ ignoreBackoff: true }).catch(() => {});
    }
  }, [isAuthenticated, gymId, userId, refreshOutbox, flush]);

  const retry = useCallback(
    async (id, opts = {}) => {
      const scope = scopeRef.current;
      if (!scope) return false;
      const ok = await retryOutboxItem(id, scope, opts);
      if (ok) {
        await flush({ ignoreBackoff: true }).catch(() => null);
      }
      return ok;
    },
    [flush]
  );

  const updateAndRetry = useCallback(
    async (id, newBody) => {
      const scope = scopeRef.current;
      if (!scope) return false;
      const ok = await updateAndRetryOutboxItem(id, newBody, scope);
      if (ok) {
        await flush({ ignoreBackoff: true }).catch(() => null);
      }
      return ok;
    },
    [flush]
  );

  const discard = useCallback(async (id) => {
    const scope = scopeRef.current;
    if (!scope) return { ok: false, reason: 'no_scope' };
    return await discardOutboxItem(id, scope);
  }, []);

  const clearCompleted = useCallback(async () => {
    const scope = scopeRef.current;
    if (!scope) return 0;
    return await clearOutboxForUser(scope, { onlyDone: true });
  }, []);

  const pendingCount = outboxCounts.pending + outboxCounts.syncing;
  const failedCount = outboxCounts.attention; // failed + conflict + needs_review
  const waitingCount = pendingCount + failedCount;

  const probeReachability = useCallback(async () => {
    const reachable = await probeBackendReachability();
    setBackendReachableState(reachable);
    return reachable;
  }, []);

  const isBackendUnreachable = !backendReachable;

  return (
    <SyncContext.Provider
      value={{
        isOnline,
        isBackendUnreachable,
        isSyncing,
        items,
        counts: outboxCounts,
        pendingCount,
        failedCount,
        waitingCount,
        lastSyncedAt,
        flush,
        retry,
        updateAndRetry,
        discard,
        clearCompleted,
        refreshOutbox,
        probeReachability,
      }}
    >
      {children}
    </SyncContext.Provider>
  );
};

export const useSync = () => {
  const context = useContext(SyncContext);
  if (!context) {
    throw new Error('useSync must be used within a SyncProvider');
  }
  return context;
};
