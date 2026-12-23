(function initChatUIAppCustomSelectWorkflow(root) {
  'use strict';

  const SELECT_VIEWPORT_GUTTER = 8;
  const SELECT_ANCHOR_GAP = 8;
  const COMPACT_SELECT_MAX_WIDTH = 640;
  const FALLBACK_MENU_MAX_HEIGHT = 230;

  function createCustomSelectWorkflow(deps = {}) {
    const { getElement, document, window } = deps;
    let viewportGuardsBound = false;

    function clearCustomSelectMenuPosition(menu) {
      if (!menu?.style) return;
      ['position', 'left', 'right', 'top', 'bottom', 'width', 'max-height', 'z-index'].forEach(property => {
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

    // Config dialogs scroll inside .config-grid. A viewport-fixed popup stays out
    // of that scroll overflow, so opening it cannot add a scrollbar or squeeze
    // the sibling connection card.
    function positionCustomSelectMenu(wrapper) {
      const trigger = wrapper?.querySelector?.('.custom-select-trigger');
      const menu = wrapper?.querySelector?.('.custom-select-menu');
      if (!trigger || !menu) return null;
      if (isCompactSelectViewport()) {
        clearCustomSelectMenuPosition(menu);
        return null;
      }
      const viewport = viewportDimensions();
      const triggerRect = trigger.getBoundingClientRect?.();
      if (!triggerRect || !viewport.width || !viewport.height) return null;

      const availableWidth = Math.max(0, viewport.width - SELECT_VIEWPORT_GUTTER * 2);
      const width = Math.max(0, Math.min(Number(triggerRect.width) || 0, availableWidth));
      const left = Math.max(
        SELECT_VIEWPORT_GUTTER,
        Math.min(Number(triggerRect.left) || 0, viewport.width - width - SELECT_VIEWPORT_GUTTER),
      );

      clearCustomSelectMenuPosition(menu);
      menu.style.position = 'fixed';
      menu.style.left = `${left}px`;
      menu.style.width = `${width}px`;
      menu.style.right = 'auto';
      menu.style.bottom = 'auto';
      menu.style.zIndex = '80';
      menu.style.top = `${Number(triggerRect.bottom) + SELECT_ANCHOR_GAP}px`;

      const cssMaxHeight = Number.parseFloat(window?.getComputedStyle?.(menu)?.maxHeight) || FALLBACK_MENU_MAX_HEIGHT;
      const measuredHeight = Number(menu.getBoundingClientRect?.().height) || 0;
      const preferredHeight = Math.min(measuredHeight || cssMaxHeight, cssMaxHeight);
      const spaceBelow = Math.max(0, viewport.height - (Number(triggerRect.bottom) + SELECT_ANCHOR_GAP) - SELECT_VIEWPORT_GUTTER);
      const spaceAbove = Math.max(0, Number(triggerRect.top) - SELECT_ANCHOR_GAP - SELECT_VIEWPORT_GUTTER);
      if (preferredHeight > spaceBelow && spaceAbove > spaceBelow) {
        const maxHeight = Math.min(cssMaxHeight, spaceAbove);
        if (maxHeight < cssMaxHeight) menu.style.maxHeight = `${maxHeight}px`;
        const visibleHeight = Math.min(preferredHeight, maxHeight);
        menu.style.top = `${Math.max(SELECT_VIEWPORT_GUTTER, Number(triggerRect.top) - SELECT_ANCHOR_GAP - visibleHeight)}px`;
      } else if (spaceBelow < cssMaxHeight) {
        menu.style.maxHeight = `${spaceBelow}px`;
      }
      return { left, top: Number.parseFloat(menu.style.top) || 0, width };
    }

    function bindViewportGuards() {
      if (viewportGuardsBound) return;
      viewportGuardsBound = true;
      window?.addEventListener?.('resize', () => {
        document?.querySelectorAll?.('.config-dialog .custom-select.open').forEach(positionCustomSelectMenu);
      });
      document?.addEventListener?.('scroll', event => {
        if (event?.target?.closest?.('.custom-select')) return;
        if (!document.querySelector?.('.config-dialog .custom-select.open')) return;
        closeAllCustomSelects();
      }, true);
    }

    function restoreCustomSelectMenu(menu) {
      if (!menu) return;
      const owner = menu.closest?.('.custom-select') || menu.__ownerSelect;
      if (owner?.__menuPlaceholder && menu.parentNode !== owner) {
        owner.__menuPlaceholder.replaceWith(menu);
        owner.__menuPlaceholder = null;
      } else if (menu.parentNode === document.body && menu.__ownerSelect) {
        menu.__ownerSelect.appendChild(menu);
      }
      menu.removeAttribute('style');
      menu.classList.remove('portal-menu');
    }

    function closeAllCustomSelects(except = null) {
      document.querySelectorAll('.custom-select.open').forEach(select => {
        if (select === except) return;
        select.classList.remove('open');
        restoreCustomSelectMenu(select.querySelector('.custom-select-menu')
          || document.querySelector(`body > .custom-select-menu.portal-menu[data-owner-id="${select.dataset.selectId || ''}"]`));
      });
      if (!except) document.querySelectorAll('body > .custom-select-menu.portal-menu').forEach(restoreCustomSelectMenu);
    }

    function renderCustomSelectLabel(target, option) {
      if (!target) return;
      target.innerHTML = '';
      const text = document.createElement('span');
      text.className = 'custom-select-main-text';
      const unrecognized = option?.dataset?.unrecognized === '1';
      text.textContent = unrecognized
        ? (option.textContent || '').replace(/（未知类型）$/, '')
        : option?.textContent || '请选择';
      target.appendChild(text);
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
      select?.querySelectorAll('.custom-select-option').forEach(option => {
        option.classList.toggle('selected', option.dataset.value === selectElement.value);
      });
    }

    function refreshCustomSelectOptions(selectElement) {
      const select = selectElement?.closest('.custom-select');
      const menu = select?.querySelector('.custom-select-menu');
      if (!select || !menu) return;
      menu.innerHTML = '';
      [...selectElement.options].forEach(option => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'custom-select-option';
        item.dataset.value = option.value;
        item.dataset.unrecognized = option.dataset.unrecognized || '0';
        item.setAttribute('role', 'option');
        renderCustomSelectLabel(item, option);

        const choose = event => {
          event.preventDefault();
          event.stopPropagation();
          selectElement.value = option.value;
          selectElement.dispatchEvent(new Event('change', { bubbles: true }));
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

    function enhanceConfigSelects(ids = ['chatModel', 'agentModel', 'searchModel', 'imageModel', 'imageSize', 'sessionChatModel']) {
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
        const menu = document.createElement('div');
        menu.className = 'custom-select-menu';
        menu.setAttribute('role', 'listbox');
        selectElement.parentNode.insertBefore(wrapper, selectElement);
        wrapper.append(selectElement, trigger, menu);
        trigger.addEventListener('pointerdown', event => {
          event.preventDefault();
          event.stopPropagation();
          const open = !wrapper.classList.contains('open');
          closeAllCustomSelects(wrapper);
          if (open) {
            // Float before removing display:none so the open menu never enters
            // the grid's overflow and never feeds a transient scrollbar width
            // back into the anchor measurement.
            const floatingConfigSelect = wrapper.closest?.('.config-dialog') && positionCustomSelectMenu(wrapper);
            wrapper.classList.add('open');
            if (floatingConfigSelect) positionCustomSelectMenu(wrapper);
          } else {
            wrapper.classList.remove('open');
            if (wrapper.closest?.('.config-dialog')) clearCustomSelectMenuPosition(menu);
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
