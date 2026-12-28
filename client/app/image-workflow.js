(function initChatUIAppImageWorkflow(root) {
  // Intentionally not strict: sendImage body is migrated from app.js and resolved through a deps scope.

  const moduleRegistry = root?.[Symbol.for('chatui.module-registry.v1')];
  const imageExecutionModule = moduleRegistry?.get('imageExecution')
    || (typeof require === 'function' ? require('../core/image-execution') : {});
  const {
    buildImageRoleGuide,
    buildImageRoleMap,
  } = imageExecutionModule;
  const executionStatus = root?.[Symbol.for('chatui.module-registry.v1')]?.get('executionStatus')
    || (typeof require === 'function' ? require('./execution-status') : {});
  const imageTaskPreparation = moduleRegistry?.get('imageTaskPreparation')
    || (typeof require === 'function' ? require('./image-task-preparation') : {});

  function userFacingImageDispatchError(error = {}) {
    const status = Number(error?.statusCode || error?.status) || 0;
    const code = String(error?.code || '').toUpperCase();
    if (code === 'IMAGE_ROLE_MAP_MISMATCH') return '图片用途信息不一致，请重新上传图片后再试';
    if (status === 401 || status === 403) return '图片服务未授权，请检查 Endpoint 和 API Key 配置后重试';
    if (status === 408 || status === 425 || status === 429 || status >= 500) return '图片服务暂时不可用，请稍后重试或检查 Endpoint 配置';
    return '图片请求未通过校验，请调整图片或编辑设置后重试';
  }

  function createImageStatusPhase() {
    let phase = 'preparing';
    return Object.freeze({
      beginUpload() {
        if (phase === 'generating') return false;
        phase = 'uploading';
        return true;
      },
      beginGeneration() {
        if (phase === 'generating') return false;
        phase = 'generating';
        return true;
      },
      current() {
        return phase;
      },
    });
  }

  function createImageWorkflow(deps = {}) {
    if (!deps.state) throw new Error("state is required");
    const runtimeGuard = typeof deps.ensureRuntimeCurrent === 'function'
      ? deps.ensureRuntimeCurrent
      : async () => true;
    const dispatchContract = root?.[Symbol.for("chatui.module-registry.v1")]?.get("dispatchContract")
      || root?.ChatUIDispatchContract
      || (typeof require === "function" ? require("../../shared/dispatch-contract") : {});

    const imageExecutionPolicy = imageExecutionModule.createImageExecutionPolicy({ dispatchContract });
    const taskPreparation = imageTaskPreparation.createImageTaskPreparation?.({ imageExecutionPolicy, ...deps });

    function isRecoverableJobSnapshot(savedJob, expectedJob) {
      const validator = root?.ChatUIAppJobWorkflow?.isRecoverableJobSnapshot;
      return validator
        ? validator(savedJob, expectedJob)
        : !!savedJob?.payload && savedJob.id === expectedJob?.id;
    }

    async function sendImage(e, t = {}) {
      if (!(await runtimeGuard())) return;
      with (deps) {
        const s = getConfig();
        if (!s.baseUrl || !s.imageModel)
          throw new Error('请先配置 Endpoint Base URL 和生图模型');
        const executionContract = t.dispatchContract;
        if (typeof dispatchContract?.hasExactDispatchContract !== 'function'
            || !dispatchContract.hasExactDispatchContract(executionContract)
            || !['image_generation', 'image_edit'].includes(String(executionContract.api || ''))) {
          const error = new TypeError('A validated image dispatch_contract.v1 is required before dispatch');
          error.code = 'IMAGE_DISPATCH_CONTRACT_REQUIRED';
          error.statusCode = 400;
          throw error;
        }
        const preparationStatus = executionStatus.operationStatusText?.(executionContract, 'prepare') || '正在准备图片任务';
        const executionWaitStatus = executionStatus.operationStatusText?.(executionContract, 'execute') || '正在生成图片';
        const statusText = value => {
          const prefix = String(t.statusPrefix || '').trim();
          return prefix ? `${prefix} ${value}` : value;
        };
        // Execution bindings stay in the dispatch contract and media payload.
        // They are not user-facing result metadata.
        const pendingImageCard = status => typeof renderImageBatchResult === 'function'
          ? renderImageBatchResult({}, { total: 1, childContexts: [null], slotStatuses: [String(status || '正在生成图片')] })
          : pendingFeedbackHtml(status);
        const saveDurableImageJob = job => saveImageJob(n, job);
        const clearDurableImageJob = () => clearImageJob(n);
        imageExecutionPolicy.requireCanonicalImageExecution(executionContract, t.executionMedia);
        const executionBindingEvidence = dispatchContract.bindingEvidenceFromMedia(t.executionMedia || {}),
          n = t.sessionId || state.activeSessionId,
          a = ensureActiveRun(n);
        dispatchContract.assertBindingEvidence(executionContract, executionBindingEvidence);
        setActiveOutputForSession(n, null);
        if (a.stopped || a.abortController?.signal?.aborted)
          throw new DOMException("已停止", "AbortError");
        const i = state.sessions.find((e) => e.id === n);
        if (!i) {
          const error = new Error("图片任务所属会话不存在，已停止执行");
          error.code = "IMAGE_SESSION_NOT_FOUND";
          throw error;
        }
        let r = 0,
          l = null,
          T = 0,
          serverJobTerminal = false;
        const releaseTerminalServerJob = jobId => {
          if (!jobId || typeof disposeManagedJob !== "function") return Promise.resolve();
          try {
            return Promise.resolve(disposeManagedJob("image", jobId)).catch(() => {});
          } catch {
            return Promise.resolve();
          }
        };
        const imageStatusPhase = createImageStatusPhase();
        const parseCanonicalResponseIndex = value => {
          if (value === null || value === undefined || String(value).trim() === '') return null;
          const index = Number(value);
          return Number.isFinite(index) && index >= 0 ? index : null;
        };
        const explicitResponseIndex = parseCanonicalResponseIndex(t.replaceAssistantIndex)
          ?? parseCanonicalResponseIndex(t.responseIndex);
        let inferredResponseIndex = null;
        if (explicitResponseIndex === null && t.userAlreadyAdded) {
          const canonicalMessages = n === state.activeSessionId ? state.messages : (i.messages || []);
          const requestedUserMessageId = String(t.userMessageId || '').trim();
          let userIndex = requestedUserMessageId
            ? canonicalMessages.findIndex(message => message?.role === 'user' && String(message?.id || '') === requestedUserMessageId)
            : -1;
          if (userIndex < 0) {
            for (let index = canonicalMessages.length - 1; index >= 0; index -= 1) {
              if (canonicalMessages[index]?.role === 'user') {
                userIndex = index;
                break;
              }
            }
          }
          if (userIndex >= 0) inferredResponseIndex = userIndex + 1;
        }
        const requestedResponseIndex = explicitResponseIndex ?? inferredResponseIndex;
        const c =
          t.liveItem ||
          appendSessionDisplayMessage(
            n,
            "assistant",
            pendingImageCard(statusText(preparationStatus)),
            {
              html: !0,
              rawText: statusText(preparationStatus),
              pending: !0,
              ...(requestedResponseIndex === null ? {} : { responseIndex: requestedResponseIndex }),
            },
          );
        if (!c?.id) {
          const error = new Error("图片任务缺少可恢复的显示记录，已停止发送");
          error.code = "IMAGE_DISPLAY_ITEM_MISSING";
          throw error;
        }
        const canonicalResponseIndex = requestedResponseIndex
          ?? parseCanonicalResponseIndex(c.responseIndex);
        if (canonicalResponseIndex !== null) c.responseIndex = String(canonicalResponseIndex);
        const responseIndexOptions = canonicalResponseIndex === null
          ? {}
          : { responseIndex: canonicalResponseIndex };
        let d =
          n === state.activeSessionId
            ? t.loadingNode ||
              addMessage(
                "assistant",
                pendingImageCard(statusText(preparationStatus)),
                {
                  html: !0,
                  rawText: statusText(preparationStatus),
                  skipSave: !0,
                  ...responseIndexOptions,
                },
              )
            : null;
        // Batch children without a DOM node must remain display-only. Never
        // treat a synthetic/inert loading-node placeholder as a message node:
        // it has no dataset and would fail while binding displayItemId.
        if (d?.dataset && c) {
          const e = d.dataset.displayItemId || "",
            t = d.dataset?.responseIndex || "",
            s = c.id || "",
            a = "" !== c.responseIndex ? String(c.responseIndex) : "";
          if ((e && s && e !== s) || (t && a && t !== a)) d = null;
          else
            (d.__displayItem || (d.__displayItem = c),
              s && (d.dataset.displayItemId = s),
              a && (d.dataset.responseIndex = a));
        }
        if (n === state.activeSessionId && d?.isConnected) {
          clearReasoning?.(d);
          updateMessage(d, pendingImageCard(statusText(preparationStatus)), {
            html: !0,
            rawText: statusText(preparationStatus),
            skipSave: !0,
            ...responseIndexOptions,
          });
        }
        if (c) {
          delete c.reasoningText;
          c.keepReasoning = !1;
          updateLiveDisplay(n, c, 'assistant', pendingImageCard(statusText(preparationStatus)), {
            html: !0,
            rawText: statusText(preparationStatus),
            pending: !0,
            ...responseIndexOptions,
          });
          persistSessionDisplay(n);
        }
        const startImageGenerationStatus = (label = executionWaitStatus) => {
          if (!imageStatusPhase.beginGeneration()) return;
          r = performance.now();
          shouldSuppressRunUi(n, a.token) || (
            n === state.activeSessionId && d?.isConnected && (
              clearPendingFeedback(d),
              updateMessage(d, pendingImageCard(statusText(`${label} 已等待 0 秒`)), {
                html: !0,
                rawText: statusText(`${label} 已等待 0 秒`),
                skipSave: !0,
              })
            ),
            updateLiveDisplay(n, c, "assistant", pendingImageCard(statusText(`${label} 已等待 0 秒`)), {
              html: !0,
              rawText: statusText(`${label} 已等待 0 秒`),
              pending: !0,
              runToken: a.token,
            })
          );
          l = setInterval(() => {
            if (shouldSuppressRunUi(n, a.token)) return;
            const seconds = Math.floor((performance.now() - r) / 1e3);
            const status = statusText(`${label} 已等待 ${seconds} 秒`);
            const html = pendingImageCard(status);
            n === state.activeSessionId && d?.isConnected && updateMessage(d, html, {
              html: !0,
              rawText: status,
              skipSave: !0,
              ...responseIndexOptions,
            });
            updateLiveDisplay(n, c, "assistant", html, {
              html: !0,
              rawText: status,
              pending: !0,
              ...responseIndexOptions,
              runToken: a.token,
              noScroll: !shouldFollowScroll(),
            });
          }, 1e3);
        };
        const prepared = await taskPreparation.prepareImageExecutionRequest({
          contract: executionContract,
          executionMedia: t.executionMedia,
          sessionId: n,
          config: s,
          promptFallback: String(t.originalPrompt || e || '').trim(),
          routePrompt: t.routePrompt,
          resolvedGoal: t.resolvedGoal,
          taskState: t.taskState,
          childJobId: t.clientJobId,
        });
        const headers = {};
        let clientImageJobId = '';
        let managedJobId = '';
        const followedJobIds = new Set();
        const followImageJob = jobId => {
          addActiveRunJob(n, 'image', jobId);
          followedJobIds.add(jobId);
          state.followingImageJobs.add(jobId);
        };
        const completeDurableHandoff = () => {
          try {
            t.onDurableHandoff?.();
          } catch (e) {
            console.warn("durable image handoff callback failed", e);
          }
        };
        const notifyInterfaceCompleted = () => {
          try {
            t.onInterfaceCompleted?.({
              sessionId: n,
              submissionId: t.submissionId || "",
              jobId: clientImageJobId || managedJobId,
              managedJobId,
              jobKind: "image",
            });
          } catch (e) {
            console.warn("durable image completion callback failed", e);
          }
        };
        try {
          const {
            mode, prompt, payload, imageContext,
            usesPriorInput: h,
            isReferenceGeneration: isRefGen,
            selectedIndexes = [],
          } = prepared;
          const requiresImageEdit = mode === 'edit_image';
          const fallbackResponseIndex = t.replaceAssistantIndex;
          clientImageJobId = prepared.jobId || t.clientJobId || makeClientImageJobId();
          c.imageContext = prepared.imageContextText;
          c.jobId = clientImageJobId;
          persistSessionDisplay(n);
          if (n === state.activeSessionId && d?.isConnected && !shouldSuppressRunUi(n, a.token)) {
            clearPendingFeedback?.(d);
            clearReasoning?.(d);
            d.dataset.jobId = clientImageJobId;
            setImageContext(d, imageContext);
          }
          if (!requiresImageEdit) startImageGenerationStatus();
          followImageJob(clientImageJobId);
          if (!requiresImageEdit) {
            dispatchContract.assertPayloadMatchesDispatchContract(prepared.dispatchContract, {
              payload, mode, files: [], masks: [], bindingEvidence: executionBindingEvidence,
            });
          }

          const protocol = {
            requestPurpose: 'final_execution',
            dispatchContract: prepared.dispatchContract,
            bindingEvidence: executionBindingEvidence,
            submissionId: t.submissionId || '',
          };
          // Read the live card again after acceptance: upload progress may have changed it.
          const jobSnapshot = (id, startedAt) => ({
            id,
            prompt: prepared.styledPrompt,
            payload,
            mode,
            ...protocol,
            imageContext,
            startedAt: startedAt || Date.now(),
            displayItemId: c.id,
            responseIndex: c.responseIndex !== '' && c.responseIndex !== undefined
              ? c.responseIndex : fallbackResponseIndex,
            liveItemRawText: c.rawText || '',
          });
          const durableImageJob = jobSnapshot(clientImageJobId);
          const savedImageJob = t.skipDurableSnapshot ? durableImageJob : saveDurableImageJob(durableImageJob);
          if (!t.skipDurableSnapshot && !isRecoverableJobSnapshot(savedImageJob, durableImageJob)) {
            clearDurableImageJob();
            throw new Error('无法保存完整的图片任务恢复数据，未向上游发送请求。请清理浏览器存储空间后重试');
          }
          completeDurableHandoff();
          T = performance.now();
          const options = { ...protocol, signal: a.abortController.signal, headers, sessionId: n };
          if (requiresImageEdit) {
            options.mode = mode;
            options.files = prepared.files;
            options.masks = prepared.masks;
            options.onUploadProgress = percent => {
              if (!imageStatusPhase.beginUpload() || shouldSuppressRunUi(n, a.token)) return;
              const status = statusText(`正在上传图片 ${percent}%`);
              const html = pendingImageCard(status);
              if (n === state.activeSessionId && d?.isConnected) {
                updateMessage(d, html, { html: true, rawText: status, skipSave: true });
              }
              updateLiveDisplay(n, c, 'assistant', html, {
                html: true,
                rawText: status,
                pending: true,
                runToken: a.token,
                noScroll: !shouldFollowScroll(),
              });
            };
          }
          const imageJob = await startImageGenerationJob(payload, s, clientImageJobId, options);
          if (requiresImageEdit) startImageGenerationStatus();
          if (!t.skipDurableSnapshot) saveDurableImageJob(jobSnapshot(imageJob.id, imageJob.createdAt));
          managedJobId = imageJob.id;
          followImageJob(managedJobId);
          const result = await waitImageGenerationJob(managedJobId, () => {}, {
            signal: a.abortController.signal,
          });
          serverJobTerminal = result?.status === 'done' || result?.status === 'completed';
          const previousImage = h && selectedIndexes.length
            ? normalizeLastGeneratedImage(i.lastGeneratedImage)
            : null;
          const elapsed = formatElapsed(jobDurationMs(result) ?? performance.now() - (T || r));
          const rendered = await imageResultToHtml(result, elapsed, {
            prompt,
            routePrompt: t.originalPrompt || imageContext.routePrompt || '',
            resolvedGoal: imageContext.resolvedGoal || t.resolvedGoal || prompt,
            taskState: imageContext.taskState || t.taskState || null,
            sessionId: n,
            headers,
          });
          if (h && selectedIndexes.length) mergeSelectedGeneratedImages(n, selectedIndexes, prompt, previousImage);
          const resultMode = h || (!isRefGen && imageContext.mode === 'edit_image') ? 'edit_image' : 'image';
          const completionText = window.ChatUIServices?.images?.buildImageCompletionMessage
            ? window.ChatUIServices.images.buildImageCompletionMessage({ prompt, mode: resultMode })
            : h ? `[图片编辑完成] ${prompt}` : `[图片生成完成] ${prompt}`;
          const resultImageContext = rendered.imageContext
            ? normalizeImageContextForStorage({
                ...rendered.imageContext,
                mode: resultMode,
                target: 'previous',
                usePreviousImage: true,
              })
            : imageContext;
          const resultDetails = {
            rawText: `${rendered.raw}\n耗时：${elapsed}`,
            imageContext: JSON.stringify(resultImageContext),
            metaText: rendered.metaText || `RT ${elapsed}`,
          };
          // A live node may detach or reject rich media while IndexedDB
          // persistence and the canonical save are in flight. Check the final
          // DOM at commit time instead of trusting the pre-save connectivity
          // snapshot, otherwise the image exists in storage but stays invisible
          // until a manual refresh.
          const liveCompletionShowsImage = () => {
            const imageSelector = 'img.generated-thumb';
            if (d?.isConnected && d.querySelector?.(imageSelector)) return true;
            if (typeof findMessageNodeByDisplayItem !== 'function') return false;
            const committedNode = findMessageNodeByDisplayItem(c);
            return !!committedNode?.isConnected && !!committedNode.querySelector?.(imageSelector);
          };
          const renderCompletionAfterCommit = () => {
            if (n !== state.activeSessionId || liveCompletionShowsImage()) return;
            if (typeof forceRenderCanonicalMessages !== 'function') return;
            try {
              forceRenderCanonicalMessages(i);
            } catch (error) {
              console.warn('image completion rerender failed', error);
            }
          };
          // Image generation can outlive a session checkpoint or switch. Build
          // the completion from the array that owns the session at completion
          // time, never from the working array captured before the upstream job.
          const completionMessages = cloneMessageList(
            n === state.activeSessionId ? state.messages : (i.messages || []),
          );
          const replacing = Number.isFinite(t.replaceAssistantIndex);
          const displayIndex = replacing ? t.replaceAssistantIndex : completionMessages.length;
          const imageUserIndex = replacing
            ? Math.max(0, t.replaceAssistantIndex - 1)
            : completionMessages.length - (t.userAlreadyAdded ? 1 : 0);
          const imageUser = completionMessages[imageUserIndex]?.role === 'user'
            ? completionMessages[imageUserIndex]
            : completionMessages.find(message => message?.role === 'user' && String(message?.id || '') === String(t.userMessageId || '')) || null;
          const imageIdentityApi = root?.ChatUIAppSessionPersistence || {};
          const imageAssistantIdentityBase = imageIdentityApi.createMessageTurnIdentity?.({
            sessionId: n,
            submissionId: t.submissionId || managedJobId || `image-${imageUserIndex}`,
            role: 'assistant',
            sequence: displayIndex,
          }) || {
            id: `message:${n}:${t.submissionId || managedJobId || imageUserIndex}:assistant`,
            turnId: imageUser?.turnId || `turn:${n}:${t.submissionId || managedJobId || imageUserIndex}`,
          };
          const imageAssistantIdentity = {
            ...imageAssistantIdentityBase,
            ...(imageUser?.id ? { replyToMessageId: imageUser.id } : {}),
          };
          c.messageId ||= imageAssistantIdentity.id;
          c.turnId ||= imageAssistantIdentity.turnId;
          c.replyToMessageId ||= imageAssistantIdentity.replyToMessageId || '';

          const active = n === state.activeSessionId;
          const displayOptions = { html: true, ...resultDetails, pending: false, responseIndex: displayIndex };
          if (active) {
            updateSessionDisplayItem(n, c, 'assistant', rendered.html, { ...displayOptions });
            if (n === state.activeSessionId && d?.isConnected) {
              updateMessage(d, rendered.html, {
                html: true,
                preserveLiveMedia: true,
                rawText: resultDetails.rawText,
                responseIndex: displayIndex,
                metaText: resultDetails.metaText,
              });
              setImageContext(d, resultImageContext);
            }
          }
          if (!t.userAlreadyAdded) {
            const userIdentity = active ? null : imageIdentityApi.createMessageTurnIdentity?.({
              sessionId: n,
              submissionId: t.submissionId || managedJobId || `image-${completionMessages.length}`,
              role: 'user',
              sequence: completionMessages.length,
            });
            completionMessages.push({
              role: 'user',
              content: t.originalPrompt || e,
              rawText: t.originalPrompt || e,
              messageIndex: completionMessages.length,
              ...userIdentity,
            });
          }
          const assistantMessage = {
            role: 'assistant',
            content: completionText,
            html: rendered.html,
            ...resultDetails,
            responseIndex: replacing ? t.replaceAssistantIndex : completionMessages.length,
            kind: imageContext.mode,
          };
          if (active) {
            assistantMessage.imageJobId = managedJobId || '';
            assistantMessage.displayItemId = c.id;
          }
          if (active && replacing) {
            const index = t.replaceAssistantIndex;
            const reply = { ...imageAssistantIdentity, ...assistantMessage };
            if (completionMessages[index]?.role === 'assistant') {
              completionMessages[index] = {
                ...completionMessages[index],
                ...reply,
                messageId: imageAssistantIdentity.id,
                replyToMessageId: imageAssistantIdentity.replyToMessageId || '',
              };
            } else {
              completionMessages.splice(index, 0, reply);
            }
          } else {
            completionMessages.push(active ? assistantMessage : { ...imageAssistantIdentity, ...assistantMessage });
          }
          await saveSessionMessages(n, completionMessages);
          if (active) {
            updateSessionDisplayItem(n, c, 'assistant', rendered.html, { ...displayOptions });
            updateLiveDisplay(n, c, 'assistant', rendered.html, {
              ...displayOptions, noScroll: true, preserveLiveMedia: true,
            });
            renderCompletionAfterCommit();
          } else {
            replaceLastSessionDisplayMessage(n, 'assistant', rendered.html, { html: true, ...resultDetails });
          }
          const completedIndex = replacing ? t.replaceAssistantIndex : Number(c.responseIndex);
          reconcileSuccessfulImageResult(
            n,
            c,
            {
              id: managedJobId,
              displayItemId: c.id,
              responseIndex: Number.isFinite(completedIndex)
                ? completedIndex
                : void 0,
            },
            completedIndex,
          );
          await saveSessionMessages(n, i.messages || []);
          (t.skipDurableSnapshot || clearDurableImageJob(), notifyInterfaceCompleted(), playDoneSound());
        } catch (e) {
          const statusCode = Number(e?.statusCode || e?.status || 0);
          const rejectedBeforeJob = !managedJobId && statusCode >= 400 && statusCode < 500;
          const terminalJobFailure = e?.terminalJob === true;
          if (terminalJobFailure) serverJobTerminal = true;
          const renderFailure = rejectedBeforeJob || terminalJobFailure;
          if (renderFailure && !t.skipDurableSnapshot) clearDurableImageJob();
          if (renderFailure) {
            const message = terminalJobFailure
              ? String(e?.message || '图片生成失败，请重试')
              : userFacingImageDispatchError(e);
            if (e && typeof e === 'object') {
              e.rawMessage = String(e.message || '');
              e.userMessage = message;
              e.message = message;
            }
            try {
              updateSessionDisplayItem(n, c, 'error', message, {
                rawText: message,
                pending: false,
                ...(Number.isFinite(t.replaceAssistantIndex) ? { responseIndex: t.replaceAssistantIndex } : {}),
              });
              if (n === state.activeSessionId) {
                updateLiveDisplay(n, c, 'error', message, {
                  rawText: message,
                  pending: false,
                  ...(Number.isFinite(t.replaceAssistantIndex) ? { responseIndex: t.replaceAssistantIndex } : {}),
                  noScroll: !shouldFollowScroll(),
                });
              }
            } catch (projectionError) {
              // The terminal state must still reach the caller and release busy state.
              root?.console?.warn?.('[image-workflow] failure projection failed', projectionError);
            }
          }
          throw e;
        } finally {
          if (serverJobTerminal) releaseTerminalServerJob(managedJobId);
          for (const id of followedJobIds) state.followingImageJobs.delete(id);
          if (l) clearInterval(l);
        }
      }
    }

    return Object.freeze({ sendImage });
  }

  const api = Object.freeze({ createImageWorkflow, createImageStatusPhase, buildImageRoleGuide, buildImageRoleMap });
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.ChatUIAppImageWorkflow = api;
  if (root?.window) root.window.ChatUIAppImageWorkflow = api;
})(
  typeof globalThis !== "undefined"
    ? globalThis
    : typeof window !== "undefined"
      ? window
      : this,
);
