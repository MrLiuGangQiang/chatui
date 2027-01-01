(function initChatUIAppSubmitWorkflow(root) {
  // Intentionally not strict: submit body is migrated from app.js and resolved through a deps scope.
  const sessionPersistence = root?.ChatUIAppSessionPersistence
    || (typeof require === 'function' ? require('./session-persistence') : {});
  const submitWorkflowPolicy = root?.[Symbol.for('chatui.module-registry.v1')]?.get('submitWorkflowPolicy')
    || (typeof require === 'function' ? require('./submit-workflow-policy') : {});
  const {
    parseOptionalMessageIndex,
    resolveSubmitResponseIndex,
  } = submitWorkflowPolicy;
  const executionStatus = root?.[Symbol.for('chatui.module-registry.v1')]?.get('executionStatus')
    || (typeof require === 'function' ? require('./execution-status') : {});
  function removeEditableTurnResponseNodes(userNode = null) {
    const parent = userNode?.parentNode;
    if (!parent) return 0;
    let removed = 0;
    let node = userNode.nextElementSibling;
    while (node && !node.classList?.contains('user')) {
      const next = node.nextElementSibling;
      if (node.classList?.contains('assistant') || node.classList?.contains('error')) {
        node.remove?.();
        removed += 1;
      }
      node = next;
    }
    return removed;
  }

  function createSubmitWorkflow(deps = {}) {
    if (!deps.state) throw new Error('state is required');
    const submitHelpers = root?.ChatUISubmitWorkflowHelpers
      || (typeof require === 'function' ? require('./submit-workflow.helpers') : {});
    const jobLifecycle = root?.ChatUIAppJobWorkflow || {};
    const getPreviousImageAttachments = deps.getPreviousImageAttachments || root?.getPreviousImageAttachments;
    const restoreUserAttachmentsFromContext = deps.restoreUserAttachmentsFromContext || root?.restoreUserAttachmentsFromContext;
    const taskEvents = deps.taskEvents || root?.ChatUICore?.taskState?.TASK_EVENTS || {};
    // A submit must claim its session before any asynchronous preparation. The
    // persisted recovery flow can otherwise race a second form submit and start
    // another request for the same user message.
    const inFlightSubmitSessions = new Set();
    const runtimeGuard = typeof deps.ensureRuntimeCurrent === 'function'
      ? deps.ensureRuntimeCurrent
      : async () => true;
    const emitTaskEvent = (sessionId, type, details = {}) => type
      ? deps.dispatchTaskEvent?.(sessionId, { type, ...details })
      : null;
    const finishSessionTask = deps.finishSessionTask || ((sessionId, options = {}) => {
      options.stopSlowNotice?.();
      deps.setSessionBusy?.(sessionId, false);
      if (options.run) deps.clearActiveRun?.(sessionId, options.run);
      deps.updateSendAvailability?.();
      if (options.focusPrompt) deps.$?.('prompt')?.focus?.();
    });

    function loadPendingSubmit(sessionId = deps.state?.activeSessionId || '') {
      return jobLifecycle.loadPendingSubmit?.(sessionId, { storage: root.localStorage }) || null;
    }

    function savePendingSubmit(sessionId = '', value = {}) {
      if (deps.state.disposedSessionIds?.has?.(sessionId)) return false;
      try {
        if (typeof jobLifecycle.savePendingSubmit !== 'function') return false;
        return jobLifecycle.savePendingSubmit(sessionId, value, {
          storage: root.localStorage,
          isSessionDisposed: id => deps.state.disposedSessionIds?.has?.(id),
        }) !== false;
      } catch (err) {
        console.warn('save pending submit failed', err);
        return false;
      }
    }

    function clearPendingSubmit(sessionId = deps.state?.activeSessionId || '') {
      try { root?.ChatUIAppJobWorkflow?.clearPendingSubmit?.(sessionId, { storage: root.localStorage }); } catch {}
    }

    // Legacy pending submissions without an Agent ownership marker cannot be
    // replayed safely. Durable Agent submissions are re-issued with the same
    // job id through resumePendingSubmit so the server can deduplicate them.
    function discardUndeliveredPendingSubmit(sessionId = deps.state?.activeSessionId || '') {
      const pending = loadPendingSubmit(sessionId);
      if (!pending) return null;
      const message = '上次任务尚未交给服务端，已停止自动重放以避免重复请求；如需继续请重新发送。';
      // Recovery has deliberately abandoned this pre-handoff submission. Publish
      // its terminal state before releasing the persisted owner so the canonical
      // task controls stop rendering the composer as an active/stop-able task.
      const submissionId = String(pending?.submissionId || pending?.taskId || '').trim();
      if (submissionId) emitTaskEvent(sessionId, taskEvents.TASK_FAILED, {
        submissionId,
        taskId: String(pending?.taskId || submissionId).trim(),
      });
      clearPendingSubmit(sessionId);

      const session = (Array.isArray(deps.state?.sessions) ? deps.state.sessions : [])
        .find(item => String(item?.id || '') === String(sessionId || '')) || null;
      const displayId = String(jobLifecycle.pendingSubmitDisplayId?.(pending) || pending.liveItemId || '');
      const displayItem = (session?.display || []).find(item => String(item?.id || '') === displayId)
        || (session?.display || []).find(item => item?.pending && String(item?.responseIndex || '') === String(pending.responseIndex || ''))
        || null;
      if (displayItem) {
        deps.updateSessionDisplayItem?.(sessionId, displayItem, 'assistant', message, {
          rawText: message, pending: false, responseIndex: displayItem.responseIndex,
        });
        if (String(sessionId || '') === String(deps.state?.activeSessionId || '')) {
          const node = deps.findMessageNodeByDisplayItem?.(displayItem);
          if (node?.isConnected) deps.updateMessage?.(node, message, { rawText: message, responseIndex: displayItem.responseIndex });
        }
        deps.persistSessionDisplay?.(sessionId);
      }
      if (String(sessionId || '') === String(deps.state?.activeSessionId || '')) deps.toast?.(message);
      return pending;
    }

    async function resumePendingSubmit(sessionId = deps.state?.activeSessionId || '') {
      const runs = root?.ChatUIApp?.runs || root?.ChatUIAppRuns || {};
      const resumeKey = runs.beginPendingSubmitResume?.(deps.state, sessionId);
      if (!resumeKey) return false;
      try {
        const pending = loadPendingSubmit(sessionId);
        if (!pending) return false;
        if (!(jobLifecycle.pendingSubmitHasRecoverableInput?.(pending) ?? !!(pending.promptText || pending.rawPromptText))) {
          clearPendingSubmit(sessionId);
          return false;
        }
        await onSubmit({ preventDefault() {}, __chatuiResumePendingSubmit: { ...pending, sessionId } });
        return true;
      } finally {
        runs.finishPendingSubmitResume?.(deps.state, sessionId);
        finishSessionTask(sessionId, { resumeKey });
      }
    }

    async function onSubmit(e, options = {}) {
      return runSubmit(e, options);
    }

    // Capture composer ownership before the first await. A pending submission
    // is its own draft and never inherits the active session's input.
    function captureSubmission(sessionId, pending) {
      const { state } = deps;
      const editIndex = parseOptionalMessageIndex(pending ? pending.editMessageIndex : state.editingIndex);
      const quote = pending ? submitHelpers.parseContextValue(pending.quoteContext)
        : editIndex === null ? deps.getQuotedMessage?.()
          : submitHelpers.parseContextValue(state.editingQuoteContext);
      const quotedMessage = quote && (!quote.sessionId || quote.sessionId === sessionId) ? quote : null;
      const files = pending ? [] : [...state.attachments];
      return {
        sessionId, editIndex, editNode: pending ? null : state.editingNode,
        submitMode: pending?.submitMode || state.mode, autoMode: state.autoMode,
        files, quotedMessage, quoteContext: submitHelpers.quoteContextJson(quotedMessage),
      };
    }

    function clearSubmittedDraft(draft, promptValue) {
      const { state } = deps;
      const { sessionId, files } = draft;
      const active = state.activeSessionId === sessionId;
      const session = state.sessions.find(item => item.id === sessionId);
      const prompt = active ? deps.$('prompt') : null;
      if ((active ? prompt.value : state.promptDrafts.get(sessionId)) === promptValue) {
        if (active) prompt.value = '';
        state.promptDrafts.set(sessionId, '');
        if (session) session.promptDraft = '';
      }
      const attachments = active ? state.attachments : state.attachmentDrafts?.get(sessionId);
      if (attachments?.length === files.length && files.every((file, i) => attachments[i] === file)) {
        deps.clearAttachments(sessionId);
      }
      if (draft.quotedMessage) deps.clearQuotedMessage?.(sessionId, draft.quotedMessage);
      if (active) deps.scheduleAutoResize();
    }

    async function runSubmit(e, options = {}) {
      with (deps) {

          e.preventDefault();
          const resumePendingSubmit=e?.__chatuiResumePendingSubmit||null,pendingActiveSubmit=resumePendingSubmit?null:loadPendingSubmit(state.activeSessionId);
          const submitSessionKey=String(resumePendingSubmit?.sessionId||state.activeSessionId||"");
          if(inFlightSubmitSessions.has(submitSessionKey)){
            const submitter=e?.submitter,isSendButton=submitter?.id==="sendBtn"||submitter?.closest?.("#sendBtn");
            if(isSendButton)return void await stopActiveRun(submitSessionKey);
            return;
          }
          inFlightSubmitSessions.add(submitSessionKey);
          let submitClaimReleased=!1;
          const releaseSubmitClaim=()=>{if(submitClaimReleased)return;submitClaimReleased=!0;inFlightSubmitSessions.delete(submitSessionKey)};
          if(!resumePendingSubmit&&(isSessionBusy(state.activeSessionId)||pendingActiveSubmit)){
            pendingActiveSubmit&&setSessionBusy(state.activeSessionId,!0);
            const t=e?.submitter,s=t?.id==="sendBtn"||t?.closest?.("#sendBtn");
            if(state.suppressNextSubmitStop){releaseSubmitClaim();return void(state.suppressNextSubmitStop=!1)}
            releaseSubmitClaim();return void(s?await stopActiveRun(state.activeSessionId):toast("当前正在处理，点击停止按钮可中断"))
          }
          if(!resumePendingSubmit&&hasPendingUploads()){releaseSubmitClaim();return updateSendAvailability(),void toast("文件还在处理中，请等待完成后再发送")}
          state.suppressNextSubmitStop=!1;
          const directPromptOverride=options?.promptOverride!==undefined&&options?.promptOverride!==null&&options?.promptOverride!==""?options.promptOverride:e?.__chatuiPromptOverride,rawPromptValue=String((directPromptOverride!==undefined&&directPromptOverride!==null&&directPromptOverride!==""?directPromptOverride:(resumePendingSubmit?.rawPromptText??resumePendingSubmit?.promptText??$("prompt").value))),messageSizeGuard=(root?.ChatUICorePreflightGuards||(typeof window!=='undefined'?window.ChatUICorePreflightGuards:null)||{}).validateMessageSize?.(rawPromptValue);if(messageSizeGuard&&!messageSizeGuard.ok){resumePendingSubmit&&clearPendingSubmit(resumePendingSubmit.sessionId||state.activeSessionId);toast(messageSizeGuard.message||"消息过长，请改为上传文本文件或分段发送");releaseSubmitClaim();return}const rawPromptText=rawPromptValue.trim();
          try { root?.ChatUIApp?.appContext?.getWorkflowModule?.('historyAnchorNav')?.cancelPendingJump?.({ clearSpacer: true }); } catch {}
          let promptText=rawPromptText;
          const resumeHasInput=jobLifecycle.pendingSubmitHasRecoverableInput?.(resumePendingSubmit)||!!(resumePendingSubmit&&(resumePendingSubmit.promptText||resumePendingSubmit.rawPromptText||resumePendingSubmit.imageContext||resumePendingSubmit.attachmentContext||Number(resumePendingSubmit.attachmentCount)>0));
          if(!promptText&&!state.attachments.length&&!resumeHasInput){releaseSubmitClaim();return}
          const draft = captureSubmission(submitSessionKey, resumePendingSubmit);
          const { sessionId, submitMode, quotedMessage, quoteContext, editIndex: initialEditMessageIndex } = draft;
          const isTargetActive = () => state.activeSessionId === sessionId;
          unlockDoneSound({userGesture:!resumePendingSubmit&&(e?.isTrusted===!0||root.navigator?.userActivation?.isActive===!0)});
          if(!(await runtimeGuard())){releaseSubmitClaim();return}
          saveConfig(!0);
          if (!state.sessions.some(item => item.id === sessionId)) { releaseSubmitClaim(); return; }
          const run = ensureActiveRun(sessionId);
          const submissionId = resumePendingSubmit?.submissionId || jobLifecycle.makeSubmissionId?.()
            || 'submit-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
          const startedAt = resumePendingSubmit?.startedAt || Date.now();
          const initialAttachmentCount = resumePendingSubmit
            ? Math.max(0, Number(resumePendingSubmit.attachmentCount) || 0) : draft.files.length;
          let attachments = draft.files.map(item => ({ ...item }));
          let activeJobId = '', activeJobKind = '', handoffCommitted = false, terminalCommitted = false;
          let attachmentRestoreFailure = null, assistantNode = null, liveItem = null;
          const submissionCancelled=()=>!!run.stopped||!!run.abortController?.signal?.aborted||!!state.disposedSessionIds?.has?.(sessionId)||!state.sessions?.some?.(item=>item.id===sessionId);
          const commitTerminalEvent=(type,details={})=>{if(!type||terminalCommitted)return!1;terminalCommitted=!0;emitTaskEvent(sessionId,type,details);return!0};
          try{
            if(!resumePendingSubmit&&!savePendingSubmit(sessionId,{submissionId,jobKind:"agent",stage:"accepted",promptText,rawPromptText,submitMode,quoteContext,userCommitted:!1,editExisting:initialEditMessageIndex!==null,editMessageIndex:initialEditMessageIndex,attachmentCount:initialAttachmentCount,startedAt})){clearActiveRun(sessionId,run);toast("无法保存任务恢复状态，请清理浏览器存储空间后重试");releaseSubmitClaim();return}
            emitTaskEvent(sessionId,taskEvents.TASK_ACCEPTED,{submissionId});
            emitTaskEvent(sessionId,taskEvents.ATTACHMENT_CAPTURE_STARTED,{submissionId});
            setSessionBusy(sessionId,!0);
            if(resumePendingSubmit?.attachmentContext){if(typeof restoreUserAttachmentsFromContext!=="function")attachmentRestoreFailure=new Error("附件恢复服务不可用");else try{attachments=await restoreUserAttachmentsFromContext(resumePendingSubmit.attachmentContext);if(initialAttachmentCount>0&&(!Array.isArray(attachments)||attachments.length<initialAttachmentCount))attachmentRestoreFailure=new Error("附件恢复结果不完整")}catch(err){console.warn("restore pending submit attachments failed",err);attachments=[];attachmentRestoreFailure=err}}
            else if(resumePendingSubmit?.imageContext){if(typeof restoreImageAttachmentsFromContext!=="function")attachmentRestoreFailure=new Error("图片恢复服务不可用");else try{attachments=await restoreImageAttachmentsFromContext(resumePendingSubmit.imageContext);if(initialAttachmentCount>0&&(!Array.isArray(attachments)||attachments.length<initialAttachmentCount))attachmentRestoreFailure=new Error("图片恢复结果不完整")}catch(err){console.warn("restore pending submit images failed",err);attachments=[];attachmentRestoreFailure=err}}
            await prepareUserAttachmentPreviews(attachments);
            const initialUploadedContext=await buildUploadedImageContext(rawPromptText,attachments),initialAttachmentContextValue=await buildUserAttachmentContext(rawPromptText,attachments),initialImageContext=resumePendingSubmit?.imageContext||(initialUploadedContext?JSON.stringify(initialUploadedContext):""),initialAttachmentContext=resumePendingSubmit?.attachmentContext||(initialAttachmentContextValue?JSON.stringify(initialAttachmentContextValue):"");
            if(submissionCancelled()){clearPendingSubmit(sessionId);return}
            const targetSession=state.sessions?.find?.(item=>item.id===sessionId);
            if(!targetSession){clearPendingSubmit(sessionId);return}
            const persistTargetMessages=async()=>isTargetActive()?await saveChatHistory():"function"==typeof saveSessionMessages?await saveSessionMessages(sessionId,targetSession.messages||[]):void 0;
            const persistPendingTerminalMessages=async()=>{try{return await persistTargetMessages()}catch(err){const failure=err instanceof Error?err:new Error(String(err));failure.preservePendingSubmit=!0;throw failure}};
            const resumedMessageIndex=parseOptionalMessageIndex(resumePendingSubmit?.messageIndex);
            let messageIndex=initialEditMessageIndex!==null?initialEditMessageIndex:resumedMessageIndex!==null?resumedMessageIndex:(targetSession.messages?.length || (isTargetActive() ? state.messages.length : 0)),resumeUserCommitted=resumePendingSubmit?jobLifecycle.isPendingSubmissionCommitted?.(targetSession.messages||[],resumePendingSubmit)!==!1:!1;
            const committedPendingMessage=resumePendingSubmit?jobLifecycle.findPendingSubmissionMessage?.(targetSession.messages||[],resumePendingSubmit):null;
            if(committedPendingMessage){const committedIndex=(targetSession.messages||[]).indexOf(committedPendingMessage);Number.isFinite(committedIndex)&&committedIndex>=0&&(messageIndex=committedIndex,resumeUserCommitted=!0)}
            const attachmentCaptureIncomplete=!!resumePendingSubmit&&initialAttachmentCount>0&&(!attachments.length||!!attachmentRestoreFailure);
            if(!savePendingSubmit(sessionId,{...resumePendingSubmit,submissionId,jobKind:"agent",stage:"captured",promptText,rawPromptText,submitMode,messageIndex,userCommitted:resumeUserCommitted,editExisting:initialEditMessageIndex!==null,editMessageIndex:initialEditMessageIndex,attachmentCount:initialAttachmentCount,quoteContext,imageContext:initialImageContext,attachmentContext:initialAttachmentContext,startedAt})){clearPendingSubmit(sessionId);toast("无法保存任务恢复状态，请清理浏览器存储空间后重试");return}
            emitTaskEvent(sessionId,taskEvents.ATTACHMENT_CAPTURED,{submissionId});
            const parseContextValue=submitHelpers.parseContextValue;
            let quotedImageContext=parseContextValue(quotedMessage?.imageContext);
            const inheritedQuotedImageContext=submitHelpers.inheritQuotedImageContext?.({
              quotedMessage,
              sessionMessages:isTargetActive()?state.messages:(targetSession?.messages||[]),
              parseContextValue,
            });
            if(inheritedQuotedImageContext) quotedImageContext=inheritedQuotedImageContext;
            let replacement = null, userNode = null, userDisplayItem = null, userMessageIdentity = null;
            if (initialEditMessageIndex !== null && !resumeUserCommitted) {
              if (!isTargetActive() || (draft.editNode && draft.editNode !== state.editingNode)) {
                throw new Error('编辑的会话已切换，未发送。请回到原会话重新编辑。');
              }
              replacement = applyPendingEdit(promptText, {
                submissionId, messageIndex: initialEditMessageIndex, node: draft.editNode, attachments,
                imageContext: initialImageContext, attachmentContext: initialAttachmentContext, quoteContext,
              });
              if (!replacement) throw new Error('找不到编辑的原消息，请重新选择后发送。');
              messageIndex = replacement.index;
              resumeUserCommitted = true;
            }
            if(replacement){const existingUser=(isTargetActive()?state.messages:targetSession.messages||[])[replacement.index];userMessageIdentity=existingUser?.id?{id:existingUser.id,turnId:existingUser.turnId||""}:null}
            if(!replacement&&(!resumePendingSubmit||!resumeUserCommitted)){
              const renderQuote = root?.withSentQuotePreview || (html => html);
              const userHtml = renderQuote(renderUserMessageWithAttachments(promptText,attachments), quoteContext);
              const rawText=buildUserMessageContent(promptText,attachments),apiContent=buildUserApiContent(promptText,attachments),identityApi=root?.ChatUIAppSessionPersistence||{},newIdentity=identityApi.createMessageTurnIdentity?.({sessionId,submissionId,role:"user",sequence:messageIndex})||{id:`message:${sessionId}:${submissionId}:user`,turnId:`turn:${sessionId}:${submissionId}`},message={role:"user",content:apiContent,html:userHtml,rawText,messageIndex,submissionId,...newIdentity};userMessageIdentity=newIdentity;
              quoteContext&&(message.quoteContext=quoteContext);initialImageContext&&(message.imageContext=initialImageContext);if(initialAttachmentContext){message.attachmentContext=initialAttachmentContext;try{const parsed=JSON.parse(initialAttachmentContext);message.content=parsed.content||apiContent}catch{}}
              if(isTargetActive()){state.messages.push(message);getActiveSession().messages=cloneMessageList(state.messages)}
              else targetSession.messages=cloneMessageList([...(targetSession.messages||[]),message]);
              userNode=isTargetActive()?addMessage("user",userHtml,{html:!0,rawText,messageIndex,messageId:newIdentity.id,turnId:newIdentity.turnId,quoteContext,imageContext:initialImageContext,attachmentContext:initialAttachmentContext}):null;
              userDisplayItem=appendSessionDisplayMessage(sessionId,"user",userHtml,{html:!0,rawText,messageIndex,messageId:newIdentity.id,turnId:newIdentity.turnId,quoteContext,imageContext:initialImageContext,attachmentContext:initialAttachmentContext});
              persistSessionDisplay(sessionId);
              if(userNode){userNode.__displayItem=userDisplayItem;userDisplayItem?.id&&(userNode.dataset.displayItemId=userDisplayItem.id);newIdentity.id&&(userNode.dataset.messageId=newIdentity.id);newIdentity.turnId&&(userNode.dataset.turnId=newIdentity.turnId);initialImageContext&&(userNode.dataset.imageContext=initialImageContext);initialAttachmentContext&&(userNode.dataset.attachmentContext=initialAttachmentContext)}
              await persistTargetMessages();resumeUserCommitted=!0
            }
            if(!userMessageIdentity){const committedMessages=isTargetActive()?state.messages:targetSession.messages||[],committedUser=committedMessages.find(message=>message?.role==="user"&&String(message?.submissionId||"")===String(submissionId))||committedMessages.find(message=>message?.role==="user"&&String(message?.messageIndex||"")===String(messageIndex))||null;userMessageIdentity=committedUser?.id?{id:committedUser.id,turnId:committedUser.turnId||""}:null}
            if(submissionCancelled()){clearPendingSubmit(sessionId);return}
            if (!resumePendingSubmit) clearSubmittedDraft(draft, rawPromptValue);
            if (replacement && isTargetActive() && state.editingNode === draft.editNode) {
              state.editingIndex=null;
              state.editingNode=null;
              state.editingQuoteContext="";
            }
            setSessionBusy(sessionId,!0);
            const sessionForReply=isTargetActive()?getActiveSession():targetSession;
            responseIndex=resolveSubmitResponseIndex({resumedResponseIndex:resumePendingSubmit?.responseIndex,replacementResponseIndex:replacement?.responseIndex,sessionMessageCount:sessionForReply?.messages?.length,stateMessageCount:isTargetActive()?state.messages?.length:0});
            const routingStatus=executionStatus.executionStageText?.("reading_context")||"正在读取当前对话上下文";
            if(resumePendingSubmit){
              const displayItems=sessionForReply?.display||[],pendingDisplayId=jobLifecycle.pendingSubmitDisplayId?.(resumePendingSubmit)||resumePendingSubmit.liveItemId||"";
              liveItem=(pendingDisplayId&&displayItems.find(item=>item.id===pendingDisplayId))||displayItems.find(item=>String(item.responseIndex||"")===String(responseIndex)&&item.pending)||null;
              if(!liveItem&&sessionForReply)liveItem=appendSessionDisplayMessage(sessionId,"assistant",pendingFeedbackHtml(routingStatus),{html:!0,rawText:routingStatus,pending:!0,responseIndex,id:pendingDisplayId});
              else if(liveItem)updateSessionDisplayItem(sessionId,liveItem,"assistant",pendingFeedbackHtml(routingStatus),{html:!0,rawText:routingStatus,pending:!0,responseIndex});
              assistantNode=isTargetActive()&&liveItem&&typeof findMessageNodeByDisplayItem==="function"?findMessageNodeByDisplayItem(liveItem):null;
              if(!assistantNode&&isTargetActive()){
                assistantNode=addMessage("assistant",pendingFeedbackHtml(routingStatus),{html:!0,rawText:routingStatus,skipSave:!0,responseIndex});
                const anchor=[...$("messages").querySelectorAll(".message")].find(node=>node!==assistantNode&&Number(node.classList.contains("user")?node.dataset.messageIndex:node.dataset.responseIndex)>Number(responseIndex));
                anchor?.parentNode?.insertBefore(assistantNode,anchor);
              }
              assistantNode&&(assistantNode.__displayItem=liveItem,liveItem?.id&&(assistantNode.dataset.displayItemId=liveItem.id),assistantNode.dataset.responseIndex=String(responseIndex),updateMessage(assistantNode,pendingFeedbackHtml(routingStatus),{html:!0,rawText:routingStatus,responseIndex,skipSave:!0,noScroll:!0}));
            }
            else if(replacement){const sessionRecord=isTargetActive()?getActiveSession():targetSession,replacementUser=(isTargetActive()?state.messages:sessionRecord?.messages||[])[replacement.index]||null,nextUserIndex=(isTargetActive()?state.messages:sessionRecord?.messages||[]).findIndex((message,index)=>index>replacement.index&&message?.role==="user");if(sessionRecord&&typeof sessionPersistence.removeAssistantDisplayItemsForTurn==="function"){sessionRecord.display=sessionPersistence.removeAssistantDisplayItemsForTurn(sessionRecord.display||[],{userIndex:replacement.index,nextUserIndex,userMessageId:replacementUser?.id||"",userTurnId:replacementUser?.turnId||""});persistSessionDisplay(sessionId)}removeEditableTurnResponseNodes(replacement.node);replacement.responseNode=null;const prepared=prepareReplacementResponse(replacement,sessionId,routingStatus);assistantNode=prepared.node;liveItem=prepared.liveItem;if(typeof replaceSessionMessages==="function")await replaceSessionMessages(sessionId,state.messages,{lastGeneratedImage:null});else await persistTargetMessages()}
            else {
              const displayItems=sessionForReply?.display||[],pendingDisplayId=jobLifecycle.pendingSubmitDisplayId?.({submissionId})||"";
              liveItem=(pendingDisplayId&&displayItems.find(item=>item.id===pendingDisplayId&&item.pending))||null;
              assistantNode=isTargetActive()&&liveItem&&typeof findMessageNodeByDisplayItem==="function"?findMessageNodeByDisplayItem(liveItem):null;
              if(!assistantNode&&isTargetActive())assistantNode=addMessage("assistant",pendingFeedbackHtml(routingStatus),{html:!0,rawText:routingStatus,skipSave:!0,responseIndex});
              if(sessionForReply){
                if(liveItem)updateSessionDisplayItem(sessionId,liveItem,"assistant",pendingFeedbackHtml(routingStatus),{html:!0,rawText:routingStatus,pending:!0,responseIndex});
                else liveItem=appendSessionDisplayMessage(sessionId,"assistant",pendingFeedbackHtml(routingStatus),{html:!0,rawText:routingStatus,pending:!0,responseIndex,id:pendingDisplayId});
                assistantNode&&(assistantNode.__displayItem=liveItem,liveItem?.id&&(assistantNode.dataset.displayItemId=liveItem.id),assistantNode.dataset.responseIndex=String(responseIndex),updateMessage(assistantNode,pendingFeedbackHtml(routingStatus),{html:!0,rawText:routingStatus,responseIndex,skipSave:!0,noScroll:!0}));
              }
            }
            if(userNode&&userDisplayItem&&typeof insertMessageNodeAtDisplayPosition==="function")insertMessageNodeAtDisplayPosition(userNode,userDisplayItem);
            if(!savePendingSubmit(sessionId,{...(resumePendingSubmit?.jobId?{jobId:resumePendingSubmit.jobId}:{}),submissionId,jobKind:"agent",stage:"preparing",promptText,rawPromptText,submitMode,messageIndex,responseIndex,userCommitted:resumeUserCommitted,editExisting:initialEditMessageIndex!==null,editMessageIndex:initialEditMessageIndex,attachmentCount:initialAttachmentCount,liveItemId:liveItem?.id||"",userDisplayItemId:userDisplayItem?.id||resumePendingSubmit?.userDisplayItemId||"",quoteContext,imageContext:initialImageContext,attachmentContext:initialAttachmentContext,startedAt}))throw new Error("无法保存任务恢复状态，请清理浏览器存储空间后重试");
            emitTaskEvent(sessionId,taskEvents.ROUTING_STARTED,{submissionId});
            const finishPreflightReply=async(text,meta={})=>{
              const displayContent=String(text??"");
              const rawText=String(meta.rawText??displayContent);
              const isHtml=meta.html===!0;
              const identityApi=root?.ChatUIAppSessionPersistence||{},replyIdentity=identityApi.createMessageTurnIdentity?.({sessionId,submissionId,role:"assistant",sequence:responseIndex})||{id:"message:"+sessionId+":"+submissionId+":assistant",turnId:userMessageIdentity?.turnId||"turn:"+sessionId+":"+submissionId},msg={role:"assistant",content:rawText,rawText,responseIndex,submissionId,...replyIdentity,...userMessageIdentity?.id?{replyToMessageId:userMessageIdentity.id}:{},...isHtml?{html:displayContent}:{}};
              if(assistantNode?.isConnected){
                delete assistantNode.dataset.jobId;
                typeof updateMessage==="function"&&updateMessage(assistantNode,displayContent,{html:isHtml,rawText,responseIndex,metaText:meta.metaText||""});
              }
              if(liveItem){
                delete liveItem.jobId;
                if(typeof updateSessionDisplayItem==="function")updateSessionDisplayItem(sessionId,liveItem,"assistant",displayContent,{html:isHtml,rawText,pending:!1,responseIndex,metaText:meta.metaText||""});
                else{liveItem.content=rawText;liveItem.rawText=rawText;liveItem.html=isHtml?displayContent:"";liveItem.pending=!1;persistSessionDisplay(sessionId)}
              }
              if(isTargetActive()){state.messages.push(msg);sessionForReply&&(sessionForReply.messages=cloneMessageList(state.messages))}
              else targetSession.messages=cloneMessageList([...(targetSession.messages||[]),msg]);
              await persistPendingTerminalMessages();
              commitTerminalEvent(meta.terminalEvent||taskEvents.TASK_COMPLETED_COMMITTED,{submissionId,...meta.error?{error:meta.error}:{}});
              clearPendingSubmit(sessionId);
              saveSessionsMeta?.();
              return true
            };
            if(attachmentCaptureIncomplete)return finishPreflightReply("页面刷新后未能完整恢复原始附件。为避免模型在缺少资源时继续执行，请重新上传附件后再试。",{metaText:"未发送到模型"});
            const preflightText=String(promptText||"").trim(),preflightGuard=root?.ChatUICorePreflightGuards||window.ChatUICorePreflightGuards||{};
            const preflightDecision = preflightGuard.buildPreflightDecision?.({
              input: preflightText, attachments, config: deps.getConfig?.() || {},
            });
            if (preflightDecision?.action === 'reply') return finishPreflightReply(preflightDecision.message, { metaText: preflightDecision.metaText });
            if(submissionCancelled()){clearPendingSubmit(sessionId);return}
            if(typeof deps.agentWorkflow?.runAgent!=="function"){
              const error=new Error("智能处理服务不可用，请刷新页面后重试");
              error.code="AGENT_WORKFLOW_UNAVAILABLE";
              throw error
            }

            if(submissionCancelled()){clearPendingSubmit(sessionId);return}

            const resumedAgentJobId=resumePendingSubmit?.jobKind==="agent"&&/^agentjob-/.test(String(resumePendingSubmit?.jobId||""))
              ?String(resumePendingSubmit.jobId)
              :"";
            const preparedAgentJobId=resumedAgentJobId||(typeof makeClientAgentJobId==="function"
              ?makeClientAgentJobId()
              :`agentjob-${Date.now().toString(36).slice(-6)}${Math.random().toString(36).slice(2,6)}`);
            const agentResponseIndex=replacement?.responseIndex??responseIndex;
            const nextPendingSubmit={
              ...(loadPendingSubmit(sessionId)||{}),
              submissionId,
              jobId:preparedAgentJobId,
              jobKind:"agent",
              stage:"handoff",
              promptText,
              rawPromptText,
              submitMode,
              messageIndex,
              responseIndex:agentResponseIndex,
              userCommitted:true,
              liveItemId:liveItem?.id||"",
              userDisplayItemId:userDisplayItem?.id||resumePendingSubmit?.userDisplayItemId||"",
              quoteContext,
              imageContext:initialImageContext,
              attachmentContext:initialAttachmentContext,
              attachmentCount:initialAttachmentCount,
              startedAt
            };
            if(!savePendingSubmit(sessionId,nextPendingSubmit))throw new Error("无法保存任务恢复状态，请清理浏览器存储空间后重试");
            activeJobId=preparedAgentJobId;
            activeJobKind="agent";
            if(liveItem){liveItem.jobId="";liveItem.pending="1";liveItem.responseIndex=String(agentResponseIndex);liveItem.submissionId=submissionId}
            if(assistantNode?.dataset){delete assistantNode.dataset.jobId;assistantNode.dataset.responseIndex=String(agentResponseIndex)}
            if(typeof addActiveRunJob==="function")addActiveRunJob(sessionId,"agent",preparedAgentJobId);
            emitTaskEvent(sessionId,taskEvents.HANDOFF_PREPARED,{submissionId,jobId:activeJobId,jobKind:activeJobKind});
            if(typeof persistSessionDisplay==="function")persistSessionDisplay(sessionId);

            const completeAgentDurableHandoff=()=>{
              if(handoffCommitted)return false;
              handoffCommitted=!0;
              if(liveItem){liveItem.jobId=activeJobId;liveItem.pending="1";liveItem.responseIndex=String(agentResponseIndex);liveItem.submissionId=submissionId}
              if(assistantNode?.dataset){assistantNode.dataset.jobId=activeJobId;assistantNode.dataset.responseIndex=String(agentResponseIndex)}
              if(typeof persistSessionDisplay==="function")persistSessionDisplay(sessionId);
              emitTaskEvent(sessionId,taskEvents.HANDOFF_COMMITTED,{submissionId,jobId:activeJobId,jobKind:activeJobKind});
              clearPendingSubmit(sessionId);
              return true
            };
            const completeAgentInterfaceTask=()=>{
              if(!activeJobId||!activeJobKind)return false;
              if(!commitTerminalEvent(taskEvents.JOB_COMPLETED_COMMITTED,{submissionId,jobId:activeJobId,jobKind:activeJobKind}))return false;
              finishSessionTask(sessionId,{run});
              return true
            };

            const agentResult=await deps.agentWorkflow.runAgent({
              sessionId,
              jobId:preparedAgentJobId,
              submissionId,
              promptText,
              rawPromptText,
              attachments,
              mode:submitMode,
              autoMode:draft.autoMode,
              quotedAttachments:[],
              quotedImageContext:quotedImageContext||null,
              quotedMessage,
              currentUserMessageIndex:replacement?replacement.index:messageIndex,
              replacementIndex:replacement?replacement.index:null,
              responseIndex:agentResponseIndex,
              liveItem,
              assistantNode,
              userMessageId:userMessageIdentity?.id||"",
              turnId:userMessageIdentity?.turnId||"",
              runToken:run?.token||"",
              startedAt,
              onDurableHandoff:completeAgentDurableHandoff
            });
            completeAgentDurableHandoff();
            if(typeof clearAgentJob==="function")clearAgentJob(sessionId,preparedAgentJobId);
            completeAgentInterfaceTask();
            return agentResult;
          }catch(err){
            const preservePendingSubmit=root?.ChatUIAppJobWorkflow?.shouldPreservePendingSubmitOnError?.(err,state,run)||false,cancelled=submissionCancelled(),terminalBeforeError=terminalCommitted;
            if(!preservePendingSubmit){clearPendingSubmit(sessionId);if(!cancelled&&!terminalBeforeError){const failureEvent=handoffCommitted&&activeJobId?(err?.terminalJob?taskEvents.JOB_FAILED:taskEvents.JOB_RECOVERY_STARTED):taskEvents.TASK_FAILED;if(failureEvent===taskEvents.JOB_RECOVERY_STARTED){emitTaskEvent(sessionId,failureEvent,{submissionId,jobId:activeJobId,jobKind:activeJobKind,error:err});root.setTimeout?.(()=>deps.resumeSessionJobs?.(sessionId),0)}else commitTerminalEvent(failureEvent,{submissionId,jobId:activeJobId,jobKind:activeJobKind,error:err})}}
            !cancelled&&!preservePendingSubmit&&!terminalBeforeError&&showRunError(sessionId,err,liveItem,assistantNode)
          }finally{
            submissionCancelled()&&commitTerminalEvent(taskEvents.TASK_STOPPED,{submissionId,jobId:activeJobId,jobKind:activeJobKind});
            releaseSubmitClaim();
            finishSessionTask(sessionId,{run,focusPrompt:isTargetActive()})
          }

      }
    }

    return Object.freeze({ onSubmit, loadPendingSubmit, savePendingSubmit, clearPendingSubmit, discardUndeliveredPendingSubmit, resumePendingSubmit });
  }

    const api = Object.freeze({
      createSubmitWorkflow,
      parseOptionalMessageIndex,
      removeEditableTurnResponseNodes,
    });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ChatUIAppSubmitWorkflow = api;
  if (root?.window) root.window.ChatUIAppSubmitWorkflow = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
