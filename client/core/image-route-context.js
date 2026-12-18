(function initChatUICoreImageRouteContext(root) {
  'use strict';

  const imageReferences = root?.ChatUICoreImageReferences
    || (typeof require === 'function' ? require('./image-references') : {});
  const {
    makeImageReferenceId,
    parseImageReferenceId,
    makeImageItemId,
  } = imageReferences;

  function parseJsonObject(value) {
    if (!value) return null;
    if (typeof value === 'object') return value;
    try {
      const parsed = JSON.parse(String(value));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function isImageAttachmentMeta(item = {}) {
    const type = String(item.type || item.mime || '').toLowerCase();
    const name = String(item.name || item.filename || '').toLowerCase();
    const src = String(item.src || item.url || '').toLowerCase();
    return type.startsWith('image/')
      || /\.(png|jpe?g|webp|gif|bmp|avif|heic|heif)$/i.test(name)
      || src.startsWith('data:image/');
  }

  function legacyFileAttachmentsFromMessage(message = {}) {
    const content = String(
      Array.isArray(message?.content)
        ? message?.rawText || ''
        : message?.content || message?.rawText || '',
    );
    const files = [];
    const pattern = /\[file\s+id=([^\s\]]+)\s+name=(.*?)\s+type=([^\s\]]+)\s+size=(\d+)\]/gi;
    for (const match of content.matchAll(pattern)) {
      const id = String(match[1] || '').trim();
      if (!id) continue;
      const safeId = id.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 96) || 'attachment';
      const persistedSrc = `indexeddb://attachment-file-${safeId}`;
      files.push({
        id,
        attachmentId: id,
        name: String(match[2] || 'attachment').trim() || 'attachment',
        type: String(match[3] || 'application/octet-stream').trim() || 'application/octet-stream',
        size: Number(match[4]) || 0,
        inputFile: true,
        src: persistedSrc,
        persistedSrc,
      });
    }
    return files;
  }

  function uploadedFileAttachmentsFromMessage(message = {}) {
    const attachmentContext = parseJsonObject(message.attachmentContext || message.attachment_context);
    const contextual = Array.isArray(attachmentContext?.attachments)
      ? attachmentContext.attachments.filter(item => item && !isImageAttachmentMeta(item))
      : [];
    const presented = message?.presentation?.kind === 'attachment' && Array.isArray(message.presentation.attachments)
      ? message.presentation.attachments.filter(item => item && !isImageAttachmentMeta(item))
      : [];
    const legacy = legacyFileAttachmentsFromMessage(message);
    const merged = new Map();
    for (const item of [...contextual, ...presented, ...legacy]) {
      const id = String(item?.id || item?.attachmentId || item?.attachment_id || item?.fileId || item?.file_id || '').trim();
      const key = id || `${String(item?.name || item?.filename || '')}|${String(item?.type || '')}|${Number(item?.size) || 0}`;
      if (!key) continue;
      const existing = merged.get(key) || {};
      merged.set(key, {
        ...item,
        ...existing,
        id: existing.id || item.id || id,
        attachmentId: existing.attachmentId || existing.attachment_id || item.attachmentId || item.attachment_id || id,
        src: existing.src || existing.persistedSrc || existing.persisted_src || item.src || item.persistedSrc || item.persisted_src || '',
        persistedSrc: existing.persistedSrc || existing.persisted_src || item.persistedSrc || item.persisted_src || item.src || '',
      });
    }
    return [...merged.values()];
  }

  function compactCandidateSemanticText(values = [], max = 720) {
    const seen = new Set();
    const parts = [];
    for (const value of Array.isArray(values) ? values : [values]) {
      const text = String(value || '').replace(/\s+/g, ' ').trim();
      if (!text || seen.has(text)) continue;
      seen.add(text);
      parts.push(text);
    }
    return parts.join(' | ').slice(0, max);
  }

  function messageText(message = {}, fallback = '') {
    return String(Array.isArray(message?.content) ? message.rawText || fallback : message?.rawText || message?.content || fallback || '').trim();
  }

  function completedImagePrompt(message = {}, imageContext = null) {
    return String(
      imageContext?.prompt
      || imageContext?.routePrompt
      || message.content
      || message.rawText
      || '',
    ).replace(/^\[图片(?:生成|编辑|修改)完成\]\s*/, '').trim();
  }

  function canonicalImageReferenceId(message = {}, messageIndex = 0) {
    const stableId = message.displayItemId
      || message.imageJobId
      || message.id
      || `message_${Number(message.responseIndex) || messageIndex + 1}`;
    return makeImageReferenceId(stableId);
  }

  function normalizeLastGeneratedImage(value) {
    if (!value) return null;
    const normalizeItem = item => {
      const source = item && typeof item === 'object' ? item : {};
      const description = String(source.description || source.semantic_description || source.semanticDescription || source.subject || source.label || source.prompt || '').trim();
      return {
        ...source,
        imageId: source.imageId || source.image_id || '',
        image_id: source.image_id || source.imageId || '',
        description,
        semantic_text: compactCandidateSemanticText([source.semantic_text, description, source.prompt, source.filename, source.raw, ...(Array.isArray(source.labels) ? source.labels : [])]),
        labels: Array.isArray(source.labels) ? source.labels.slice(0, 12) : [],
      };
    };
    const sourceImages = Array.isArray(value.images)
      ? value.images
      : Array.isArray(value.candidates)
        ? value.candidates
        : value.src
          ? [{
            src: value.src,
            filename: value.filename || 'generated-image.png',
            prompt: value.prompt || '',
            updatedAt: value.updatedAt || null,
            width: value.width || 0,
            height: value.height || 0,
          }]
          : [];
    return { ...value, images: sourceImages.map(normalizeItem) };
  }

  function extractPersistedImageRefs(html = '') {
    const refs = [];
    const text = String(html || '');
    const pattern = /data-persisted-src="([^"]+)"[^>]*data-filename="([^"]*)"|data-filename="([^"]*)"[^>]*data-persisted-src="([^"]+)"/g;
    let match;
    while ((match = pattern.exec(text))) {
      const src = match[1] || match[4];
      const filename = match[2] || match[3] || 'generated-image.png';
      if (src) refs.push({ src, filename });
    }
    return refs;
  }

  function imageReferenceFromMessage(message = {}, messageIndex = 0, messages = []) {
    if (message?.role !== 'assistant') return null;
    const imageContext = parseJsonObject(message.imageContext);
    const contextAttachments = Array.isArray(imageContext?.attachments)
      ? imageContext.attachments.filter(item => item?.src)
      : [];
    const htmlAttachments = extractPersistedImageRefs(message.html || '');
    const attachments = htmlAttachments.length
      ? htmlAttachments.map((item, index) => ({ ...(contextAttachments[index] || {}), ...item }))
      : contextAttachments;
    if (!attachments.length) return null;

    const referenceId = makeImageReferenceId(
      imageContext?.referenceId || imageContext?.reference_id || canonicalImageReferenceId(message, messageIndex),
    );
    const prompt = completedImagePrompt(message, imageContext);
    const previousUser = Array.isArray(messages) && messageIndex > 0 && messages[messageIndex - 1]?.role === 'user'
      ? messageText(messages[messageIndex - 1])
      : '';
    const routePrompt = String(imageContext?.routePrompt || previousUser || '').trim();
    const parentReferenceId = makeImageReferenceId(
      imageContext?.selectedReferenceId || imageContext?.selected_reference_id || '',
    );
    const parentImageIds = Array.isArray(imageContext?.selectedImageIds || imageContext?.selected_image_ids)
      ? (imageContext.selectedImageIds || imageContext.selected_image_ids).map(value => String(value || '').trim()).filter(Boolean).slice(0, 12)
      : [];
    const operation = String(imageContext?.mode || imageContext?.operation || '').trim();
    const candidates = attachments.map((item, index) => {
      const description = String(item.description || item.semantic_description || item.semanticDescription || item.subject || item.label || item.prompt || routePrompt || prompt).trim();
      const labels = Array.isArray(item.labels) && item.labels.length
        ? item.labels.slice(0, 12)
        : [];
      return {
        index: index + 1,
        image_id: makeImageItemId(referenceId, index + 1),
        filename: item.name || item.filename || '',
        prompt: String(item.prompt || prompt).slice(0, 240),
        description: description.slice(0, 240),
        semantic_text: compactCandidateSemanticText([item.semantic_text, description, item.prompt, routePrompt, prompt, item.name || item.filename || '', ...labels]),
        labels,
        ...(operation ? { operation } : {}),
        ...(parentReferenceId ? { parent_reference_id: parentReferenceId } : {}),
        ...(parentImageIds.length ? { parent_image_ids: parentImageIds } : {}),
      };
    });

    return {
      reference_id: referenceId,
      target: 'previous',
      source: 'history',
      message_index: messageIndex + 1,
      prompt: prompt.slice(0, 300),
      user_prompt: routePrompt.slice(0, 300),
      updated_at: imageContext?.updatedAt || message.updatedAt || null,
      count: candidates.length,
      operation,
      ...(parentReferenceId ? { parent_reference_id: parentReferenceId } : {}),
      ...(parentImageIds.length ? { parent_image_ids: parentImageIds } : {}),
      candidates,
      images: attachments.map((item, index) => ({
        src: item.src,
        filename: item.name || item.filename || `previous-image-${index + 1}.png`,
        prompt: item.prompt || prompt,
        description: candidates[index].description,
        semantic_text: candidates[index].semantic_text,
        labels: candidates[index].labels,
        imageId: candidates[index].image_id,
        referenceId,
      })),
    };
  }

  function findImageReferenceById({ messages = [], referenceId = '' } = {}) {
    const expectedId = makeImageReferenceId(referenceId);
    if (!expectedId || parseImageReferenceId(expectedId) === 'latest') return null;
    const allMessages = Array.isArray(messages) ? messages : [];
    for (let index = allMessages.length - 1; index >= 0; index -= 1) {
      const reference = imageReferenceFromMessage(allMessages[index], index, allMessages);
      if (reference?.reference_id !== expectedId) continue;
      return {
        images: reference.images,
        prompt: reference.prompt,
        updatedAt: reference.updated_at,
        referenceId: reference.reference_id,
      };
    }
    return null;
  }

  const api = Object.freeze({
    normalizeLastGeneratedImage,
    extractPersistedImageRefs,
    findImageReferenceById,
    uploadedFileAttachmentsFromMessage,
  });

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ChatUICoreImageRouteContext = api;
  if (root?.window) root.window.ChatUICoreImageRouteContext = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
