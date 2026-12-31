(function initChatUIPluginWorkflow(root) {
  'use strict';

  function pluginService(deps = {}) {
    return deps.pluginService
      || root?.[Symbol.for('chatui.module-registry.v1')]?.get?.('pluginService')
      || (typeof require === 'function' ? require('../../services/plugin-service') : null);
  }

  function createPluginWorkflow(deps = {}) {
    const service = pluginService(deps);
    const documentRef = deps.document || root?.document;
    const byId = id => documentRef?.getElementById?.(id) || null;
    const button = deps.button || byId('mcpConfigBtn');
    const countBadge = deps.countBadge || byId('mcpConfigCount');
    const modal = deps.modal || byId('pluginModal');
    const panel = deps.panel || byId('pluginPanel');
    const overlay = modal || panel;
    const builtinList = deps.builtinList || byId('builtinToolList');
    const list = deps.list || byId('pluginList');
    const close = deps.closeButton || byId('pluginPanelClose');
    const cancel = deps.cancelButton || byId('pluginPanelCancel');
    const save = deps.saveButton || byId('pluginPanelSave');
    const toolsCancel = deps.toolsCancelButton || byId('pluginToolsCancel');
    const toolsSave = deps.toolsSaveButton || byId('pluginToolsSave');
    const listView = deps.listView || byId('pluginListView');
    const toolsView = deps.toolsView || byId('pluginToolsView');
    const toolList = deps.toolList || byId('pluginToolList');
    const toolSearch = deps.toolSearchInput || byId('pluginToolSearch');
    const toolsTitle = deps.toolsTitle || byId('pluginToolsTitle');
    const toolsMeta = deps.toolsMeta || byId('pluginToolsMeta');
    const toolsNotice = deps.toolsNotice || byId('pluginToolsNotice');
    const toolsSelectAll = deps.toolsSelectAllButton || byId('pluginToolsSelectAll');
    const toolsClear = deps.toolsClearButton || byId('pluginToolsClear');
    const notice = deps.notice || byId('pluginNotice');
    const listSummary = deps.listSummary || byId('pluginListSummary');
    const selectionSummary = deps.selectionSummary || byId('pluginSelectionSummary');
    const tokenModal = deps.tokenModal || byId('pluginTokenModal');
    const tokenPanel = deps.tokenPanel || byId('pluginTokenPanel');
    const tokenTitle = deps.tokenTitle || byId('pluginTokenTitle');
    const tokenContext = deps.tokenContext || byId('pluginTokenContext');
    const tokenInput = deps.tokenInput || byId('pluginTokenInput');
    const tokenHelp = deps.tokenHelp || byId('pluginTokenHelp');
    const tokenError = deps.tokenError || byId('pluginTokenError');
    const tokenSave = deps.tokenSaveButton || byId('pluginTokenSave');
    const tokenCancel = deps.tokenCancelButton || byId('pluginTokenCancel');
    const tokenClose = deps.tokenCloseButton || byId('pluginTokenClose');
    const tokenVisibility = deps.tokenVisibilityButton || byId('pluginTokenVisibility');
    const promptUser = typeof deps.prompt === 'function' ? deps.prompt : null;
    const body = documentRef?.body;

    if (!service) {
      return Object.freeze({
        selectedToolIds: () => [],
        webSearchEnabled: () => true,
        setWebSearchEnabled: () => true,
        runPluginChat: async () => { throw new Error('插件服务未加载'); },
        initPanel: () => {},
        loadPlugins: async () => [],
        ensureLoaded: async () => [],
      });
    }

    let plugins = [];
    let loaded = false;
    let loading = false;
    let loadPromise = null;
    let loadError = null;
    let draftSelected = new Set();
    let draftEnabled = new Set();
    let activePluginId = '';
    let toolQuery = '';
    let toolSelectionSnapshot = null;
    let returnFocus = null;
    let tokenDialogConnection = null;
    let tokenReturnFocus = null;
    let webSearchFallbackEnabled = true;
    const AUTH_MODE_COPY = {
      server: {
        label: '服务端鉴权',
        className: 'is-server',
        hint: '无需设置，可直接使用',
        description: '由服务端配置 Token，浏览器无需设置。',
      },
      client: {
        label: '客户端鉴权',
        className: 'is-client',
        hint: '必须设置用户鉴权',
        description: '必须在当前浏览器设置用户 Token 才能调用工具。',
      },
      'client-first': {
        label: '客户端鉴权优先',
        className: 'is-client-first',
        hint: '建议设置，以获取个人级体验',
        description: '优先使用用户 Token，未设置时回退服务端 Token。',
      },
      none: {
        label: '无需鉴权',
        className: 'is-none',
        hint: '无需设置，可直接使用',
        description: '该连接不要求 Token。',
      },
    };

    function storedSelectedToolIds() {
      if (typeof service.selectedToolIds !== 'function') return [];
      return service.selectedToolIds();
    }

    function hasExplicitToolSelection() {
      if (typeof service.hasSelectedToolPreference !== 'function') return true;
      return service.hasSelectedToolPreference();
    }

    function selectableToolIds() {
      const ids = [];
      for (const plugin of plugins) {
        if (!canSelectPlugin(plugin)) continue;
        for (const tool of Array.isArray(plugin.tools) ? plugin.tools : []) {
          if (canSelectTool(plugin, tool)) ids.push(toolId(plugin, tool));
        }
      }
      return [...new Set(ids)];
    }

    function defaultSelectedToolIds() {
      const ids = [];
      for (const plugin of plugins) {
        if (!canSelectPlugin(plugin)) continue;
        for (const tool of Array.isArray(plugin.tools) ? plugin.tools : []) {
          if (canSelectTool(plugin, tool) && tool.defaultEnabled !== false && tool.risk !== 'destructive') {
            ids.push(toolId(plugin, tool));
          }
        }
      }
      return [...new Set(ids)];
    }

    function reconciledSelectedToolIds() {
      const stored = storedSelectedToolIds();
      const selectable = new Set(selectableToolIds());
      const pluginById = new Map(plugins.map(plugin => [plugin.id, plugin]));
      const changedServerIds = new Set();
      for (const id of stored) {
        if (selectable.has(id)) continue;
        const separator = id.lastIndexOf(':');
        const serverId = separator > 0 ? id.slice(0, separator) : '';
        if (serverId && pluginById.has(serverId)) changedServerIds.add(serverId);
      }
      const selected = stored.filter(id => selectable.has(id));
      const selectedSet = new Set(selected);
      for (const serverId of changedServerIds) {
        const plugin = pluginById.get(serverId);
        if (!plugin || !selected.some(id => id.startsWith(serverId + ':'))) continue;
        for (const tool of Array.isArray(plugin.tools) ? plugin.tools : []) {
          if (!canSelectTool(plugin, tool) || tool.defaultEnabled === false || tool.risk !== 'read') continue;
          const id = toolId(plugin, tool);
          if (selectedSet.has(id)) continue;
          selectedSet.add(id);
          selected.push(id);
        }
      }
      return selected;
    }

    function configuredSelectedToolIds({ strict = false } = {}) {
      const explicit = hasExplicitToolSelection();
      if (!plugins.length) return [];
      const selectable = new Set(selectableToolIds());
      if (!explicit) return defaultSelectedToolIds();
      const stored = storedSelectedToolIds();
      const selected = reconciledSelectedToolIds();
      const missing = stored.filter(id => !selectable.has(id));
      if (strict && missing.length) {
        const recoveredServers = new Set();
        for (const id of missing) {
          const separator = id.lastIndexOf(':');
          const serverId = separator > 0 ? id.slice(0, separator) : '';
          if (serverId && selected.some(selectedId => selectedId.startsWith(serverId + ':'))) {
            recoveredServers.add(serverId);
          }
        }
        const unrecovered = missing.some(id => {
          const separator = id.lastIndexOf(':');
          const serverId = separator > 0 ? id.slice(0, separator) : '';
          return !recoveredServers.has(serverId);
        });
        if (unrecovered) {
          const error = new Error('已选择的 MCP 工具当前不可用，请重试；如果暂时不需要 MCP，可在插件面板清空工具选择或停用相关服务后继续。');
          error.code = 'PLUGINS_UNAVAILABLE';
          throw error;
        }
      }
      return selected;
    }

    function selectedToolIds(options = {}) {
      return configuredSelectedToolIds(options);
    }

    function toolId(plugin = {}, tool = {}) { return `${plugin.id}:${tool.name}`; }

    function pluginAuthType(plugin = {}) {
      return String(plugin.authType || plugin.auth?.type || 'none').trim().toLowerCase();
    }

    function supportsClientToken(plugin = {}) {
      const authType = pluginAuthType(plugin);
      return authType === 'client' || authType === 'client-first';
    }

    function requiresClientToken(plugin = {}) {
      return pluginAuthType(plugin) === 'client';
    }

    function isClientFirstAuth(plugin = {}) {
      return pluginAuthType(plugin) === 'client-first';
    }

    function hasClientToken(connectionId) {
      if (typeof service.clientToken !== 'function') return false;
      try { return !!service.clientToken(String(connectionId || '')); } catch { return false; }
    }

    function isClientAuthorized(plugin = {}) {
      return plugin.clientAuthorized === true || hasClientToken(plugin.connectionId || plugin.id);
    }

    function isAvailable(plugin = {}) {
      return plugin.enabled !== false;
    }

    function isPluginReady(plugin = {}) {
      return plugin.availability === 'ready';
    }

    function isEnabled(plugin = {}) {
      return isAvailable(plugin) && draftEnabled.has(plugin.id);
    }

    function canSelectPlugin(plugin = {}) {
      return isEnabled(plugin) && isPluginReady(plugin) && (!requiresClientToken(plugin) || isClientAuthorized(plugin));
    }

    function canSelectTool(plugin = {}) {
      return canSelectPlugin(plugin);
    }

    function pluginConnectionId(plugin = {}) {
      return String(plugin.connectionId || plugin.id || '');
    }

    function pluginConnections() {
      const groups = [];
      const byId = new Map();
      for (const plugin of plugins) {
        const id = pluginConnectionId(plugin);
        if (!id) continue;
        let group = byId.get(id);
        if (!group) {
          group = {
            id,
            label: String(plugin.connectionLabel || plugin.label || plugin.id || 'MCP 服务'),
            type: plugin.type === 'mcp' ? 'mcp' : 'http',
            plugins: [],
          };
          byId.set(id, group);
          groups.push(group);
        }
        group.plugins.push(plugin);
      }
      return groups;
    }

    function findConnection(connectionId) {
      return pluginConnections().find(connection => connection.id === connectionId) || null;
    }

    function connectionIsEnabled(connection = {}) {
      const items = Array.isArray(connection.plugins) ? connection.plugins : [];
      return items.length > 0 && items.every(isEnabled);
    }

    function connectionIsReady(connection = {}) {
      const items = Array.isArray(connection.plugins) ? connection.plugins : [];
      return items.length > 0 && items.every(isPluginReady);
    }

    function connectionIsPartiallyEnabled(connection = {}) {
      const items = Array.isArray(connection.plugins) ? connection.plugins : [];
      const enabled = items.filter(isEnabled).length;
      return enabled > 0 && enabled < items.length;
    }

    function enabledConnectionCount() {
      return pluginConnections().filter(connectionIsEnabled).length;
    }

    function connectionSupportsClientToken(connection = {}) {
      return (connection.plugins || []).some(supportsClientToken);
    }

    function connectionRequiresClientToken(connection = {}) {
      return (connection.plugins || []).some(requiresClientToken);
    }

    function connectionIsClientFirst(connection = {}) {
      return (connection.plugins || []).some(isClientFirstAuth) && !connectionRequiresClientToken(connection);
    }

    function connectionHasUserToken(connection = {}) {
      return (connection.plugins || []).some(plugin => supportsClientToken(plugin) && isClientAuthorized(plugin));
    }

    function connectionIsClientAuthorized(connection = {}) {
      return (connection.plugins || []).every(plugin => !requiresClientToken(plugin) || isClientAuthorized(plugin));
    }

    function connectionAuthMode(connection = {}) {
      const items = Array.isArray(connection.plugins) ? connection.plugins : [];
      if (items.some(requiresClientToken)) return 'client';
      if (items.some(isClientFirstAuth)) return 'client-first';
      if (items.some(plugin => pluginAuthType(plugin) === 'server')) return 'server';
      return 'none';
    }

    function connectionAuthModeMeta(connection = {}) {
      const mode = connectionAuthMode(connection);
      return { mode, ...(AUTH_MODE_COPY[mode] || AUTH_MODE_COPY.none) };
    }

    function connectionToolCount(connection = {}) {
      return (connection.plugins || []).reduce((total, plugin) => total + (Array.isArray(plugin.tools) ? plugin.tools.length : 0), 0);
    }

    function connectionSelectedToolCount(connection = {}) {
      return connectionTools(connection).filter(({ plugin, tool }) => draftSelected.has(toolId(plugin, tool))).length;
    }

    function connectionTools(connection = {}) {
      return (connection.plugins || []).flatMap(plugin => (Array.isArray(plugin.tools) ? plugin.tools : [])
        .map(tool => ({ plugin, tool })));
    }

    function element(tag, className = '', text = '') {
      const node = documentRef.createElement(tag);
      if (className) node.className = className;
      if (text !== '') node.textContent = text;
      return node;
    }

    function createIcon(name) {
      const namespace = 'http://www.w3.org/2000/svg';
      const svg = documentRef.createElementNS(namespace, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('focusable', 'false');
      const pathData = {
        tools: [
          'M3 6h.01M8 6h13',
          'M3 12h.01M8 12h13',
          'M3 18h.01M8 18h13',
        ],
        key: [
          'M7.5 21a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11Z',
          'm15.5 7.5 3 3L22 7l-3-3',
          'm21 2-9.6 9.6',
        ],
        globe: [
          'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z',
          'M3.5 9h17M3.5 15h17',
          'M12 3c2.2 2.6 3.4 5.6 3.4 9s-1.2 6.4-3.4 9c-2.2-2.6-3.4-5.6-3.4-9S9.8 5.6 12 3Z',
        ],
      }[name] || [];
      for (const d of pathData) {
        const path = documentRef.createElementNS(namespace, 'path');
        path.setAttribute('d', d);
        svg.append(path);
      }
      return svg;
    }

    function iconButton(className, label, iconName) {
      const button = element('button', className);
      button.type = 'button';
      button.append(createIcon(iconName), element('span', '', label));
      return button;
    }

    function emptyState(title, hint = '') {
      const box = element('div', 'plugin-empty');
      box.append(element('strong', '', title));
      if (hint) box.append(element('small', '', hint));
      return box;
    }

    function storedEnabledIds() {
      if (typeof service.enabledPluginIds !== 'function') return null;
      return service.enabledPluginIds();
    }

    function syncDraft() {
      const persistedEnabled = storedEnabledIds();
      const availablePlugins = plugins.filter(isAvailable);
      const availableIds = new Set(availablePlugins.map(plugin => plugin.id));
      if (Array.isArray(persistedEnabled)) {
        const allowed = new Set(persistedEnabled);
        const matched = [...availableIds].filter(id => allowed.has(id));
        draftEnabled = new Set(matched.length > 0 || persistedEnabled.length === 0 ? matched : availableIds);
      } else {
        draftEnabled = new Set(availableIds);
      }

      const explicitSelection = hasExplicitToolSelection();
      if (!plugins.length) {
        draftSelected = new Set();
        return;
      }
      draftSelected = new Set(explicitSelection
        ? reconciledSelectedToolIds()
        : defaultSelectedToolIds());
    }

    function webSearchStatus() {
      if (service && typeof service.webSearchState === 'function') {
        try {
          const state = service.webSearchState();
          if (state && typeof state === 'object') {
            const configured = state.configured !== false;
            return {
              configured,
              enabled: configured && state.enabled === true,
              enabledByDefault: state.enabledByDefault !== false,
              source: String(state.source || ''),
            };
          }
        } catch {}
      }
      if (service && typeof service.webSearchEnabled === 'function') {
        try {
          const enabled = service.webSearchEnabled() !== false;
          return { configured: true, enabled, enabledByDefault: enabled, source: 'service' };
        } catch {}
      }
      const enabled = webSearchFallbackEnabled !== false;
      return { configured: true, enabled, enabledByDefault: enabled, source: 'fallback' };
    }

    function isWebSearchEnabled() {
      return webSearchStatus().enabled;
    }

    function setWebSearchEnabled(enabled) {
      if (!webSearchStatus().configured) return false;
      const normalized = enabled !== false;
      webSearchFallbackEnabled = normalized;
      const hadFocus = documentRef?.activeElement?.matches?.('input[data-builtin-tool="web-search"]') === true;
      if (service && typeof service.saveWebSearchEnabled === 'function') {
        try { service.saveWebSearchEnabled(normalized); } catch {}
      }
      renderBuiltinTools();
      updateChrome();
      updateButton(selectedToolIds().length);
      if (hadFocus) {
        builtinList?.querySelector?.('input[data-builtin-tool="web-search"]')?.focus?.();
      }
      return normalized;
    }

    function renderBuiltinTools() {
      if (!builtinList) return;
      builtinList.replaceChildren();
      const status = webSearchStatus();
      const enabled = status.enabled;
      const configured = status.configured;
      const row = element('article', 'plugin-row plugin-builtin-row');
      row.dataset.builtinTool = 'web-search';
      row.classList.toggle('is-disabled', !enabled);
      row.classList.toggle('is-unavailable', !configured);

      const info = element('div', 'plugin-info');
      const icon = element('span', 'plugin-icon plugin-icon-web-search');
      icon.setAttribute('aria-hidden', 'true');
      icon.append(createIcon('globe'));
      const copy = element('div', 'plugin-info-copy');
      const nameRow = element('div', 'plugin-name-row');
      nameRow.append(
        element('h3', 'plugin-name', '联网搜索'),
        element('span', 'plugin-auth-mode is-server', '内置'),
      );
      const meta = element('div', 'plugin-meta');
      meta.append(
        element('span', 'plugin-badge is-type', '全局'),
        element('span', 'plugin-meta-divider'),
        element('span', 'plugin-tool-count', configured ? '由管理后台提供 Endpoint、Key 与模型' : '等待管理后台配置'),
        element('span', 'plugin-meta-divider'),
        element('span', `plugin-auth-status${configured && enabled ? ' is-authorized' : ''}`, configured ? (enabled ? '已开启' : '已关闭') : '未配置'),
      );
      copy.append(nameRow, meta);
      info.append(icon, copy);

      const actions = element('div', 'plugin-row-actions');
      const switchLabel = element('label', 'plugin-switch');
      switchLabel.title = !configured
        ? '请先在管理后台配置联网搜索服务和模型'
        : `${enabled ? '关闭' : '开启'}联网搜索`;
      const switchControl = element('span', 'plugin-switch-control');
      const switchInput = element('input', 'plugin-switch-input');
      switchInput.type = 'checkbox';
      switchInput.setAttribute('role', 'switch');
      switchInput.checked = enabled;
      switchInput.disabled = !configured;
      switchInput.dataset.builtinTool = 'web-search';
      switchInput.setAttribute('aria-label', configured ? '是否启用联网搜索' : '联网搜索尚未在管理后台配置');
      switchInput.addEventListener('change', () => setWebSearchEnabled(switchInput.checked));
      const switchTrack = element('span', 'plugin-switch-track');
      switchTrack.append(element('span', 'plugin-switch-thumb'));
      switchControl.append(switchInput, switchTrack);
      switchLabel.append(switchControl);
      actions.append(switchLabel);

      row.append(info, actions);
      builtinList.append(row);
    }

    function updateButton(count = 0) {
      if (!button) return;
      const selectedCount = Math.max(0, Number(count) || 0);
      const enabledCount = enabledConnectionCount();
      const webSearchEnabled = isWebSearchEnabled();
      const activeToolCount = enabledCount + (webSearchEnabled ? 1 : 0);
      if (countBadge) {
        countBadge.hidden = activeToolCount <= 0;
        countBadge.textContent = activeToolCount > 0 ? String(activeToolCount) : '';
        countBadge.setAttribute('aria-hidden', 'true');
      }
      button.dataset.mcpServiceCount = String(enabledCount);
      button.dataset.webSearchEnabled = webSearchEnabled ? 'true' : 'false';
      button.dataset.toolCount = String(activeToolCount);
      const details = [];
      if (webSearchEnabled) details.push('联网搜索已开启');
      if (enabledCount > 0) details.push(`已启用 ${enabledCount} 个 MCP 服务`);
      if (selectedCount > 0) details.push(`已选 ${selectedCount} 个 MCP 工具`);
      const label = details.length ? `工具（${details.join('，')}）` : '工具';
      button.classList.toggle('has-tools', webSearchEnabled || selectedCount > 0);
      button.title = label;
      button.setAttribute('aria-label', label);
    }

    function updateChrome() {
      const connections = pluginConnections();
      const enabledCount = enabledConnectionCount();
      const partialCount = connections.filter(connectionIsPartiallyEnabled).length;
      if (listSummary) {
        listSummary.textContent = connections.length
          ? `共 ${connections.length} 个连接 · ${enabledCount} 个已启用${partialCount ? ` · ${partialCount} 个部分启用` : ''}`
          : '';
      }
      if (selectionSummary) {
        selectionSummary.replaceChildren();
        const count = draftSelected.size;
        const parts = [];
        if (isWebSearchEnabled()) parts.push('联网搜索已开启');
        if (count > 0) parts.push(`已选 MCP 工具：${count} 个`);
        selectionSummary.textContent = parts.length ? parts.join(' · ') : '未选择工具，将保持普通对话';
      }
    }

    function showNotice(message, tone = 'info') {
      if (!notice) return;
      notice.classList.remove('is-warning', 'is-success', 'is-error');
      if (!message) {
        notice.hidden = true;
        notice.textContent = '';
        return;
      }
      if (['warning', 'success', 'error'].includes(tone)) notice.classList.add(`is-${tone}`);
      notice.textContent = String(message);
      notice.hidden = false;
    }

    function renderLoading() {
      renderBuiltinTools();
      if (!list) return;
      list.replaceChildren(emptyState('正在加载 MCP 列表…', '正在读取服务端已配置的 MCP 与 HTTP 插件。'));
      if (listSummary) listSummary.textContent = '';
    }

    function renderLoadError(error) {
      renderBuiltinTools();
      if (!list) return;
      const message = error?.message || 'MCP 列表暂时不可用，请稍后重试。';
      const box = emptyState(message, '请确认网络与服务端插件配置后重试。');
      box.classList.add('plugin-error');
      const retry = element('button', 'plugin-retry-btn', '重试');
      retry.type = 'button';
      retry.dataset.pluginAction = 'retry-load';
      retry.addEventListener('click', () => { void reloadPlugins(); });
      box.append(retry);
      list.replaceChildren(box);
      if (listSummary) listSummary.textContent = '';
    }

    function renderList() {
      renderBuiltinTools();
      if (!list || !panel) return;
      if (loading && !plugins.length) {
        renderLoading();
        return;
      }
      list.replaceChildren();
      const connections = pluginConnections();
      if (!connections.length) {
        list.append(emptyState('尚未配置 MCP 或 HTTP 插件。', '在服务端配置完成后重新打开面板即可查看。'));
        updateChrome();
        return;
      }

      for (const connection of connections) {
        const enabled = connectionIsEnabled(connection);
        const ready = connectionIsReady(connection);
        const partiallyEnabled = connectionIsPartiallyEnabled(connection);
        const supportsClientAuth = connectionSupportsClientToken(connection);
        const requiresClientAuth = connectionRequiresClientToken(connection);
        const clientFirst = connectionIsClientFirst(connection);
        const authorized = connectionIsClientAuthorized(connection);
        const hasUserToken = connectionHasUserToken(connection);
        const authMode = connectionAuthModeMeta(connection);
        const toolCount = connectionToolCount(connection);
        const selectedToolCount = connectionSelectedToolCount(connection);
        const row = element('article', 'plugin-row');
        row.dataset.pluginId = connection.id;
        row.dataset.connectionId = connection.id;
        row.classList.toggle('is-disabled', !enabled && !partiallyEnabled);
        row.classList.toggle('is-unavailable', !ready);
        row.classList.toggle('needs-auth', requiresClientAuth && !authorized);

        const info = element('div', 'plugin-info');
        const iconLabel = connection.type === 'mcp'
          ? (String(connection.label || '').replace(/\s+/g, '').slice(0, 1) || 'M').toUpperCase()
          : 'H';
        const icon = element('span', `plugin-icon${connection.type === 'mcp' ? '' : ' is-http'}`, iconLabel);
        icon.setAttribute('aria-hidden', 'true');
        const copy = element('div', 'plugin-info-copy');
        const nameRow = element('div', 'plugin-name-row');
        const title = element('h3', 'plugin-name', connection.label);
        const authModeBadge = element('span', `plugin-auth-mode ${authMode.className}`, authMode.label);
        authModeBadge.dataset.pluginAuthMode = authMode.mode;
        authModeBadge.title = authMode.description;
        nameRow.append(title, authModeBadge);
        const meta = element('div', 'plugin-meta');
        meta.append(element('span', 'plugin-badge is-type', connection.type === 'mcp' ? 'MCP' : 'HTTP'));
        if (!ready) {
          const availabilityBadge = element('span', 'plugin-badge is-unavailable', '不可用');
          availabilityBadge.title = 'MCP 工具目录暂时不可用，请重新加载后重试';
          meta.append(availabilityBadge);
        }
        meta.append(element('span', 'plugin-meta-divider'));
        meta.append(element('span', 'plugin-tool-count', `${toolCount} 个工具`));
        const selectedMeta = element('span', `plugin-tool-selected${selectedToolCount > 0 ? ' has-selection' : ''}`, `已选 ${selectedToolCount} 个`);
        selectedMeta.title = `当前已选 ${selectedToolCount} / ${toolCount} 个工具`;
        meta.append(element('span', 'plugin-meta-divider'));
        meta.append(selectedMeta);
        if (connection.plugins.length > 1) {
          meta.append(element('span', 'plugin-badge', `${connection.plugins.length} 个工具分组`));
        }
        meta.append(element('span', 'plugin-meta-divider'));
        meta.append(element('span', 'plugin-auth-hint', authMode.hint));
        if (supportsClientAuth) {
          const tokenSet = requiresClientAuth ? authorized : hasUserToken;
          const statusText = clientFirst
            ? (hasUserToken ? '已设置用户 Token' : '使用服务端 Token')
            : (authorized ? '已设置用户 Token' : '未设置用户 Token');
          const statusClass = clientFirst
            ? (hasUserToken ? ' is-authorized' : ' is-fallback')
            : (authorized ? ' is-authorized' : '');
          meta.append(element('span', `plugin-auth-status${statusClass}`, statusText));
        }
        copy.append(nameRow, meta);
        info.append(icon, copy);

        const actions = element('div', 'plugin-row-actions');
        const toolsButton = iconButton('plugin-tools-btn', '展示工具', 'tools');
        toolsButton.dataset.pluginAction = 'show-tools';
        toolsButton.dataset.pluginId = connection.id;
        toolsButton.setAttribute('aria-label', `展示 ${connection.label} 的工具`);
        toolsButton.addEventListener('click', () => openToolsView(connection.id));
        actions.append(toolsButton);

        if (supportsClientAuth) {
          const tokenSet = requiresClientAuth ? authorized : hasUserToken;
          const authButton = iconButton(
            `plugin-auth-btn${clientFirst ? ' is-optional' : ''}`,
            tokenSet ? '更新 Token' : '设置 Token',
            'key',
          );
          authButton.dataset.pluginAction = 'authorize';
          authButton.dataset.pluginId = connection.id;
          authButton.setAttribute('aria-label', `${tokenSet ? '更新' : '设置'} ${connection.label} 用户 Token`);
          authButton.addEventListener('click', () => { void requestAuthorization(connection); });
          actions.append(authButton);
        }

        const switchLabel = element('label', 'plugin-switch');
        switchLabel.title = `${enabled ? '停用' : '启用'} ${connection.label}`;
        const switchControl = element('span', 'plugin-switch-control');
        const switchInput = element('input', 'plugin-switch-input');
        switchInput.type = 'checkbox';
        switchInput.setAttribute('role', 'switch');
        switchInput.checked = enabled;
        switchInput.indeterminate = partiallyEnabled;
        switchInput.disabled = connection.plugins.every(plugin => !isAvailable(plugin));
        switchInput.dataset.pluginId = connection.id;
        switchInput.dataset.connectionId = connection.id;
        switchInput.setAttribute('aria-label', `是否启用 ${connection.label}`);
        switchInput.addEventListener('change', () => setConnectionEnabled(connection, switchInput.checked));
        const switchTrack = element('span', 'plugin-switch-track');
        switchTrack.append(element('span', 'plugin-switch-thumb'));
        switchControl.append(switchInput, switchTrack);
        switchLabel.append(switchControl);
        actions.append(switchLabel);

        row.append(info, actions);
        list.append(row);
      }
      updateChrome();
    }

    function setConnectionEnabled(connection, next) {
      const items = connection?.plugins || [];
      if (!items.length || items.every(plugin => !isAvailable(plugin))) return;
      const hadFocus = documentRef.activeElement?.matches?.('input[role="switch"]') === true;
      for (const plugin of items) {
        if (!isAvailable(plugin)) continue;
        if (next) draftEnabled.add(plugin.id);
        else draftEnabled.delete(plugin.id);
      }

      const enabledIds = plugins
        .filter(item => isAvailable(item) && draftEnabled.has(item.id))
        .map(item => item.id);
      if (typeof service.saveEnabledPluginIds === 'function') {
        service.saveEnabledPluginIds(enabledIds);
      }

      if (!next) {
        syncDraft();
        if (hasExplicitToolSelection() && typeof service.saveSelectedToolIds === 'function') {
          service.saveSelectedToolIds([...draftSelected]);
        }
      }
      syncDraft();
      renderList();
      if (activePluginId === connection.id) renderToolsView();
      updateChrome();
      updateButton(selectedToolIds().length);
      if (hadFocus) {
        const nextSwitch = [...list.querySelectorAll('input[role="switch"]')]
          .find(input => input.dataset.pluginId === connection.id);
        nextSwitch?.focus?.();
      }
    }

    function setDialogCloseLabel(label) {
      close?.setAttribute?.('aria-label', label);
      if (close) close.title = label;
    }

    function isToolsViewActive() {
      return Boolean(activePluginId && toolsView && !toolsView.hidden);
    }

    function syncFooterActions() {
      const toolsActive = isToolsViewActive();
      if (save) save.hidden = toolsActive;
      if (cancel) cancel.hidden = toolsActive;
      if (toolsSave) toolsSave.hidden = !toolsActive;
      if (toolsCancel) toolsCancel.hidden = !toolsActive;
    }

    function focusConnectionToolsButton(connectionId) {
      const trigger = [...(list?.querySelectorAll?.('[data-plugin-action="show-tools"]') || [])]
        .find(node => node.dataset?.pluginId === connectionId);
      trigger?.focus?.();
    }

    function connectionDraftSelection(connection) {
      const pluginIds = new Set((connection?.plugins || []).map(plugin => plugin.id));
      return new Set([...draftSelected].filter(id => {
        const separator = id.lastIndexOf(':');
        return separator > 0 && pluginIds.has(id.slice(0, separator));
      }));
    }

    function returnToListFromTools(connectionId) {
      showNotice('');
      showListView();
      renderList();
      updateChrome();
      focusConnectionToolsButton(connectionId);
    }

    function showListView() {
      activePluginId = '';
      toolQuery = '';
      toolSelectionSnapshot = null;
      if (toolSearch) toolSearch.value = '';
      if (listView) listView.hidden = false;
      if (toolsView) toolsView.hidden = true;
      setDialogCloseLabel('关闭工具');
      syncFooterActions();
    }

    function openToolsView(connectionId) {
      const connection = findConnection(connectionId);
      if (!connection) return;
      activePluginId = connectionId;
      toolQuery = '';
      toolSelectionSnapshot = connectionDraftSelection(connection);
      if (toolSearch) toolSearch.value = '';
      showNotice('');
      if (listView) listView.hidden = true;
      if (toolsView) toolsView.hidden = false;
      setDialogCloseLabel('关闭工具列表');
      syncFooterActions();
      renderToolsView();
      close?.focus?.();
    }

    function closeCurrentPluginView() {
      if (isToolsViewActive()) {
        const connectionId = activePluginId;
        returnToListFromTools(connectionId);
        return;
      }
      togglePanel(false);
    }

    function saveCurrentConnectionTools() {
      const connectionId = activePluginId;
      const ids = validSelectedToolIds();
      const saved = service.saveSelectedToolIds(ids);
      const normalized = Array.isArray(saved) ? saved : ids;
      draftSelected = new Set(normalized);
      updateButton(normalized.length);
      returnToListFromTools(connectionId);
    }

    function cancelCurrentConnectionTools() {
      const connectionId = activePluginId;
      const connection = findConnection(connectionId);
      if (!connection) {
        showListView();
        return;
      }
      const pluginIds = new Set(connection.plugins.map(plugin => plugin.id));
      for (const id of [...draftSelected]) {
        const separator = id.lastIndexOf(':');
        if (separator > 0 && pluginIds.has(id.slice(0, separator))) draftSelected.delete(id);
      }
      for (const id of toolSelectionSnapshot || []) {
        const separator = id.lastIndexOf(':');
        if (separator > 0 && pluginIds.has(id.slice(0, separator))) draftSelected.add(id);
      }
      returnToListFromTools(connectionId);
    }

    function renderToolsNotice(connection) {
      if (!toolsNotice) return;
      toolsNotice.replaceChildren();
      toolsNotice.classList.remove('is-warning', 'is-success', 'is-error');
      if (!connection) {
        toolsNotice.hidden = true;
        return;
      }
      if (!connectionIsEnabled(connection)) {
        toolsNotice.classList.add('is-warning');
        const copy = connectionIsPartiallyEnabled(connection)
          ? '该 MCP 连接仅部分工具分组处于启用状态。重新启用连接后才能选择全部工具。'
          : '该 MCP 当前未启用。启用后才能选择工具，停用期间不会向模型发送其工具。';
        toolsNotice.append(element('span', '', copy));
        toolsNotice.hidden = false;
        return;
      }
      if (connectionRequiresClientToken(connection) && !connectionIsClientAuthorized(connection)) {
        toolsNotice.classList.add('is-warning');
        toolsNotice.append(element('span', '', '该 MCP 使用客户端鉴权。请点击右上角关闭返回连接列表，设置用户 Token 后再选择工具。'));
        toolsNotice.hidden = false;
        return;
      }
      toolsNotice.hidden = true;
    }

    function syncToolsToolbar() {
      if (!toolList) return;
      const selectable = [...toolList.querySelectorAll('input[type="checkbox"]:not(:disabled)')];
      const allChecked = selectable.length > 0 && selectable.every(input => input.checked);
      const anyChecked = selectable.some(input => input.checked);
      const scope = toolQuery.trim() ? '当前搜索结果的' : '';
      if (toolsSelectAll) {
        toolsSelectAll.disabled = selectable.length === 0;
        toolsSelectAll.textContent = allChecked ? '取消全选' : '全选';
        toolsSelectAll.title = `${allChecked ? '取消全选' : '全选'}${scope}工具`;
        toolsSelectAll.setAttribute('aria-pressed', allChecked ? 'true' : 'false');
      }
      if (toolsClear) {
        toolsClear.disabled = !anyChecked;
        toolsClear.title = `清空${scope}工具`;
      }
    }

    function renderToolsView() {
      const connection = findConnection(activePluginId);
      if (!connection) {
        showListView();
        return;
      }
      if (toolsTitle) toolsTitle.textContent = connection.label;
      if (toolsMeta) {
        const count = connectionToolCount(connection);
        const groupText = connection.plugins.length > 1 ? ` · ${connection.plugins.length} 个工具分组` : '';
        const authMode = connectionAuthModeMeta(connection);
        toolsMeta.textContent = `${connection.type === 'mcp' ? 'MCP' : 'HTTP'} · ${count} 个工具${groupText} · ${authMode.label}（${authMode.hint}）`;
      }
      renderToolsNotice(connection);
      if (toolSearch && toolSearch.value !== toolQuery) toolSearch.value = toolQuery;
      if (!toolList) return;
      toolList.replaceChildren();
      const allTools = connectionTools(connection);
      const query = toolQuery.trim().toLowerCase();
      const tools = query
        ? allTools.filter(({ tool }) => `${tool.name || ''}\n${tool.description || ''}`.toLowerCase().includes(query))
        : allTools;
      if (!allTools.length) toolList.append(emptyState('该 MCP 未提供可用工具。'));
      else if (!tools.length) toolList.append(emptyState('没有匹配的工具。', '换个关键词，或清空搜索后查看全部工具。'));

      for (const { plugin, tool } of tools) {
        const key = toolId(plugin, tool);
        const selectable = canSelectTool(plugin, tool);
        const row = element('label', 'plugin-tool-row');
        row.classList.toggle('is-locked', !selectable);
        const input = element('input');
        input.type = 'checkbox';
        input.value = key;
        input.dataset.toolId = key;
        input.dataset.pluginId = plugin.id;
        input.disabled = !selectable;
        input.checked = selectable && draftSelected.has(key);
        row.classList.toggle('is-selected', input.checked);
        input.addEventListener('change', () => {
          if (input.checked) draftSelected.add(key);
          else draftSelected.delete(key);
          row.classList.toggle('is-selected', input.checked);
          updateChrome();
          syncToolsToolbar();
        });
        const top = element('span', 'plugin-tool-card-top');
        const risk = ['read', 'write', 'destructive'].includes(tool.risk) ? tool.risk : 'read';
        const riskLabel = risk === 'destructive' ? '破坏性' : risk === 'write' ? '写入' : '只读';
        const toolName = String(tool.name || '').trim() || '未命名工具';
        input.setAttribute('aria-label', `选择工具 ${toolName}`);
        const riskBadge = element('span', `plugin-tool-risk is-${risk}`);
        riskBadge.append(element('i'), riskLabel);
        top.append(input, element('code', 'plugin-tool-name', toolName), riskBadge);
        row.append(top);
        const description = String(tool.description || '').trim();
        if (description) row.append(element('span', 'plugin-tool-desc', description));
        if (!isEnabled(plugin)) row.append(element('span', 'plugin-tool-hint', '启用该 MCP 后才能选择。'));
        else if (!isPluginReady(plugin)) row.append(element('span', 'plugin-tool-hint', '该 MCP 目录当前不可用，请重新加载后重试。'));
        else if (requiresClientToken(plugin) && !isClientAuthorized(plugin)) row.append(element('span', 'plugin-tool-hint', '完成客户端授权后才能选择。'));
        toolList.append(row);
      }
      syncToolsToolbar();
    }

    function toggleSelectAllTools() {
      if (!toolList) return;
      const selectable = [...toolList.querySelectorAll('input[type="checkbox"]:not(:disabled)')];
      if (!selectable.length) return;
      const shouldCheck = !selectable.every(input => input.checked);
      for (const input of selectable) {
        input.checked = shouldCheck;
        input.closest?.('.plugin-tool-row')?.classList.toggle('is-selected', input.checked);
        if (shouldCheck) draftSelected.add(input.value);
        else draftSelected.delete(input.value);
      }
      updateChrome();
      syncToolsToolbar();
    }

    function clearActivePluginTools() {
      if (!toolList) return;
      for (const input of toolList.querySelectorAll('input[type="checkbox"]')) {
        input.checked = false;
        input.closest?.('.plugin-tool-row')?.classList.remove('is-selected');
        draftSelected.delete(input.value);
      }
      updateChrome();
      syncToolsToolbar();
    }

    function isTokenDialogOpen() {
      return tokenModal?.getAttribute?.('aria-hidden') === 'false';
    }

    function setTokenVisibility(visible) {
      if (!tokenInput) return;
      tokenInput.type = visible ? 'text' : 'password';
      if (tokenVisibility) {
        tokenVisibility.textContent = visible ? '隐藏' : '显示';
        tokenVisibility.setAttribute('aria-label', visible ? '隐藏 Token' : '显示 Token');
      }
    }

    function setTokenDialogError(message = '') {
      if (!tokenError) return;
      const hasError = Boolean(message);
      tokenError.textContent = hasError ? String(message) : '';
      tokenError.hidden = !hasError;
      if (tokenInput) {
        if (hasError) tokenInput.setAttribute('aria-invalid', 'true');
        else tokenInput.removeAttribute('aria-invalid');
      }
    }

    function closeTokenDialog(restoreFocus = true) {
      if (!tokenModal) return;
      tokenModal.setAttribute('aria-hidden', 'true');
      tokenDialogConnection = null;
      setTokenDialogError('');
      setTokenVisibility(false);
      if (restoreFocus) tokenReturnFocus?.focus?.();
      tokenReturnFocus = null;
    }

    function openTokenDialog(connection) {
      if (!tokenModal || !tokenPanel || !tokenInput) return false;
      const clientFirst = connectionIsClientFirst(connection);
      const hasUserToken = connectionHasUserToken(connection);
      tokenDialogConnection = connection;
      tokenReturnFocus = documentRef.activeElement;
      if (tokenTitle) tokenTitle.textContent = hasUserToken ? '更新用户 Token' : '设置用户 Token';
      if (tokenContext) {
        tokenContext.textContent = `${connection.label} · ${clientFirst ? '客户端鉴权优先' : '客户端鉴权'}`;
      }
      if (tokenHelp) {
        tokenHelp.textContent = clientFirst
          ? '建议设置，以获取个人级体验。Token 保存在当前浏览器，关闭浏览器后仍会保留；留空保存会清除 Token，并改用服务端 Token。'
          : '必须设置用户鉴权。Token 保存在当前浏览器，关闭浏览器后仍会保留；留空保存会清除 Token。';
      }
      tokenInput.value = '';
      tokenInput.placeholder = hasUserToken ? '留空保存可清除当前 Token' : '输入用户 Token';
      tokenInput.setAttribute('autocomplete', 'off');
      setTokenDialogError('');
      setTokenVisibility(false);
      if (tokenSave) tokenSave.textContent = '保存';
      tokenModal.setAttribute('aria-hidden', 'false');
      tokenInput.focus?.();
      tokenInput.select?.();
      return true;
    }

    function applyAuthorizationToken(connection, rawToken) {
      const token = String(rawToken ?? '').trim();
      try {
        if (!token) {
          if (typeof service.clearClientToken !== 'function') {
            return { ok: false, error: '当前版本暂不支持清除用户 Token，请稍后重试。' };
          }
          service.clearClientToken(connection.id);
          return { ok: true, cleared: true };
        }
        if (typeof service.saveClientToken !== 'function') {
          return { ok: false, error: '当前版本暂不支持保存用户 Token，请稍后重试。' };
        }
        const saved = service.saveClientToken(connection.id, token);
        if (!saved) {
          return { ok: false, error: '用户 Token 格式无效，请检查后重试。' };
        }
        return { ok: true, cleared: false };
      } catch (error) {
        return { ok: false, error: error?.message || '用户 Token 保存失败，请检查浏览器存储后重试。' };
      }
    }

    function showAuthorizationResult(connection, result) {
      const clientFirst = connectionIsClientFirst(connection);
      if (result.cleared) {
        showNotice(clientFirst
          ? `已清除“${connection.label}”的用户 Token，将改用服务端 Token。`
          : `已清除“${connection.label}”的用户 Token。`, 'warning');
      } else {
        showNotice(clientFirst
          ? `“${connection.label}”的用户 Token 已保存到当前浏览器，将优先使用用户 Token，关闭浏览器后仍会保留。`
          : `“${connection.label}”的用户 Token 已保存到当前浏览器，关闭浏览器后仍会保留。`, 'success');
      }
      syncDraft();
      renderList();
      updateChrome();
      updateButton(selectedToolIds().length);
      if (activePluginId === connection.id) renderToolsView();
    }

    function saveTokenDialog() {
      if (!tokenDialogConnection) return;
      const connection = tokenDialogConnection;
      const result = applyAuthorizationToken(connection, tokenInput?.value || '');
      if (!result.ok) {
        setTokenDialogError(result.error);
        tokenInput?.focus?.();
        return;
      }
      closeTokenDialog(false);
      showAuthorizationResult(connection, result);
    }

    async function requestAuthorization(connection) {
      if (!connection) return;
      if (promptUser) {
        const clientFirst = connectionIsClientFirst(connection);
        const nextToken = promptUser(clientFirst
          ? `请输入“${connection.label}”的用户 Token。留空并确认会清除已设置 Token 并改用服务端 Token。`
          : `请输入“${connection.label}”的用户 Token。留空并确认会清除已设置 Token。`, '');
        if (nextToken === null || nextToken === undefined) return;
        const result = applyAuthorizationToken(connection, nextToken);
        if (!result.ok) {
          showNotice(result.error, 'error');
          return;
        }
        showAuthorizationResult(connection, result);
        return;
      }
      if (!openTokenDialog(connection)) {
        showNotice(connectionIsClientFirst(connection)
          ? `“${connection.label}”支持设置用户 Token。当前页面无法打开 Token 设置窗口，请刷新后重试。`
          : `“${connection.label}”需要用户 Token。当前页面无法打开 Token 设置窗口，请刷新后重试。`, 'warning');
      }
    }

    async function loadPlugins(options = {}) {
      if (loadPromise) {
        if (options.force !== true) return loadPromise;
        await loadPromise;
      }
      loadError = null;
      loading = true;
      if (panel) panel.dataset.loaded = '0';
      if (list && !plugins.length) renderLoading();
      loadPromise = (async () => {
        try {
          const result = await service.listPlugins(undefined, { force: options.force === true });
          if (!Array.isArray(result)) {
            const error = new Error('插件服务返回了无效数据，请稍后重试');
            error.code = 'PLUGINS_RESPONSE_INVALID';
            throw error;
          }
          plugins = result.filter(plugin => plugin && plugin.id);
          loaded = true;
          loadError = null;
          if (panel) panel.dataset.loaded = '1';
          loading = false;
          syncDraft();
          renderList();
          updateChrome();
          updateButton(selectedToolIds().length);
        } catch (error) {
          loaded = false;
          loading = false;
          loadError = error;
          plugins = [];
          if (panel) panel.dataset.loaded = '0';
          renderLoadError(error);
          updateButton(0);
        }
        return plugins;
      })().finally(() => {
        loading = false;
        loadPromise = null;
      });
      return loadPromise;
    }

    async function reloadPlugins() {
      loaded = false;
      loadError = null;
      if (panel) panel.dataset.loaded = '0';
      if (list && !plugins.length) renderLoading();
      return loadPlugins({ force: true });
    }

    async function ensureLoaded() {
      if (loaded) return plugins;
      await loadPlugins();
      if (loadError) throw loadError;
      return plugins;
    }

    function shouldPrefetchForAgent() {
      const explicitSelection = hasExplicitToolSelection();
      if (explicitSelection && storedSelectedToolIds().length === 0) return false;
      const enabledPreference = storedEnabledIds();
      if (Array.isArray(enabledPreference) && enabledPreference.length === 0) return false;
      return true;
    }

    function hasUnavailablePlugins() {
      return plugins.some(plugin => isAvailable(plugin) && !isPluginReady(plugin));
    }

    function isOpen() {
      return overlay?.getAttribute?.('aria-hidden') === 'false';
    }

    function setOpenState(next) {
      overlay?.setAttribute?.('aria-hidden', next ? 'false' : 'true');
      if (panel && panel !== overlay) panel.setAttribute('aria-hidden', next ? 'false' : 'true');
      button?.setAttribute('aria-expanded', next ? 'true' : 'false');
      body?.classList?.toggle?.('plugin-modal-open', !!next);
    }

    function togglePanel(open) {
      if (!panel || !button || !overlay) return;
      const current = isOpen();
      const next = open === undefined ? !current : !!open;
      if (next === current) return;

      if (!next) {
        if (isTokenDialogOpen()) closeTokenDialog(false);
        setOpenState(false);
        showNotice('');
        showListView();
        syncDraft();
        updateButton(selectedToolIds().length);
        const focusTarget = returnFocus;
        returnFocus = null;
        focusTarget?.focus?.();
        return;
      }

      returnFocus = documentRef.activeElement || button;
      syncDraft();
      showListView();
      renderBuiltinTools();
      showNotice('');
      setOpenState(true);
      updateChrome();
      close?.focus?.();
      if (loaded || panel.dataset.loaded === '1') {
        renderList();
        updateChrome();
      } else {
        renderLoading();
        void loadPlugins().then(() => {
          if (isOpen() && !activePluginId) close?.focus?.();
        });
      }
    }

    function validSelectedToolIds() {
      const valid = new Set();
      for (const plugin of plugins) {
        if (!canSelectPlugin(plugin)) continue;
        for (const tool of Array.isArray(plugin.tools) ? plugin.tools : []) {
          if (canSelectTool(plugin, tool)) valid.add(toolId(plugin, tool));
        }
      }
      return [...draftSelected].filter(id => valid.has(id));
    }

    function persistSelection() {
      const ids = validSelectedToolIds();
      const saved = service.saveSelectedToolIds(ids);
      updateButton(Array.isArray(saved) ? saved.length : ids.length);
      togglePanel(false);
    }

    function handlePluginsChanged() {
      loaded = false;
      if (panel) panel.dataset.loaded = '0';
      void loadPlugins({ force: true });
    }

    function initPanel() {
      if (!button || !panel || button.dataset.pluginBound === '1') return;
      button.dataset.pluginBound = '1';
      button.addEventListener('click', () => togglePanel(true));
      root?.addEventListener?.('chatui:plugins-changed', handlePluginsChanged);
      close?.addEventListener('click', closeCurrentPluginView);
      cancel?.addEventListener('click', () => togglePanel(false));
      save?.addEventListener('click', persistSelection);
      toolsCancel?.addEventListener('click', cancelCurrentConnectionTools);
      toolsSave?.addEventListener('click', saveCurrentConnectionTools);
      tokenSave?.addEventListener('click', saveTokenDialog);
      tokenCancel?.addEventListener('click', () => closeTokenDialog());
      tokenClose?.addEventListener('click', () => closeTokenDialog());
      tokenModal?.querySelector?.('.plugin-token-mask')?.addEventListener('click', () => closeTokenDialog());
      tokenVisibility?.addEventListener('click', () => setTokenVisibility(tokenInput?.type === 'password'));
      tokenInput?.addEventListener('input', () => setTokenDialogError(''));
      tokenInput?.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
          event.preventDefault();
          saveTokenDialog();
        }
      });
      toolSearch?.addEventListener('input', () => {
        toolQuery = toolSearch.value || '';
        if (activePluginId) renderToolsView();
      });
      toolsSelectAll?.addEventListener('click', toggleSelectAllTools);
      toolsClear?.addEventListener('click', clearActivePluginTools);
      const mask = modal?.querySelector?.('[data-plugin-close], .plugin-modal-mask');
      mask?.addEventListener('click', () => togglePanel(false));
      documentRef.addEventListener('keydown', event => {
        if (event.key === 'Escape' && isTokenDialogOpen()) {
          event.preventDefault();
          closeTokenDialog();
          return;
        }
        if (event.key === 'Escape' && isToolsViewActive() && toolQuery && documentRef.activeElement === toolSearch) {
          event.preventDefault();
          toolQuery = '';
          if (toolSearch) toolSearch.value = '';
          renderToolsView();
          return;
        }
        if (event.key === 'Escape' && isOpen()) {
          event.preventDefault();
          closeCurrentPluginView();
        }
      });
      renderBuiltinTools();
      updateButton(selectedToolIds().length);
      updateChrome();
      void loadPlugins();
    }

    async function runPluginChat(options = {}) {
      await ensureLoaded();
      return service.runPluginChat({ ...options, pluginToolIds: selectedToolIds() });
    }

    return Object.freeze({
      selectedToolIds,
      webSearchEnabled: isWebSearchEnabled,
      setWebSearchEnabled,
      hasExplicitToolSelection,
      shouldPrefetchForAgent,
      hasUnavailablePlugins,
      runPluginChat,
      initPanel,
      loadPlugins,
      reloadPlugins,
      ensureLoaded,
    });
  }

  const api = Object.freeze({ createPluginWorkflow });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  // Node tests import this module for its factory; only the classic browser
  // script creates and registers the live singleton used by app.js.
  if (typeof module === 'undefined' || !module.exports) {
    const instance = createPluginWorkflow();
    root?.[Symbol.for('chatui.module-registry.v1')]?.get?.('moduleRegistry')?.register('pluginWorkflow', instance);
    if (root?.document?.getElementById?.('mcpConfigBtn')) {
      instance.initPanel();
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
