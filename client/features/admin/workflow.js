(function initChatUIAdminWorkflow(root) {
  'use strict';

  const MAX_BUSINESS_DESCRIPTION_LENGTH = 2000;
  const MAX_USAGE_INSTRUCTIONS_LENGTH = 4000;
  const RICH_TEXT_COMMANDS = new Set([
    'bold',
    'italic',
    'underline',
    'strikeThrough',
    'insertUnorderedList',
    'insertOrderedList',
    'removeFormat',
  ]);

  function richTextSdk(deps = {}) {
    const sdk = deps.richText
      || root?.[Symbol.for('chatui.module-registry.v1')]?.get?.('richText')
      || (typeof require === 'function' ? require('../../../shared/rich-text') : null);
    if (sdk) return sdk;
    return Object.freeze({
      sanitizeRichText(value) {
        return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      },
      richTextToPlainText(value) {
        return String(value ?? '').replace(/<[^>]*>/g, '').trim();
      },
      isRichTextEmpty(value) {
        return !String(value ?? '').replace(/<[^>]*>/g, '').trim();
      },
      normalizeMultilineText(value, maxLength = MAX_BUSINESS_DESCRIPTION_LENGTH) {
        return String(value ?? '').replace(/\r\n?/g, '\n').trim().slice(0, maxLength);
      },
    });
  }

  function adminService(deps = {}) {
    return deps.adminService
      || root?.[Symbol.for('chatui.module-registry.v1')]?.get?.('adminService')
      || (typeof require === 'function' ? require('../services/admin-service') : null);
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, character => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[character]);
  }

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function normalizeServerId(value) {
    let id = String(value || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
    if (!id) return '';
    if (!/^[a-z]/.test(id)) id = `mcp-${id}`.slice(0, 63);
    return /^[a-z][a-z0-9_-]{1,63}$/.test(id) ? id : '';
  }

  function normalizeBearerInput(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const match = raw.match(/^Bearer\s+(.+)$/i);
    return String(match ? match[1] : raw).trim();
  }

  function sanitizeRichField(value, maxLength, sdk = richTextSdk()) {
    const source = String(value ?? '').trim();
    if (!source) return '';
    const hasMarkup = /<\s*\/?\s*[a-zA-Z][^>]*>/.test(source);
    if (typeof sdk.sanitizeRichTextWithTextLimit === 'function') {
      const normalized = hasMarkup
        ? source
        : sdk.normalizeMultilineText(source, maxLength);
      return sdk.sanitizeRichTextWithTextLimit(normalized, maxLength);
    }
    const normalized = hasMarkup
      ? source
      : sdk.normalizeMultilineText(source, maxLength);
    const sanitized = sdk.sanitizeRichText(normalized, { maxLength });
    const plain = sdk.richTextToPlainText(sanitized);
    return plain.length <= maxLength
      ? sanitized
      : sdk.sanitizeRichText(plain, { maxLength });
  }

  function sanitizeBusinessDescription(value, sdk = richTextSdk()) {
    return sanitizeRichField(value, MAX_BUSINESS_DESCRIPTION_LENGTH, sdk);
  }

  function sanitizeUsageInstructions(value, sdk = richTextSdk()) {
    return sanitizeRichField(value, MAX_USAGE_INSTRUCTIONS_LENGTH, sdk);
  }

  function mergeBusinessDescriptions(scopeValue, descriptionValue, sdk = richTextSdk()) {
    const scope = sanitizeBusinessDescription(scopeValue, sdk);
    const description = sanitizeBusinessDescription(descriptionValue, sdk);
    if (!scope) return description;
    if (!description) return scope;
    const scopeText = sdk.richTextToPlainText(scope).replace(/\s+/g, ' ').trim();
    const descriptionText = sdk.richTextToPlainText(description).replace(/\s+/g, ' ').trim();
    if (!scopeText) return description;
    if (!descriptionText) return scope;
    if (descriptionText.includes(scopeText)) return description;
    if (scopeText.includes(descriptionText)) return scope;
    const separator = /<\s*\/\s*(?:p|div|li|ul|ol)\s*>\s*$/i.test(scope) ? '' : '<br>';
    return sanitizeBusinessDescription(scope + separator + description, sdk);
  }

  function normalizeHeaderObject(value) {
    if (!isPlainObject(value)) throw new Error('额外请求头必须是 JSON 对象');
    const entries = Object.entries(value);
    if (entries.length > 16) throw new Error('额外请求头最多 16 个');
    const headers = {};
    for (const [rawName, rawValue] of entries) {
      const name = String(rawName || '').trim();
      if (!/^[A-Za-z0-9-]{1,64}$/.test(name)) throw new Error(`请求头名称无效：${name || '(空)'}`);
      if (name.toLowerCase() === 'authorization') throw new Error('请在 Token 字段配置 Authorization，不要在额外请求头中重复填写');
      const headerValue = String(rawValue ?? '').trim();
      if (!headerValue || headerValue.length > 4096 || /[\r\n]/.test(headerValue)) {
        throw new Error(`请求头 ${name} 的值无效`);
      }
      headers[name] = headerValue;
    }
    return headers;
  }

  function validateHttpsUrl(value) {
    const url = String(value || '').trim();
    if (!/^https:\/\/[^\s]+$/i.test(url)) throw new Error('MCP 地址必须是 HTTPS URL');
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error('MCP 地址格式无效'); }
    if (parsed.protocol !== 'https:' || !parsed.hostname) throw new Error('MCP 地址必须是 HTTPS URL');
    return url;
  }

  function normalizeViewServer(row = {}, sdk = richTextSdk()) {
    return {
      id: String(row.id || ''),
      label: String(row.label || row.id || ''),
      businessDescription: mergeBusinessDescriptions(row.businessScope, row.businessDescription, sdk),
      usageInstructions: sanitizeUsageInstructions(row.usageInstructions, sdk),
      url: String(row.url || ''),
      authMode: ['server', 'client', 'client-first', 'none'].includes(row.authMode) ? row.authMode : 'none',
      enabled: row.enabled !== false,
      toolsDefaultEnabled: row.toolsDefaultEnabled !== false,
      hasToken: row.hasToken === true,
      token: '',
      extraHeaders: undefined,
      extraHeaderNames: Array.isArray(row.extraHeaderNames) ? row.extraHeaderNames.map(String).filter(Boolean) : [],
    };
  }

  function normalizeWebSearchViewConfig(row = {}) {
    return {
      baseUrl: String(row.baseUrl || ''),
      model: String(row.model || ''),
      enabledByDefault: row.enabledByDefault !== false,
      hasApiKey: row.hasApiKey === true,
      configured: row.configured === true,
    };
  }

  function cloneDraft(list = []) {
    return JSON.parse(JSON.stringify(Array.isArray(list) ? list : []));
  }



  function authModeLabel(mode) {
    if (mode === 'client') return '客户端鉴权';
    if (mode === 'client-first') return '客户端鉴权优先';
    if (mode === 'none') return '无鉴权';
    return '服务端鉴权';
  }

  function riskLabel(risk) {
    if (risk === 'read') return '只读';
    if (risk === 'destructive') return '破坏性';
    return '写入';
  }

  function serverForApi(item = {}, includeToken = true) {
    const richText = richTextSdk();
    const businessDescription = mergeBusinessDescriptions(item.businessScope, item.businessDescription, richText);
    const payload = {
      id: String(item.id || ''),
      label: String(item.label || ''),
      businessDescription,
      usageInstructions: sanitizeUsageInstructions(item.usageInstructions, richText),
      url: String(item.url || ''),
      authMode: ['server', 'client', 'client-first', 'none'].includes(item.authMode) ? item.authMode : 'none',
      enabled: item.enabled !== false,
      toolsDefaultEnabled: item.toolsDefaultEnabled !== false,
    };
    if (includeToken) payload.token = String(item.token || '');
    if (item.extraHeaders !== undefined) payload.extraHeaders = item.extraHeaders;
    return payload;
  }

  function createAdminWorkflow(deps = {}) {
    const service = adminService(deps);
    const richText = richTextSdk(deps);
    const documentRef = deps.document || root?.document;
    const byId = id => documentRef?.getElementById?.(id) || null;
    const body = documentRef?.body;
    const button = deps.button || byId('accountAdminBtn');
    const buttonLabel = deps.buttonLabel || byId('accountAdminLabel');
    const buttonBadge = deps.buttonBadge || byId('accountAdminBadge');
    const modal = deps.modal || byId('accountModal') || byId('adminPage');
    const closeButton = deps.closeButton || byId('accountModalClose');
    const bodyView = deps.bodyView || byId('adminBody');
    const noticeElement = deps.noticeElement || byId('adminNotice');
    const sidebarUser = deps.sidebarUser || byId('adminSidebarUser');
    const sidebarAvatar = deps.sidebarAvatar || byId('adminSidebarAvatar');
    const sidebarUsername = deps.sidebarUsername || byId('adminSidebarUsername');
    const sidebarRole = deps.sidebarRole || byId('adminSidebarRole');
    const sidebarLogout = deps.sidebarLogout || byId('adminSidebarLogout');
    const topbarTitle = deps.topbarTitle || byId('adminTopbarTitle');
    const toolDrawerElement = deps.toolDrawer || byId('adminToolDrawer');
    const toolDrawerContent = deps.toolDrawerContent || byId('adminToolDrawerContent');
    const confirm = deps.confirm || root?.confirm?.bind?.(root) || (() => true);
    const pageMode = deps.pageMode === true || !button || body?.classList?.contains?.('admin-page') === true;
    const viewRef = documentRef?.defaultView || root;

    if (!service || !bodyView || (!pageMode && (!button || !modal))) {
      return Object.freeze({
        init() {},
        openModal() {},
        closeModal() {},
        refreshSession: async () => null,
        loadServers: async () => [],
        getState: () => ({}),
      });
    }

    let session = { authenticated: false, user: null, setupRequired: false };
    let view = 'loading';
    let authTab = 'login';
    let servers = [];
    let activeEditIndex = -1;
    let editorTestResult = null;
    let editorTestPayload = null;
    let toolDrawer = null;
    let toolDrawerReturnFocus = null;
    let testResults = new Map();
    let testRunning = new Set();
    let configInvalid = false;
    let webSearchConfig = normalizeWebSearchViewConfig();
    let loadingWebSearch = false;
    let loadingServers = false;
    let busy = false;
    let listLoaded = false;
    let modalOpen = pageMode;
    let notice = { message: '', type: '' };
    let noticeTimer = null;
    let returnFocus = null;

    function isAdmin() {
      return session.authenticated === true && session.user?.role === 'admin';
    }

    function clearNoticeTimer() {
      if (noticeTimer === null) return;
      try { viewRef?.clearTimeout?.(noticeTimer); } catch {}
      noticeTimer = null;
    }

    function showNotice(message, type = '') {
      notice = { message: String(message || ''), type: String(type || '') };
      renderNotice();
    }

    function dismissNotice() {
      clearNoticeTimer();
      notice = { message: '', type: '' };
      renderNotice();
    }

    function renderNotice() {
      clearNoticeTimer();
      if (!noticeElement) return;
      const classes = ['admin-notice'];
      if (notice.type === 'error') classes.push('is-error');
      else if (notice.type === 'success') classes.push('is-success');
      else if (notice.type === 'warning') classes.push('is-warning');
      noticeElement.className = classes.join(' ');
      noticeElement.setAttribute?.('role', notice.type === 'error' ? 'alert' : 'status');
      noticeElement.setAttribute?.('aria-live', notice.type === 'error' ? 'assertive' : 'polite');
      noticeElement.textContent = '';
      if (!notice.message) {
        noticeElement.hidden = true;
        return;
      }
      noticeElement.hidden = false;
      const text = documentRef?.createElement?.('span');
      if (text) {
        text.className = 'admin-notice-text';
        text.textContent = notice.message;
        noticeElement.appendChild(text);
      } else {
        noticeElement.textContent = notice.message;
      }
      const close = documentRef?.createElement?.('button');
      if (close) {
        close.type = 'button';
        close.className = 'admin-notice-close';
        close.setAttribute('aria-label', '关闭提示');
        close.title = '关闭';
        close.textContent = '×';
        close.addEventListener('click', dismissNotice);
        noticeElement.appendChild(close);
      }
      if (notice.type !== 'error' && typeof viewRef?.setTimeout === 'function') {
        const expected = notice.message;
        noticeTimer = viewRef.setTimeout(() => {
          if (notice.message !== expected) return;
          noticeTimer = null;
          notice = { message: '', type: '' };
          renderNotice();
        }, notice.type === '' ? 4200 : 3200);
      }
    }

    function updateAccountButton() {
      if (!button) return;
      let label = '登录 / 管理';
      let badge = '';
      let active = false;
      if (session.authenticated) {
        if (isAdmin()) {
          label = '后台管理';
          badge = '管理员';
          active = true;
        } else {
          label = session.user?.username || '账号';
          badge = '用户';
        }
      }
      if (buttonLabel) buttonLabel.textContent = label;
      if (buttonBadge) buttonBadge.textContent = badge;
      button.classList?.toggle?.('has-plugins', active);
      button.setAttribute?.('aria-expanded', modalOpen ? 'true' : 'false');
    }

    function setModalOpen(open) {
      if (pageMode) {
        modalOpen = true;
        modal?.setAttribute?.('aria-hidden', 'false');
        body?.classList?.add?.('admin-page-ready');
        return;
      }
      modalOpen = !!open;
      modal.setAttribute('aria-hidden', modalOpen ? 'false' : 'true');
      button.setAttribute('aria-expanded', modalOpen ? 'true' : 'false');
      body?.classList?.toggle?.('admin-modal-open', modalOpen);
      if (!modalOpen) {
        const focusTarget = returnFocus;
        returnFocus = null;
        focusTarget?.focus?.();
      }
    }

    function requestedPageView() {
      if (!pageMode) return 'mcp';
      try {
        const requested = new URLSearchParams(viewRef?.location?.search || '').get('view');
        return requested === 'web-search' ? 'web-search' : 'mcp';
      } catch {
        return 'mcp';
      }
    }

    function syncShell() {
      if (!pageMode || !body) return;
      const appMode = isAdmin() && view !== 'auth' && view !== 'loading';
      body.classList?.toggle?.('admin-mode-app', appMode);
      body.classList?.toggle?.('admin-mode-auth', !appMode);
      if (sidebarUser) sidebarUser.hidden = !appMode;
      if (sidebarLogout) sidebarLogout.hidden = !appMode;
      const username = String(session.user?.username || '管理员');
      if (sidebarUsername) sidebarUsername.textContent = username;
      if (sidebarAvatar) sidebarAvatar.textContent = (username.slice(0, 1) || 'A').toUpperCase();
      if (sidebarRole) sidebarRole.textContent = isAdmin() ? '管理员' : '普通用户';
      const activeNav = view === 'web-search' ? 'web-search' : 'mcp';
      documentRef?.querySelectorAll?.('[data-admin-nav]')?.forEach?.(link => {
        const active = link.getAttribute?.('data-admin-nav') === activeNav;
        link.classList?.toggle?.('is-active', active);
        if (active) link.setAttribute?.('aria-current', 'page');
        else link.removeAttribute?.('aria-current');
      });
      if (topbarTitle) {
        const title = view === 'editor'
          ? (activeEditIndex >= 0 ? '编辑 MCP 服务' : '新增 MCP 服务')
          : view === 'import'
            ? '导入 MCP 配置'
            : view === 'web-search'
              ? '联网搜索'
              : view === 'mcp'
                ? 'MCP 服务'
                : '管理后台';
        topbarTitle.textContent = title;
      }
    }

    function renderLoadingView() {
      return '<section class="admin-view admin-loading-view"><div class="admin-empty admin-loading-state"><span class="admin-spinner" aria-hidden="true"></span><strong>正在加载账号信息…</strong><small>请稍候</small></div></section>';
    }

    function renderAuthView() {
      const registering = session.setupRequired === true;
      const title = registering ? '创建管理员账号' : '登录管理后台';
      const subtitle = registering
        ? '当前还没有管理员账号；首个注册用户将自动成为管理员，创建后只保留登录，不再开放注册。'
        : '使用管理员账号登录后管理 ChatUI 系统配置。';
      const confirmField = registering
        ? '<label class="admin-field"><span>确认密码</span><input id="adminPasswordConfirm" name="passwordConfirm" type="password" autocomplete="new-password" minlength="6" maxlength="128" placeholder="再次输入密码" required /></label>'
        : '';
      const submitLabel = registering ? '创建管理员账号' : '登录';
      const hint = registering
        ? '请妥善保存管理员账号和密码；聊天功能不需要登录。'
        : '聊天功能不需要登录；管理员登录后可在此管理系统配置。';
      return `
        <section class="admin-view admin-auth-view">
          <div class="admin-auth-heading">
            <span class="admin-auth-eyebrow">${registering ? '首次初始化' : '管理员登录'}</span>
            <h2>${title}</h2>
            <p>${subtitle}</p>
          </div>
          <form id="adminAuthForm" class="admin-form">
            <label class="admin-field">
              <span>用户名</span>
              <input id="adminUsername" name="username" type="text" autocomplete="username" minlength="2" maxlength="64" placeholder="2-64 个字符" required />
            </label>
            <label class="admin-field">
              <span>密码</span>
              <input id="adminPassword" name="password" type="password" autocomplete="${registering ? 'new-password' : 'current-password'}" minlength="6" maxlength="128" placeholder="至少 6 位" required />
            </label>
            ${confirmField}
            <button id="adminAuthSubmit" class="admin-btn-primary admin-submit-btn" type="submit">${submitLabel}</button>
          </form>
          <p class="admin-hint">${hint}</p>
        </section>`;
    }

    function renderAccountView() {
      const username = escapeHtml(session.user?.username || '');
      return `
        <section class="admin-view admin-account-view">
          <div class="admin-account-card">
            <span class="admin-account-avatar" aria-hidden="true">${escapeHtml((session.user?.username || 'U').slice(0, 1).toUpperCase())}</span>
            <div>
              <strong>${username}</strong>
              <span class="admin-meta-pill">普通用户</span>
            </div>
          </div>
          <div class="admin-info-banner">
            <strong>当前账号不是管理员</strong>
            <span>只有管理员账号可以访问管理后台并修改系统配置。你仍可正常使用聊天，并在插件面板填写客户端鉴权 Token。</span>
          </div>
          <div class="admin-form-actions">
            <button class="admin-btn-secondary" type="button" data-admin-action="logout">退出登录</button>
          </div>
        </section>`;
    }

    function normalizeToolRisk(risk) {
      return ['read', 'write', 'destructive'].includes(risk) ? risk : 'read';
    }

    function renderToolCard(tool = {}, index = 0) {
      const risk = normalizeToolRisk(tool.risk);
      const description = String(tool.description || '').trim();
      const toolName = String(tool.name || '').trim();
      const searchText = `${toolName} ${description}`.toLowerCase();
      return `
        <article class="admin-tool-card" role="listitem" data-tool-index="${index}" data-tool-name="${escapeHtml(toolName)}" data-tool-search="${escapeHtml(searchText)}">
          <div class="admin-tool-card-top">
            <code class="admin-tool-name">${escapeHtml(toolName || '未命名工具')}</code>
            <span class="admin-risk-badge is-${risk}"><i></i>${escapeHtml(riskLabel(risk))}</span>
          </div>
          ${description ? `<p class="admin-tool-desc">${escapeHtml(description)}</p>` : ''}
        </article>`;
    }

    function renderToolSkeletons(count = 4) {
      return Array.from({ length: count }, () => `
        <div class="admin-tool-card admin-tool-skeleton" aria-hidden="true">
          <span class="admin-skeleton-line is-short"></span>
          <span class="admin-skeleton-line"></span>
          <span class="admin-skeleton-line is-medium"></span>
        </div>`).join('');
    }

    function renderDrawerContent() {
      if (!toolDrawer) return '';
      const result = toolDrawer.result;
      const loading = toolDrawer.loading === true;
      const failed = !loading && (!!toolDrawer.error || !result || result.connected !== true);
      const tools = !failed && Array.isArray(result?.tools) ? result.tools : [];
      const statusText = loading
        ? '正在读取工具列表'
        : failed
          ? '连接失败'
          : '连接成功';
      const statusClass = loading ? 'is-loading' : failed ? 'is-error' : 'is-success';
      let body = '';
      if (loading) {
        body = `
          <div class="admin-drawer-body">
            <div class="admin-drawer-loading-copy">
              <span class="admin-spinner" aria-hidden="true"></span>
              <div><strong>正在读取工具</strong><span>稍候即可查看该服务暴露的工具。</span></div>
            </div>
            <div class="admin-tool-grid">${renderToolSkeletons()}</div>
          </div>`;
      } else if (failed) {
        body = `
          <div class="admin-drawer-body">
            <div class="admin-drawer-state is-error">
              <span class="admin-state-icon" aria-hidden="true">!</span>
              <h3>无法读取工具列表</h3>
              <p>${escapeHtml(toolDrawer.error || result?.message || '请检查 MCP 配置后重试')}</p>
              <button class="admin-btn-primary" type="button" data-admin-drawer-retest>重新加载</button>
            </div>
          </div>`;
      } else if (!tools.length) {
        body = `
          <div class="admin-drawer-body">
            <div class="admin-drawer-state">
              <span class="admin-state-icon" aria-hidden="true">∅</span>
              <h3>没有可用工具</h3>
              <p>服务连接成功，但没有返回任何工具。请确认服务端已正确暴露 MCP 工具。</p>
            </div>
          </div>`;
      } else {
        body = `
          <div class="admin-drawer-body">
            <div class="admin-drawer-toolbar">
              <label class="admin-tool-search">
                <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></svg>
                <input id="adminToolSearch" type="search" placeholder="搜索工具名称或说明" autocomplete="off" />
              </label>
              <span id="adminToolVisibleCount" class="admin-drawer-count">共 ${tools.length} 个工具</span>
            </div>
            <div id="adminToolCardGrid" class="admin-tool-grid" role="list">${tools.map((tool, index) => renderToolCard(tool, index)).join('')}</div>
            <div id="adminToolSearchEmpty" class="admin-drawer-search-empty" hidden>没有匹配的工具。</div>
          </div>`;
      }
      const headerRetest = !loading && !failed
        ? '<button class="admin-btn-secondary" type="button" data-admin-drawer-retest>重新加载</button>'
        : '';
      return `
        <header class="admin-drawer-head">
          <div class="admin-drawer-heading">
            <h2 id="adminToolDrawerTitle">${escapeHtml(toolDrawer.label || 'MCP 服务')}</h2>
            <p class="admin-drawer-status ${statusClass}"><i></i>${escapeHtml(statusText)}</p>
          </div>
          <div class="admin-drawer-head-actions">
            ${headerRetest}
            <button class="admin-icon-btn" type="button" data-admin-drawer-close aria-label="关闭工具面板">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
            </button>
          </div>
        </header>
        ${body}`;
    }

    function renderToolDrawer() {
      if (!toolDrawerElement || !toolDrawerContent) return;
      if (!toolDrawer) {
        toolDrawerElement.hidden = true;
        toolDrawerElement.setAttribute?.('aria-hidden', 'true');
        toolDrawerContent.innerHTML = '';
        body?.classList?.remove?.('admin-drawer-open');
        return;
      }
      const activeBeforeRender = documentRef?.activeElement || null;
      toolDrawerContent.innerHTML = renderDrawerContent();
      const wasHidden = toolDrawerElement.hidden;
      const shouldFocus = wasHidden || !toolDrawerContent.contains?.(activeBeforeRender);
      toolDrawerElement.hidden = false;
      toolDrawerElement.setAttribute?.('aria-hidden', 'false');
      body?.classList?.add?.('admin-drawer-open');
      if (shouldFocus) {
        try { toolDrawerContent.querySelector('[data-admin-drawer-close]')?.focus?.({ preventScroll: true }); } catch {}
      }
    }

    function closeToolDrawer() {
      const hadDrawer = !!toolDrawer;
      toolDrawer = null;
      if (toolDrawerElement) {
        toolDrawerElement.hidden = true;
        toolDrawerElement.setAttribute?.('aria-hidden', 'true');
      }
      if (toolDrawerContent) toolDrawerContent.innerHTML = '';
      body?.classList?.remove?.('admin-drawer-open');
      if (hadDrawer) {
        const focusTarget = toolDrawerReturnFocus;
        toolDrawerReturnFocus = null;
        try { focusTarget?.focus?.({ preventScroll: true }); } catch {}
      }
    }

    function openToolDrawerForList(server, index, cached, trigger) {
      toolDrawerReturnFocus = trigger || documentRef?.activeElement || null;
      toolDrawer = {
        source: 'list',
        serverId: server.id,
        index,
        label: server.label || server.id || 'MCP 服务',
        loading: false,
        result: cached || null,
        error: cached && cached.connected !== true ? (cached.message || '请检查 MCP 配置后重试') : '',
      };
      renderToolDrawer();
    }

    function renderEditorTestSummary(result) {
      if (!result || typeof result !== 'object') return '';
      if (result.connected !== true) {
        return `
          <div class="admin-editor-test-status is-error">
            <div class="admin-editor-test-status-copy">
              <span class="admin-test-status-icon" aria-hidden="true">!</span>
              <div><strong>连接失败</strong><span>${escapeHtml(result.message || '请检查 MCP 配置后重试')}</span></div>
            </div>
          </div>`;
      }
      const tools = Array.isArray(result.tools) ? result.tools : [];
      const count = tools.length || Number(result.toolCount) || 0;
      return `
        <div class="admin-editor-test-status is-success">
          <div class="admin-editor-test-status-copy">
            <span class="admin-test-status-icon" aria-hidden="true">✓</span>
            <div><strong>连接成功</strong><span>发现 ${count} 个工具</span></div>
          </div>
        </div>`;
    }
    function renderMcpCard(server, index) {
      const extraCount = server.extraHeaders !== undefined
        ? Object.keys(server.extraHeaders || {}).length
        : (Array.isArray(server.extraHeaderNames) ? server.extraHeaderNames.length : 0);
      const testing = testRunning.has(server.id);
      const enabled = server.enabled !== false;
      const toolsDefaultEnabled = server.toolsDefaultEnabled !== false;
      const detailsIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z"/><circle cx="12" cy="12" r="2.5"/></svg>';
      const editIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 20 4.5-1 9.7-9.7a2.1 2.1 0 0 0-3-3L5.5 16 4 20Z"/><path d="m13.8 7.8 2.4 2.4"/></svg>';
      const deleteIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M7 7l1 13h8l1-13"/><path d="M10 11v6M14 11v6"/></svg>';
      const rawUrl = String(server.url || '');
      const businessDescriptionHtml = sanitizeBusinessDescription(server.businessDescription, richText);
      const businessDescription = richText.richTextToPlainText(businessDescriptionHtml).replace(/\s+/g, ' ').trim();
      let urlProtocol = '';
      let urlHost = rawUrl;
      let urlPath = '';
      try {
        const parsed = new URL(rawUrl);
        urlProtocol = parsed.protocol ? `${parsed.protocol}//` : '';
        urlHost = parsed.host || rawUrl;
        urlPath = `${parsed.pathname === '/' ? '' : parsed.pathname}${parsed.search}${parsed.hash}`;
      } catch {}
      return `
        <tr class="admin-mcp-card ${enabled ? '' : 'is-disabled'}" data-server-id="${escapeHtml(server.id)}">
          <td class="admin-table-service">
            <div class="admin-mcp-title">
              <span class="admin-mcp-mark" aria-hidden="true">MCP</span>
              <strong class="admin-mcp-name" title="${escapeHtml(server.label || server.id)}">${escapeHtml(server.label || server.id)}</strong>
              <code class="admin-mcp-id" title="${escapeHtml(server.id)}">${escapeHtml(server.id)}</code>
            </div>
          </td>
          <td class="admin-table-business" data-label="业务说明">
            ${businessDescription
              ? `<span class="admin-mcp-business-desc" title="${escapeHtml(businessDescription)}">${escapeHtml(businessDescription)}</span>`
              : '<span class="admin-table-empty">—</span>'}
          </td>
          <td class="admin-table-endpoint" data-label="连接地址">
            <div class="admin-endpoint-inline">
              <code class="admin-mcp-url" title="${escapeHtml(rawUrl)}"><span class="admin-url-origin">${urlProtocol ? `<span class="admin-url-protocol">${escapeHtml(urlProtocol)}</span>` : ''}<span class="admin-url-host">${escapeHtml(urlHost)}</span></span>${urlPath ? `<span class="admin-url-path">${escapeHtml(urlPath)}</span>` : ''}</code>
              ${extraCount ? `<span class="admin-endpoint-note" title="${extraCount} 个额外请求头">+${extraCount} 头</span>` : ''}
            </div>
          </td>
          <td class="admin-table-auth">
            <div class="admin-badges admin-badges-inline">
              <span class="admin-meta-pill">${escapeHtml(authModeLabel(server.authMode))}</span>
              ${server.authMode !== 'none'
                ? `<span class="admin-meta-pill ${server.hasToken ? 'is-ok' : 'is-warn'}">${server.hasToken ? 'Token 已配置' : '缺少 Token'}</span>`
                : ''}
            </div>
          </td>
          <td class="admin-table-enabled" data-label="是否启用">
            <label class="admin-list-toggle admin-list-enabled-toggle" title="关闭后，普通用户将无法看到或使用该服务">
              <input class="admin-switch-input" type="checkbox" role="switch" data-admin-enabled-toggle data-index="${index}" aria-label="${escapeHtml(server.label || server.id || 'MCP 服务')} 是否启用" ${enabled ? 'checked' : ''} ${busy ? 'disabled' : ''} />
              <span class="admin-switch-track" aria-hidden="true"><span></span></span>
            </label>
          </td>
          <td class="admin-table-default" data-label="默认开启">
            <label class="admin-list-toggle admin-list-default-toggle" title="开启后，没有显式选择偏好的用户将默认选中该服务的全部工具">
              <input class="admin-switch-input" type="checkbox" role="switch" data-admin-tools-default-toggle data-index="${index}" aria-label="${escapeHtml(server.label || server.id || 'MCP 服务')} 工具默认开启" ${toolsDefaultEnabled ? 'checked' : ''} ${busy ? 'disabled' : ''} />
              <span class="admin-switch-track" aria-hidden="true"><span></span></span>
            </label>
          </td>
          <td class="admin-table-actions">
            <div class="admin-mcp-actions">
              <button class="admin-action-btn admin-action-with-icon is-quiet" type="button" data-admin-action="test" data-index="${index}" title="查看服务详情与工具" ${testing || busy ? 'disabled' : ''}>${detailsIcon}<span>详情</span></button>
              <button class="admin-action-btn admin-action-with-icon is-quiet" type="button" data-admin-action="edit" data-index="${index}" ${busy ? 'disabled' : ''}>${editIcon}<span>编辑</span></button>
              <button class="admin-action-btn admin-action-with-icon is-quiet is-danger" type="button" data-admin-action="delete" data-index="${index}" ${busy ? 'disabled' : ''}>${deleteIcon}<span>移除</span></button>
            </div>
          </td>
        </tr>`;
    }


    function renderMcpEmptyState() {
      const addIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
      const importIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V4"/><path d="m8 8 4-4 4 4"/><path d="M5 20h14"/></svg>';
      const mcpLogo = '<svg class="admin-mcp-logo" viewBox="0 0 180 180" fill="none" aria-hidden="true"><path d="M23.5996 85.2532L86.2021 22.6507C94.8457 14.0071 108.86 14.0071 117.503 22.6507C126.147 31.2942 126.147 45.3083 117.503 53.9519L70.2254 101.23" stroke="currentColor" stroke-width="11.0667" stroke-linecap="round"/><path d="M70.8789 100.578L117.504 53.952C126.148 45.3083 140.163 45.3083 148.806 53.952L149.132 54.278C157.776 62.9216 157.776 76.9357 149.132 85.5792L92.5139 142.198C89.6327 145.079 89.6327 149.75 92.5139 152.631L104.14 164.257" stroke="currentColor" stroke-width="11.0667" stroke-linecap="round"/><path d="M101.853 38.3013L55.553 84.6011C46.9094 93.2447 46.9094 107.258 55.553 115.902C64.1966 124.546 78.2106 124.546 86.8543 115.902L133.154 69.6025" stroke="currentColor" stroke-width="11.0667" stroke-linecap="round"/></svg>';
      if (configInvalid) {
        return `
          <div class="admin-empty is-error">
            <span class="admin-empty-icon" aria-hidden="true">!</span>
            <strong>当前 MCP 配置文件格式无效</strong>
            <small>导入标准 JSON 修复配置，或新增服务后保存以覆盖当前无效配置。</small>
            <div class="admin-empty-actions">
              <button class="admin-btn-primary admin-btn-with-icon" type="button" data-admin-action="import">${importIcon}<span>导入 JSON</span></button>
              <button class="admin-btn-secondary admin-btn-with-icon" type="button" data-admin-action="add">${addIcon}<span>新增 MCP 服务</span></button>
            </div>
          </div>`;
      }
      return `
        <div class="admin-empty">
          <span class="admin-empty-icon" aria-hidden="true">${mcpLogo}</span>
          <strong>还没有 MCP 服务</strong>
          <small>新增第一个 MCP 服务，或导入标准 mcpServers JSON 配置。</small>
          <div class="admin-empty-actions">
            <button class="admin-btn-primary admin-btn-with-icon" type="button" data-admin-action="add">${addIcon}<span>新增 MCP 服务</span></button>
            <button class="admin-btn-secondary admin-btn-with-icon" type="button" data-admin-action="import">${importIcon}<span>导入 JSON</span></button>
          </div>
        </div>`;
    }


    function renderMcpListView() {
      const enabledCount = servers.filter(item => item.enabled !== false).length;
      const authReadyCount = servers.filter(item => item.authMode !== 'none' && item.hasToken === true).length;
      const countText = value => (loadingServers ? '—' : String(value));
      const rows = servers.map(renderMcpCard).join('');
      const content = loadingServers
        ? '<div class="admin-empty admin-loading-state"><span class="admin-spinner" aria-hidden="true"></span><strong>正在加载 MCP 配置…</strong><small>正在读取服务端配置文件</small></div>'
        : (servers.length
          ? `<div class="admin-table-wrap">
              <table class="admin-table">
                <thead>
                  <tr>
                    <th class="admin-table-service">服务</th>
                    <th class="admin-table-business">业务说明</th>
                    <th class="admin-table-endpoint">连接地址</th>
                    <th class="admin-table-auth">鉴权</th>
                    <th class="admin-table-enabled" title="关闭后，普通用户将无法看到或使用该服务">是否启用</th>
                    <th class="admin-table-default" title="控制没有显式选择偏好的用户是否默认选中该服务的全部工具">默认开启</th>
                    <th class="admin-table-actions-head">操作</th>
                  </tr>
                </thead>
                <tbody>${rows}</tbody>
              </table>
            </div>`
          : renderMcpEmptyState());

      return `
        <section class="admin-view admin-mcp-view">
          <header class="admin-page-head admin-dashboard-head">
            <div class="admin-page-heading">
              <h1>MCP 服务</h1>
              <p>集中管理 MCP 服务连接、鉴权方式和工具发现。配置保存在服务端 data/plugins.json，保存后立即生效。</p>
            </div>
            <div class="admin-toolbar-actions">
              <button class="admin-action-btn admin-btn-with-icon" type="button" data-admin-action="reload" ${loadingServers ? 'disabled' : ''}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>
                <span>刷新</span>
              </button>
              <button class="admin-action-btn admin-btn-with-icon" type="button" data-admin-action="import">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V4"/><path d="m8 8 4-4 4 4"/><path d="M5 20h14"/></svg>
                <span>导入 JSON</span>
              </button>
              <button class="admin-btn-primary admin-btn-primary-lg admin-btn-with-icon" type="button" data-admin-action="add">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
                <span>新增 MCP</span>
              </button>
            </div>
          </header>
          <div class="admin-stat-grid">
            <article class="admin-stat-card is-primary">
              <span class="admin-stat-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
              </span>
              <div class="admin-stat-copy">
                <span class="admin-stat-label">服务总数</span>
                <small>当前配置中的 MCP 服务</small>
              </div>
              <strong>${countText(servers.length)}</strong>
            </article>
            <article class="admin-stat-card is-success">
              <span class="admin-stat-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="m8.5 12.2 2.4 2.4 4.6-5"/></svg>
              </span>
              <div class="admin-stat-copy">
                <span class="admin-stat-label">启用中</span>
                <small>可在插件面板中发现工具</small>
              </div>
              <strong>${countText(enabledCount)}</strong>
            </article>
            <article class="admin-stat-card is-violet">
              <span class="admin-stat-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24"><path d="M12 3 5 6v5c0 4.4 2.9 8.1 7 10 4.1-1.9 7-5.6 7-10V6l-7-3Z"/><path d="m9 12 2 2 4-4"/></svg>
              </span>
              <div class="admin-stat-copy">
                <span class="admin-stat-label">鉴权就绪</span>
                <small>服务端或客户端 Token 已配置</small>
              </div>
              <strong>${countText(authReadyCount)}</strong>
            </article>
          </div>
          <section class="admin-panel admin-service-panel">
            <div class="admin-panel-head">
              <div>
                <h2>服务列表</h2>
                <p>${loadingServers ? '正在读取服务端配置…' : servers.length ? `共 ${servers.length} 个服务 · ${enabledCount} 个启用中` : '尚未配置 MCP 服务'}</p>
              </div>
              <div class="admin-panel-meta">
                ${configInvalid
                  ? '<span class="admin-meta-pill is-danger">配置文件无效</span>'
                  : '<span class="admin-meta-pill is-ok">配置已同步</span>'}
              </div>
            </div>
            <div class="admin-panel-body">${content}</div>
          </section>
        </section>`;
    }


    function activeEditorServer() {
      if (activeEditIndex >= 0 && servers[activeEditIndex]) return servers[activeEditIndex];
      return {
        id: '',
        label: '',
        businessDescription: '',
        usageInstructions: '',
        url: '',
        authMode: 'server',
        enabled: true,
        toolsDefaultEnabled: true,
        hasToken: false,
        token: '',
        extraHeaders: undefined,
        extraHeaderNames: [],
      };
    }

    function editorTokenCopy(authMode, hasToken) {
      if (authMode === 'client') {
        return {
          label: '客户端测试 Token',
          hint: '仅用于工具发现',
          placeholder: hasToken ? '已配置，留空保持不变' : '粘贴测试 Token（可包含 Bearer 前缀）',
        };
      }
      if (authMode === 'client-first') {
        return {
          label: '服务端 Token',
          hint: '缺失时回退服务端 Token',
          placeholder: hasToken ? '已配置，留空保持不变' : '粘贴服务端 Token（可包含 Bearer 前缀）',
        };
      }
      if (authMode === 'none') {
        return {
          label: 'Token',
          hint: '',
          placeholder: '',
        };
      }
      return {
        label: '服务端 Token',
        hint: '用于发现与调用',
        placeholder: hasToken ? '已配置，留空保持不变' : '粘贴 Token（可包含 Bearer 前缀）',
      };
    }

    function renderEditorView() {
      const item = activeEditorServer();
      const isEdit = activeEditIndex >= 0;
      const tokenCopy = editorTokenCopy(item.authMode, item.hasToken === true);
      const businessDescriptionHtml = sanitizeBusinessDescription(item.businessDescription, richText);
      const businessDescriptionLength = richText.richTextToPlainText(businessDescriptionHtml).length;
      const usageInstructionsHtml = sanitizeUsageInstructions(item.usageInstructions, richText);
      const usageInstructionsLength = richText.richTextToPlainText(usageInstructionsHtml).length;
      const detailsIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z"/><circle cx="12" cy="12" r="2.5"/></svg>';
      const richToolbar = label => `
        <div class="admin-rich-toolbar" role="toolbar" aria-label="${label}">
          <button class="admin-rich-tool" type="button" data-admin-action="rich-format" data-rich-command="bold" title="加粗" aria-label="加粗"><strong>B</strong></button>
          <button class="admin-rich-tool" type="button" data-admin-action="rich-format" data-rich-command="italic" title="斜体" aria-label="斜体"><em>I</em></button>
          <button class="admin-rich-tool" type="button" data-admin-action="rich-format" data-rich-command="underline" title="下划线" aria-label="下划线"><u>U</u></button>
          <button class="admin-rich-tool" type="button" data-admin-action="rich-format" data-rich-command="strikeThrough" title="删除线" aria-label="删除线"><s>S</s></button>
          <span class="admin-rich-toolbar-sep" aria-hidden="true"></span>
          <button class="admin-rich-tool admin-rich-tool-text" type="button" data-admin-action="rich-format" data-rich-command="insertUnorderedList" title="项目符号列表" aria-label="项目符号列表">• 列表</button>
          <button class="admin-rich-tool admin-rich-tool-text" type="button" data-admin-action="rich-format" data-rich-command="insertOrderedList" title="编号列表" aria-label="编号列表">1. 列表</button>
          <button class="admin-rich-tool admin-rich-tool-text" type="button" data-admin-action="rich-format" data-rich-command="removeFormat" title="清除格式" aria-label="清除格式">清除格式</button>
        </div>`;
      return `
        <section class="admin-view admin-editor-view">
          <header class="admin-page-head admin-subpage-head admin-editor-head">
            <div class="admin-page-heading">
              <h1>${isEdit ? '编辑 MCP 服务' : '新增 MCP 服务'}</h1>
              <p>${isEdit ? '修改服务配置，保存后立即生效。' : '填写服务配置，保存后立即生效。'}</p>
            </div>
            <button class="admin-back-btn" type="button" data-admin-action="editor-back">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 5-7 7 7 7"/><path d="M5 12h14"/></svg>
              <span>返回服务列表</span>
            </button>
          </header>
          <form id="adminMcpForm" class="admin-form admin-mcp-form" autocomplete="off">
            <div class="admin-editor-bar">
              <div class="admin-editor-bar-status">
                <label class="admin-switch-card admin-editor-switch" title="关闭后，普通用户将无法看到或使用该服务">
                  <input id="adminServerEnabled" class="admin-switch-input" name="enabled" type="checkbox" ${item.enabled === false ? '' : 'checked'} />
                  <span class="admin-switch-track" aria-hidden="true"><span></span></span>
                  <span class="admin-switch-text">启用服务</span>
                </label>
                <span class="admin-editor-status-note">关闭后普通用户不可见</span>
              </div>
              <div class="admin-editor-bar-actions">
                <button id="adminEditorTestBtn" class="admin-btn-secondary admin-btn-with-icon admin-editor-test-btn" type="button" data-admin-action="editor-test">${detailsIcon}<span id="adminEditorTestBtnLabel">工具详情</span></button>
                <span class="admin-editor-bar-sep" aria-hidden="true"></span>
                <button class="admin-btn-secondary" type="button" data-admin-action="editor-cancel">取消</button>
                <button id="adminEditorSaveBtn" class="admin-btn-primary" type="submit">保存</button>
              </div>
            </div>
            <div id="adminEditorTestResult" class="admin-editor-test-result" aria-live="polite">${renderEditorTestSummary(editorTestResult)}</div>
            <div class="admin-editor-body">
              <section class="admin-editor-group">
                <h2 class="admin-editor-group-title">基本信息</h2>
                <div class="admin-form-grid admin-editor-basic-grid">
                  <label class="admin-field">
                    <div class="admin-field-head">
                      <span>服务标识 <em class="${isEdit ? '' : 'is-required'}">${isEdit ? '不可修改' : '必填'}</em></span>
                      <small class="admin-field-hint">用于配置文件中的 mcpServers 键名</small>
                    </div>
                    <input id="adminServerId" name="serverId" type="text" value="${escapeHtml(item.id)}" ${isEdit ? 'disabled' : ''} placeholder="例如 example-mcp" required />
                  </label>
                  <label class="admin-field">
                    <div class="admin-field-head">
                      <span>显示名称 <em>可选</em></span>
                      <small class="admin-field-hint">用于列表与工具展示</small>
                    </div>
                    <input id="adminServerLabel" name="label" type="text" value="${escapeHtml(item.label || '')}" maxlength="80" placeholder="默认使用服务标识" />
                  </label>
                </div>
              </section>
              <section class="admin-editor-group">
                <h2 class="admin-editor-group-title">连接与鉴权</h2>
                <div class="admin-editor-connect-grid">
                  <label class="admin-field admin-editor-url-field">
                    <div class="admin-field-head">
                      <span>MCP 服务地址 <em class="is-required">必填</em></span>
                      <small class="admin-field-hint">仅支持 HTTPS 完整地址</small>
                    </div>
                    <input id="adminServerUrl" name="url" type="url" value="${escapeHtml(item.url)}" placeholder="https://example.com/mcp" required />
                  </label>
                  <div id="adminAuthGrid" class="admin-form-grid admin-editor-auth-grid ${item.authMode === 'none' ? 'is-single' : ''}">
                    <label class="admin-field">
                      <div class="admin-field-head">
                        <span>鉴权方式</span>
                      </div>
                      <select id="adminServerAuthMode" name="authMode">
                        <option value="server" ${item.authMode === 'server' ? 'selected' : ''}>服务端鉴权</option>
                        <option value="client" ${item.authMode === 'client' ? 'selected' : ''}>客户端鉴权</option>
                        <option value="client-first" ${item.authMode === 'client-first' ? 'selected' : ''}>客户端鉴权优先</option>
                        <option value="none" ${item.authMode === 'none' ? 'selected' : ''}>无鉴权</option>
                      </select>
                    </label>
                    <div id="adminServerTokenField" class="admin-field" ${item.authMode === 'none' ? 'hidden' : ''}>
                      <div class="admin-field-head">
                        <span id="adminServerTokenLabel">${escapeHtml(tokenCopy.label)}</span>
                        <small id="adminServerTokenHint" class="admin-field-hint" ${tokenCopy.hint ? '' : 'hidden'}>${escapeHtml(tokenCopy.hint)}</small>
                      </div>
                      <div class="admin-input-wrap">
                        <input id="adminServerToken" name="token" type="password" autocomplete="new-password" value="" data-has-token="${item.hasToken === true ? 'true' : 'false'}" placeholder="${escapeHtml(tokenCopy.placeholder)}" />
                        <button id="adminTokenToggleBtn" class="admin-input-inline-btn" type="button" data-admin-action="toggle-token" aria-label="显示 Token" title="${item.hasToken === true ? '已保存的 Token 不回显，输入新 Token 后可切换显示' : '输入 Token 后可切换显示'}" disabled>显示</button>
                      </div>
                    </div>
                  </div>
                </div>
              </section>
              <section class="admin-editor-group">
                <div class="admin-editor-group-head">
                  <h2 id="adminServerBusinessDescriptionLabel" class="admin-editor-group-title">业务说明 <em>可选</em></h2>
                  <div class="admin-editor-group-meta">
                    <small class="admin-editor-group-hint">用于 Agent 选择服务；粘贴与保存时按白名单清洗</small>
                    <span id="adminBusinessDescriptionCount" class="admin-char-count">${businessDescriptionLength}/${MAX_BUSINESS_DESCRIPTION_LENGTH}</span>
                  </div>
                </div>
                <div class="admin-editor-routing-grid">
                  <div class="admin-field admin-rich-field">
                    <div class="admin-rich-editor">
                      ${richToolbar('业务说明格式')}
                      <div id="adminServerBusinessDescription" class="admin-rich-content" contenteditable="true" role="textbox" aria-multiline="true" aria-labelledby="adminServerBusinessDescriptionLabel" data-placeholder="例如：查询工单进度、创建工单，不处理售前订单">${businessDescriptionHtml}</div>
                    </div>
                  </div>
                </div>
              </section>
              <section class="admin-editor-group">
                <div class="admin-editor-group-head">
                  <h2 id="adminServerUsageInstructionsLabel" class="admin-editor-group-title">使用规范 <em>可选</em></h2>
                  <div class="admin-editor-group-meta">
                    <small class="admin-editor-group-hint">工具选定后交给 Agent；与 MCP 工具描述冲突时以此为准</small>
                    <span id="adminUsageInstructionsCount" class="admin-char-count">${usageInstructionsLength}/${MAX_USAGE_INSTRUCTIONS_LENGTH}</span>
                  </div>
                </div>
                <div class="admin-editor-routing-grid">
                  <div class="admin-field admin-rich-field">
                    <div class="admin-rich-editor">
                      ${richToolbar('使用规范格式')}
                      <div id="adminServerUsageInstructions" class="admin-rich-content" contenteditable="true" role="textbox" aria-multiline="true" aria-labelledby="adminServerUsageInstructionsLabel" data-placeholder="例如：创建异步任务并返回任务编号后立即结束本轮，不要自动等待或轮询。">${usageInstructionsHtml}</div>
                    </div>
                  </div>
                </div>
              </section>
            </div>
          </form>
        </section>`;
    }
    function renderImportView() {
      return `
        <section class="admin-view admin-import-view">
          <header class="admin-page-head admin-subpage-head admin-import-head">
            <div class="admin-page-heading">
              <span class="admin-page-kicker">MCP 服务</span>
              <h1>导入 MCP 配置</h1>
              <p>支持 {"mcpServers":{...}} 或直接服务映射。导入后会立即写入服务端配置并生效。</p>
            </div>
            <button class="admin-back-btn" type="button" data-admin-action="import-back">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 5-7 7 7 7"/><path d="M5 12h14"/></svg>
              <span>返回服务列表</span>
            </button>
          </header>
          <section class="admin-panel">
            <div class="admin-panel-head">
              <div>
                <h2>标准 JSON</h2>
                <p>仅支持 type=http 的 Streamable HTTP 服务；Token 会作为服务端鉴权 Token、客户端测试 Token 或客户端鉴权优先的服务端 Token 保存，导入后仍可继续编辑单个服务。</p>
              </div>
            </div>
            <div class="admin-form-body">
              <textarea id="adminImportJson" class="admin-json-editor" rows="14" spellcheck="false" placeholder='{"mcpServers":{"example-mcp":{"type":"http","url":"https://example.com/mcp","headers":{"Authorization":"Bearer your-token"}}}}'></textarea>
            </div>
            <div class="admin-form-actions admin-form-footer">
              <span class="admin-form-spacer"></span>
              <button class="admin-btn-secondary" type="button" data-admin-action="import-back">取消</button>
              <button class="admin-btn-primary" type="button" data-admin-action="import-apply">导入并保存</button>
            </div>
          </section>
        </section>`;
    }


    function syncWebSearchKeyUi({ preserveVisibility = false } = {}) {
      const input = bodyView?.querySelector?.('#adminWebSearchApiKey');
      const toggle = bodyView?.querySelector?.('#adminWebSearchKeyToggle');
      if (!input || !toggle) return;
      const hasValue = String(input.value || '').trim().length > 0;
      const locked = loadingWebSearch || busy;
      input.disabled = locked;
      if (!hasValue || !preserveVisibility) input.type = 'password';
      toggle.disabled = locked || !hasValue;
      const showing = input.type === 'text' && hasValue;
      toggle.textContent = showing ? '隐藏' : '显示';
      toggle.setAttribute?.('aria-label', showing ? '隐藏 API Key' : '显示 API Key');
      input.placeholder = input.getAttribute?.('data-has-key') === 'true'
        ? '已保存，留空保持不变'
        : '粘贴 API Key（可包含 Bearer 前缀）';
    }

    function renderWebSearchView() {
      const loading = loadingWebSearch === true;
      const configured = webSearchConfig.configured === true;
      const hasApiKey = webSearchConfig.hasApiKey === true;
      const disabled = loading ? ' disabled' : '';
      const statusText = loading ? '正在读取' : (configured ? '配置已就绪' : '尚未配置');
      const statusClass = loading ? '' : (configured ? ' is-ok' : ' is-warn');
      const keyPlaceholder = hasApiKey ? '已保存，留空保持不变' : '粘贴 API Key（可包含 Bearer 前缀）';
      const reloadIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>';
      return `
        <section class="admin-view admin-web-search-view">
          <header class="admin-page-head admin-editor-head">
            <div class="admin-page-heading">
              <h1>联网搜索</h1>
              <p>配置内置 search_web 服务，保存后立即生效。</p>
            </div>
          </header>
          <form id="adminWebSearchForm" class="admin-form admin-mcp-form admin-web-search-form" autocomplete="off">
            <div class="admin-editor-bar">
              <div class="admin-editor-bar-status">
                <label class="admin-switch-card admin-editor-switch" title="未在工具面板手动切换时，默认启用内置联网搜索">
                  <input id="adminWebSearchEnabledByDefault" class="admin-switch-input" type="checkbox" role="switch" aria-label="默认开启联网搜索" ${webSearchConfig.enabledByDefault === false ? '' : 'checked'}${disabled} />
                  <span class="admin-switch-track" aria-hidden="true"><span></span></span>
                  <span class="admin-switch-text">默认开启</span>
                </label>
                <div class="admin-panel-meta">
                  <span class="admin-meta-pill${statusClass}">${escapeHtml(statusText)}</span>
                </div>
              </div>
              <div class="admin-editor-bar-actions">
                <button class="admin-btn-secondary admin-btn-with-icon" type="button" data-admin-action="reload-web-search"${disabled}>${reloadIcon}<span>重新加载</span></button>
                <span class="admin-editor-bar-sep" aria-hidden="true"></span>
                <button id="adminWebSearchSaveBtn" class="admin-btn-primary" type="submit"${disabled}>保存</button>
              </div>
            </div>
            <div class="admin-editor-body admin-web-search-body">
              <div class="admin-form-grid admin-web-search-fields">
                <label class="admin-field">
                  <div class="admin-field-head">
                    <span>Base URL <em class="is-required">必填</em></span>
                    <small class="admin-field-hint">OpenAI 兼容接口</small>
                  </div>
                  <input id="adminWebSearchBaseUrl" name="baseUrl" type="url" value="${escapeHtml(webSearchConfig.baseUrl)}" placeholder="https://api.example.com/v1" autocomplete="url"${disabled} />
                </label>
                <label class="admin-field">
                  <div class="admin-field-head">
                    <span>API Key <em class="is-required">必填</em></span>
                    <small class="admin-field-hint">${hasApiKey ? '已保存，不回显' : '用于调用搜索服务'}</small>
                  </div>
                  <div class="admin-input-wrap">
                    <input id="adminWebSearchApiKey" name="apiKey" type="password" value="" data-has-key="${hasApiKey ? 'true' : 'false'}" placeholder="${escapeHtml(keyPlaceholder)}" autocomplete="new-password" aria-required="true"${hasApiKey ? '' : ' required'}${disabled} />
                    <button id="adminWebSearchKeyToggle" class="admin-input-inline-btn" type="button" data-admin-action="toggle-web-search-key" aria-label="显示 API Key" disabled>显示</button>
                  </div>
                </label>
                <label class="admin-field">
                  <div class="admin-field-head">
                    <span>模型名称 <em class="is-required">必填</em></span>
                    <small class="admin-field-hint">仅用于联网搜索</small>
                  </div>
                  <input id="adminWebSearchModel" name="model" type="text" value="${escapeHtml(webSearchConfig.model)}" placeholder="例如 deepseek-pro" autocomplete="off"${disabled} />
                </label>
              </div>
            </div>
          </form>
        </section>`;
    }
    async function loadWebSearchConfig() {
      if (busy) return webSearchConfig;
      busy = true;
      loadingWebSearch = true;
      view = 'web-search';
      render();
      try {
        const result = await service.getWebSearchConfig();
        webSearchConfig = normalizeWebSearchViewConfig(result?.webSearch);
        loadingWebSearch = false;
        busy = false;
        view = 'web-search';
        render();
        return webSearchConfig;
      } catch (error) {
        loadingWebSearch = false;
        busy = false;
        if (Number(error?.statusCode) === 401) {
          session = { authenticated: false, user: null, setupRequired: false };
          updateAccountButton();
          view = 'auth';
          authTab = 'login';
          render();
          showNotice(error?.message || '登录已失效，请重新登录', 'error');
          return webSearchConfig;
        }
        if (Number(error?.statusCode) === 403) {
          await refreshSession({ silent: true });
          view = session.authenticated ? 'account' : 'auth';
          authTab = 'login';
          render();
          showNotice(error?.message || '当前账号不是管理员，无法访问后台配置', 'error');
          return webSearchConfig;
        }
        webSearchConfig = normalizeWebSearchViewConfig();
        view = 'web-search';
        render();
        showNotice(error?.message || '联网搜索配置加载失败，请稍后重试', 'error');
        return webSearchConfig;
      }
    }

    function readWebSearchForm(form) {
      const apiKey = String(form.querySelector('#adminWebSearchApiKey')?.value || '').trim();
      const baseUrl = String(form.querySelector('#adminWebSearchBaseUrl')?.value || '').trim();
      const model = String(form.querySelector('#adminWebSearchModel')?.value || '').trim();
      const enabledByDefault = form.querySelector('#adminWebSearchEnabledByDefault')?.checked !== false;
      if (!apiKey && !webSearchConfig.hasApiKey) throw new Error('请填写 API Key');
      if (!baseUrl || !model) throw new Error('请同时填写 Base URL 和模型名称');
      let parsed;
      try {
        parsed = new URL(baseUrl);
      } catch {
        throw new Error('Base URL 必须是有效的 HTTP 或 HTTPS 地址');
      }
      if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
        throw new Error('Base URL 必须是有效的 HTTP 或 HTTPS 地址');
      }
      if (parsed.username || parsed.password) throw new Error('Base URL 不能包含用户名或密码');
      const payload = { baseUrl, model, enabledByDefault };
      if (apiKey) payload.apiKey = apiKey;
      return payload;
    }

    async function submitWebSearchForm(form) {
      if (busy) return;
      let payload;
      try {
        payload = readWebSearchForm(form);
      } catch (error) {
        showNotice(error?.message || '请检查联网搜索配置', 'error');
        return;
      }
      const submitButton = form.querySelector('#adminWebSearchSaveBtn');
      if (submitButton) {
        submitButton.disabled = true;
        submitButton.textContent = '保存中…';
      }
      busy = true;
      try {
        const result = await service.saveWebSearchConfig(payload);
        webSearchConfig = normalizeWebSearchViewConfig(result?.webSearch);
        busy = false;
        view = 'web-search';
        render();
        showNotice('联网搜索配置已保存并立即生效。', 'success');
        try {
          if (typeof root?.dispatchEvent === 'function' && typeof root?.CustomEvent === 'function') {
            root.dispatchEvent(new root.CustomEvent('chatui:web-search-config-changed'));
          }
        } catch {}
      } catch (error) {
        busy = false;
        if (Number(error?.statusCode) === 401) {
          session = { authenticated: false, user: null, setupRequired: false };
          updateAccountButton();
          view = 'auth';
          authTab = 'login';
          render();
          showNotice(error?.message || '登录已失效，请重新登录', 'error');
          return;
        }
        if (Number(error?.statusCode) === 403) {
          await refreshSession({ silent: true });
          view = session.authenticated ? 'account' : 'auth';
          authTab = 'login';
          render();
          showNotice(error?.message || '当前账号不是管理员，无法访问后台配置', 'error');
          return;
        }
        if (submitButton) {
          submitButton.disabled = false;
          submitButton.textContent = '保存并生效';
        }
        showNotice(error?.message || '联网搜索配置保存失败，请稍后重试', 'error');
      }
    }

    function render() {
      if (!bodyView) return;
      if (view === 'loading') bodyView.innerHTML = renderLoadingView();
      else if (view === 'auth') bodyView.innerHTML = renderAuthView();
      else if (view === 'account') bodyView.innerHTML = renderAccountView();
      else if (view === 'editor') bodyView.innerHTML = renderEditorView();
      else if (view === 'import') bodyView.innerHTML = renderImportView();
      else if (view === 'web-search') bodyView.innerHTML = renderWebSearchView();
      else bodyView.innerHTML = renderMcpListView();
      if (toolDrawer && (view === 'auth' || view === 'account' || !isAdmin())) closeToolDrawer();
      syncShell();
      renderNotice();
      if (view === 'editor') syncTokenToggleState();
      if (view === 'web-search') syncWebSearchKeyUi();
      if (modalOpen && view === 'auth') {
        try { bodyView.querySelector('#adminUsername')?.focus?.({ preventScroll: true }); } catch {}
      }
    }

    async function refreshSession(options = {}) {
      try {
        const result = await service.getSession();
        session = {
          authenticated: result?.authenticated === true,
          user: result?.user && typeof result.user === 'object' ? result.user : null,
          setupRequired: result?.setupRequired === true,
        };
        updateAccountButton();
        if (!options.silent && modalOpen) render();
        return session;
      } catch (error) {
        updateAccountButton();
        if (!options.silent) showNotice(error?.message || '账号服务暂时不可用，请稍后重试', 'error');
        if (options.throwOnError) throw error;
        return session;
      }
    }

    function updateEditorAuthModeUi() {
      const select = bodyView?.querySelector?.('#adminServerAuthMode');
      if (!select) return;
      const item = activeEditorServer();
      const hasToken = item.hasToken === true || !!String(bodyView.querySelector('#adminServerToken')?.value || '').trim();
      const copy = editorTokenCopy(select.value, hasToken);
      const field = bodyView.querySelector('#adminServerTokenField');
      const label = bodyView.querySelector('#adminServerTokenLabel');
      const hint = bodyView.querySelector('#adminServerTokenHint');
      const input = bodyView.querySelector('#adminServerToken');
      const grid = bodyView.querySelector('#adminAuthGrid');
      const toggle = bodyView.querySelector('#adminTokenToggleBtn');
      if (field) field.hidden = select.value === 'none';
      if (grid) grid.classList.toggle('is-single', select.value === 'none');
      if (label) label.textContent = copy.label;
      if (hint) {
        hint.textContent = copy.hint;
        hint.hidden = !copy.hint;
      }
      if (input) {
        input.placeholder = copy.placeholder;
        input.type = 'password';
      }
      if (toggle) {
        toggle.textContent = '显示';
        toggle.setAttribute('aria-label', '显示 Token');
      }
      syncTokenToggleState();
    }

    function readEditorForm(form) {
      const existing = activeEditIndex >= 0 ? servers[activeEditIndex] : null;
      const rawId = form.querySelector('#adminServerId')?.value || '';
      const id = existing ? existing.id : normalizeServerId(rawId);
      if (!id) throw new Error('服务标识无效，请使用字母开头的 2-64 位小写字母、数字、- 或 _');
      if (servers.some((item, index) => index !== activeEditIndex && item.id === id)) {
        throw new Error(`服务标识重复：${id}`);
      }
      const label = String(form.querySelector('#adminServerLabel')?.value || '').trim().slice(0, 80) || id;
      const businessDescription = sanitizeBusinessDescription(
        form.querySelector('#adminServerBusinessDescription')?.innerHTML || '',
        richText,
      );
      const usageInstructions = sanitizeUsageInstructions(
        form.querySelector('#adminServerUsageInstructions')?.innerHTML || '',
        richText,
      );
      const url = validateHttpsUrl(form.querySelector('#adminServerUrl')?.value || '');
      const authMode = String(form.querySelector('#adminServerAuthMode')?.value || 'server');
      if (!['server', 'client', 'client-first', 'none'].includes(authMode)) throw new Error('鉴权方式无效');
      const tokenInput = String(form.querySelector('#adminServerToken')?.value || '').trim();
      let token = '';
      let hasToken = false;
      if (authMode === 'none') {
        token = '';
        hasToken = false;
      } else if (tokenInput) {
        token = normalizeBearerInput(tokenInput);
        if (!token || token.length > 4096 || /\s/.test(token)) throw new Error('Token 格式无效，请填写不含空白的 Bearer Token');
        hasToken = true;
      } else if (existing?.hasToken || existing?.token) {
        token = String(existing.token || '');
        hasToken = true;
      } else {
        throw new Error(authMode === 'client' ? '请填写客户端测试 Token' : '请填写服务端 Token');
      }
      const extraHeaders = existing?.extraHeaders;
      const extraHeaderNames = existing && Array.isArray(existing.extraHeaderNames) ? [...existing.extraHeaderNames] : [];
      return {
        id,
        label,
        businessDescription,
        usageInstructions,
        url,
        authMode,
        enabled: form.querySelector('#adminServerEnabled')?.checked !== false,
        toolsDefaultEnabled: existing ? existing.toolsDefaultEnabled !== false : true,
        hasToken,
        token,
        extraHeaders,
        extraHeaderNames,
      };
    }
    async function loadServers() {
      if (busy) return servers;
      busy = true;
      loadingServers = true;
      listLoaded = false;
      view = 'mcp';
      render();
      try {
        const result = await service.listMcpServers();
        servers = (Array.isArray(result?.servers) ? result.servers : []).map(row => normalizeViewServer(row, richText));
        configInvalid = false;
        listLoaded = true;
        loadingServers = false;
        busy = false;
        view = 'mcp';
        testResults = new Map();
        render();
        return servers;
      } catch (error) {
        loadingServers = false;
        listLoaded = true;
        busy = false;
        if (Number(error?.statusCode) === 401) {
          session = { authenticated: false, user: null, setupRequired: false };
          updateAccountButton();
          view = 'auth';
          authTab = 'login';
          render();
          showNotice(error?.message || '登录已失效，请重新登录', 'error');
          return [];
        }
        if (Number(error?.statusCode) === 403) {
          await refreshSession({ silent: true });
          view = session.authenticated ? 'account' : 'auth';
          authTab = 'login';
          render();
          showNotice(error?.message || '当前账号不是管理员，无法访问后台配置', 'error');
          return [];
        }
        configInvalid = error?.code === 'MCP_CONFIG_INVALID';
        servers = [];
        view = 'mcp';
        render();
        showNotice(
          configInvalid
            ? '当前 MCP 配置文件格式无效；可以导入标准 JSON，或新增服务后保存覆盖。'
            : (error?.message || 'MCP 配置加载失败，请稍后重试'),
          'error',
        );
        return [];
      }
    }

    async function loadInitialAdminView() {
      if (requestedPageView() === 'web-search') return loadWebSearchConfig();
      return loadServers();
    }

    async function openModal() {
      if (!pageMode && modalOpen) return;
      if (!pageMode) {
        returnFocus = documentRef?.activeElement || button;
        setModalOpen(true);
      }
      notice = { message: '', type: '' };
      renderNotice();
      if (pageMode) modal?.setAttribute?.('aria-hidden', 'false');
      view = 'loading';
      render();
      await refreshSession({ silent: true });
      if (!session.authenticated) {
        authTab = session.setupRequired ? 'register' : 'login';
        view = 'auth';
        render();
        return;
      }
      if (!isAdmin()) {
        view = 'account';
        render();
        return;
      }
      await loadInitialAdminView();
    }

    function closeModal() {
      if (pageMode || !modalOpen || busy) return;
      setModalOpen(false);
      notice = { message: '', type: '' };
      renderNotice();
    }

    function openEditor(index) {
      activeEditIndex = Number.isInteger(index) ? index : -1;
      editorTestResult = null;
      editorTestPayload = null;
      notice = { message: '', type: '' };
      renderNotice();
      view = 'editor';
      render();
    }

    async function deleteServer(index) {
      if (busy || !Number.isInteger(index) || !servers[index]) return;
      const removed = servers[index];
      const label = removed.label || removed.id || '服务';
      if (!confirm(`确定移除 MCP 服务“${label}”吗？移除后会立即生效。`)) return;
      const nextServers = cloneDraft(servers);
      nextServers.splice(index, 1);
      await persistServers(nextServers, `已移除 ${label}，配置已立即生效。`);
    }

    async function persistServers(nextServers, successMessage) {
      if (busy) return false;
      const candidate = cloneDraft(Array.isArray(nextServers) ? nextServers : []);
      const missingToken = candidate.find(item => item.authMode !== 'none' && !item.hasToken && !item.token);
      if (missingToken) {
        showNotice(`请先为 ${missingToken.label || missingToken.id} 填写 Token`, 'error');
        return false;
      }
      busy = true;
      try {
        const payload = {
          servers: candidate.map(item => serverForApi(item, true)),
          ...(configInvalid ? { replaceInvalid: true } : {}),
        };
        const result = await service.saveMcpServers(payload);
        servers = (Array.isArray(result?.servers) ? result.servers : []).map(row => normalizeViewServer(row, richText));
        configInvalid = false;
        testResults = new Map();
        activeEditIndex = -1;
        editorTestResult = null;
        editorTestPayload = null;
        closeToolDrawer();
        busy = false;
        view = 'mcp';
        render();
        showNotice(successMessage || 'MCP 配置已保存并生效。', 'success');
        try {
          if (typeof root?.dispatchEvent === 'function' && typeof root?.CustomEvent === 'function') {
            root.dispatchEvent(new root.CustomEvent('chatui:plugins-changed'));
          }
        } catch {}
        return true;
      } catch (error) {
        busy = false;
        if (Number(error?.statusCode) === 401) {
          session = { authenticated: false, user: null, setupRequired: false };
          updateAccountButton();
          view = 'auth';
          authTab = 'login';
          render();
          showNotice(error?.message || '登录已失效，请重新登录', 'error');
          return false;
        }
        if (Number(error?.statusCode) === 403) {
          await refreshSession({ silent: true });
          view = session.authenticated ? 'account' : 'auth';
          authTab = 'login';
          render();
          showNotice(error?.message || '当前账号不是管理员，无法访问后台配置', 'error');
          return false;
        }
        showNotice(error?.message || 'MCP 配置保存失败，请稍后重试', 'error');
        return false;
      }
    }

    async function testServer(index, options = {}) {
      const server = servers[index];
      if (!server || testRunning.has(server.id)) return;
      if (options.openDrawer !== false) {
        if (!toolDrawer || toolDrawer.source !== 'list' || toolDrawer.serverId !== server.id) {
          toolDrawerReturnFocus = options.trigger || documentRef?.activeElement || null;
          toolDrawer = {
            source: 'list',
            serverId: server.id,
            index,
            label: server.label || server.id || 'MCP 服务',
            loading: true,
            result: null,
            error: '',
          };
        } else {
          toolDrawer.loading = true;
          toolDrawer.result = null;
          toolDrawer.error = '';
        }
        renderToolDrawer();
      }
      testRunning.add(server.id);
      if (view === 'mcp') render();
      let result;
      try {
        result = await service.testMcpServer(serverForApi(server, true));
      } catch (error) {
        result = { connected: false, message: error?.message || '连接失败，请检查 MCP 配置后重试' };
      }
      testResults.set(server.id, result);
      testRunning.delete(server.id);
      if (view === 'mcp') render();
      if (toolDrawer && toolDrawer.source === 'list' && toolDrawer.serverId === server.id) {
        toolDrawer.loading = false;
        toolDrawer.result = result;
        toolDrawer.error = result.connected === true ? '' : (result.message || '请检查 MCP 配置后重试');
        renderToolDrawer();
      }
    }

    async function runEditorTest(item, options = {}) {
      if (!item) return;
      editorTestPayload = item;
      const buttonEl = bodyView.querySelector('#adminEditorTestBtn');
      const buttonLabel = buttonEl?.querySelector?.('#adminEditorTestBtnLabel') || buttonEl;
      if (options.openDrawer !== false) {
        if (!toolDrawer || toolDrawer.source !== 'editor') {
          toolDrawerReturnFocus = options.trigger || documentRef?.activeElement || null;
          toolDrawer = {
            source: 'editor',
            serverId: 'editor',
            index: -1,
            label: item.label || item.id || 'MCP 服务',
            loading: true,
            result: null,
            error: '',
            payload: item,
          };
        } else {
          toolDrawer.loading = true;
          toolDrawer.result = null;
          toolDrawer.error = '';
          toolDrawer.payload = item;
          toolDrawer.label = item.label || item.id || 'MCP 服务';
        }
        renderToolDrawer();
      }
      if (buttonEl) buttonEl.disabled = true;
      if (buttonLabel) buttonLabel.textContent = '加载中…';
      editorTestResult = null;
      const resultEl = bodyView.querySelector('#adminEditorTestResult');
      if (resultEl) resultEl.innerHTML = '';
      let result;
      try {
        result = await service.testMcpServer(serverForApi(item, true));
      } catch (error) {
        result = { connected: false, message: error?.message || '连接失败，请检查 MCP 配置后重试' };
      }
      editorTestResult = result;
      if (buttonEl) buttonEl.disabled = false;
      if (buttonLabel) buttonLabel.textContent = '工具详情';
      if (resultEl) resultEl.innerHTML = renderEditorTestSummary(result);
      if (toolDrawer && toolDrawer.source === 'editor') {
        toolDrawer.loading = false;
        toolDrawer.result = result;
        toolDrawer.error = result.connected === true ? '' : (result.message || '请检查 MCP 配置后重试');
        renderToolDrawer();
      }
    }

    async function testEditorForm() {
      const form = bodyView?.querySelector?.('#adminMcpForm');
      if (!form) return;
      let item;
      try { item = readEditorForm(form); } catch (error) { showNotice(error.message, 'error'); return; }
      await runEditorTest(item, { trigger: bodyView.querySelector('#adminEditorTestBtn') });
    }

    function openEditorToolsDrawer(trigger) {
      if (!editorTestResult || editorTestResult.connected !== true) return;
      toolDrawerReturnFocus = trigger || documentRef?.activeElement || null;
      toolDrawer = {
        source: 'editor',
        serverId: 'editor',
        index: -1,
        label: editorTestPayload?.label || editorTestPayload?.id || 'MCP 服务',
        loading: false,
        result: editorTestResult,
        error: '',
        payload: editorTestPayload,
      };
      renderToolDrawer();
    }

    function retestFromDrawer() {
      if (!toolDrawer) return;
      if (toolDrawer.source === 'list') {
        void testServer(toolDrawer.index, { openDrawer: true });
        return;
      }
      if (toolDrawer.source === 'editor' && toolDrawer.payload) {
        void runEditorTest(toolDrawer.payload, { openDrawer: true });
      }
    }

    async function handleEnabledToggle(event) {
      const target = event.target;
      if (!target || typeof target.hasAttribute !== 'function' || !target.hasAttribute('data-admin-enabled-toggle')) return;
      if (busy) return;
      const index = Number(target.getAttribute('data-index'));
      const server = Number.isInteger(index) ? servers[index] : null;
      if (!server) return;
      const nextValue = target.checked === true;
      if ((server.enabled !== false) === nextValue) return;
      const nextServers = cloneDraft(servers);
      nextServers[index] = { ...nextServers[index], enabled: nextValue };
      const label = server.label || server.id || 'MCP 服务';
      const ok = await persistServers(nextServers, nextValue
        ? `已启用 ${label}，普通用户现在可以看到并使用该服务。`
        : `已停用 ${label}，普通用户将无法看到或使用该服务。`);
      if (!ok && view === 'mcp') render();
    }

    async function handleToolsDefaultToggle(event) {
      const target = event.target;
      if (!target || typeof target.hasAttribute !== 'function' || !target.hasAttribute('data-admin-tools-default-toggle')) return;
      if (busy) return;
      const index = Number(target.getAttribute('data-index'));
      const server = Number.isInteger(index) ? servers[index] : null;
      if (!server) return;
      const nextValue = target.checked === true;
      if ((server.toolsDefaultEnabled !== false) === nextValue) return;
      const nextServers = cloneDraft(servers);
      nextServers[index] = { ...nextServers[index], toolsDefaultEnabled: nextValue };
      const label = server.label || server.id || 'MCP 服务';
      const ok = await persistServers(nextServers, nextValue
        ? `已开启 ${label} 的工具默认开启。`
        : `已关闭 ${label} 的工具默认开启。`);
      if (!ok && view === 'mcp') render();
    }

    function handleDrawerInput(event) {
      if (event.target?.getAttribute?.('id') !== 'adminToolSearch') return;
      const query = String(event.target.value || '').trim().toLowerCase();
      const cards = toolDrawerContent?.querySelectorAll?.('.admin-tool-card[data-tool-search]') || [];
      let visible = 0;
      for (const card of cards) {
        const match = !query || String(card.dataset.toolSearch || '').includes(query);
        card.hidden = !match;
        if (match) visible += 1;
      }
      const countEl = toolDrawerContent?.querySelector?.('#adminToolVisibleCount');
      if (countEl) countEl.textContent = query ? `匹配 ${visible} 个工具` : `共 ${cards.length} 个工具`;
      const emptyEl = toolDrawerContent?.querySelector?.('#adminToolSearchEmpty');
      if (emptyEl) emptyEl.hidden = visible > 0;
    }


    function parseStandardConfig(text, currentServers = []) {
      let parsed;
      try { parsed = JSON.parse(String(text || '')); } catch { throw new Error('JSON 格式无效，请检查括号和引号'); }
      let entries;
      if (Array.isArray(parsed)) {
        entries = parsed.map(item => {
          if (!isPlainObject(item)) throw new Error('数组中的服务配置必须是对象');
          return [item.id || item.name || '', item];
        });
      } else if (isPlainObject(parsed) && isPlainObject(parsed.mcpServers)) {
        entries = Object.entries(parsed.mcpServers);
      } else if (isPlainObject(parsed)) {
        entries = Object.entries(parsed);
      } else {
        throw new Error('请填写标准 mcpServers JSON 对象');
      }
      if (!entries.length) throw new Error('没有可导入的 MCP 服务');
      const merged = cloneDraft(currentServers);
      const seen = new Set();
      const missingTokens = [];
      let importedCount = 0;

      for (const [rawKey, config] of entries) {
        if (!isPlainObject(config)) throw new Error(`服务 ${rawKey || '(空)'} 的配置必须是对象`);
        const id = normalizeServerId(rawKey);
        if (!id) throw new Error(`服务标识无效：${rawKey || '(空)'}`);
        if (seen.has(id)) throw new Error(`导入内容中存在重复服务标识：${id}`);
        seen.add(id);
        const type = String(config.type || 'http').trim().toLowerCase();
        if (type !== 'http') throw new Error(`服务 ${id} 只支持 type=http 的 Streamable HTTP 传输`);
        const url = validateHttpsUrl(config.url);
        const rawHeaders = config.headers === undefined ? {} : config.headers;
        if (!isPlainObject(rawHeaders)) throw new Error(`服务 ${id} 的 headers 必须是对象`);
        const authorizationEntry = Object.entries(rawHeaders).find(([name]) => name.toLowerCase() === 'authorization');
        const authorizationValue = authorizationEntry ? String(authorizationEntry[1] || '').trim() : '';
        let authMode = String(config.authMode || '').trim().toLowerCase();
        if (authMode && !['server', 'client', 'client-first', 'none'].includes(authMode)) {
          throw new Error(`服务 ${id} 的 authMode 只能是 server、client、client-first 或 none`);
        }
        if (!authMode) authMode = authorizationValue ? 'server' : 'none';
        if (authMode === 'none' && authorizationValue) {
          throw new Error(`服务 ${id} 设置为无鉴权时不能同时配置 Authorization`);
        }
        let token = '';
        if (authMode !== 'none' && authorizationValue) {
          const match = authorizationValue.match(/^Bearer\s+([^\s]+)$/i);
          if (!match) throw new Error(`服务 ${id} 的 Authorization 必须是 Bearer <token>`);
          token = match[1];
        }
        const extraSource = {};
        for (const [name, value] of Object.entries(rawHeaders)) {
          if (name.toLowerCase() !== 'authorization') extraSource[name] = value;
        }
        const normalizedExtra = normalizeHeaderObject(extraSource);
        const existingIndex = merged.findIndex(item => item.id === id);
        const existing = existingIndex >= 0 ? merged[existingIndex] : null;
        if (authMode !== 'none' && !token && !existing?.hasToken) missingTokens.push(id);
        const hasExplicitHeaders = Object.prototype.hasOwnProperty.call(config, 'headers');
        const hasBusinessScope = Object.prototype.hasOwnProperty.call(config, 'businessScope');
        const hasBusinessDescription = Object.prototype.hasOwnProperty.call(config, 'businessDescription');
        const businessDescription = hasBusinessScope || hasBusinessDescription
          ? mergeBusinessDescriptions(
              hasBusinessScope ? config.businessScope : '',
              hasBusinessDescription ? config.businessDescription : '',
              richText,
            )
          : mergeBusinessDescriptions(existing?.businessScope, existing?.businessDescription, richText);
        const hasUsageInstructions = Object.prototype.hasOwnProperty.call(config, 'usageInstructions');
        const usageInstructions = hasUsageInstructions
          ? sanitizeUsageInstructions(config.usageInstructions, richText)
          : sanitizeUsageInstructions(existing?.usageInstructions, richText);
        const hasEnabled = Object.prototype.hasOwnProperty.call(config, 'enabled');
        if (hasEnabled && typeof config.enabled !== 'boolean') {
          throw new Error(`服务 ${id} 的启用设置必须是布尔值`);
        }
        const enabled = hasEnabled ? config.enabled : existing?.enabled !== false;
        const hasToolsDefaultEnabled = Object.prototype.hasOwnProperty.call(config, 'toolsDefaultEnabled');
        if (hasToolsDefaultEnabled && typeof config.toolsDefaultEnabled !== 'boolean') {
          throw new Error(`服务 ${id} 的工具默认开启设置必须是布尔值`);
        }
        const toolsDefaultEnabled = hasToolsDefaultEnabled
          ? config.toolsDefaultEnabled
          : existing?.toolsDefaultEnabled !== false;
        const imported = {
          id,
          label: String(config.label || rawKey || id).trim().slice(0, 80) || id,
          businessDescription,
          usageInstructions,
          url,
          authMode,
          enabled,
          toolsDefaultEnabled,
          hasToken: !!token || (authMode !== 'none' && existing?.hasToken === true),
          token: token || (authMode !== 'none' ? String(existing?.token || '') : ''),
          extraHeaders: hasExplicitHeaders ? normalizedExtra : existing?.extraHeaders,
          extraHeaderNames: hasExplicitHeaders ? Object.keys(normalizedExtra) : (existing?.extraHeaderNames || []),
        };
        if (existingIndex >= 0) merged[existingIndex] = imported;
        else merged.push(imported);
        importedCount += 1;
      }
      return { servers: merged, importedCount, missingTokens };
    }

    async function applyImport() {
      if (busy) return;
      const textarea = bodyView?.querySelector?.('#adminImportJson');
      if (!textarea) return;
      let parsed;
      try {
        parsed = parseStandardConfig(textarea.value, servers);
      } catch (error) {
        showNotice(error?.message || '导入内容无效', 'error');
        return;
      }
      if (parsed.missingTokens.length) {
        showNotice(`以下服务缺少 Token，请补全后再导入：${parsed.missingTokens.join('、')}`, 'error');
        return;
      }
      const button = bodyView?.querySelector?.('[data-admin-action="import-apply"]');
      if (button) { button.disabled = true; button.textContent = '导入中…'; }
      const saved = await persistServers(parsed.servers, `已导入 ${parsed.importedCount} 个服务并保存生效。`);
      if (!saved && button) {
        button.disabled = false;
        button.textContent = '导入并保存';
      }
    }

    async function logout() {
      if (busy) return;
      busy = true;
      try {
        await service.logout();
        session = { authenticated: false, user: null, setupRequired: false };
        servers = [];
        configInvalid = false;
        webSearchConfig = normalizeWebSearchViewConfig();
        loadingWebSearch = false;
        testResults = new Map();
        await refreshSession({ silent: true });
        updateAccountButton();
        authTab = session.setupRequired ? 'register' : 'login';
        view = 'auth';
        busy = false;
        render();
        showNotice('已退出登录', 'success');
      } catch (error) {
        busy = false;
        showNotice(error?.message || '退出登录失败，请稍后重试', 'error');
      }
    }

    async function submitAuthForm(form) {
      if (busy) return;
      const username = String(form.querySelector('#adminUsername')?.value || '').trim();
      const password = String(form.querySelector('#adminPassword')?.value || '');
      const confirmPassword = String(form.querySelector('#adminPasswordConfirm')?.value || '');
      const registering = session.setupRequired === true;
      if (username.length < 2 || username.length > 64) {
        showNotice('用户名长度需为 2-64 个字符', 'error');
        return;
      }
      if (password.length < 6 || password.length > 128) {
        showNotice('密码长度需为 6-128 个字符', 'error');
        return;
      }
      if (registering && password !== confirmPassword) {
        showNotice('两次输入的密码不一致', 'error');
        return;
      }
      busy = true;
      const submitButton = form.querySelector('#adminAuthSubmit');
      if (submitButton) { submitButton.disabled = true; submitButton.textContent = '处理中…'; }
      try {
        const result = registering
          ? await service.register(username, password)
          : await service.login(username, password);
        session = {
          authenticated: result?.authenticated !== false,
          user: result?.user || null,
          setupRequired: result?.setupRequired === true,
        };
        busy = false;
        updateAccountButton();
        if (isAdmin()) {
          showNotice(registering ? '管理员账号已创建并登录' : '登录成功', 'success');
          await loadInitialAdminView();
        } else {
          view = 'account';
          render();
          showNotice(registering ? '注册成功' : '登录成功', 'success');
        }
      } catch (error) {
        busy = false;
        if (registering && error?.code === 'REGISTRATION_CLOSED') {
          await refreshSession({ silent: true });
          authTab = 'login';
          view = 'auth';
          render();
          showNotice(error?.message || '管理员账号已创建，注册已关闭，请直接登录', 'error');
          return;
        }
        if (submitButton) { submitButton.disabled = false; submitButton.textContent = registering ? '创建管理员账号' : '登录'; }
        showNotice(error?.message || '账号操作失败，请稍后重试', 'error');
      }
    }

    async function submitEditorForm(form) {
      if (busy) return;
      let item;
      try { item = readEditorForm(form); } catch (error) { showNotice(error.message, 'error'); return; }
      const editing = activeEditIndex >= 0;
      const nextServers = cloneDraft(servers);
      if (editing) nextServers[activeEditIndex] = item;
      else nextServers.push(item);
      const submitButton = form.querySelector('#adminEditorSaveBtn');
      if (submitButton) {
        submitButton.disabled = true;
        submitButton.textContent = '保存中…';
      }
      const saved = await persistServers(nextServers, editing ? 'MCP 服务已更新并生效。' : 'MCP 服务已保存并生效。');
      if (!saved && submitButton) {
        submitButton.disabled = false;
        submitButton.textContent = '保存';
      }
    }

    function syncTokenToggleState() {
      const input = bodyView.querySelector?.('#adminServerToken');
      const toggle = bodyView.querySelector?.('#adminTokenToggleBtn');
      if (!input || !toggle) return;
      const hasValue = String(input.value || '').trim().length > 0;
      toggle.disabled = !hasValue;
      if (!hasValue) {
        input.type = 'password';
        toggle.textContent = '显示';
        toggle.setAttribute('aria-label', '显示 Token');
      }
      const hasStored = input.getAttribute('data-has-token') === 'true';
      toggle.setAttribute('title', hasValue
        ? (input.type === 'text' ? '隐藏 Token' : '显示 Token')
        : (hasStored ? '已保存的 Token 不回显，输入新 Token 后可切换显示' : '输入 Token 后可切换显示'));
    }

    function updateBusinessDescriptionCounter() {
      const input = bodyView.querySelector?.('#adminServerBusinessDescription');
      const counter = bodyView.querySelector?.('#adminBusinessDescriptionCount');
      if (!input || !counter) return;
      const length = richText.richTextToPlainText(input.innerHTML || '').length;
      counter.textContent = `${length}/${MAX_BUSINESS_DESCRIPTION_LENGTH}`;
    }

    function updateUsageInstructionsCounter() {
      const input = bodyView.querySelector?.('#adminServerUsageInstructions');
      const counter = bodyView.querySelector?.('#adminUsageInstructionsCount');
      if (!input || !counter) return;
      const length = richText.richTextToPlainText(input.innerHTML || '').length;
      counter.textContent = `${length}/${MAX_USAGE_INSTRUCTIONS_LENGTH}`;
    }

    function applyRichTextCommand(button) {
      const command = String(button?.dataset?.richCommand || '');
      if (!RICH_TEXT_COMMANDS.has(command)) return;
      const editor = button?.closest?.('.admin-rich-editor')?.querySelector?.('.admin-rich-content');
      if (!editor) return;
      try { editor.focus?.({ preventScroll: true }); } catch { try { editor.focus?.(); } catch {} }
      if (typeof documentRef?.execCommand !== 'function') return;
      try { documentRef.execCommand('styleWithCSS', false, false); } catch {}
      try { documentRef.execCommand(command, false, null); } catch {}
    }

    function handleBodyMouseDown(event) {
      if (event.target?.closest?.('[data-rich-command]')) event.preventDefault();
    }

    function handleBodyInput(event) {
      const targetId = event.target?.getAttribute?.('id');
      if (targetId === 'adminServerBusinessDescription') updateBusinessDescriptionCounter();
      if (targetId === 'adminServerUsageInstructions') updateUsageInstructionsCounter();
      if (targetId === 'adminServerToken') syncTokenToggleState();
      if (targetId === 'adminWebSearchApiKey') syncWebSearchKeyUi({ preserveVisibility: true });
    }

    function handleBodyPaste(event) {
      const editor = event.target?.closest?.('.admin-rich-content');
      if (!editor) return;
      const clipboard = event.clipboardData;
      if (!clipboard || typeof clipboard.getData !== 'function') return;
      const html = clipboard.getData('text/html');
      const text = clipboard.getData('text/plain');
      if (!html && !text) return;
      const usageEditor = editor.id === 'adminServerUsageInstructions';
      const maxLength = usageEditor ? MAX_USAGE_INSTRUCTIONS_LENGTH : MAX_BUSINESS_DESCRIPTION_LENGTH;
      const sanitize = usageEditor ? sanitizeUsageInstructions : sanitizeBusinessDescription;
      const updateCounter = usageEditor ? updateUsageInstructionsCounter : updateBusinessDescriptionCounter;
      event.preventDefault();
      if (typeof documentRef?.execCommand !== 'function') return;
      if (html) {
        const safe = sanitize(html, richText);
        if (safe) {
          documentRef.execCommand('insertHTML', false, safe);
          updateCounter();
          return;
        }
      }
      const plainText = typeof richText.normalizeMultilineText === 'function'
        ? richText.normalizeMultilineText(text, maxLength)
        : String(text || '').replace(/\r\n?/g, '\n').trim().slice(0, maxLength);
      if (plainText) documentRef.execCommand('insertText', false, plainText);
      updateCounter();
    }
    function handleBodyClick(event) {
      const target = event.target?.closest?.('[data-admin-action]');
      if (!target || !bodyView.contains(target)) return;
      const action = String(target.dataset.adminAction || '');
      if (action === 'logout') { void logout(); return; }
      if (action === 'rich-format') { applyRichTextCommand(target); return; }
      if (busy) return;
      if (action === 'toggle-web-search-key') {
        const input = bodyView.querySelector('#adminWebSearchApiKey');
        if (!input || input.disabled) return;
        if (!String(input.value || '').trim()) {
          syncWebSearchKeyUi();
          return;
        }
        input.type = input.type === 'text' ? 'password' : 'text';
        syncWebSearchKeyUi({ preserveVisibility: true });
        return;
      }
      if (action === 'reload-web-search') { void loadWebSearchConfig(); return; }
      if (action === 'toggle-token') {
        const input = bodyView.querySelector('#adminServerToken');
        if (!input) return;
        if (!String(input.value || '').trim()) {
          syncTokenToggleState();
          return;
        }
        const showing = input.type === 'text';
        input.type = showing ? 'password' : 'text';
        target.textContent = showing ? '显示' : '隐藏';
        target.setAttribute('aria-label', showing ? '显示 Token' : '隐藏 Token');
        syncTokenToggleState();
        return;
      }
      if (action === 'add') { openEditor(-1); return; }
      if (action === 'import') { view = 'import'; showNotice('', ''); render(); return; }
      if (action === 'reload') { void loadServers(); return; }
      if (action === 'edit') { openEditor(Number(target.dataset.index)); return; }
      if (action === 'delete') { void deleteServer(Number(target.dataset.index)); return; }
      if (action === 'test') {
        const index = Number(target.dataset.index);
        const server = servers[index];
        const cached = server ? testResults.get(server.id) : null;
        if (cached) openToolDrawerForList(server, index, cached, target);
        else void testServer(index, { trigger: target });
        return;
      }
      if (action === 'editor-back' || action === 'editor-cancel') {
        activeEditIndex = -1;
        editorTestResult = null;
        editorTestPayload = null;
        view = 'mcp';
        render();
        return;
      }
      if (action === 'editor-test') {
        if (editorTestResult?.connected === true && editorTestPayload) openEditorToolsDrawer(target);
        else void testEditorForm();
        return;
      }
      if (action === 'import-back') { view = 'mcp'; showNotice('', ''); render(); return; }
      if (action === 'import-apply') { void applyImport(); }
    }

    function handleBodySubmit(event) {
      const targetId = event.target?.getAttribute?.('id') || '';
      if (targetId === 'adminAuthForm') {
        event.preventDefault();
        void submitAuthForm(event.target);
        return;
      }
      if (targetId === 'adminMcpForm') {
        event.preventDefault();
        void submitEditorForm(event.target);
        return;
      }
      if (targetId === 'adminWebSearchForm') {
        event.preventDefault();
        void submitWebSearchForm(event.target);
      }
    }

    function handleBodyChange(event) {
      if (event.target?.hasAttribute?.('data-admin-enabled-toggle')) {
        void handleEnabledToggle(event);
        return;
      }
      if (event.target?.hasAttribute?.('data-admin-tools-default-toggle')) {
        void handleToolsDefaultToggle(event);
        return;
      }
      if (event.target?.getAttribute?.('id') === 'adminServerAuthMode') updateEditorAuthModeUi();
    }

    function init() {
      if (!bodyView || bodyView.dataset.adminBound === '1') return;
      bodyView.dataset.adminBound = '1';
      if (!pageMode) {
        button.addEventListener('click', () => { void openModal(); });
        closeButton?.addEventListener('click', closeModal);
        modal.querySelector?.('[data-admin-close]')?.addEventListener('click', closeModal);
        documentRef?.addEventListener?.('keydown', event => {
          if (event.key === 'Escape' && modalOpen) {
            event.preventDefault();
            closeModal();
          }
        });
      }
      bodyView.addEventListener('click', handleBodyClick);
      bodyView.addEventListener('mousedown', handleBodyMouseDown);
      bodyView.addEventListener('input', handleBodyInput);
      bodyView.addEventListener('paste', handleBodyPaste);
      bodyView.addEventListener('submit', handleBodySubmit);
      bodyView.addEventListener('change', handleBodyChange);
      toolDrawerElement?.addEventListener?.('click', event => {
        if (event.target?.closest?.('[data-admin-drawer-close]')) {
          event.preventDefault();
          closeToolDrawer();
          return;
        }
        if (event.target?.closest?.('[data-admin-drawer-retest]')) {
          event.preventDefault();
          retestFromDrawer();
        }
      });
      toolDrawerElement?.addEventListener?.('input', handleDrawerInput);
      documentRef?.addEventListener?.('keydown', event => {
        if (event.key === 'Escape' && toolDrawer) {
          event.preventDefault();
          closeToolDrawer();
        }
      });
      updateAccountButton();
      if (pageMode) {
        sidebarLogout?.addEventListener?.('click', () => { void logout(); });
        setModalOpen(true);
        void openModal();
      } else {
        void refreshSession({ silent: true });
      }
    }

    function getState() {
      return {
        modalOpen,
        view,
        authTab,
        session: { ...session, user: session.user ? { ...session.user } : null },
        servers: cloneDraft(servers),
        configInvalid,
        webSearchConfig: { ...webSearchConfig },
        loadingWebSearch,
        notice: { ...notice },
      };
    }

    return Object.freeze({
      init,
      openModal,
      closeModal,
      refreshSession,
      loadServers,
      getState,
    });
  }

  const api = Object.freeze({ createAdminWorkflow });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root?.[Symbol.for('chatui.module-registry.v1')]?.get?.('moduleRegistry')?.register('adminWorkflow', api);
  if (root?.document?.getElementById?.('adminBody')) {
    createAdminWorkflow().init();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
