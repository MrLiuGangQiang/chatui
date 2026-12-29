(function initChatUIAppConfigWorkflow(root) {
  'use strict';

  const agentContract = root?.[Symbol.for('chatui.module-registry.v1')]?.get('agentContract')
    || (typeof require === 'function' ? require('../../shared/agent-contract') : null);
  const reasoningEfforts = agentContract?.AGENT_REASONING_EFFORTS || Object.freeze([]);
  const REASONING_DEFAULTS_VERSION = 2;
  const FOLLOW_CHAT_REASONING = 'follow';
  function normalizeDefaultReasoningType(value, { allowFollow = false } = {}) {
    const type = String(value || '').trim().toLowerCase();
    if (allowFollow && type === FOLLOW_CHAT_REASONING) return FOLLOW_CHAT_REASONING;
    return type === 'none' || reasoningEfforts.includes(type) ? type : allowFollow ? FOLLOW_CHAT_REASONING : 'none';
  }
  function readDefaultReasoningTypes(config = {}) {
    const legacy = config?.defaultReasoningType;
    const chat = normalizeDefaultReasoningType(config?.defaultChatReasoningType !== undefined ? config.defaultChatReasoningType : legacy);
    const version = Number(config?.reasoningDefaultsVersion) || 0;
    const storedAgent = config?.defaultAgentReasoningType;
    let agent;
    if (version >= REASONING_DEFAULTS_VERSION) {
      agent = normalizeDefaultReasoningType(storedAgent, { allowFollow: true });
    } else if (storedAgent !== undefined && reasoningEfforts.includes(String(storedAgent).trim().toLowerCase())) {
      agent = String(storedAgent).trim().toLowerCase();
    } else {
      agent = FOLLOW_CHAT_REASONING;
    }
    return {
      chat,
      agent,
    };
  }

  const DEFAULT_BASE_URL = 'https://ingress.lfans.cn/v1';
  const defaults = Object.freeze({ baseUrl: DEFAULT_BASE_URL, apiKey: '', chatModel: '', agentModel: '', defaultChatReasoningType: 'none', defaultAgentReasoningType: FOLLOW_CHAT_REASONING, reasoningDefaultsVersion: REASONING_DEFAULTS_VERSION, imageModel: '', imageSize: 'auto', systemPrompt: '', imageStylePrompt: '', models: [], context: {}, editingIndex: null, editingNode: null, attachments: [] });

  function createConfigWorkflow(deps = {}) {
    const { state, getElement, localStorage, document, window, setTimeout, renderModelOptions, updateCustomSelect, enhanceConfigSelects, closeAllCustomSelects, saveSessionsMeta, toast, renderSessionModelArea = () => {}, refreshReasoningPreference } = deps;
    const CONFIG_KEY = deps.CONFIG_KEY;
    const API_KEY_STORAGE_KEY = `${CONFIG_KEY}:api-key`;
    const sessionStorage = deps.sessionStorage || window?.sessionStorage;
    const isSessionBusy = deps.isSessionBusy || (() => false);
    let backupControlsBound = false;
    const richText = deps.richText
      || root?.[Symbol.for('chatui.module-registry.v1')]?.get?.('richText')
      || (typeof require === 'function' ? require('../../shared/rich-text') : null);

    function readJsonStorage(e,t){try{const s=localStorage.getItem(e);return s?JSON.parse(s):t}catch{try{localStorage.removeItem(e)}catch{}return t}}

    function normalizeModelMeta(e,t={}){const s={};return(Array.isArray(e)?e:[]).forEach(e=>{const n=t?.[e]||{};s[e]={id:e,type:String(n.type||"").trim(),unrecognized:!0===n.unrecognized||!String(n.type||"").trim(),inferred:!0===n.inferred}}),s}

    function setApiKeyVisible(e){const t=getElement("apiKey"),s=getElement("toggleApiKeyVisibility");t&&s&&(t.type=e?"text":"password",s.classList.toggle("visible",e),s.classList.toggle("showing",e),s.setAttribute("aria-label",e?"隐藏 API Key":"显示 API Key"),s.setAttribute("aria-pressed",e?"true":"false"))}

    function toggleApiKeyVisibility(){const e=getElement("apiKey");e&&(setApiKeyVisible("password"===e.type),e.focus())}

    async function copyConfigField(e){const t=getElement(e),s=String(t?.value||"").trim();if(!s)return toast?.("暂无可复制内容");try{if(window?.ChatUI?.actions?.copyText)await window.ChatUI.actions.copyText(s,window.navigator?.clipboard,document);else if(window?.navigator?.clipboard?.writeText)await window.navigator.clipboard.writeText(s);else{const e=document.createElement("textarea");e.value=s,e.setAttribute("readonly",""),e.style.position="fixed",e.style.opacity="0",document.body.appendChild(e),e.select(),document.execCommand("copy"),e.remove()}toast?.("已复制")}catch(e){toast?.("复制失败，请手动复制")}}

    function readPersistedApiKey(){try{return String(localStorage?.getItem(API_KEY_STORAGE_KEY)||"").trim()}catch{return""}}

    function readLegacySessionApiKey(){try{return String(sessionStorage?.getItem(API_KEY_STORAGE_KEY)||"").trim()}catch{return""}}

    function writePersistedApiKey(e=""){try{const t=String(e||"").trim();t?localStorage?.setItem(API_KEY_STORAGE_KEY,t):localStorage?.removeItem(API_KEY_STORAGE_KEY)}catch{}}

    async function loadPublicContext(){
      try {
        const response=await window?.fetch?.("/api/config/public");
        if(!response?.ok)return;
        const payload=await response.json();
        const context=payload?.config?.context;
        if(context&&"object"==typeof context&&!Array.isArray(context))state.publicContext={...context};
        const recommendation=payload?.config?.modelRecommendation;
        if(recommendation&&"object"==typeof recommendation&&!Array.isArray(recommendation)){
          root?.ChatUIApp?.appContext?.getWorkflowModule?.("modelRecommendationUi")?.applyModelRecommendation?.(document,recommendation);
        }
        const webSearch=payload?.config?.webSearch;
        if(webSearch&&"object"==typeof webSearch&&!Array.isArray(webSearch)){
          const normalized={configured:webSearch.configured!==false,enabledByDefault:webSearch.enabledByDefault!==false};
          state.webSearch=normalized;
          root?.[Symbol.for("chatui.module-registry.v1")]?.get?.("pluginService")?.applyWebSearchPolicy?.(normalized);
        }
      } catch {}
    }


    const PROMPT_FORMAT = 'rich-html-v1';
    const PROMPT_MAX_HTML_LENGTH = 32000;
    const PROMPT_LABELS = Object.freeze({ systemPrompt: '默认提示词', imageStylePrompt: '生图样式提示词' });
    const PROMPT_COMMANDS = new Set(['bold', 'italic', 'underline', 'strikeThrough', 'insertUnorderedList', 'insertOrderedList', 'removeFormat']);
    let promptEditorsBound = false;
    let activePromptFullscreen = null;

    function escapePromptText(value) {
      return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    }

    function plainTextToRichHtml(value) {
      const normalized = String(value ?? '').replace(/\r\n?/g, '\n');
      if (!normalized.trim()) return '';
      return `<p>${normalized.split('\n').map(escapePromptText).join('<br>')}</p>`;
    }

    function sanitizePromptHtml(value) {
      const source = String(value ?? '');
      if (!source.trim()) return '';
      if (typeof richText?.sanitizeRichText === 'function') {
        return richText.sanitizeRichText(source, { maxLength: PROMPT_MAX_HTML_LENGTH });
      }
      return plainTextToRichHtml(source);
    }

    function promptHtmlToPlainText(value) {
      const source = String(value ?? '');
      if (!source.trim()) return '';
      if (typeof richText?.richTextToPlainText === 'function') {
        return richText.richTextToPlainText(source).trim();
      }
      return source.replace(/<[^>]*>/g, '').trim();
    }

    function storedPromptToEditorHtml(value, storedAsRichHtml) {
      const source = String(value ?? '');
      if (!source.trim()) return '';
      return sanitizePromptHtml(storedAsRichHtml ? source : plainTextToRichHtml(source));
    }

    function isPromptFieldId(id) {
      return Object.prototype.hasOwnProperty.call(PROMPT_LABELS, id);
    }

    function getPromptField(id) {
      if (!isPromptFieldId(id)) return null;
      const editor = getElement?.(`${id}Editor`);
      return editor?.closest?.('[data-prompt-editor]')
        || document?.querySelector?.(`.config-prompt-field[data-prompt-editor="${id}"]`)
        || null;
    }

    function getPromptEditor(id) {
      if (!isPromptFieldId(id)) return null;
      return getElement?.(`${id}Editor`) || document?.querySelector?.(`#${id}Editor`) || null;
    }

    function promptIdFromElement(element) {
      const field = element?.closest?.('[data-prompt-editor]');
      const id = field?.getAttribute?.('data-prompt-editor') || field?.dataset?.promptEditor || '';
      return isPromptFieldId(id) ? id : '';
    }

    function setPromptEditorValue(id, html) {
      const safeHtml = sanitizePromptHtml(html);
      const editor = getPromptEditor(id);
      if (editor) editor.innerHTML = safeHtml;
      const source = getElement?.(id);
      if (source) source.value = promptHtmlToPlainText(safeHtml);
    }

    function syncPromptSourceFromEditor(id) {
      const editor = getPromptEditor(id);
      const source = getElement?.(id);
      if (!editor || !source) return;
      source.value = promptHtmlToPlainText(sanitizePromptHtml(editor.innerHTML || ''));
    }

    function readPromptStorageHtml(id) {
      const editor = getPromptEditor(id);
      if (editor) return sanitizePromptHtml(editor.innerHTML || '');
      const source = getElement?.(id);
      return sanitizePromptHtml(plainTextToRichHtml(source?.value || ''));
    }

    function getPromptRichHtml(id) {
      if (!isPromptFieldId(id)) return '';
      const editor = getPromptEditor(id);
      if (editor) return sanitizePromptHtml(editor.innerHTML || '');
      const stored = readJsonStorage(CONFIG_KEY, {});
      const storedAsRichHtml = stored.promptFormat === PROMPT_FORMAT;
      const fallback = getElement?.(id)?.value || stored[id] || defaults[id] || '';
      return storedPromptToEditorHtml(fallback, storedAsRichHtml);
    }

    function readPromptPlainText(id, stored, storedAsRichHtml) {
      const editor = getPromptEditor(id);
      if (editor) return promptHtmlToPlainText(sanitizePromptHtml(editor.innerHTML || ''));
      const source = getElement?.(id);
      if (source) return String(source.value || '').trim();
      const storedValue = String(stored?.[id] || '').trim();
      if (!storedValue) return '';
      return storedAsRichHtml ? promptHtmlToPlainText(sanitizePromptHtml(storedValue)) : storedValue;
    }

    function focusPromptEditor(editor, moveToEnd = false) {
      if (!editor) return;
      try { editor.focus({ preventScroll: true }); } catch { try { editor.focus?.(); } catch {} }
      if (!moveToEnd) return;
      try {
        const selection = window?.getSelection?.() || document?.getSelection?.();
        if (!selection || typeof document?.createRange !== 'function') return;
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        selection.removeAllRanges?.();
        selection.addRange?.(range);
      } catch {}
    }

    function applyPromptCommand(id, command) {
      if (!isPromptFieldId(id) || !PROMPT_COMMANDS.has(command)) return;
      const editor = getPromptEditor(id);
      if (!editor) return;
      if (document?.activeElement !== editor) focusPromptEditor(editor);
      if (typeof document?.execCommand !== 'function') return;
      try { document.execCommand('styleWithCSS', false, false); } catch {}
      if (command === 'removeFormat') {
        for (const listCommand of ['insertUnorderedList', 'insertOrderedList']) {
          try {
            if (document.queryCommandState?.(listCommand)) document.execCommand(listCommand, false, null);
          } catch {}
        }
      }
      try { document.execCommand(command, false, null); } catch {}
      syncPromptSourceFromEditor(id);
    }

    function insertPromptHtml(editor, safeHtml) {
      if (!editor || !safeHtml) return;
      if (typeof document?.execCommand === 'function') {
        try { if (document.execCommand('insertHTML', false, safeHtml)) return; } catch {}
      }
      try {
        const template = document?.createElement?.('template');
        if (template && typeof template.content !== 'undefined') {
          template.innerHTML = safeHtml;
          const selection = window?.getSelection?.() || document?.getSelection?.();
          if (selection?.rangeCount) {
            const range = selection.getRangeAt(0);
            if (editor.contains(range.commonAncestorContainer)) {
              range.deleteContents();
              range.insertNode(template.content);
              return;
            }
          }
          editor.appendChild(template.content);
          return;
        }
      } catch {}
      editor.appendChild(document.createTextNode(promptHtmlToPlainText(safeHtml)));
    }

    function insertPromptPlainText(editor, text) {
      if (!editor || !text) return;
      if (typeof document?.execCommand === 'function') {
        try { if (document.execCommand('insertText', false, text)) return; } catch {}
      }
      const node = document.createTextNode(text);
      const selection = window?.getSelection?.() || document?.getSelection?.();
      if (selection?.rangeCount) {
        try {
          const range = selection.getRangeAt(0);
          if (editor.contains(range.commonAncestorContainer)) {
            range.deleteContents();
            range.insertNode(node);
            range.setStartAfter(node);
            range.collapse(true);
            selection.removeAllRanges?.();
            selection.addRange?.(range);
            return;
          }
        } catch {}
      }
      editor.appendChild(node);
    }

    function updatePromptFullscreenButton(field, id, active) {
      const button = field?.querySelector?.('[data-prompt-fullscreen]');
      if (!button) return;
      const label = PROMPT_LABELS[id] || '提示词';
      button.setAttribute?.('aria-pressed', active ? 'true' : 'false');
      button.setAttribute?.('aria-label', active ? `退出全屏编辑${label}` : `全屏编辑${label}`);
      button.setAttribute?.('title', active ? '退出全屏（Esc）' : '全屏编辑');
    }

    function enterPromptFullscreen(id) {
      const field = getPromptField(id);
      const body = document?.body;
      if (!field || !body || typeof body.appendChild !== 'function') return;
      if (activePromptFullscreen?.field === field) return;
      if (activePromptFullscreen) exitPromptFullscreen({ restoreFocus: false });
      const editor = getPromptEditor(id);
      const scrollTop = editor?.scrollTop;
      const parent = field.parentNode;
      const nextSibling = field.nextSibling;
      body.appendChild(field);
      field.classList?.add('is-fullscreen');
      field.setAttribute?.('role', 'dialog');
      field.setAttribute?.('aria-modal', 'true');
      field.setAttribute?.('aria-label', `全屏编辑${PROMPT_LABELS[id] || '提示词'}`);
      body.classList?.add('config-prompt-fullscreen-open');
      activePromptFullscreen = { id, field, parent, nextSibling };
      updatePromptFullscreenButton(field, id, true);
      focusPromptEditor(editor, true);
      if (editor && Number.isFinite(scrollTop)) editor.scrollTop = scrollTop;
    }

    function restorePromptField(field, id, parent, nextSibling) {
      if (!field) return;
      const fallbackParent = document?.querySelector?.('.prompt-config-layout');
      const targetParent = parent && parent.isConnected !== false && typeof parent.insertBefore === 'function'
        ? parent
        : fallbackParent;
      if (!targetParent) return;
      if (nextSibling && nextSibling.parentNode === targetParent && typeof targetParent.insertBefore === 'function') {
        targetParent.insertBefore(field, nextSibling);
      } else {
        targetParent.appendChild(field);
      }
      return targetParent;
    }

    function exitPromptFullscreen({ restoreFocus = true } = {}) {
      const state = activePromptFullscreen;
      const field = state?.field || document?.querySelector?.('.config-prompt-field.is-fullscreen');
      if (!field) {
        activePromptFullscreen = null;
        document?.body?.classList?.remove?.('config-prompt-fullscreen-open');
        return false;
      }
      const id = state?.id || promptIdFromElement(field) || 'systemPrompt';
      field.classList?.remove('is-fullscreen');
      field.removeAttribute?.('role');
      field.removeAttribute?.('aria-modal');
      field.removeAttribute?.('aria-label');
      document?.body?.classList?.remove?.('config-prompt-fullscreen-open');
      restorePromptField(field, id, state?.parent || null, state?.nextSibling || null);
      activePromptFullscreen = null;
      updatePromptFullscreenButton(field, id, false);
      if (restoreFocus) {
        const button = field.querySelector?.('[data-prompt-fullscreen]');
        try { button?.focus?.({ preventScroll: true }); } catch { try { button?.focus?.(); } catch {} }
      }
      return true;
    }

    function togglePromptFullscreen(id) {
      if (!isPromptFieldId(id)) return;
      if (activePromptFullscreen?.id === id) exitPromptFullscreen();
      else enterPromptFullscreen(id);
    }

    function handlePromptClick(event) {
      const commandButton = event.target?.closest?.('[data-prompt-command]');
      if (commandButton) {
        const id = promptIdFromElement(commandButton);
        if (!id) return;
        event.preventDefault?.();
        applyPromptCommand(id, String(commandButton.getAttribute?.('data-prompt-command') || ''));
        return;
      }
      const fullscreenButton = event.target?.closest?.('[data-prompt-fullscreen]');
      if (!fullscreenButton) return;
      const id = String(fullscreenButton.getAttribute?.('data-prompt-fullscreen') || '');
      if (!isPromptFieldId(id)) return;
      event.preventDefault?.();
      togglePromptFullscreen(id);
    }

    function handlePromptMouseDown(event) {
      if (event.target?.closest?.('[data-prompt-command]')) event.preventDefault?.();
    }

    function handlePromptInput(event) {
      const editor = event.target?.closest?.('.config-rich-content');
      const id = editor ? promptIdFromElement(editor) : '';
      if (id) syncPromptSourceFromEditor(id);
    }

    function handlePromptPaste(event) {
      const editor = event.target?.closest?.('.config-rich-content');
      const id = editor ? promptIdFromElement(editor) : '';
      if (!editor || !id) return;
      const clipboard = event.clipboardData;
      if (!clipboard || typeof clipboard.getData !== 'function') return;
      const html = String(clipboard.getData('text/html') || '');
      const text = String(clipboard.getData('text/plain') || '');
      if (!html && !text) return;
      event.preventDefault?.();
      if (html) {
        const safeHtml = sanitizePromptHtml(html);
        if (safeHtml) {
          insertPromptHtml(editor, safeHtml);
          syncPromptSourceFromEditor(id);
          return;
        }
      }
      const normalizedText = text.replace(/\r\n?/g, '\n');
      if (normalizedText) {
        insertPromptPlainText(editor, normalizedText);
        syncPromptSourceFromEditor(id);
      }
    }

    function handlePromptKeydownCapture(event) {
      if (event.key !== 'Escape') return;
      const field = activePromptFullscreen?.field || document?.querySelector?.('.config-prompt-field[data-prompt-editor].is-fullscreen');
      if (!field) return;
      event.preventDefault?.();
      event.stopImmediatePropagation?.();
      event.stopPropagation?.();
      exitPromptFullscreen();
    }

    function bindPromptEditors() {
      if (promptEditorsBound || typeof document?.addEventListener !== 'function') return;
      promptEditorsBound = true;
      document.addEventListener('click', handlePromptClick);
      document.addEventListener('mousedown', handlePromptMouseDown);
      document.addEventListener('input', handlePromptInput);
      document.addEventListener('paste', handlePromptPaste);
      document.addEventListener('keydown', handlePromptKeydownCapture, true);
    }

    function loadConfig(){
      const stored=readJsonStorage(CONFIG_KEY,readJsonStorage("openapi-chat-image-config",{}));
      const hadLegacyRouteModel=Object.prototype.hasOwnProperty.call(stored,"routeModel");
      const hadLegacySearchModel=Object.prototype.hasOwnProperty.call(stored,"searchModel");
      const storedPromptsAsRichHtml=stored.promptFormat===PROMPT_FORMAT;
      delete stored.routeModel;
      delete stored.searchModel;
      const legacyApiKey=String(stored.apiKey||"");
      const persistedApiKey=readPersistedApiKey()||readLegacySessionApiKey();
      if(legacyApiKey)delete stored.apiKey;
      const defaultReasoning=readDefaultReasoningTypes(stored);
      const config={...defaults,...stored,apiKey:persistedApiKey||legacyApiKey,defaultChatReasoningType:defaultReasoning.chat,defaultAgentReasoningType:defaultReasoning.agent};
      state.defaultChatReasoningType = defaultReasoning.chat;
      state.defaultAgentReasoningType = defaultReasoning.agent;
      for (const [id, value] of [['defaultChatReasoningType', defaultReasoning.chat], ['defaultAgentReasoningType', defaultReasoning.agent]]) {
        const effort=getElement(id);
        if(effort){effort.value=value;updateCustomSelect(effort)}
      }
      if(config.apiKey&&!readPersistedApiKey())writePersistedApiKey(config.apiKey);
      const baseEl=getElement("baseUrl"),apiEl=getElement("apiKey"),sizeEl=getElement("imageSize");
      if(baseEl){baseEl.value=config.baseUrl||defaults.baseUrl;baseEl.readOnly=!1}
      if(apiEl){apiEl.value=config.apiKey||"";apiEl.removeAttribute?.("aria-invalid")}
      if(sizeEl){sizeEl.value=config.imageSize||defaults.imageSize;updateCustomSelect(sizeEl)}
      setPromptEditorValue("systemPrompt",storedPromptToEditorHtml(config.systemPrompt,storedPromptsAsRichHtml));
      setPromptEditorValue("imageStylePrompt",storedPromptToEditorHtml(config.imageStylePrompt,storedPromptsAsRichHtml));
      state.models=Array.isArray(config.models)?config.models:[];
      state.modelMeta=normalizeModelMeta(state.models,config.modelMeta||{});
      const availableModels=new Set(state.models),chatModel=availableModels.has(config.chatModel)?config.chatModel:"",imageModel=availableModels.has(config.imageModel)?config.imageModel:"",storedAgentModel=String(config.agentModel||"").trim(),agentModel=availableModels.has(storedAgentModel)?storedAgentModel:"";
      renderModelOptions(chatModel,imageModel);
      const agentEl=getElement("agentModel");
      if(agentEl){agentEl.value=agentModel;updateCustomSelect(agentEl)}
      if(legacyApiKey||hadLegacyRouteModel||hadLegacySearchModel||config.chatModel!==chatModel||config.imageModel!==imageModel||storedAgentModel!==agentModel)saveConfig(!0,{skipApiKeyValidation:!0});
      void loadPublicContext()
    }

    function getConfig(){
      const stored=readJsonStorage(CONFIG_KEY,{}),baseEl=getElement("baseUrl"),apiEl=getElement("apiKey"),chatEl=getElement("chatModel"),agentEl=getElement("agentModel"),chatEffortEl=getElement("defaultChatReasoningType"),agentEffortEl=getElement("defaultAgentReasoningType"),imageEl=getElement("imageModel"),sizeEl=getElement("imageSize"),storedDefaultReasoning=readDefaultReasoningTypes(stored);
      const storedPromptsAsRichHtml=stored.promptFormat===PROMPT_FORMAT;
      const storedModels=Array.isArray(stored.models)?stored.models:[],models=Array.isArray(state.models)&&state.models.length?state.models:storedModels,context=state.publicContext&&"object"==typeof state.publicContext?state.publicContext:stored.context&&"object"==typeof stored.context?stored.context:{};
      return{
        baseUrl:(baseEl?.value.trim()||DEFAULT_BASE_URL).replace(/\/+$/, ""),
        apiKey:String(apiEl?apiEl.value:readPersistedApiKey()||"").trim(),
        chatModel:String(chatEl?chatEl.value:stored.chatModel||"").trim(),
        agentModel:String(agentEl?agentEl.value:stored.agentModel||"").trim(),
        defaultChatReasoningType: normalizeDefaultReasoningType(chatEffortEl?.value ?? storedDefaultReasoning.chat),
        defaultAgentReasoningType: normalizeDefaultReasoningType(agentEffortEl?.value ?? storedDefaultReasoning.agent, { allowFollow: true }),
        imageModel:String(imageEl?imageEl.value:stored.imageModel||"").trim(),
        imageSize:String(sizeEl?sizeEl.value:stored.imageSize||defaults.imageSize).trim()||defaults.imageSize,
        systemPrompt:readPromptPlainText("systemPrompt",stored,storedPromptsAsRichHtml),
        imageStylePrompt:readPromptPlainText("imageStylePrompt",stored,storedPromptsAsRichHtml),
        models,
        context,
      }
    }

    function cleanupLegacyConfigCache(){localStorage.removeItem("openapi-chat-image-config"),localStorage.removeItem("openapi-chat-image-config-v1")}

    function hasBusySession(){return(state.sessions||[]).some(session=>isSessionBusy(session.id))}

    function restoreSavedModel(id,saved={}){const element=getElement(id);if(!element)return;element.value=String(saved[id]||"");updateCustomSelect(element)}

    function saveConfig(e=!1,options={}){
      const previous=readJsonStorage(CONFIG_KEY,{}),previousDefaultReasoning=readDefaultReasoningTypes(previous),config=getConfig(),chatModelChanged=String(previous.chatModel||"").trim()!==config.chatModel,agentModelChanged=String(previous.agentModel||"").trim()!==config.agentModel,reasoningDefaultsChanged=previousDefaultReasoning.chat!==config.defaultChatReasoningType||previousDefaultReasoning.agent!==config.defaultAgentReasoningType,apiKeyEl=getElement("apiKey");
      if(!options?.skipApiKeyValidation&&!config.apiKey){
        apiKeyEl?.setAttribute?.("aria-invalid","true");
        try{apiKeyEl?.focus?.({preventScroll:!0})}catch{try{apiKeyEl?.focus?.()}catch{}}
        toast?.("请填写 API Key");
        return!1
      }
      cleanupLegacyConfigCache();
      apiKeyEl?.removeAttribute?.("aria-invalid");
      if((chatModelChanged||agentModelChanged)&&hasBusySession()){
        restoreSavedModel("chatModel",previous);
        restoreSavedModel("agentModel",previous);
        toast?.(agentModelChanged&&!chatModelChanged?"任务进行中，请停止或等待所有任务完成后再切换 Agent 模型":"任务进行中，请停止或等待所有任务完成后再切换聊天模型");
        return!1
      }
      writePersistedApiKey(config.apiKey);
      const storedPrompts={
        systemPrompt:readPromptStorageHtml("systemPrompt"),
        imageStylePrompt:readPromptStorageHtml("imageStylePrompt"),
      };
      syncPromptSourceFromEditor("systemPrompt");
      syncPromptSourceFromEditor("imageStylePrompt");
      localStorage.setItem(CONFIG_KEY,JSON.stringify({
        baseUrl:config.baseUrl,
        chatModel:config.chatModel,
        agentModel:config.agentModel,
        defaultChatReasoningType:config.defaultChatReasoningType,
        defaultAgentReasoningType:config.defaultAgentReasoningType,
        reasoningDefaultsVersion:REASONING_DEFAULTS_VERSION,
        imageModel:config.imageModel,
        imageSize:config.imageSize,
        systemPrompt:storedPrompts.systemPrompt,
        imageStylePrompt:storedPrompts.imageStylePrompt,
        promptFormat:PROMPT_FORMAT,
        models:Array.isArray(state.models)?state.models:[],
        modelMeta:state.modelMeta||{},
      }));
      state.defaultChatReasoningType = config.defaultChatReasoningType;
      state.defaultAgentReasoningType = config.defaultAgentReasoningType;
      if (reasoningDefaultsChanged && typeof refreshReasoningPreference === 'function') refreshReasoningPreference();
      if (typeof renderSessionModelArea === 'function') renderSessionModelArea();
      if(!e)closeConfigModal();
      return!0
    }

    function openConfigModal(){
      if(activePromptFullscreen)exitPromptFullscreen({restoreFocus:false});
      closeAllCustomSelects?.();
      const modal=getElement("configModal");
      document.body.classList.add("modal-open");
      modal.classList.add("show");
      modal.setAttribute("aria-hidden","false");
      window.setTimeout.call(window,()=>{
        if(!modal?.classList?.contains("show"))return;
        const dialog=modal.querySelector?.(".config-dialog");
        try{dialog?.focus?.({preventScroll:true})}catch{try{dialog?.focus?.()}catch{}}
      },0);
    }

    function closeConfigModal(){
      if(activePromptFullscreen)exitPromptFullscreen({restoreFocus:false});
      const e=getElement("configModal"),before=document?.activeElement;
      const focusWasInModal=!!(before&&(e?.contains?.(before)||before.closest?.("body > .custom-select-menu.portal-menu")));
      closeAllCustomSelects?.();
      const t=document?.activeElement;
      if(focusWasInModal||t&&e?.contains?.(t)){const trigger=getElement("sidebarConfigBtn")||getElement("railConfigBtn")||getElement("prompt");trigger&&!trigger.disabled?trigger.focus?.({preventScroll:!0}):t?.blur?.()}
      document.body.classList.remove("modal-open");
      e?.classList.remove("show");
      e?.setAttribute("aria-hidden","true");
    }

    function bindBackupControls(){
      if(backupControlsBound)return;
      const backupApi=root?.ChatUIApp?.appContext?.getWorkflowModule?.("backup");
      const exportButton=getElement("exportBackupBtn"),fileInput=getElement("importBackupFile"),status=getElement("backupTransferStatus");
      if(!backupApi?.createBackupWorkflow||!exportButton||!fileInput||typeof root?.getSessionDisplayWorkflow!=="function")return;
      backupControlsBound=true;
      const commitSession=session=>root.getSessionDisplayWorkflow().commitSession(session);
      const backup=backupApi.createBackupWorkflow({state,localStorage,document,window,CONFIG_KEY,isSessionBusy,clearSessionSnapshots:root.clearSessionSnapshots,commitSession,flushSessionSnapshots:root.flushSessionSnapshots,collectIndexedDbKeys:root.collectIndexedDbKeys,getImageBlob:root.getImageBlob,putImageBlob:root.putImageBlob,clearImageDb:root.clearImageDb,dataUrlToBlob:root.dataUrlToBlob,saveSessionsMeta,toast});
      const showStatus=(message,type="")=>{if(status){status.textContent=message;status.dataset.status=type}else toast?.(message)};
      const reportError=error=>{const message=error?.message||"备份操作失败，请重试";showStatus(message,"error");toast?.(message)};
      exportButton.addEventListener("click",()=>{showStatus("正在生成备份…","pending");return Promise.resolve(backup.downloadBackup()).then(archive=>{const count=Number(archive?.media?.length)||0;showStatus(count?`备份已导出，包含 ${count} 个附件或图片`:"备份已导出，请妥善保管文件","success")}).catch(reportError)});
      fileInput.addEventListener("change",async event=>{try{showStatus("正在读取备份…","pending");const restored=await backup.importBackupFile(event.target?.files?.[0]);if(!restored)showStatus("已取消导入","neutral")}catch(error){reportError(error)}finally{event.target.value=""}});
    }

    bindPromptEditors();
    setTimeout?.(bindBackupControls,0);

    return Object.freeze({ readJsonStorage, normalizeModelMeta, setApiKeyVisible, toggleApiKeyVisibility, copyConfigField, readPersistedApiKey, writePersistedApiKey, loadPublicContext, loadConfig, getConfig, getPromptRichHtml, cleanupLegacyConfigCache, saveConfig, openConfigModal, closeConfigModal });
  }

  const api = Object.freeze({ createConfigWorkflow, defaults, DEFAULT_BASE_URL });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ChatUIAppConfigWorkflow = api;
  if (root?.window) root.window.ChatUIAppConfigWorkflow = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
