'use strict';

const assert = require('assert');
const { File: BufferFile } = require('buffer');

const coreAttachments = require('../../client/core/attachments');
const imageRouteContext = require('../../client/core/image-route-context');
const imageContextWorkflow = require('../../client/app/image-context-workflow');

const FileCtor = globalThis.File || BufferFile;

function createWorkflow(media, writes = []) {
  return imageContextWorkflow.createImageContextWorkflow({
    File: FileCtor,
    isImageFile: item => String(item?.type || item?.file?.type || '').startsWith('image/'),
    putImageBlob: async (key, blob) => {
      writes.push(key);
      media.set(key, blob);
    },
    imageRefToFile: async (ref, name) => {
      assert.match(ref, /^indexeddb:\/\//);
      const blob = media.get(ref.slice('indexeddb://'.length));
      if (!blob) throw new Error(`missing test blob: ${ref}`);
      return new FileCtor([blob], name, { type: blob.type || 'application/octet-stream' });
    },
    imageRefToDataUrl: async ref => ref,
    parseImageContext: coreAttachments.parseImageContext,
  });
}

async function testNativePdfContextPersistsOriginalBlobWithoutBase64Payload() {
  const media = new Map();
  const writes = [];
  const workflow = createWorkflow(media, writes);
  const file = new FileCtor(['quarterly report'], 'quarterly.pdf', { type: 'application/pdf', lastModified: 1234 });
  const attachment = {
    attachmentId: 'local-report-id',
    file,
    name: file.name,
    type: file.type,
    size: file.size,
    inputFile: true,
    text: 'legacy extracted text must not be duplicated',
    pdfDetail: 'high',
    fileData: 'data:application/pdf;base64,cXVhcnRlcmx5IHJlcG9ydA==',
    file_data: 'data:application/pdf;base64,dHJhbnNpZW50',
  };

  const context = await workflow.buildUserAttachmentContext('review this report', [attachment]);
  const stored = context.attachments[0];

  assert.strictEqual(stored.id, 'local-report-id');
  assert.strictEqual(stored.src, 'indexeddb://attachment-file-local-report-id');
  assert.strictEqual(stored.persistedSrc, stored.src);
  assert.strictEqual(attachment.persistedSrc, stored.src);
  assert.strictEqual(stored.inputFile, true);
  assert.strictEqual(stored.text, '', 'native input files must not persist a duplicate inline-text channel');
  assert.strictEqual(stored.pdfDetail, 'high');
  assert.strictEqual(Object.hasOwn(stored, 'status'), false);
  assert.strictEqual(Object.hasOwn(stored, 'fileData'), false);
  assert.strictEqual(Object.hasOwn(stored, 'file_data'), false);
  assert.deepStrictEqual(writes, ['attachment-file-local-report-id']);
  assert.strictEqual(await media.get('attachment-file-local-report-id').text(), 'quarterly report');

  const [restored] = await workflow.restoreUserAttachmentsFromContext(JSON.stringify(context));
  assert.ok(restored.file instanceof FileCtor, 'history restore must return a File that request preparation can encode');
  assert.strictEqual(restored.file.name, 'quarterly.pdf');
  assert.strictEqual(restored.file.type, 'application/pdf');
  assert.strictEqual(await restored.file.text(), 'quarterly report');
  assert.strictEqual(restored.attachmentId, 'local-report-id');
  assert.strictEqual(restored.persistedSrc, stored.src);
  assert.strictEqual(restored.src, stored.src);
  assert.strictEqual(restored.inputFile, true);
  assert.strictEqual(restored.text, '');
  assert.strictEqual(restored.pdfDetail, 'high');
  assert.strictEqual(Object.hasOwn(restored, 'status'), false);
  assert.strictEqual(Object.hasOwn(restored, 'fileData'), false);
  assert.strictEqual(Object.hasOwn(restored, 'file_data'), false);
}

async function testExistingDurableDocumentKeepsLocalFileIdentityWithoutRepersisting() {
  const media = new Map([
    ['existing-document', new Blob(['document body'], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })],
  ]);
  const writes = [];
  const workflow = createWorkflow(media, writes);
  const attachment = {
    fileId: 'local-route-file-id',
    name: 'notes.docx',
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    size: 13,
    persistedSrc: 'indexeddb://existing-document',
    inputFile: true,
    fileData: 'data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,ZG9jdW1lbnQgYm9keQ==',
  };

  const context = await workflow.buildUserAttachmentContext('', [attachment]);
  assert.strictEqual(context.attachments[0].id, 'local-route-file-id');
  assert.strictEqual(context.attachments[0].src, 'indexeddb://existing-document');
  assert.strictEqual(Object.hasOwn(context.attachments[0], 'status'), false);
  assert.strictEqual(Object.hasOwn(context.attachments[0], 'fileData'), false);
  assert.deepStrictEqual(writes, [], 'an existing durable Blob reference must be reused');

  const [restored] = await workflow.restoreUserAttachmentsFromContext(context);
  assert.strictEqual(restored.attachmentId, 'local-route-file-id');
  assert.strictEqual(Object.hasOwn(restored, 'status'), false);
  assert.strictEqual(Object.hasOwn(restored, 'fileData'), false);
  assert.strictEqual(restored.file.name, 'notes.docx');
  assert.strictEqual(await restored.file.text(), 'document body');
}

async function testMissingNativeDocumentBlobFailsInsteadOfDroppingAttachment() {
  const workflow = createWorkflow(new Map());
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    await assert.rejects(
      () => workflow.restoreUserAttachmentsFromContext({
        attachments: [{
          id: 'local-missing-file',
          name: 'missing.pdf',
          type: 'application/pdf',
          src: 'indexeddb://missing-file',
          inputFile: true,
        }],
      }),
      error => error?.code === 'FILE_CONTENT_UNAVAILABLE' && /missing\.pdf/.test(error.message),
    );
  } finally {
    console.warn = originalWarn;
  }
}

async function testMarkerOnlyNativeItemStaysUnavailableInHistoricalMetadata() {
  const workflow = createWorkflow(new Map());
  const context = await workflow.buildUserAttachmentContext('upload marker only', [{
    attachmentId: 'marker-only-markdown',
    name: 'marker-only.md',
    type: 'text/markdown',
    size: 32,
    inputFile: true,
    text: '',
  }]);
  const stored = context.attachments[0];
  assert.strictEqual(stored.inputFile, true);
  assert.strictEqual(Object.hasOwn(stored, 'src'), false);
  assert.strictEqual(coreAttachments.isInputFileAvailable(stored), false, 'native transport mode alone must not claim readable content');

  const recovered = imageRouteContext.uploadedFileAttachmentsFromMessage({
    role: 'user',
    content: 'upload marker only',
    attachmentContext: JSON.stringify(context),
  });
  assert.strictEqual(recovered.length, 1);
  assert.strictEqual(recovered[0].id, 'marker-only-markdown');
  assert.strictEqual(coreAttachments.isInputFileAvailable(recovered[0]), false);
}

function testLegacyFileMarkersRemainRecoverableAsHistoricalMetadata() {
  const message = {
    role: 'user',
    content: '这是什么\n\n[file id=file-bug name=AI需求&BUG跟踪表.xlsx type=application/vnd.openxmlformats-officedocument.spreadsheetml.sheet size=28076]',
  };
  const recovered = imageRouteContext.uploadedFileAttachmentsFromMessage(message);
  assert.strictEqual(recovered.length, 1);
  assert.strictEqual(recovered[0].id, 'file-bug');
  assert.strictEqual(recovered[0].name, 'AI需求&BUG跟踪表.xlsx');
  assert.strictEqual(recovered[0].type, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.strictEqual(recovered[0].size, 28076);
  assert.strictEqual(recovered[0].persistedSrc, 'indexeddb://attachment-file-file-bug');
  assert.strictEqual(coreAttachments.isInputFileAvailable(recovered[0]), true);
}

module.exports = [
  testNativePdfContextPersistsOriginalBlobWithoutBase64Payload,
  testExistingDurableDocumentKeepsLocalFileIdentityWithoutRepersisting,
  testMissingNativeDocumentBlobFailsInsteadOfDroppingAttachment,
  testMarkerOnlyNativeItemStaysUnavailableInHistoricalMetadata,
  testLegacyFileMarkersRemainRecoverableAsHistoricalMetadata,
];
