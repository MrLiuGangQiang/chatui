(function initChatUIAppScrollFocusWorkflow(root) {
  // Intentionally not strict: scroll/focus bodies are migrated from app.js and resolved through a deps scope.

  const fallbackScrollMetrics = Object.freeze({
    normalizeThreshold(value, fallback = 0) { return Number.isFinite(value) ? Math.max(0, value) : Math.max(0, fallback); },
    distanceToBottom(el) { return el ? Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight) : 0; },
    isNearBottom(el, threshold = 0) { return fallbackScrollMetrics.distanceToBottom(el) <= fallbackScrollMetrics.normalizeThreshold(threshold, 0); },
    nextScrollTopForBottom(el) { return el ? Math.max(0, el.scrollHeight - el.clientHeight) : 0; },
    clampScrollTop(value, scrollerOrMax = 0) {
      const max = typeof scrollerOrMax === 'number' ? Math.max(0, scrollerOrMax) : fallbackScrollMetrics.nextScrollTopForBottom(scrollerOrMax);
      return Math.max(0, Math.min(max, Number.isFinite(value) ? value : 0));
    },
    shouldRespectManualScroll(options = {}) {
      const gap = Number.isFinite(options.gap) ? options.gap : 0;
      const threshold = fallbackScrollMetrics.normalizeThreshold(options.threshold, 0);
      const eventType = options.eventType || options.event?.type;
      return !!(options.manualIntent === true && eventType === 'scroll' && gap > threshold);
    },
  });

  function loadScrollMetrics() {
    if (root?.ChatUIScrollMetrics) return root.ChatUIScrollMetrics;
    if (root?.window?.ChatUIScrollMetrics) return root.window.ChatUIScrollMetrics;
    if (typeof require === 'function') {
      try { return require('../ui/scroll-metrics'); } catch {}
    }
    return fallbackScrollMetrics;
  }

  const scrollMetrics = loadScrollMetrics();

  function createScrollFocusWorkflow(deps = {}) {
    if (!deps.state) throw new Error('state is required');

    const BOTTOM_THRESHOLD = 24;
    let bottomLockRaf = 0;
    let resumeButtonRaf = 0;
    let bottomLockObserver = null;
    let bottomLockMutationObserver = null;
    let bottomLockRefreshRaf = 0;
    let bottomLockObserved = new WeakSet();
    let sessionTailFocusCleanup = null;
    let activeOutputCleanup = null;
    let manualScrollIntentUntil = 0;
    let manualAutoFollowSuppressUntil = 0;
    let lockedBottomSyncing = false;
    let lastLockedScrollHeight = 0;
    let lastLockedClientHeight = 0;
    let activeOutputRaf = 0;
    let pendingActiveOutput = null;
    const { distanceToBottom, isNearBottom, nextScrollTopForBottom, normalizeThreshold, shouldRespectManualScroll } = scrollMetrics;

    const getWindow = () => deps.window || root?.window || root;
    const now = () => Date.now();
    const raf = (fn) => {
      const win = getWindow();
      const request = win?.requestAnimationFrame || root?.requestAnimationFrame;
      return request ? request.call(win || root, fn) : (fn(), 0);
    };
    const caf = (id) => {
      if (!id) return;
      const win = getWindow();
      const cancel = win?.cancelAnimationFrame || root?.cancelAnimationFrame;
      try { cancel?.call(win || root, id); } catch {}
    };

    function cancelScrollTimer() {
      cancelBottomScrollFrame();
      caf(activeOutputRaf);
      activeOutputRaf = 0;
      pendingActiveOutput = null;
    }

    function isWelcomeOnly(el) {
      return !!el?.querySelector?.(":scope > .empty-welcome:only-child");
    }

    function releaseWelcomeBottomLock(el) {
      if (!isWelcomeOnly(el)) return false;
      const state = deps.state;
      state.bottomScrollLocked = false;
      state.userScrollLocked = false;
      state.streamFocusLocked = false;
      state.autoScrollLocked = false;
      state.isAutoFollowing = false;
      state.userScrolledAway = false;
      lastLockedScrollHeight = el.scrollHeight;
      lastLockedClientHeight = el.clientHeight;
      return true;
    }

    function parkWelcomeAtTop(el) {
      if (!isWelcomeOnly(el)) return false;
      cancelSessionTailFocusAfterLayout();
      const state = deps.state;
      const version = ++state.scrollVersion;
      el.scrollTop = 0;
      raf(() => {
        if (state.scrollVersion !== version || !el.isConnected || !isWelcomeOnly(el)) return;
        el.scrollTop = 0;
      });
      return true;
    }

    function messagesBottomGap() {
      with (deps) {
        const el = $("messages");
        return distanceToBottom(el);
      }
    }

    function isNearMessagesBottom(threshold = 180) {
      with (deps) {
        return isNearBottom($("messages"), threshold);
      }
    }

    function setMessagesProgrammaticScroll(duration = 260) {
      with (deps) {
        state.programmaticScrollUntil = now() + duration;
      }
    }

    function bottomThreshold(options = {}) {
      return normalizeThreshold(options.bottomThreshold, BOTTOM_THRESHOLD);
    }

    function isBottomLocked(options = {}) {
      with (deps) {
        if (!options.ignoreManualSuppress && now() < manualAutoFollowSuppressUntil) return false;
        return state.bottomScrollLocked !== false && !state.userScrollLocked;
      }
    }

    function queueResumeButtonUpdate() {
      if (resumeButtonRaf) return;
      resumeButtonRaf = raf(() => {
        resumeButtonRaf = 0;
        updateResumeStreamButton();
      });
    }

    function cancelBottomScrollFrame() {
      caf(bottomLockRaf);
      bottomLockRaf = 0;
    }

    function scrollMessagesToBottom(el, options = {}) {
      with (deps) {
        if (!el) return false;
        const target = nextScrollTopForBottom(el);
        const diff = Math.abs((el.scrollTop || 0) - target);
        if (diff > (Number.isFinite(options.writeThreshold) ? options.writeThreshold : 0.5)) {
          setMessagesProgrammaticScroll(options.programmaticMs || 320);
          el.scrollTop = target;
        }
        lastLockedScrollHeight = el.scrollHeight;
        lastLockedClientHeight = el.clientHeight;
        state.lastMessageScrollTop = el.scrollTop;
        queueResumeButtonUpdate();
        return distanceToBottom(el) <= bottomThreshold(options);
      }
    }

    function syncLockedBottomBeforePaint(reason = "layout") {
      with (deps) {
        const el = $("messages");
        if (!el || !isBottomLocked() || lockedBottomSyncing) return false;
        lockedBottomSyncing = true;
        try {
          const heightChanged = el.scrollHeight !== lastLockedScrollHeight || el.clientHeight !== lastLockedClientHeight;
          const gap = distanceToBottom(el);
          if (heightChanged || gap > 0) scrollMessagesToBottom(el, { reason, programmaticMs: 260, writeThreshold: 0 });
          return true;
        } finally {
          lockedBottomSyncing = false;
        }
      }
    }

    function requestBottomScroll(options = {}) {
      with (deps) {
        const el = $("messages");
        if (!el) return;
        if (releaseWelcomeBottomLock(el)) {
          cancelBottomScrollFrame();
          return;
        }
        const force = options.force === true;
        if (!force && !isBottomLocked()) return;
        if (options.beforePaint === true && (force || isBottomLocked({ ignoreManualSuppress: options.ignoreManualSuppress === true }))) {
          syncLockedBottomBeforePaint(options.reason || "before-paint");
        }
        if (bottomLockRaf) return;
        bottomLockRaf = raf(() => {
          bottomLockRaf = 0;
          const current = $("messages");
          if (!current) return;
          if (force || isBottomLocked({ ignoreManualSuppress: options.ignoreManualSuppress === true })) scrollMessagesToBottom(current, options);
        });
      }
    }

    const BOTTOM_LOCK_OBSERVER_SELECTOR = ".message,.bubble-wrap,.bubble,.content,.reasoning-panel,.markdown-body,img,video,iframe,table,pre,.code-block,.mermaid,.mermaid-block,.markdown-mermaid-pending,svg,canvas";

    function observeBottomLockTarget(target) {
      if (!target || !bottomLockObserver || bottomLockObserved.has(target)) return;
      try {
        bottomLockObserved.add(target);
        bottomLockObserver.observe(target);
      } catch {}
    }

    function observeBottomLockTree(rootNode, { includeRoot = true, full = false } = {}) {
      const win = getWindow();
      if (!rootNode || !win || !("ResizeObserver" in win)) return;
      if (!bottomLockObserver) {
        bottomLockObserver = new win.ResizeObserver(() => {
          if (isBottomLocked()) requestBottomScroll({ reason: "resize-observer", beforePaint: true });
        });
      }
      const rootEl = rootNode.nodeType === 1 ? rootNode : null;
      if (includeRoot) observeBottomLockTarget(rootNode);
      if (!rootEl?.querySelectorAll) return;
      if (full || rootEl.matches?.(BOTTOM_LOCK_OBSERVER_SELECTOR)) observeBottomLockTarget(rootEl);
      rootEl.querySelectorAll(BOTTOM_LOCK_OBSERVER_SELECTOR).forEach(observeBottomLockTarget);
    }

    function refreshBottomLockObservers() {
      with (deps) {
        const el = $("messages");
        if (!el) return;
        observeBottomLockTree(el, { includeRoot: true, full: true });
      }
    }

    function scheduleBottomLockObserverRefresh() {
      if (bottomLockRefreshRaf) return;
      bottomLockRefreshRaf = raf(() => {
        bottomLockRefreshRaf = 0;
        refreshBottomLockObservers();
      });
    }

    function observeBottomLockMutations(mutations = []) {
      let needsBottomScroll = false;
      for (const mutation of mutations) {
        if (mutation.type === "childList") {
          mutation.addedNodes?.forEach?.(node => observeBottomLockTree(node, { includeRoot: true, full: false }));
          needsBottomScroll = needsBottomScroll || (mutation.addedNodes?.length || mutation.removedNodes?.length);
        } else if (mutation.type === "attributes") {
          observeBottomLockTree(mutation.target, { includeRoot: true, full: false });
          needsBottomScroll = true;
        }
      }
      if (!needsBottomScroll) return;
      if (isBottomLocked()) requestBottomScroll({ reason: "mutation-observer", beforePaint: true });
    }

    function ensureBottomScrollLockObservers() {
      with (deps) {
        const el = $("messages");
        if (!el) return;
        scheduleBottomLockObserverRefresh();
        const win = getWindow();
        if (!bottomLockMutationObserver && win && "MutationObserver" in win) {
          bottomLockMutationObserver = new win.MutationObserver(observeBottomLockMutations);
          bottomLockMutationObserver.observe(el, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["class", "style", "src", "data-persisted-src", "width", "height", "viewBox", "data-mermaid-rendered", "data-state"]
          });
        }
      }
    }

    function cleanupBottomScrollLock() {
      cancelBottomScrollFrame();
      caf(bottomLockRefreshRaf);
      bottomLockRefreshRaf = 0;
      try { bottomLockObserver?.disconnect?.(); } catch {}
      try { bottomLockMutationObserver?.disconnect?.(); } catch {}
      bottomLockObserver = null;
      bottomLockMutationObserver = null;
      bottomLockObserved = new WeakSet();
    }

    function activateBottomScrollLock(options = {}) {
      with (deps) {
        const el = $("messages");
        if (!el) return false;
        if (releaseWelcomeBottomLock(el)) {
          cancelBottomScrollFrame();
          return false;
        }
        state.bottomScrollLocked = true;
        state.bottomLockSessionId = options.conversationId || state.activeSessionId || "";
        state.userScrollLocked = false;
        state.streamFocusLocked = false;
        state.autoScrollLocked = true;
        state.isAutoFollowing = true;
        state.userScrolledAway = false;
        ensureBottomScrollLockObservers();
        scrollMessagesToBottom(el, options);
        requestBottomScroll({ ...options, force: true, beforePaint: true, ignoreManualSuppress: true });
        raf(() => requestBottomScroll({ ...options, force: false, beforePaint: true, ignoreManualSuppress: false, reason: options.reason || "layout" }));
        return true;
      }
    }

    function releaseBottomScrollLock(options = {}) {
      with (deps) {
        state.bottomScrollLocked = false;
        state.userScrollLocked = true;
        state.streamFocusLocked = false;
        state.autoScrollLocked = false;
        state.isAutoFollowing = false;
        state.userScrolledAway = true;
        state.lastUserScrollAt = now();
        state.outputPinSuppressUntil = now() + (Number.isFinite(options.suppressMs) ? options.suppressMs : 1500);
        state.scrollVersion += options.bumpVersion === false ? 0 : 1;
        cancelBottomScrollFrame();
        const el = $("messages");
        lastLockedScrollHeight = el?.scrollHeight || 0;
        lastLockedClientHeight = el?.clientHeight || 0;
      }
    }

    function updateBottomLockFromScrollEvent(event, options = {}) {
      with (deps) {
        const el = $("messages");
        if (!el) return;
        const gap = distanceToBottom(el);
        const threshold = bottomThreshold(options);
        const programmatic = now() < state.programmaticScrollUntil;
        const manualIntent = now() < manualScrollIntentUntil;
        if (!programmatic && shouldRespectManualScroll({ gap, threshold, manualIntent, eventType: event?.type }) /* manualIntent && event?.type === "scroll" && gap > threshold */) {
          releaseBottomScrollLock({ bumpVersion: true });
        } else {
          const activeOutput = getActiveOutputForSession(state.activeSessionId);
          const liveOutputFocus = !!(state.streamFocusLocked && activeOutput?.isConnected && activeOutput.dataset.streaming === "1");
          if (liveOutputFocus) {
            // Programmatic stream scrolling often reaches the physical list bottom.
            // Do not let that scroll event resurrect the tail observer: the live
            // output anchor is the sole writer until this stream completes.
            state.bottomScrollLocked = false;
            state.userScrollLocked = false;
            state.autoScrollLocked = true;
            state.isAutoFollowing = true;
            state.userScrolledAway = false;
          } else if (gap <= threshold) {
            state.bottomScrollLocked = true;
            state.userScrollLocked = false;
            state.autoScrollLocked = true;
            state.isAutoFollowing = true;
            state.userScrolledAway = false;
          } else if (!programmatic && manualIntent && event?.type === "scroll") {
            releaseBottomScrollLock({ bumpVersion: true });
          } else if (isBottomLocked()) {
            requestBottomScroll({ reason: "locked-scroll-compensation" });
          }
        }
        state.lastMessageScrollTop = el.scrollTop;
        queueResumeButtonUpdate();
      }
    }

    function getSessionTailAnchor() {
      with (deps) {
        const el = $("messages");
        if (!el) return null;
        const nodes = [...el.querySelectorAll(".message")].filter(node => node.offsetParent !== null && node.getBoundingClientRect().height > 0);
        return nodes[nodes.length - 1] || null;
      }
    }

    function ensureTailScrollSpace(margin = 18) {
      with (deps) {
        const el = $("messages"), composer = document.querySelector(".composer")?.getBoundingClientRect();
        if (!el || !composer) return;
        const rect = el.getBoundingClientRect();
        const safe = getComposerSafeBottom();
        const required = Math.max(0, rect.bottom - (composer.top - margin));
        const space = Math.max(safe, required);
        el.style.setProperty("--session-tail-scroll-space", `${Math.max(96, Math.min(260, Math.ceil(space)))}px`);
      }
    }

    function focusSessionTail(options = {}) {
      with (deps) {
        const el = $("messages");
        if (!el) return false;
        ensureTailScrollSpace(Number.isFinite(options.margin) ? options.margin : 18);
        return activateBottomScrollLock(options);
      }
    }

    function scheduleSessionTailFocus(options = {}) {
      with (deps) {
        const version = ++state.scrollVersion;
        activateBottomScrollLock(options);
        return version;
      }
    }

    function cancelSessionTailFocusAfterLayout() {
      try { sessionTailFocusCleanup?.(); } catch {}
      sessionTailFocusCleanup = null;
      cancelBottomScrollFrame();
      releaseWelcomeBottomLock(typeof deps.$ === "function" ? deps.$("messages") : null);
    }

    function scheduleSessionTailFocusAfterLayout(options = {}) {
      with (deps) {
        const el = $("messages");
        if (!el) return scheduleSessionTailFocus(options);
        if (parkWelcomeAtTop(el)) return state.scrollVersion;
        cancelSessionTailFocusAfterLayout();
        const version = ++state.scrollVersion;
        let done = false;
        const finish = () => {
          if (done || state.scrollVersion !== version) return;
          done = true;
          sessionTailFocusCleanup = null;
          if (options.releaseBooting) {
            try { document.body.classList.remove("app-booting"); } catch {}
          }
          try { options.onDone?.(); } catch {}
        };
        sessionTailFocusCleanup = () => {
          done = true;
          cancelBottomScrollFrame();
          sessionTailFocusCleanup = null;
        };
        activateBottomScrollLock({ ...options, conversationId: state.activeSessionId, force: true });
        raf(() => {
          if (state.scrollVersion !== version || done) return;
          requestBottomScroll({ ...options, force: true, reason: options.reason || "layout" });
          raf(finish);
        });
        return version;
      }
    }

    function updateAutoScrollLock() {
      with (deps) {
        state.autoScrollLocked = !!(state.streamFocusLocked || isBottomLocked());
      }
    }

    function shouldFollowScroll() {
      with (deps) {
        return !state.userScrollLocked && (!!state.streamFocusLocked || isBottomLocked());
      }
    }

    function restoreStreamingFollowIfNearBottom(threshold = 180) {
      with (deps) {
        if (!isNearMessagesBottom(threshold)) return false;
        state.bottomScrollLocked = true;
        state.userScrollLocked = false;
        state.autoScrollLocked = true;
        const node = getActiveOutputForSession(state.activeSessionId);
        if (node?.isConnected && node.dataset.streaming === "1") {
          state.streamFocusLocked = true;
          state.activeOutputNode = node;
        }
        updateResumeStreamButton();
        return true;
      }
    }

    function preserveMessageViewport(node) {
      with (deps) {
        const el = $("messages"), top = node?.isConnected ? node.getBoundingClientRect().top : null, scrollTop = el ? el.scrollTop : null;
        return () => {
          if (!node?.isConnected) return;
          if (el && scrollTop !== null) {
            const nextTop = node.getBoundingClientRect().top;
            if (top !== null && Number.isFinite(nextTop)) el.scrollTop += nextTop - top;
            else el.scrollTop = scrollTop;
          } else if (top !== null) {
            const nextTop = node.getBoundingClientRect().top;
            Number.isFinite(nextTop) && window.scrollBy({ top: nextTop - top, behavior: "auto" });
          }
          updateResumeStreamButton();
        };
      }
    }

    function preserveMessageBottomAnchor(node, margin = 72) {
      return () => {
        shouldFollowScroll() && pinNodeBottomToTarget(node, { margin });
        updateResumeStreamButton();
      };
    }

    function markManualMessageScroll(event) {
      with (deps) {
        const el = $("messages");
        if (!el) return;
        if ((event?.currentTarget === window || event?.target === window) && event?.target && !el.contains(event.target) && event.target !== document && event.target !== document.body && event.target !== document.documentElement) return;
        const wheelDelta = Number(event?.deltaY || 0);
        const wheel = event?.type === "wheel" && Math.abs(wheelDelta) > 1;
        const touch = event?.type === "touchstart" || event?.type === "touchmove";
        const pointer = event?.type === "pointerdown" || event?.type === "mousedown";
        if (wheel || touch || pointer) {
          manualScrollIntentUntil = now() + 1400;
          // If the user tries to scroll upward while auto-follow is correcting async
          // Markdown layout, pause bottom compensation immediately. Otherwise the
          // next ResizeObserver/RAF correction can pull the viewport back before
          // the native scroll event has a chance to create a >24px bottom gap.
          if (wheelDelta < -1 || event?.type === "touchmove") {
            manualAutoFollowSuppressUntil = now() + 1600;
            cancelBottomScrollFrame();
            releaseBottomScrollLock({ bumpVersion: true, suppressMs: 1600 });
            return;
          }
          if (touch || pointer) {
            manualAutoFollowSuppressUntil = now() + 900;
            cancelBottomScrollFrame();
          }
        }
        updateBottomLockFromScrollEvent(event, { bottomThreshold: BOTTOM_THRESHOLD });
      }
    }

    function getComposerSafeBottom() {
      with (deps) {
        const raw = getComputedStyle(document.documentElement).getPropertyValue("--composer-safe-bottom");
        const parsed = parseFloat(raw);
        return window.ChatUI?.scroll?.composerSafeBottom ? window.ChatUI.scroll.composerSafeBottom(raw, 168) : Number.isFinite(parsed) ? parsed : 168;
      }
    }

    function scrollToBottom(force = true, options = {}) {
      with (deps) {
        const el = $("messages");
        if (!el) return;
        if (!force && !shouldFollowScroll()) return;
        activateBottomScrollLock({ ...options, force: true });
      }
    }

    function settleScrollToBottom(options = {}) {
      scrollToBottom(true, options);
    }

    function activeOutputBottomTarget(margin = 24) {
      with (deps) {
        const composer = document.querySelector(".composer")?.getBoundingClientRect();
        return window.ChatUI?.scroll?.activeOutputBottomTarget ? window.ChatUI.scroll.activeOutputBottomTarget({ composerTop: composer?.top, viewportHeight: innerHeight, margin }) : Math.max(80, (composer?.top || innerHeight) - margin);
      }
    }

    function hasLaterMessageSibling(node) {
      for (let sibling = node?.nextElementSibling; sibling; sibling = sibling.nextElementSibling) {
        if (sibling.matches?.(".message")) return true;
      }
      return false;
    }

    // Every live response follows its newest output at the same bottom target.
    // Historical regeneration still opts out of the session-tail observer above,
    // but it must not switch to a top anchor: continue output means continue
    // from the message end, and a single end-anchor keeps later messages stable
    // as the streamed message grows.

    function messagesCanScroll(el) {
      const computedStyle = deps.getComputedStyle?.(el) || getWindow()?.getComputedStyle?.(el) || root?.getComputedStyle?.(el);
      return !!(el && el.scrollHeight > el.clientHeight + 1 && computedStyle?.overflowY !== "visible");
    }

    function scrollMessagesByDelta(el, delta, programmaticMs = 260) {
      if (!el || Math.abs(delta) <= 1) return false;
      setMessagesProgrammaticScroll(programmaticMs);
      if (messagesCanScroll(el)) {
        el.scrollTop = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, el.scrollTop + delta));
        deps.state.lastMessageScrollTop = el.scrollTop;
      } else {
        const win = getWindow();
        const doc = deps.document || root?.document;
        const scrollY = win?.scrollY || doc?.documentElement?.scrollTop || doc?.body?.scrollTop || 0;
        win?.scrollTo?.({ top: Math.max(0, scrollY + delta), behavior: "auto" });
        deps.state.lastMessageScrollTop = el.scrollTop;
      }
      return true;
    }

    function streamTailLockFor(node, options = {}) {
      if (options.tailLock !== undefined) return options.tailLock !== false;
      if (node?.dataset?.streamTailLock === "0") return false;
      // Streaming output is anchored by the live message itself. Letting the
      // session-tail observer move the whole list at the same time makes every
      // visible message jump, even for ordinary tail responses.
      if (node?.dataset?.streaming === "1") return false;
      if (node?.dataset?.streamTailLock === "1") return true;
      // Recovery can reconnect a durable job without the original submit option.
      // If another message follows the live node, it is a historical replacement,
      // not the session tail, so a bottom lock would fight the output anchor.
      return !hasLaterMessageSibling(node);
    }

    // A normal stream lives at the session tail, so tail compensation and output
    // pinning agree. A regenerated historical response may have later messages;
    // in that case only pin the live response and never race it with a list-bottom
    // correction from the mutation/resize observers.
    function lockToStreamingOutput(node, options = {}) {
      with (deps) {
        if (!node?.isConnected) return;
        const tailLock = streamTailLockFor(node, options);
        state.streamFocusLocked = true;
        state.bottomScrollLocked = tailLock;
        state.userScrollLocked = false;
        state.autoScrollLocked = true;
        state.activeOutputNode = node;
        if (node.dataset && node.dataset.streamTailLock !== (tailLock ? "1" : "0")) node.dataset.streamTailLock = tailLock ? "1" : "0";
        if (!tailLock) cancelBottomScrollFrame();
        if (!options.skipPin) pinActiveOutputToAnchor(node, options);
      }
    }

    function cleanupActiveOutputSettler() {
      try { activeOutputCleanup?.(); } catch {}
      activeOutputCleanup = null;
    }

    function settleActiveOutput(node, options = {}) {
      with (deps) {
        if (!node?.isConnected || state.userScrollLocked) return;
        cleanupActiveOutputSettler();
        let frameId = 0;
        let observer = null;
        let disposed = false;
        const pin = () => {
          if (!node?.isConnected || state.userScrollLocked) return false;
          if (node.dataset.sessionId && node.dataset.sessionId !== state.activeSessionId) return false;
          pinActiveOutputToAnchor(node, options);
          return true;
        };
        const schedulePin = () => {
          if (disposed || frameId) return;
          frameId = raf(() => {
            frameId = 0;
            if (disposed) return;
            if (!pin()) cleanupActiveOutputSettler();
          });
        };
        activeOutputCleanup = () => {
          if (disposed) return;
          disposed = true;
          caf(frameId);
          frameId = 0;
          try { observer?.disconnect?.(); } catch {}
          observer = null;
          activeOutputCleanup = null;
        };
        if (!pin()) return;
        const win = getWindow();
        const ResizeObserverCtor = win?.ResizeObserver
          || root?.ResizeObserver
          || (typeof ResizeObserver !== "undefined" ? ResizeObserver : null);
        if (typeof ResizeObserverCtor === "function") {
          try {
            observer = new ResizeObserverCtor(() => schedulePin());
            [node, ...node.querySelectorAll(".content,.reasoning-panel,.markdown-body,img,video,iframe,table,pre,.code-block,.mermaid,.mermaid-block,svg,canvas")].forEach(target => observer.observe(target));
          } catch {}
        }
      }
    }

    function armStreamingOutputFocus(sessionId, node, options = {}) {
      with (deps) {
        if (!sessionId || !node) return;
        const margin = Number.isFinite(options.margin) ? options.margin : 72;
        const tailLock = streamTailLockFor(node, options);
        if (options.clearStaleFocus) {
          state.streamFocusLocked = false;
          state.autoScrollLocked = false;
          state.userScrollLocked = false;
          state.bottomScrollLocked = tailLock;
          state.outputPinSuppressUntil = 0;
          cancelScrollTimer();
        }
        if (node.dataset && node.dataset.streaming !== "1") node.dataset.streaming = "1";
        setActiveOutputForSession(sessionId, node);
        // The stream renderer mutates the message immediately after this setup.
        // Do not pin the *old* message geometry here: doing so writes one scroll
        // position before the content grows and a second one after it grows,
        // making the messages below a historical stream visibly flash.
        // The message workflow commits the single post-render output-end pin in
        // the same task as the DOM update.
        if (sessionId === state.activeSessionId && node.isConnected) {
          // Starting a stream is state-only. The one and only anchor write is
          // committed after the current message has finished its local render.
          // This rule is shared by new messages, regeneration, and edit/resend.
          lockToStreamingOutput(node, { margin, tailLock, skipPin: true });
        } else updateResumeStreamButton();
      }
    }

    function commitStreamingOutput(node, options = {}) {
      if (!node?.isConnected) return false;
      const sessionId = options.sessionId || node.dataset?.sessionId || deps.state.activeSessionId;
      if (!sessionId || sessionId !== deps.state.activeSessionId) return false;
      if (node.dataset?.streaming !== '1') return false;
      const tailLock = streamTailLockFor(node, options);
      if (options.requireActive === true && deps.state.activeOutputNode !== node) {
        updateResumeStreamButton();
        return false;
      }
      if (options.requireFollow === true && !shouldFollowScroll()) {
        updateResumeStreamButton();
        return false;
      }
      if (deps.state.userScrollLocked && options.force !== true) {
        updateResumeStreamButton();
        return false;
      }
      setActiveOutputForSession(sessionId, node);
      // Keep the anchor state alive across every local streaming render. In
      // particular, a resume-button click must not only move once; the next
      // chunk must continue from the same output-end anchor.
      lockToStreamingOutput(node, { ...options, tailLock, skipPin: true });
      const pinned = pinNodeBottomToTarget(node, options);
      updateResumeStreamButton();
      return pinned;
    }

    function pinNodeBottomToTarget(node, options = {}) {
      if (!node?.isConnected) return false;
      const el = deps.$?.("messages");
      if (!el) return false;
      const margin = Number.isFinite(options.margin) ? options.margin : 72;
      const messagesRect = el.getBoundingClientRect?.();
      const nodeRect = node.getBoundingClientRect?.();
      if (!messagesRect || !nodeRect) return false;
      const bottom = Math.min(messagesRect.bottom, activeOutputBottomTarget(margin));
      // Do not use a different “bring it above the viewport” correction when
      // the live message is far away. That creates a transitional position on
      // the first click and lets the next stream frame move it again. The end
      // target is the sole geometry contract in both directions.
      return scrollMessagesByDelta(el, nodeRect.bottom - bottom);
    }

    function pinActiveOutputToAnchor(node, options = {}) {
      return pinNodeBottomToTarget(node, options);
    }

    function scrollToActiveOutput(node, options = {}) {
      with (deps) {
        const el = $("messages");
        if (!el || !node?.isConnected) return;
        if (options.active) state.activeOutputNode = node;
        if (options.force === false) {
          updateResumeStreamButton();
          return;
        }
        pendingActiveOutput = { node, options: { ...options } };
        if (!activeOutputRaf) {
          activeOutputRaf = raf(() => {
            activeOutputRaf = 0;
            const pending = pendingActiveOutput;
            pendingActiveOutput = null;
            if (!pending?.node?.isConnected) return queueResumeButtonUpdate();
            if (!state.userScrollLocked && pending.node.dataset?.streaming === '1') {
              commitStreamingOutput(pending.node, pending.options);
            } else if (!state.userScrollLocked) {
              pinNodeBottomToTarget(pending.node, pending.options);
            }
            queueResumeButtonUpdate();
          });
        }
      }
    }

    function isNodeAwayFromOutputFocus(node) {
      with (deps) {
        if (!node?.isConnected) return false;
        const nodeRect = node.getBoundingClientRect();
        const messagesRect = $("messages")?.getBoundingClientRect();
        const composer = document.querySelector(".composer")?.getBoundingClientRect();
        return window.ChatUI?.scroll?.isNodeAwayFromOutputFocus ? window.ChatUI.scroll.isNodeAwayFromOutputFocus({ nodeRect, messagesRect, composerTop: composer?.top, viewportHeight: innerHeight, margin: 72 }) : (() => {
          const target = (composer?.top || innerHeight) - 72;
          const top = messagesRect?.top || 0;
          const bottom = messagesRect?.bottom ? Math.min(messagesRect.bottom, target) : target;
          const tolerance = 72;
          return nodeRect.bottom > bottom + tolerance || nodeRect.bottom < top + 80 || nodeRect.top > bottom || nodeRect.bottom < top;
        })();
      }
    }

    function setActiveOutputForSession(sessionId, node) {
      with (deps) {
        if (!sessionId) return;
        if (node?.dataset?.sessionId && node.dataset.sessionId !== sessionId) return;
        // A connected node belongs to the one active DOM. Background jobs may
        // keep detached cached nodes, but they must never claim the live DOM.
        if (node?.isConnected && sessionId !== state.activeSessionId) return;
        if (node?.dataset && node.dataset.sessionId !== sessionId) node.dataset.sessionId = sessionId;
        if (node) state.activeOutputSessions.set(sessionId, node);
        else state.activeOutputSessions.delete(sessionId);
        if (sessionId === state.activeSessionId) state.activeOutputNode = node || null;
        updateResumeStreamButton();
      }
    }

    function getActiveOutputForSession(sessionId = deps.state.activeSessionId) {
      with (deps) {
        let node = sessionId === state.activeSessionId ? state.activeOutputNode : state.activeOutputSessions.get(sessionId) || null;
        if (node?.isConnected) return node;
        if (sessionId === state.activeSessionId) {
          const found = [...document.querySelectorAll('.message[data-streaming="1"]')].reverse().find(item => !item.dataset.sessionId || item.dataset.sessionId === sessionId);
          if (found) {
            node = found;
            setActiveOutputForSession(sessionId, found);
          }
        }
        return node || null;
      }
    }

    function updateResumeStreamButton() {
      with (deps) {
        const button = $("resumeStreamBtn"), node = getActiveOutputForSession(state.activeSessionId);
        if (!button) return;
        const composer = document.querySelector(".composer")?.getBoundingClientRect();
        if (composer) {
          const viewportHeight = window.innerHeight || document.documentElement?.clientHeight || 0;
          button.style.setProperty("--resume-stream-left", `${composer.left + composer.width / 2}px`);
          button.style.setProperty("--resume-stream-bottom", `${Math.max(0, Math.ceil(viewportHeight - composer.top + 10))}px`);
        }
        const run = getActiveRun(state.activeSessionId);
        const belongs = node?.isConnected && node.closest("#messages") && node.dataset.sessionId === state.activeSessionId;
        const streaming = !!(belongs && node.dataset.streaming === "1" && (!node.dataset.streamKind || node.dataset.streamKind === "chat") && (!node.dataset.streamRunToken || !run?.token || node.dataset.streamRunToken === run.token) && state.busySessions.has(state.activeSessionId));
        const suppressed = now() < state.resumeButtonSuppressUntil;
        const away = streaming && isNodeAwayFromOutputFocus(node);
        const keepVisible = button.classList.contains("show") && streaming && !suppressed && state.userScrollLocked;
        const show = !!((streaming && !suppressed && state.userScrollLocked && away) || keepVisible);
        button.classList.toggle("show", show);
        button.setAttribute("aria-hidden", show ? "false" : "true");
      }
    }

    function focusStreamingOutputMessage(node, options = {}) {
      const el = deps.$("messages");
      if (!el || !node?.isConnected) return false;
      const margin = Number.isFinite(options.margin) ? options.margin : 72;
      const messagesRect = el.getBoundingClientRect?.();
      const nodeRect = node.getBoundingClientRect?.();
      if (!messagesRect || !nodeRect) return false;
      const focusBottom = Math.min(messagesRect.bottom, activeOutputBottomTarget(margin));
      return scrollMessagesByDelta(el, nodeRect.bottom - focusBottom, 480);
    }

    function resumeActiveOutputFocus() {
      with (deps) {
        const node = getActiveOutputForSession(state.activeSessionId);
        if (!node?.isConnected) return;
        const margin = 72;
        const tailLock = streamTailLockFor(node);
        try { root?.ChatUIApp?.appContext?.getWorkflowModule?.('historyAnchorNav')?.cancelPendingJump?.({ clearSpacer: true }); } catch {}
        state.resumeButtonSuppressUntil = now() + 900;
        state.outputPinSuppressUntil = 0;
        $("resumeStreamBtn")?.classList.remove("show");
        $("resumeStreamBtn")?.setAttribute("aria-hidden", "true");
        // Resume from the live message's own geometry. This prevents a historical
        // regeneration from first jumping to the unrelated session tail and then
        // being pulled back to the response on every incoming token.
        // A token can already have queued an output-pin frame when the button is
        // clicked. Cancel it before measuring; otherwise that stale frame runs
        // after this handler and undoes the first-click message anchor.
        cancelScrollTimer();
        cleanupActiveOutputSettler();
        // Resume through the same commit path used by every subsequent chunk.
        // The first click both aligns the message end and establishes the
        // persistent output-end anchor for all later local renders.
        commitStreamingOutput(node, { margin, tailLock, sessionId: state.activeSessionId, force: true });
        queueResumeButtonUpdate();
      }
    }

    function revealNodeAboveComposer(node, margin = 18) {
      with (deps) {
        if (!node?.isConnected) return;
        raf(() => {
          const composer = document.querySelector(".composer")?.getBoundingClientRect();
          const rect = node.getBoundingClientRect();
          const target = (composer?.top || innerHeight) - margin;
          if (rect.bottom > target) window.scrollBy({ top: rect.bottom - target, behavior: "auto" });
        });
      }
    }

    return Object.freeze({
      cancelScrollTimer,
      messagesBottomGap,
      isNearMessagesBottom,
      setMessagesProgrammaticScroll,
      getSessionTailAnchor,
      ensureTailScrollSpace,
      focusSessionTail,
      scheduleSessionTailFocus,
      cancelSessionTailFocusAfterLayout,
      scheduleSessionTailFocusAfterLayout,
      updateAutoScrollLock,
      shouldFollowScroll,
      restoreStreamingFollowIfNearBottom,
      preserveMessageViewport,
      preserveMessageBottomAnchor,
      markManualMessageScroll,
      getComposerSafeBottom,
      scrollToBottom,
      settleScrollToBottom,
      activeOutputBottomTarget,
      lockToStreamingOutput,
      settleActiveOutput,
      armStreamingOutputFocus,
      pinNodeBottomToTarget,
      pinActiveOutputToAnchor,
      commitStreamingOutput,
      scrollToActiveOutput,
      isNodeAwayFromOutputFocus,
      setActiveOutputForSession,
      getActiveOutputForSession,
      updateResumeStreamButton,
      resumeActiveOutputFocus,
      revealNodeAboveComposer,
      cleanupBottomScrollLock,
      releaseBottomScrollLock,
      activateBottomScrollLock,
    });
  }

  const api = Object.freeze({ createScrollFocusWorkflow });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ChatUIAppScrollFocusWorkflow = api;
  if (root?.window) root.window.ChatUIAppScrollFocusWorkflow = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
