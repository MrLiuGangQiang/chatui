(function initChatUISubmitWorkflowHelpers(root) {
  "use strict";

  const executionResources =
    root?.ChatUICore?.executionResources ||
    (typeof require === "function"
      ? require("../core/execution-resources")
      : {});
  const messagePrimitives =
    root?.[Symbol.for("chatui.module-registry.v1")]?.get("messagePrimitives") ||
    (typeof require === "function"
      ? require("../core/message-primitives")
      : {});
  const storageCore =
    root?.ChatUICoreStorage ||
    (typeof require === "function"
      ? require("../core/storage")
      : {});
  const parseContextValue = messagePrimitives.parseContext;
  const quoteContextJson = messagePrimitives.quoteContextJson;
  if (typeof parseContextValue !== "function" || typeof quoteContextJson !== "function") {
    throw new Error("ChatUI message primitives are not loaded");
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(
      /[&<>"']/g,
      (ch) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[ch],
    );
  }

  function previewQuoteText(value) {
    return String(value || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 48);
  }

  function withPendingQuotePreview(html = "", quoteContextValue = "") {
    if (
      !quoteContextValue ||
      /class=["'][^"']*sent-quote-preview/.test(String(html || ""))
    )
      return String(html || "");
    const quote = parseContextValue(quoteContextValue);
    if (!quote) return String(html || "");
    const label = quote.role === "assistant" ? "AI" : "用户";
    const text = previewQuoteText(quote.content || quote.rawText || "追问来源");
    return `<button class="sent-quote-preview sent-quote-preview--pending" type="button" data-quote-context="${escapeHtml(JSON.stringify(quote))}" title="基于这条消息追问"><span class="sent-quote-label">追问 ${escapeHtml(label)}</span><span class="sent-quote-text">${escapeHtml(text)}</span></button>${String(html || "")}`;
  }

  function defaultIsImageFile(item) {
    return String(item?.type || item?.file?.type || "").startsWith("image/");
  }

  function mediaIdentity(item = {}, type = "") {
    return String(
      type === "image"
        ? item.imageId ||
            item.image_id ||
            item.attachmentId ||
            item.attachment_id ||
            item.id ||
            ""
        : item.fileId ||
            item.file_id ||
            item.attachmentId ||
            item.attachment_id ||
            item.id ||
            "",
    ).trim();
  }

  // A quoted assistant answer may summarize an earlier user image upload. The
  // assistant message then has no imageContext, so inherit the durable context
  // from the originating user turn.
  function inheritQuotedImageContext({
    quotedMessage = null,
    sessionMessages = [],
    parseContextValue = (value) => value,
  } = {}) {
    if (!quotedMessage || typeof parseContextValue !== "function") return null;
    const own = parseContextValue(quotedMessage?.imageContext);
    if (Array.isArray(own?.attachments) && own.attachments.length) return own;
    const sourceUser = (Array.isArray(sessionMessages) ? sessionMessages : [])
      .find(message => (
        message
        && message.role === "user"
        && (
          (quotedMessage.replyToMessageId && message.id === quotedMessage.replyToMessageId)
          || (quotedMessage.turnId && message.turnId === quotedMessage.turnId)
        )
      ));
    if (!sourceUser?.imageContext) return own || null;
    const inherited = parseContextValue(sourceUser.imageContext);
    return Array.isArray(inherited?.attachments) && inherited.attachments.length
      ? inherited
      : own || null;
  }

  function projectRouteExecutionMedia(route = {}, pools = {}) {
    if (!route?.executionResources) {
      const error = new TypeError(
        "A canonical route execution resource projection is required",
      );
      error.code = "EXECUTION_RESOURCE_PROJECTION_MISSING";
      throw error;
    }
    if (typeof executionResources.projectExecutionMedia !== "function") {
      throw new TypeError(
        "Execution resource projection service is unavailable",
      );
    }
    return executionResources.projectExecutionMedia(
      route.executionResources,
      pools,
    );
  }

  function executableImageBatch(route = {}) {
    const compiled = route?.imagePlanCompiled;
    if (!compiled || compiled.kind !== "batch"
        || !Array.isArray(compiled.items) || compiled.items.length <= 1) return null;
    return Object.freeze({ items: compiled.items, unsupported: null });
  }

  // A historical batch envelope is not itself an executable single route. Its
  // children own the canonical projections; direct image editor routes are
  // always single and therefore pass straight through.
  function projectRouteExecutionMediaForDispatch(route = {}, pools = {}) {
    if (typeof executableImageBatch === "function" && executableImageBatch(route)) return null;
    return projectRouteExecutionMedia(route, pools);
  }

  function decorateExecutionPool(
    sourceAttachments = [],
    source = "current",
    { isImageFile = defaultIsImageFile } = {},
  ) {
    const attachments = Array.isArray(sourceAttachments)
      ? sourceAttachments
      : [];
    let imageIndex = 0;
    let fileIndex = 0;
    return attachments.map((item, sourcePosition) => {
      const image = isImageFile(item);
      const mediaIndex = image ? ++imageIndex : ++fileIndex;
      const existingIndex = Number(
        item?.routeIndex ||
          item?.route_index ||
          item?.sourceIndex ||
          item?.source_index ||
          item?.media_index ||
          item?.mediaIndex,
      );
      return {
        ...item,
        routeSource: source,
        sourceIndex:
          Number.isInteger(existingIndex) && existingIndex >= 1
            ? existingIndex
            : source === "current"
              ? sourcePosition + 1
              : mediaIndex,
        media_index:
          Number(item?.media_index || item?.mediaIndex) || mediaIndex,
      };
    });
  }

  function buildExecutionResourcePools(sourcePools = {}, options = {}) {
    const isImageFile = options.isImageFile || defaultIsImageFile;
    const imagePools = {};
    const filePools = {};
    const messagePools = {};
    const sources = ["current", "quoted", "history", "context"];
    for (const source of sources) {
      const decorated = decorateExecutionPool(sourcePools[source], source, {
        isImageFile,
      });
      imagePools[source] = decorated.filter(isImageFile);
      filePools[source] = decorated.filter((item) => !isImageFile(item));
      messagePools[source] = [];
    }
    const messages = Array.isArray(options.messages) ? options.messages : [];
    for (const message of messages) {
      const declared = String(message?.routeSource || message?.source || "history").trim();
      messagePools[sources.includes(declared) ? declared : "history"].push(message);
    }
    return Object.freeze({ imagePools, filePools, messagePools });
  }

  // Batch recovery needs a stable index plus one durable child per job so a
  // refresh can resume exactly the same provider jobs instead of re-dispatching.
  const IMAGE_BATCH_VERSION = "image_batch.v1";
  const IMAGE_BATCH_INDEX_PREFIX = "openapi-chat-image-batch-v1";
  const IMAGE_BATCH_CHILD_PREFIX = "openapi-chat-image-batch-child-v1";

  function imageBatchIndexKey(sessionId = "") {
    return `${IMAGE_BATCH_INDEX_PREFIX}:${sessionId || "default"}`;
  }

  function imageBatchChildKey(sessionId = "", jobId = "") {
    return `${IMAGE_BATCH_CHILD_PREFIX}:${sessionId || "default"}:${jobId || ""}`;
  }

  function normalizeImageBatchIndex(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    if (value.schema_version !== IMAGE_BATCH_VERSION
        || !String(value.batchId || "").trim()
        || !Array.isArray(value.children)
        || !value.children.length
        || value.children.some(child => !child || typeof child !== "object"
          || !String(child.jobId || "").trim()
          || !String(child.prompt || "").trim())) return null;
    return {
      schema_version: IMAGE_BATCH_VERSION,
      batchId: String(value.batchId),
      submissionId: String(value.submissionId || ""),
      sessionId: String(value.sessionId || ""),
      startedAt: Number(value.startedAt) || 0,
      children: value.children.map(child => ({
        jobId: String(child.jobId),
        prompt: String(child.prompt),
        displayItemId: String(child.displayItemId || ""),
        responseIndex: String(child.responseIndex || ""),
        mode: String(child.mode || "image"),
        status: String(child.status || "running"),
        label: String(child.label || ""),
        ...(child.imageContext ? { imageContext: child.imageContext } : {}),
      })),
    };
  }

  function saveImageBatchIndex(storage, sessionId = "", value = {}) {
    if (typeof storageCore.safeSetJsonStorage !== "function" || !storage) return false;
    return storageCore.safeSetJsonStorage(storage, imageBatchIndexKey(sessionId), value) === true;
  }

  function loadImageBatchIndex(storage, sessionId = "") {
    if (typeof storageCore.readJsonStorage !== "function" || !storage) return null;
    return normalizeImageBatchIndex(storageCore.readJsonStorage(storage, imageBatchIndexKey(sessionId), null));
  }

  function clearImageBatchIndex(storage, sessionId = "") {
    try { storage?.removeItem?.(imageBatchIndexKey(sessionId)); return true; } catch { return false; }
  }

  function loadImageBatchChild(storage, sessionId = "", jobId = "") {
    if (typeof storageCore.readJsonStorage !== "function" || !storage || !jobId) return null;
    const value = storageCore.readJsonStorage(storage, imageBatchChildKey(sessionId, jobId), null);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  }

  function clearImageBatchChild(storage, sessionId = "", jobId = "") {
    try { storage?.removeItem?.(imageBatchChildKey(sessionId, jobId)); return true; } catch { return false; }
  }

  function listImageBatchChildren(storage, sessionId = "") {
    if (!storage || typeof storage.key !== "function") return [];
    const prefix = `${IMAGE_BATCH_CHILD_PREFIX}:${sessionId || "default"}:`;
    const keys = [];
    try {
      const length = Math.max(0, Number(storage.length) || 0);
      for (let index = 0; index < length; index += 1) {
        const key = String(storage.key(index) || "");
        if (key.startsWith(prefix)) keys.push(key);
      }
    } catch { return []; }
    return keys.map(key => {
      const jobId = key.slice(prefix.length);
      const snapshot = loadImageBatchChild(storage, sessionId, jobId);
      return snapshot && typeof snapshot === "object" ? { key, jobId, snapshot } : null;
    }).filter(Boolean);
  }

  function recoverImageBatchIndex(storage, sessionId = "", { batchId = "", displayItemId = "" } = {}) {
    const expectedBatchId = String(batchId || "").trim();
    const expectedDisplayItemId = String(displayItemId || "").trim();
    if (!expectedBatchId || !expectedDisplayItemId) return null;
    const children = listImageBatchChildren(storage, sessionId)
      .map(({ jobId, snapshot }) => ({ jobId, snapshot }))
      .filter(({ snapshot }) => String(snapshot.displayItemId || "").trim() === expectedDisplayItemId)
      .filter(({ snapshot }) => !snapshot.batchId || String(snapshot.batchId) === expectedBatchId)
      .filter(({ jobId, snapshot }) => String(snapshot.id || "") === jobId
        && String(snapshot.prompt || "").trim()
        && String(snapshot.requestPurpose || "") === "final_execution");
    if (children.length < 2) return null;
    const recovered = normalizeImageBatchIndex({
      schema_version: IMAGE_BATCH_VERSION,
      batchId: expectedBatchId,
      submissionId: String(children[0]?.snapshot?.submissionId || ""),
      sessionId: String(sessionId || ""),
      startedAt: Math.min(...children.map(({ snapshot }) => Math.max(0, Number(snapshot.startedAt) || Date.now()))),
      children: children.map(({ jobId, snapshot }) => ({
        jobId,
        prompt: String(snapshot.prompt),
        label: String(snapshot.label || ""),
        displayItemId: expectedDisplayItemId,
        responseIndex: String(snapshot.responseIndex ?? ""),
        mode: String(snapshot.mode || "image"),
        status: String(snapshot.status || "running"),
        ...(snapshot.imageContext ? { imageContext: snapshot.imageContext } : {}),
      })),
    });
    if (!recovered) return null;
    saveImageBatchIndex(storage, sessionId, recovered);
    return recovered;
  }

  function createSerialCommitQueue() {
    let chain = Promise.resolve();
    return Object.freeze({
      acquire() {
        let release;
        const previous = chain;
        chain = new Promise(resolve => { release = resolve; });
        return previous.then(() => release);
      },
    });
  }

  const api = Object.freeze({
    parseContextValue,
    quoteContextJson,
    escapeHtml,
    previewQuoteText,
    withPendingQuotePreview,
    inheritQuotedImageContext,
    mediaIdentity,
    projectRouteExecutionMedia,
    projectRouteExecutionMediaForDispatch,
    buildExecutionResourcePools,
    executableImageBatch,
    IMAGE_BATCH_VERSION,
    imageBatchIndexKey,
    imageBatchChildKey,
    normalizeImageBatchIndex,
    saveImageBatchIndex,
    loadImageBatchIndex,
    clearImageBatchIndex,
    loadImageBatchChild,
    clearImageBatchChild,
    listImageBatchChildren,
    recoverImageBatchIndex,
    createSerialCommitQueue,
  });

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.ChatUISubmitWorkflowHelpers = api;
  if (root?.window) root.window.ChatUISubmitWorkflowHelpers = api;
})(typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : this));
