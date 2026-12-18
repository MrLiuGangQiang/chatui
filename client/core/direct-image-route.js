(function initChatUIDirectImageRoute(root, factory) {
  'use strict';

  const registry = root?.[Symbol.for('chatui.module-registry.v1')];
  const dispatchContract = registry?.get('dispatchContract')
    || root?.ChatUIDispatchContract
    || (typeof require === 'function' ? require('../../shared/dispatch-contract') : {});
  const taskContinuity = registry?.get('taskContinuity')
    || root?.ChatUITaskContinuity
    || (typeof require === 'function' ? require('../../shared/task-continuity') : {});
  const resourceIdentity = registry?.get('resourceIdentity')
    || root?.ChatUICore?.resourceIdentity
    || (typeof require === 'function' ? require('./resource-identity') : {});
  const capabilityRegistry = registry?.get('capabilityRegistry')
    || root?.ChatUICapabilityRegistry
    || (typeof require === 'function' ? require('../../shared/capability-registry') : {});
  const api = factory(dispatchContract, taskContinuity, resourceIdentity, capabilityRegistry);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  registry?.get?.('moduleRegistry')?.register?.('directImageRoute', api);
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function createChatUIDirectImageRoute(dispatchContract, taskContinuity, resourceIdentity, capabilityRegistry) {
  'use strict';

  const EXECUTION_RESOURCE_PROJECTION_VERSION = 'execution_resources.v2';

  function stringValue(value = '') {
    return String(value ?? '').trim();
  }

  function normalizedBinding(binding = {}) {
    return {
      key: stringValue(binding.key),
      type: stringValue(binding.type) || 'image',
      role: stringValue(binding.role),
      resource_id: stringValue(binding.resource_id || binding.resourceId),
      source: stringValue(binding.source) || 'current',
    };
  }

  function decodedResourceId(binding = {}) {
    const value = stringValue(binding.resource_id || binding.resourceId);
    const match = value.match(/^res:(?:image|file|message):(.+)$/);
    if (!match) return '';
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return match[1];
    }
  }

  function sourceOf(item = {}) {
    return stringValue(item.routeSource || item.source) || 'current';
  }

  function bindingMatchesAttachment(binding, attachment = {}) {
    const expected = binding.resource_id;
    const decoded = decodedResourceId(binding);
    const aliases = new Set([
      stringValue(attachment.resource_id || attachment.resourceId || attachment.routeResourceId),
      ...(resourceIdentity?.identityAliases?.(attachment, binding.type) || []),
    ]);
    if (expected && aliases.has(expected)) return true;
    if (decoded && aliases.has(decoded)) return true;
    const canonical = resourceIdentity?.canonicalResourceId?.(binding.type, attachment) || '';
    return !!expected && canonical === expected;
  }

  function buildResource(binding, attachments = []) {
    const type = binding.type;
    const candidates = (Array.isArray(attachments) ? attachments : [])
      .filter(item => type === 'file'
        ? !String(item?.type || item?.file?.type || '').startsWith('image/')
        : true);
    const matched = candidates.find(item => bindingMatchesAttachment(binding, item))
      || candidates.find(item => stringValue(item?.routeRole || item?.route_role || item?.role) === binding.role
        && sourceOf(item) === binding.source);
    const sourcePool = (Array.isArray(attachments) ? attachments : [])
      .filter(item => sourceOf(item) === binding.source);
    const sourcePosition = matched ? sourcePool.indexOf(matched) + 1 : 0;
    const nativeId = stringValue(
      resourceIdentity?.nativeIdentity?.(matched || {}, type)
      || decodedResourceId(binding)
      || binding.resource_id,
    );
    const resourceId = stringValue(
      binding.resource_id
      || resourceIdentity?.canonicalResourceId?.(type, matched || {}),
    );
    if (!nativeId || !resourceId) {
      const error = new TypeError('Explicit image binding is incomplete');
      error.code = 'DIRECT_IMAGE_BINDING_INVALID';
      throw error;
    }
    const index = sourcePosition > 0 ? sourcePosition : Math.max(1, Number(binding.index) || 1);
    const identityAliases = [...new Set([
      resourceId,
      nativeId,
      ...(matched ? resourceIdentity?.identityAliases?.(matched, type) || [] : []),
    ].map(stringValue).filter(Boolean))];
    return Object.freeze({
      key: binding.key,
      type,
      role: binding.role,
      resource_id: resourceId,
      id: nativeId,
      index,
      reference_id: stringValue(matched?.referenceId || matched?.reference_id),
      source: binding.source,
      identity_aliases: Object.freeze(identityAliases),
      index_aliases: Object.freeze([index]),
    });
  }

  function buildExecutionResources(operation, api, relation, resources = []) {
    const images = resources.filter(resource => resource.type === 'image');
    const files = resources.filter(resource => resource.type === 'file');
    const messages = resources.filter(resource => resource.type === 'message');
    return Object.freeze({
      version: EXECUTION_RESOURCE_PROJECTION_VERSION,
      operation,
      api,
      relation,
      images: Object.freeze(images),
      files: Object.freeze(files),
      messages: Object.freeze(messages),
      targets: Object.freeze(images.filter(resource => resource.role === 'target')),
      masks: Object.freeze(images.filter(resource => resource.role === 'mask')),
      references: Object.freeze(images.filter(resource => ['reference', 'style_reference'].includes(resource.role))),
      imageInputs: Object.freeze(images.filter(resource => ['target', 'reference', 'style_reference'].includes(resource.role))),
      chatImages: Object.freeze(images),
      chatFiles: Object.freeze(files),
      selectedMessageRefs: Object.freeze(messages),
    });
  }

  function buildImageTask(operation, prompt) {
    const imageTaskState = taskContinuity?.createReplacementTaskContinuity?.(prompt) || null;
    return {
      imageTaskState,
      resolvedImageGoal: imageTaskState
        ? taskContinuity?.renderTaskContinuity?.(imageTaskState) || prompt
        : prompt,
    };
  }

  function compileDirectImageRoute({ operation = '', relation = '', prompt = '', bindings = [], constraints = [], attachments = [], overrides = {}, defaults = {} } = {}) {
    const normalizedOperation = stringValue(operation);
    const normalizedRelation = stringValue(relation) || (normalizedOperation === 'edit_image' ? 'followup' : 'new');
    const normalizedPrompt = stringValue(prompt);
    const normalizedBindings = (Array.isArray(bindings) ? bindings : []).map(normalizedBinding);
    const registered = capabilityRegistry?.capabilityFor?.(normalizedOperation) || null;
    if (!registered) {
      const error = new TypeError('Unsupported direct image operation');
      error.code = 'DIRECT_IMAGE_OPERATION_UNSUPPORTED';
      throw error;
    }
    const resources = normalizedBindings.map(binding => buildResource(binding, attachments));
    const executionResources = buildExecutionResources(normalizedOperation, registered.api, normalizedRelation, resources);
    const dispatchPlan = dispatchContract.compileDispatchContract({
      operation: normalizedOperation,
      relation: normalizedRelation,
      input: normalizedPrompt,
      prompt: normalizedPrompt,
      parameterInput: normalizedPrompt,
      defaults,
      overrides,
      bindings: normalizedBindings,
      constraints,
    });
    const { imageTaskState, resolvedImageGoal } = buildImageTask(normalizedOperation, normalizedPrompt);
    const target = normalizedOperation === 'text_to_image'
      ? 'new'
      : resources.find(resource => resource.role === 'target')?.source === 'current'
        ? 'uploaded'
        : 'previous';
    return Object.freeze({
      status: 'ready',
      mode: registered.mode,
      api: registered.api,
      target,
      operationType: normalizedOperation,
      relation: normalizedRelation,
      executionPrompt: normalizedPrompt,
      contextualImagePrompt: normalizedPrompt,
      editInstruction: normalizedOperation === 'edit_image' ? normalizedPrompt : '',
      resolvedImageGoal,
      imageTaskState,
      resources,
      imageRefs: resources.filter(resource => resource.type === 'image').map(resource => ({
        key: resource.key,
        role: resource.role,
        image_id: resource.id,
        resource_id: resource.resource_id,
        index: resource.index,
        source: resource.source,
        identity_aliases: [...resource.identity_aliases],
        index_aliases: [...resource.index_aliases],
      })),
      executionResources,
      dispatchContract: dispatchPlan,
    });
  }

  function failureRoute() {
    return Object.freeze({
      status: 'failed',
      dispatchContract: null,
      errorMessage: '图片编辑请求未能安全执行，请调整后重试',
    });
  }

  function compileImageEditRoute({ prompt = '', bindings = [], attachments = [], overrides = {} } = {}) {
    const normalizedPrompt = stringValue(prompt);
    if (!normalizedPrompt || !Array.isArray(bindings) || !bindings.length) return failureRoute();
    try {
      return compileDirectImageRoute({
        operation: 'edit_image',
        relation: 'followup',
        prompt: normalizedPrompt,
        bindings,
        attachments,
        overrides,
      });
    } catch {
      return failureRoute();
    }
  }

  function isRouteDispatchable(route = {}) {
    if (!route || route.status !== 'ready' || !route.dispatchContract) return false;
    if (!route.operationType || !route.api) return false;
    const projection = route.executionResources;
    if (!projection || projection.version !== EXECUTION_RESOURCE_PROJECTION_VERSION) return false;
    if (projection.operation !== route.operationType
        || projection.api !== route.api
        || projection.relation !== route.relation) return false;
    if (!dispatchContract.hasExactDispatchContract?.(route.dispatchContract)
        || route.dispatchContract.operation !== route.operationType
        || route.dispatchContract.api !== route.api
        || route.dispatchContract.relation !== route.relation) return false;
    try {
      const evidence = dispatchContract.bindingEvidenceFromMedia(projection);
      dispatchContract.assertBindingEvidence(route.dispatchContract, evidence);
      return true;
    } catch {
      return false;
    }
  }

  function createExplicitTextToImageRoute(input = '') {
    const prompt = stringValue(input);
    if (!prompt) return null;
    try {
      const route = compileDirectImageRoute({
        operation: 'text_to_image',
        relation: 'new',
        prompt,
        bindings: [],
      });
      return isRouteDispatchable(route) ? route : null;
    } catch {
      return null;
    }
  }

  return Object.freeze({
    EXECUTION_RESOURCE_PROJECTION_VERSION,
    compileDirectImageRoute,
    compileImageEditRoute,
    createExplicitTextToImageRoute,
    isRouteDispatchable,
  });
});
