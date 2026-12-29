(function initChatUIAppCustomSelectWorkflow(root) {
  'use strict';

  const SELECT_VIEWPORT_GUTTER = 8;
  const SELECT_ANCHOR_GAP = 8;
  const COMPACT_SELECT_MAX_WIDTH = 640;
  const FALLBACK_MENU_MAX_HEIGHT = 250;
  const COMPACT_MENU_MAX_HEIGHT = 'min(42dvh, 320px)';

  function createCustomSelectWorkflow(deps = {}) {
    const { getElement, document, window } = deps;
    const menuBySelect = new WeakMap();
    const ownerByMenu = new WeakMap();
    const placeholderBySelect = new WeakMap();
    let viewportGuardsBound = false;

    function menuForSelect(select) {
      return menuBySelect.get(select) || select?.querySelector?.('.custom-select-menu') || null;
    }

    function clearCustomSelectMenuPosition(menu) {
      if (!menu?.style) return;
      ['left', 'right', 'top', 'bottom', 'width', 'max-height'].forEach(property => {
        menu.style.removeProperty(property);
      });
    }

    function isCompactSelectViewport() {
      if (typeof window?.matchMedia === 'function') {
        return !!window.matchMedia(`(max-width: ${COMPACT_SELECT_MAX_WIDTH}px)`).matches;
      }
      const width = Number(window?.innerWidth) || Number(document?.documentElement?.clientWidth) || 0;
      return width > 0 && width <= COMPACT_SELECT_MAX_WIDTH;
    }

    function viewportDimensions() {
      return {
        width: Number(window?.innerWidth) || Number(document?.documentElement?.clientWidth) || 0,
        height: Number(window?.innerHeight) || Number(document?.documentElement?.clientHeight) || 0,
      };
    }

    function applyPortalMenuState(menu) {
      if (!menu?.style) return;
      menu.classList.add('portal-menu');
      menu.style.setProperty('position', 'fixed', 'important');
      menu.style.setProperty('z-index', '80', 'important');
      menu.style.setProperty('display', 'block', 'important');
      menu.style.setProperty('opacity', '1', 'important');
      menu.style.setProperty('transform', 'none', 'important');
      menu.style.setProperty('pointer-events', 'auto', 'important');
      menu.style.setProperty('overflow-y', 'auto', 'important');
      menu.style.setProperty('overscroll-behavior', 'contain', 'important');
      menu.style.setProperty('-webkit-overflow-scrolling', 'touch', 'important');
      menu.style.setProperty('max-height', `${FALLBACK_MENU_MAX_HEIGHT}px`, 'important');
    }

    // A fixed child of the scrollable config grid can still trigger a grid scroll
    // when an option receives focus. The scroll guard then closes the menu before
    // pointerup, which makes the first selection look ignored. Portaling the menu
    // to body removes that ancestor relationship while retaining the visual anchor.
    function portalCustomSelectMenu(wrapper, menu) {
      if (!wrapper || !menu) return null;
      menuBySelect.set(wrapper, menu);
      ownerByMenu.set(menu, wrapper);
      if (menu.parentNode !== document.body) {
        if (!placeholderBySelect.has(wrapper)) {
          const placeholder = document.createComment('custom-select-menu');
          placeholderBySelect.set(wrapper, placeholder);
          menu.parentNode?.insertBefore?.(placeholder, menu);
        }
        document.body.appendChild(menu);
      }
      applyPortalMenuState(menu);
      return menu;
    }

    function positionCustomSelectMenu(wrapper) {
      const trigger = wrapper?.querySelector?.('.custom-select-trigger');
      const menu = menuForSelect(wrapper);
      if (!trigger || !menu) return null;
      clearCustomSelectMenuPosition(menu);
      const viewport = viewportDimensions();

      if (isCompactSelectViewport()) {
        menu.style.setProperty('position', 'fixed', 'important');
        menu.style.setProperty('left', '14px', 'important');
        menu.style.setProperty('right', '14px', 'important');
        menu.style.setProperty('top', 'auto', 'important');
        menu.style.setProperty('bottom', 'calc(72px + env(safe-area-inset-bottom))', 'important');
        menu.style.setProperty('width', 'auto', 'important');
        menu.style.setProperty('max-height', COMPACT_MENU_MAX_HEIGHT, 'important');
        menu.style.setProperty('z-index', '80', 'important');
        return;
      }

      const triggerRect = trigger.getBoundingClientRect?.();
      if (!triggerRect || !viewport.width || !viewport.height) return null;

      const selectElement = wrapper?.querySelector?.('select');
      const minMenuWidth = Math.max(0, Number(selectElement?.dataset?.menuMinWidth) || 0);
      const availableWidth = Math.max(0, viewport.width - SELECT_VIEWPORT_GUTTER * 2);
      const width = Math.max(0, Math.min(Math.max(Number(triggerRect.width) || 0, minMenuWidth), availableWidth));
      const alignRight = selectElement?.dataset?.menuAlign === 'right';
      const preferredLeft = alignRight
        ? Number(triggerRect.left) + Number(triggerRect.width) - width
        : Number(triggerRect.left);
      const left = Math.max(
        SELECT_VIEWPORT_GUTTER,
        Math.min(preferredLeft || 0, viewport.width - width - SELECT_VIEWPORT_GUTTER),
      );

      menu.style.setProperty('position', 'fixed', 'important');
      menu.style.setProperty('left', `${left}px`, 'important');
      menu.style.setProperty('width', `${width}px`, 'important');
      menu.style.setProperty('right', 'auto', 'important');
      menu.style.setProperty('bottom', 'auto', 'important');
      menu.style.setProperty('z-index', '80', 'important');
      menu.style.setProperty('top', `${Number(triggerRect.bottom) + SELECT_ANCHOR_GAP}px`, 'important');

      const cssMaxHeight = Number.parseFloat(window?.getComputedStyle?.(menu)?.maxHeight) || FALLBACK_MENU_MAX_HEIGHT;
      const measuredHeight = Number(menu.getBoundingClientRect?.().height) || 0;
      const preferredHeight = Math.min(measuredHeight || cssMaxHeight, cssMaxHeight);
      const spaceBelow = Math.max(0, viewport.height - (Number(triggerRect.bottom) + SELECT_ANCHOR_GAP) - SELECT_VIEWPORT_GUTTER);
      const spaceAbove = Math.max(0, Number(triggerRect.top) - SELECT_ANCHOR_GAP - SELECT_VIEWPORT_GUTTER);
      let menuMaxHeight = Math.min(cssMaxHeight, spaceBelow);
      if (preferredHeight > spaceBelow && spaceAbove > spaceBelow) {
        menuMaxHeight = Math.min(cssMaxHeight, spaceAbove);
        const visibleHeight = Math.min(preferredHeight, menuMaxHeight);
        menu.style.setProperty('top', `${Math.max(SELECT_VIEWPORT_GUTTER, Number(triggerRect.top) - SELECT_ANCHOR_GAP - visibleHeight)}px`, 'important');
      }
      menu.style.setProperty('max-height', `${Math.max(0, menuMaxHeight)}px`, 'important');
      return;
    }

    function bindViewportGuards() {
      if (viewportGuardsBound) return;
      viewportGuardsBound = true;
      window?.addEventListener?.('resize', () => {
        document?.querySelectorAll?.('.config-dialog .custom-select.open').forEach(positionCustomSelectMenu);
      });
      document?.addEventListener?.('scroll', event => {
        const target = event?.target;
        if (target?.closest?.('.custom-select, .custom-select-menu')) return;
        const openSelects = [...(document.querySelectorAll?.('.custom-select.open') || [])];
        if (!openSelects.length) return;
        // Streaming scrolls #messages behind an open dialog. Only close when the
        // scroll container actually owns an open selector or the viewport moved.
        const scrollsOpenControl = target === window || target === document
          || target === document?.documentElement || target === document?.body
          || openSelects.some(select => target?.contains?.(select));
        if (scrollsOpenControl) closeAllCustomSelects();
      }, true);
    }

    function restoreCustomSelectMenu(menu) {
      if (!menu) return;
      const owner = menu.closest?.('.custom-select') || ownerByMenu.get(menu);
      const placeholder = owner ? placeholderBySelect.get(owner) : null;
      if (placeholder && menu.parentNode !== owner) {
        placeholder.replaceWith(menu);
        placeholderBySelect.delete(owner);
      } else if (menu.parentNode === document.body && owner) {
        owner.appendChild(menu);
      }
      menu.removeAttribute('style');
      menu.classList.remove('portal-menu');
    }

    function closeAllCustomSelects(except = null) {
      document.querySelectorAll('.custom-select.open').forEach(select => {
        if (select === except) return;
        select.classList.remove('open');
        restoreCustomSelectMenu(menuForSelect(select));
      });
      if (!except) document.querySelectorAll('body > .custom-select-menu.portal-menu').forEach(restoreCustomSelectMenu);
    }

    function renderCustomSelectLabel(target, option, { showLevel = false } = {}) {
      if (!target) return;
      target.innerHTML = '';
      const text = document.createElement('span');
      text.className = 'custom-select-main-text';
      const unrecognized = option?.dataset?.unrecognized === '1';
      text.textContent = unrecognized
        ? (option.textContent || '').replace(/（未知类型）$/, '')
        : option?.textContent || '请选择';
      target.appendChild(text);
      if (showLevel && option?.dataset?.level) {
        const level = document.createElement('small');
        level.className = 'custom-select-option-level';
        level.textContent = option.dataset.level;
        target.appendChild(level);
      }
      if (unrecognized) {
        const badge = document.createElement('span');
        badge.className = 'model-unrecognized-badge';
        badge.textContent = '未知类型';
        target.appendChild(badge);
      }
    }

    function updateCustomSelect(selectElement) {
      const select = selectElement?.closest('.custom-select');
      const value = select?.querySelector('.custom-select-value');
      if (value) renderCustomSelectLabel(value, selectElement.selectedOptions?.[0]);
      menuForSelect(select)?.querySelectorAll('.custom-select-option').forEach(option => {
        option.classList.toggle('selected', option.dataset.value === selectElement.value);
      });
    }

    function refreshCustomSelectOptions(selectElement) {
      const select = selectElement?.closest('.custom-select');
      const menu = menuForSelect(select);
      if (!select || !menu) return;
      menu.innerHTML = '';
      if (selectElement.dataset?.menuTitle) {
        const title = document.createElement('div');
        title.className = 'custom-select-menu-title';
        title.textContent = selectElement.dataset.menuTitle;
        menu.appendChild(title);
      }
      [...selectElement.options].forEach(option => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'custom-select-option';
        item.dataset.value = option.value;
        item.dataset.unrecognized = option.dataset.unrecognized || '0';
        item.setAttribute('role', 'option');
        renderCustomSelectLabel(item, option, { showLevel: true });

        const choose = event => {
          event.preventDefault();
          event.stopPropagation();
          selectElement.value = option.value;
          const EventCtor = document?.defaultView?.Event || root?.Event || Event;
          selectElement.dispatchEvent(new EventCtor('change', { bubbles: true }));
          updateCustomSelect(selectElement);
          closeAllCustomSelects();
        };
        // Do not cancel pointerdown: mobile browsers need the default gesture
        // to remain available for vertical scrolling through long model lists.
        item.addEventListener('pointerdown', event => event.stopPropagation());
        item.addEventListener('pointerup', choose);
        item.addEventListener('mousedown', event => event.stopPropagation());
        item.addEventListener('click', event => event.stopPropagation());
        menu.appendChild(item);
      });
      updateCustomSelect(selectElement);
    }

    function enhanceConfigSelects(ids = ['chatModel', 'defaultChatReasoningType', 'agentModel', 'defaultAgentReasoningType', 'imageModel', 'imageSize', 'sessionChatModel']) {
      bindViewportGuards();
      ids.forEach(id => {
        const selectElement = typeof id === 'string' ? getElement(id) : id;
        if (!selectElement || selectElement.closest('.custom-select')) return;
        const wrapper = document.createElement('div');
        wrapper.className = 'custom-select';
        const trigger = document.createElement('button');
        trigger.type = 'button';
        trigger.className = 'custom-select-trigger';
        trigger.innerHTML = '<span class="custom-select-value"></span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"></path></svg>';
        const associatedLabel = selectElement.closest?.('label')?.querySelector?.('span')?.textContent?.trim()
          || selectElement.labels?.[0]?.textContent?.trim()
          || '';
        const accessibleLabel = selectElement.getAttribute?.('aria-label') || associatedLabel || selectElement.getAttribute?.('title') || '';
        if (accessibleLabel) {
          trigger.setAttribute('aria-label', accessibleLabel);
          trigger.setAttribute('title', selectElement.getAttribute?.('title') || accessibleLabel);
        }
        const menu = document.createElement('div');
        menu.className = 'custom-select-menu';
        menu.setAttribute('role', 'listbox');
        selectElement.parentNode.insertBefore(wrapper, selectElement);
        wrapper.append(selectElement, trigger, menu);
        menuBySelect.set(wrapper, menu);
        menu.addEventListener('click', event => event.stopPropagation());
        trigger.addEventListener('pointerdown', event => {
          event.preventDefault();
          event.stopPropagation();
          const open = !wrapper.classList.contains('open');
          closeAllCustomSelects(wrapper);
          const inConfigDialog = !!wrapper.closest?.('.config-dialog');
          if (open) {
            wrapper.classList.add('open');
            if (inConfigDialog) {
              portalCustomSelectMenu(wrapper, menu);
              positionCustomSelectMenu(wrapper);
            }
          } else {
            wrapper.classList.remove('open');
            if (inConfigDialog) restoreCustomSelectMenu(menu);
            else clearCustomSelectMenuPosition(menu);
          }
        });
        trigger.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
        });
        selectElement.addEventListener('change', () => updateCustomSelect(selectElement));
        refreshCustomSelectOptions(selectElement);
      });
    }

    return Object.freeze({ restoreCustomSelectMenu, closeAllCustomSelects, renderCustomSelectLabel, updateCustomSelect, refreshCustomSelectOptions, enhanceConfigSelects });
  }

  const api = Object.freeze({ createCustomSelectWorkflow });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ChatUIAppCustomSelectWorkflow = api;
  if (root?.window) root.window.ChatUIAppCustomSelectWorkflow = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
