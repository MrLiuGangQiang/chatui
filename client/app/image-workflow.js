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
  const storageCore = root?.ChatUICoreStorage
    || (typeof require === 'function' ? require('../core/storage') : {});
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
    const { requireCanonicalImageExecution } = imageExecutionPolicy;

    const taskPreparation = imageTaskPreparation.createImageTaskPreparation?.({
      imageExecutionPolicy: { requireCanonicalImageExecution },
      buildImageRoleGuide,
      buildImageRoleMap,
      ...deps,
    });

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
        const pendingImageFeedback = status => pendingFeedbackHtml(status);
        const pendingImageCard = status => typeof renderImageBatchResult === 'function'
          ? renderImageBatchResult({}, { total: 1, childContexts: [null], slotStatuses: [String(status || '正在生成图片')] })
          : pendingImageFeedback(status);
        const saveDurableImageJob = job => saveImageJob(n, job);
        const clearDurableImageJob = () => clearImageJob(n);
        const canonicalExecution = requireCanonicalImageExecution(executionContract, t.executionMedia),
          executionBindingEvidence = dispatchContract.bindingEvidenceFromMedia(t.executionMedia || {}),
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
            const html = pendingImageCard(statusText(`${label} 已等待 ${seconds} 秒`));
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
          editInstruction: t.editInstruction,
          routePrompt: t.routePrompt,
          originalPrompt: t.originalPrompt,
          resolvedGoal: t.resolvedGoal,
          taskState: t.taskState,
          childJobId: t.clientJobId,
          submissionId: t.submissionId || '',
        });
        const E = prepared.prompt,
          g = prepared.styledPrompt,
          u = prepared.payload,
          materializedDispatchContract = prepared.dispatchContract;
        const q = {};
        let p = "",
          completionJobId = "",
          A = new Set(),
          durableHandoffDone = !1;
        const completeDurableHandoff = () => {
          if (durableHandoffDone) return;
          durableHandoffDone = !0;
          try {
            t.onDurableHandoff?.();
          } catch (e) {
            console.warn("durable image handoff callback failed", e);
          }
        };
        let interfaceCompleted = !1;
        const notifyInterfaceCompleted = () => {
          if (interfaceCompleted) return;
          interfaceCompleted = !0;
          try {
            t.onInterfaceCompleted?.({
              sessionId: n,
              submissionId: t.submissionId || "",
              jobId: completionJobId || p,
              managedJobId: p,
              jobKind: "image",
            });
          } catch (e) {
            console.warn("durable image completion callback failed", e);
          }
        };
        try {
          const {
            mode: productMode,
            files: F,
            masks: M,
            imageContext: I,
            imageContextText: S,
            usesPriorInput: h,
            isReferenceGeneration: isRefGen,
            selectedIndexes = [],
          } = prepared;
          const requiresImageEdit = productMode === 'edit_image';

          let x;
          const R = t.replaceAssistantIndex,
            clientImageJobId = prepared.jobId || t.clientJobId || makeClientImageJobId();
          completionJobId = clientImageJobId;
          if (
            (c &&
              ((c.imageContext = S),
              (c.jobId = clientImageJobId),
              persistSessionDisplay(n)),
            n === state.activeSessionId && d?.isConnected &&
              !shouldSuppressRunUi(n, a.token) &&
              (clearPendingFeedback?.(d),
              clearReasoning?.(d),
              (d.dataset.jobId = clientImageJobId),
              setImageContext(d, I)),
            (!requiresImageEdit && startImageGenerationStatus()),
            requiresImageEdit)
          ) {
            const e = clientImageJobId;
            (addActiveRunJob(n, "image", e),
              A.add(e),
              state.followingImageJobs.add(e));
            const durableImageJob = {
                id: e,
                prompt: g,
                payload: u,
                mode: "edit_image",
                requestPurpose: "final_execution",
                dispatchContract: materializedDispatchContract,
                bindingEvidence: executionBindingEvidence,
                imageContext: I,
                startedAt: Date.now(),
                displayItemId: c?.id || "",
                responseIndex:
                  "" !== c?.responseIndex && void 0 !== c?.responseIndex
                    ? c.responseIndex
                    : R,
                liveItemRawText: c?.rawText || "",
                submissionId: t.submissionId || "",
              },
              savedImageJob = t.skipDurableSnapshot ? durableImageJob : saveDurableImageJob(durableImageJob);
            if (!t.skipDurableSnapshot && !isRecoverableJobSnapshot(savedImageJob, durableImageJob)) {
              clearDurableImageJob();
              throw new Error(
                "\u65e0\u6cd5\u4fdd\u5b58\u5b8c\u6574\u7684\u56fe\u7247\u4efb\u52a1\u6062\u590d\u6570\u636e\uff0c\u672a\u5411\u4e0a\u6e38\u53d1\u9001\u8bf7\u6c42\u3002\u8bf7\u6e05\u7406\u6d4f\u89c8\u5668\u5b58\u50a8\u7a7a\u95f4\u540e\u91cd\u8bd5",
              );
            }
            completeDurableHandoff();
            T = performance.now();
            const i = await startImageGenerationJob(u, s, e, {
              mode: "edit_image",
              requestPurpose: "final_execution",
              dispatchContract: materializedDispatchContract,
              bindingEvidence: executionBindingEvidence,
              submissionId: t.submissionId || "",
              files: F,
              masks: M,
              signal: a.abortController.signal,
              headers: q,
              sessionId: n,
              onUploadProgress: (e) => {
                if (!imageStatusPhase.beginUpload() || shouldSuppressRunUi(n, a.token)) return;
                const t = statusText(`正在上传图片 ${e}%`);
                n === state.activeSessionId && d?.isConnected &&
                  updateMessage(d, pendingImageCard(t), {
                    html: !0,
                    rawText: t,
                    skipSave: !0,
                  });
                updateLiveDisplay(n, c, "assistant", pendingImageCard(t), {
                  html: !0,
                  rawText: t,
                  pending: !0,
                  runToken: a.token,
                  noScroll: !shouldFollowScroll(),
                });
              },
            });
            startImageGenerationStatus();
            (t.skipDurableSnapshot || saveDurableImageJob({
              id: i.id,
              prompt: g,
              payload: u,
              mode: "edit_image",
              requestPurpose: "final_execution",
              dispatchContract: materializedDispatchContract,
              bindingEvidence: executionBindingEvidence,
              imageContext: I,
              startedAt: i.createdAt || Date.now(),
              displayItemId: c?.id || "",
              responseIndex:
                "" !== c?.responseIndex && void 0 !== c?.responseIndex
                  ? c.responseIndex
                  : R,
              liveItemRawText: c?.rawText || "",
              submissionId: t.submissionId || "",
            }),
              (p = i.id),
              addActiveRunJob(n, "image", i.id),
              A.add(i.id),
              state.followingImageJobs.add(i.id),
              (x = await waitImageGenerationJob(i.id, () => {}, {
                signal: a.abortController.signal,
              })));
          } else {
            const e = clientImageJobId;
            (addActiveRunJob(n, "image", e),
              A.add(e),
              state.followingImageJobs.add(e));
            dispatchContract.assertPayloadMatchesDispatchContract(materializedDispatchContract, {
               payload: u,
               mode: "image",
               files: [],
               masks: [],
               bindingEvidence: executionBindingEvidence,
             });
             const durableImageJob = {
                id: e,
                prompt: g,
                payload: u,
                mode: "image",
                requestPurpose: "final_execution",
                dispatchContract: materializedDispatchContract,
                bindingEvidence: executionBindingEvidence,
                imageContext: I,
                startedAt: Date.now(),
                displayItemId: c?.id || "",
                responseIndex:
                  "" !== c?.responseIndex && void 0 !== c?.responseIndex
                    ? c.responseIndex
                    : R,
                liveItemRawText: c?.rawText || "",
                submissionId: t.submissionId || "",
              },
              savedImageJob = t.skipDurableSnapshot ? durableImageJob : saveDurableImageJob(durableImageJob);
            if (!t.skipDurableSnapshot && !isRecoverableJobSnapshot(savedImageJob, durableImageJob)) {
              clearDurableImageJob();
              throw new Error(
                "\u65e0\u6cd5\u4fdd\u5b58\u5b8c\u6574\u7684\u56fe\u7247\u4efb\u52a1\u6062\u590d\u6570\u636e\uff0c\u672a\u5411\u4e0a\u6e38\u53d1\u9001\u8bf7\u6c42\u3002\u8bf7\u6e05\u7406\u6d4f\u89c8\u5668\u5b58\u50a8\u7a7a\u95f4\u540e\u91cd\u8bd5",
              );
            }
            completeDurableHandoff();
            T = performance.now();
            startImageGenerationStatus();
            const imageJob = await startImageGenerationJob(u, s, e, {
              requestPurpose: "final_execution",
              dispatchContract: materializedDispatchContract,
              bindingEvidence: executionBindingEvidence,
              submissionId: t.submissionId || "",
              signal: a.abortController.signal,
              headers: q,
              sessionId: n,
            });
            (t.skipDurableSnapshot || saveDurableImageJob({
              id: imageJob.id,
              prompt: g,
              payload: u,
              mode: "image",
              requestPurpose: "final_execution",
              dispatchContract: materializedDispatchContract,
              bindingEvidence: executionBindingEvidence,
              imageContext: I,
              startedAt: imageJob.createdAt || Date.now(),
              displayItemId: c?.id || "",
              responseIndex:
                "" !== c?.responseIndex && void 0 !== c?.responseIndex
                  ? c.responseIndex
                  : R,
              liveItemRawText: c?.rawText || "",
              submissionId: durableImageJob.submissionId || "",
            }),
              (p = imageJob.id),
              addActiveRunJob(n, "image", imageJob.id),
              A.add(imageJob.id),
              state.followingImageJobs.add(imageJob.id),
              (x = await waitImageGenerationJob(imageJob.id, () => {}, {
                signal: a.abortController.signal,
              })));
          }
          serverJobTerminal = !!x && (x.status === 'done' || x.status === 'completed');
          const C =
              h && selectedIndexes.length
                ? normalizeLastGeneratedImage(i.lastGeneratedImage)
                : null,
            v = formatElapsed(jobDurationMs(x) ?? performance.now() - (T || r)),
            b = await imageResultToHtml(x, v, {
              prompt: E,
              routePrompt: t.originalPrompt || I.routePrompt || "",
              resolvedGoal: I.resolvedGoal || t.resolvedGoal || E,
              taskState: I.taskState || t.taskState || null,
              sessionId: n,
              headers: q,
            });
          if (h && selectedIndexes.length)
            mergeSelectedGeneratedImages(n, selectedIndexes, E, C);
          (h || (!isRefGen && "edit_image" === I.mode)) &&
            (b.html = b.html.replace(
              "生成完成",
              h ? "基于上一张图修改完成" : "图片修改完成",
            ));
          const w = window.ChatUIServices?.images?.buildImageCompletionMessage
            ? window.ChatUIServices.images.buildImageCompletionMessage({
                prompt: E,
                mode: h || (!isRefGen && "edit_image" === I.mode) ? "edit_image" : "image",
              })
            : h
              ? `[图片编辑完成] ${E}`
              : `[图片生成完成] ${E}`;
          const childResultImageContext = b.imageContext
              ? normalizeImageContextForStorage({
                  ...b.imageContext,
                  mode: h || (!isRefGen && "edit_image" === I.mode) ? "edit_image" : "image",
                  target: "previous",
                  usePreviousImage: !0,
                })
              : I;
          const resultImageContext = childResultImageContext;
          const resultHtml = b.html;
          const resultRaw = b.raw;
          const resultMetaText = b.metaText || `RT ${v}`;
          const resultImageContextText = JSON.stringify(resultImageContext);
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
          const imageUserIndex = Number.isFinite(t.replaceAssistantIndex)
            ? Math.max(0, t.replaceAssistantIndex - 1)
            : completionMessages.length - (t.userAlreadyAdded ? 1 : 0);
          const imageUser = completionMessages[imageUserIndex]?.role === 'user'
            ? completionMessages[imageUserIndex]
            : completionMessages.find(message => message?.role === 'user' && String(message?.id || '') === String(t.userMessageId || '')) || null;
          const imageIdentityApi = root?.ChatUIAppSessionPersistence || {};
          const imageAssistantIdentityBase = imageIdentityApi.createMessageTurnIdentity?.({
            sessionId: n,
            submissionId: t.submissionId || p || `image-${imageUserIndex}`,
            role: 'assistant',
            sequence: Number.isFinite(t.replaceAssistantIndex) ? t.replaceAssistantIndex : completionMessages.length,
          }) || {
            id: `message:${n}:${t.submissionId || p || imageUserIndex}:assistant`,
            turnId: imageUser?.turnId || `turn:${n}:${t.submissionId || p || imageUserIndex}`,
          };
          const imageAssistantIdentity = {
            ...imageAssistantIdentityBase,
            ...(imageUser?.id ? { replyToMessageId: imageUser.id } : {}),
          };
          if (c) {
            c.messageId ||= imageAssistantIdentity.id;
            c.turnId ||= imageAssistantIdentity.turnId;
            c.replyToMessageId ||= imageAssistantIdentity.replyToMessageId || '';
          }
          if (n === state.activeSessionId) {
            const s = Number.isFinite(t.replaceAssistantIndex)
              ? t.replaceAssistantIndex
              : completionMessages.length;
            (c &&
              updateSessionDisplayItem(n, c, "assistant", b.html, {
                html: !0,
                rawText: `${b.raw}\n耗时：${v}`,
                pending: !1,
                responseIndex: s,
                imageContext: resultImageContextText,
                metaText: b.metaText || `RT ${v}`,
              }),
              n === state.activeSessionId && d?.isConnected
                ? (updateMessage(d, b.html, {
                    html: !0,
                    preserveLiveMedia: !0,
                    rawText: `${b.raw}\n耗时：${v}`,
                    responseIndex: s,
                    metaText: b.metaText || `RT ${v}`,
                  }),
                  setImageContext(d, resultImageContext))
                : c
                  ? c
                  : appendSessionDisplayMessage(n, "assistant", b.html, {
                    html: !0,
                    rawText: `${b.raw}\n耗时：${v}`,
                    pending: !1,
                    responseIndex: s,
                    imageContext: resultImageContextText,
                    metaText: b.metaText || `RT ${v}`,
                  }),
              t.userAlreadyAdded ||
                completionMessages.push({
                  role: "user",
                  content: t.originalPrompt || e,
                  rawText: t.originalPrompt || e,
                  messageIndex: completionMessages.length,
                }),
              Number.isFinite(t.replaceAssistantIndex) &&
              "assistant" === completionMessages[t.replaceAssistantIndex]?.role
                ? (completionMessages[t.replaceAssistantIndex] = {
                    ...completionMessages[t.replaceAssistantIndex],
                    role: "assistant",
                    ...imageAssistantIdentity,
                    content: w,
                    html: b.html,
                    rawText: `${b.raw}\n耗时：${v}`,
                    responseIndex: t.replaceAssistantIndex,
                    messageId: imageAssistantIdentity.id,
                    turnId: imageAssistantIdentity.turnId,
                    replyToMessageId: imageAssistantIdentity.replyToMessageId || '',
                    imageContext: resultImageContextText,
                    kind: I.mode,
                    imageJobId: p || "",
                    displayItemId: c?.id || "",
                    metaText: b.metaText || `RT ${v}`,
                  })
                : Number.isFinite(t.replaceAssistantIndex)
                  ? completionMessages.splice(t.replaceAssistantIndex, 0, {
                      role: "assistant",
                      ...imageAssistantIdentity,
                      content: w,
                      html: b.html,
                      rawText: `${b.raw}\n耗时：${v}`,
                      responseIndex: t.replaceAssistantIndex,
                      imageContext: resultImageContextText,
                      kind: I.mode,
                      imageJobId: p || "",
                      displayItemId: c?.id || "",
                      metaText: b.metaText || `RT ${v}`,
                    })
                  : completionMessages.push({
                      role: "assistant",
                      content: w,
                      html: b.html,
                      rawText: `${b.raw}\n耗时：${v}`,
                      responseIndex: Number.isFinite(t.replaceAssistantIndex)
                        ? t.replaceAssistantIndex
                        : completionMessages.length,
                      imageContext: resultImageContextText,
                      kind: I.mode,
                      imageJobId: p || "",
                      displayItemId: c?.id || "",
                      metaText: b.metaText || `RT ${v}`,
                    }),
              await saveSessionMessages(n, completionMessages),
              c &&
                updateSessionDisplayItem(n, c, "assistant", b.html, {
                  html: !0,
                  rawText: `${b.raw}\n耗时：${v}`,
                  pending: !1,
                  responseIndex: Number.isFinite(t.replaceAssistantIndex)
                    ? t.replaceAssistantIndex
                    : s,
                  imageContext: resultImageContextText,
                  metaText: b.metaText || `RT ${v}`,
                }),
              c &&
                updateLiveDisplay(n, c, "assistant", b.html, {
                  html: !0,
                  rawText: `${b.raw}\n耗时：${v}`,
                  pending: !1,
                  responseIndex: Number.isFinite(t.replaceAssistantIndex)
                    ? t.replaceAssistantIndex
                    : s,
                  imageContext: resultImageContextText,
                  metaText: b.metaText || `RT ${v}`,
                  noScroll: !0,
                  preserveLiveMedia: !0,
                }),
              renderCompletionAfterCommit());
          } else
            (t.userAlreadyAdded ||
              completionMessages.push({
                role: "user",
                content: t.originalPrompt || e,
                rawText: t.originalPrompt || e,
                messageIndex: completionMessages.length,
                ...(imageIdentityApi.createMessageTurnIdentity?.({ sessionId: n, submissionId: t.submissionId || p || `image-${completionMessages.length}`, role: 'user', sequence: completionMessages.length }) || {}),
              }),
              completionMessages.push({
                role: "assistant",
                ...imageAssistantIdentity,
                content: w,
                html: b.html,
                rawText: `${b.raw}\n耗时：${v}`,
                responseIndex: Number.isFinite(t.replaceAssistantIndex)
                  ? t.replaceAssistantIndex
                  : completionMessages.length,
                imageContext: resultImageContextText,
                kind: I.mode,
                metaText: b.metaText || `RT ${v}`,
              }),
              await saveSessionMessages(n, completionMessages),
              replaceLastSessionDisplayMessage(n, "assistant", b.html, {
                html: !0,
                rawText: `${b.raw}\n耗时：${v}`,
                imageContext: resultImageContextText,
                metaText: b.metaText || `RT ${v}`,
              }));
          const completedIndex = Number.isFinite(t.replaceAssistantIndex)
            ? t.replaceAssistantIndex
            : Number(c?.responseIndex);
          reconcileSuccessfulImageResult(
            n,
            c,
            {
              id: p,
              displayItemId: c?.id || "",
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
          const rejectedBeforeJob = !p && statusCode >= 400 && statusCode < 500;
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
            if (!c) throw e;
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
          (p && serverJobTerminal ? releaseTerminalServerJob(p) : Promise.resolve(),
            A.forEach((e) => state.followingImageJobs.delete(e)),
            p && state.followingImageJobs.delete(p),
            l && clearInterval(l));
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
