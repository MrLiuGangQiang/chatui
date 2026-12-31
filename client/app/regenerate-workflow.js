(function initChatUIAppRegenerateWorkflow(root) {
  'use strict';

  const executionStatus = root?.[Symbol.for('chatui.module-registry.v1')]?.get('executionStatus')
    || (typeof require === 'function' ? require('./execution-status') : {});

  function createRegenerateWorkflow(deps = {}) {
    if (!deps.state) throw new Error('state is required');
    const submitHelpers = root?.ChatUISubmitWorkflowHelpers
      || (typeof require === 'function' ? require('./submit-workflow.helpers') : {});
    const directImageRoute = root?.[Symbol.for('chatui.module-registry.v1')]?.get('directImageRoute')
      || (typeof require === 'function' ? require('../core/direct-image-route') : {});
    const {
      state, isSessionBusy, findPreviousUserMessageNode, toast, ensureActiveRun,
      resetMessageActionStates, prepareRegeneratedResponse, getUserAttachmentContextFromNode,
      restoreUserAttachmentsFromContext, updateModeUi, warnMissingModel, isImageFile,
      sendImage, showRunError, resetActionButtonState, finishSessionTask,
      updateResumeStreamButton, getSubmitWorkflow,
      dispatchTaskEvent, makeClientImageJobId, resumeSessionJobs,
      replaceSessionMessages, updateMessage,
    } = deps;
    const window = root;
    const runtimeGuard = typeof deps.ensureRuntimeCurrent === 'function'
      ? deps.ensureRuntimeCurrent
      : async () => true;
    const taskEvents = deps.taskEvents || root?.ChatUICore?.taskState?.TASK_EVENTS || {};
    const jobLifecycle = deps.jobLifecycle || root?.ChatUIAppJobWorkflow || {};
    const replacementApi = deps.messageReplacement
      || root?.ChatUIAppSessionPersistence
      || (typeof require === 'function' ? require('./session-persistence') : {});
    const emitTaskEvent = (sessionId, type, details = {}) => type
      ? dispatchTaskEvent?.(sessionId, { type, ...details })
      : null;
    const stopWaitMs = Math.max(0, Number(deps.regenerateStopWaitMs ?? 2500) || 0);
    const stopWaitPollMs = Math.max(1, Number(deps.regenerateWaitPollMs ?? 50) || 50);
    const setTimeoutRef = deps.setTimeout || root?.setTimeout || setTimeout;

    async function waitForStoppingTask(sessionId) {
      const deadline = Date.now() + stopWaitMs;
      while (isSessionBusy(sessionId) && Date.now() < deadline) {
        const phase = state.taskStates?.get?.(sessionId)?.phase || '';
        if (phase !== 'stopping') return false;
        await new Promise(resolve => setTimeoutRef(resolve, stopWaitPollMs));
      }
      return !isSessionBusy(sessionId);
    }

    function createRegenerateTask({ sessionId, run, readPending }) {
      const submissionId = jobLifecycle.makeSubmissionId?.()
        || `submit-${Date.now().toString(36).slice(-6)}${Math.random().toString(36).slice(2, 6)}`;
      let jobId = '';
      let jobKind = '';
      let handoffCommitted = false;
      let terminalCommitted = false;
      const savePending = patch => getSubmitWorkflow().savePendingSubmit?.(sessionId, {
        ...(typeof readPending === 'function' ? readPending() : {}),
        submissionId,
        userCommitted: true,
        ...patch,
      }) !== false;
      const clearPending = () => getSubmitWorkflow().clearPendingSubmit?.(sessionId);
      const details = () => ({ submissionId, jobId, jobKind });
      const cancelled = () => run?.stopped === true || run?.abortController?.signal?.aborted === true;
      const commitTerminal = (type, payload = details()) => {
        if (!type || terminalCommitted) return false;
        terminalCommitted = true;
        emitTaskEvent(sessionId, type, payload);
        return true;
      };
      const commitHandoff = () => {
        if (handoffCommitted) return;
        handoffCommitted = true;
        emitTaskEvent(sessionId, taskEvents.HANDOFF_COMMITTED, details());
        clearPending();
      };

      const complete = (completion = {}) => {
        const completionSessionId = String(completion.sessionId || sessionId);
        const completionSubmissionId = String(completion.submissionId || submissionId);
        const completionJobId = String(completion.jobId || jobId);
        const completionJobKind = String(completion.jobKind || jobKind);
        if (
          completionSessionId !== String(sessionId)
          || completionSubmissionId !== String(submissionId)
          || completionJobId !== String(jobId)
          || completionJobKind !== String(jobKind)
        ) return false;
        if (terminalCommitted) return false;
        commitHandoff();
        if (!commitTerminal(taskEvents.JOB_COMPLETED_COMMITTED, details())) return false;
        finishSessionTask?.(sessionId, { run });
        return true;
      };

      const completePreflight = () => {
        if (handoffCommitted || !commitTerminal(taskEvents.TASK_COMPLETED_COMMITTED, details())) return false;
        clearPending();
        return true;
      };

      const interfaceCompleted = (completion = {}) => {
        if (!completion?.sessionId || !completion?.submissionId || !completion?.jobId || !completion?.jobKind) return false;
        return complete(completion);
      };

      return Object.freeze({
        submissionId,
        accept({ capture = false } = {}) {
          if (!savePending({ stage: 'accepted' })) throw new Error('无法保存任务恢复状态，请清理浏览器存储空间后重试');
          emitTaskEvent(sessionId, taskEvents.TASK_ACCEPTED, details());
          if (capture) emitTaskEvent(sessionId, taskEvents.ATTACHMENT_CAPTURE_STARTED, details());
        },
        captured() {
          emitTaskEvent(sessionId, taskEvents.ATTACHMENT_CAPTURED, details());
        },
        routing() {
          if (!savePending({ stage: 'routing' })) throw new Error('无法保存任务恢复状态，请清理浏览器存储空间后重试');
          emitTaskEvent(sessionId, taskEvents.ROUTING_STARTED, details());
        },
        prepareHandoff(kind, id) {
          jobKind = kind;
          jobId = String(id || '').trim();
          if (!jobId) throw new Error('无法创建任务恢复标识，请重试');
          if (!savePending({ stage: 'handoff', jobId, jobKind })) throw new Error('无法保存任务恢复状态，请清理浏览器存储空间后重试');
          emitTaskEvent(sessionId, taskEvents.HANDOFF_PREPARED, details());
          return jobId;
        },
        commitHandoff,
        complete,
        completePreflight,
        interfaceCompleted,
        fail(error) {
          const preserve = jobLifecycle.shouldPreservePendingSubmitOnError?.(error, state, run) || false;
          const terminalBeforeError = terminalCommitted;
          const cancelledBeforeError = cancelled();
          let failureEvent = null;
          if (!preserve && !terminalBeforeError) {
            clearPending();
            if (!cancelledBeforeError) {
              failureEvent = handoffCommitted && jobId
                ? (error?.terminalJob ? taskEvents.JOB_FAILED : taskEvents.JOB_RECOVERY_STARTED)
                : taskEvents.TASK_FAILED;
              if (failureEvent === taskEvents.JOB_RECOVERY_STARTED) {
                emitTaskEvent(sessionId, failureEvent, { ...details(), error });
                root.setTimeout?.(() => resumeSessionJobs?.(sessionId), 0);
              } else {
                commitTerminal(failureEvent, { ...details(), error });
              }
            }
          }
          return { preserve, failureEvent, terminalBeforeError, cancelled: cancelledBeforeError };
        },
        stopped() {
          if (cancelled()) commitTerminal(taskEvents.TASK_STOPPED, details());
        },
      });
    }

    async function forceImageFromUserMessage(e){
      if(!(await runtimeGuard()))return;
      if(isSessionBusy(state.activeSessionId))return;
      const t=((e?.__chatuiRawText??e?.dataset.rawText)||"").trim();
      if(!t)return void toast("找不到这条消息内容，无法强制生图");
      let turn=replacementApi.resolveUserMessageTurn?.(state.messages,e?.dataset?.messageIndex,{rawText:t})||null,s=turn?.userIndex;
      if(!Number.isInteger(s)||s<0)return void toast("找不到这条消息上下文，无法强制生图");
      turn=replacementApi.ensureAssistantReplacementSlot?.(state.messages,turn,{responseIndex:String(turn.assistantIndex),replacing:!0})||turn;const n=turn.assistantIndex,a=state.activeSessionId,i=ensureActiveRun(a),o=e.nextElementSibling&&(e.nextElementSibling.classList?.contains("assistant")||e.nextElementSibling.classList?.contains("error"))?e.nextElementSibling:null,r=e.querySelector(".force-image-btn"),replayPrompt=t;
      resetMessageActionStates(o||e);r&&(r.classList.add("refreshing"),r.disabled=!0);
      const l=prepareRegeneratedResponse(e,o,a,n,executionStatus.operationStatusText?.("text_to_image","prepare")||"正在准备图片生成参数"),startedAt=Date.now();
      const task=createRegenerateTask({sessionId:a,run:i,readPending:()=>({promptText:replayPrompt,rawPromptText:t,submitMode:"image",messageIndex:s,responseIndex:n,liveItemId:l.liveItem?.id||"",userDisplayItemId:e?.dataset?.displayItemId||e?.__displayItem?.id||"",imageContext:e?.dataset?.imageContext||e?.__displayItem?.imageContext||"",attachmentContext:e?.dataset?.attachmentContext||e?.__displayItem?.attachmentContext||"",requestBaseMessages:state.messages.slice(0,s),regenerate:!0,replaceAssistantIndex:n,startedAt})});
      try{
        task.accept({capture:!0});
        if(i.stopped||i.abortController?.signal?.aborted)return;
        task.captured();task.routing();
        // 强制生图是显式用户覆盖：直接把当前内容编译为可执行的
        // text_to_image 合同。
        const forcedImageRoute=typeof directImageRoute.createExplicitTextToImageRoute==='function'
          ? directImageRoute.createExplicitTextToImageRoute(replayPrompt)
          : null;
        if(directImageRoute.isRouteDispatchable?.(forcedImageRoute)!==!0
            || forcedImageRoute?.dispatchContract?.operation!=='text_to_image'){
          const err=new Error("强制生图失败，请重试；如果仍失败，请重新描述图片内容。");
          err.code="FORCED_IMAGE_ROUTE_NOT_READY";
          throw err;
        }
        if(warnMissingModel(forcedImageRoute.mode,!0)){task.fail(new Error("missing image model"));return void l.node?.remove()}
        const executionPools=submitHelpers.buildExecutionResourcePools({current:[],quoted:[],history:[],context:[]},{isImageFile,messages:state.messages||[]});
        const executionMedia=submitHelpers.projectRouteExecutionMedia(forcedImageRoute,executionPools);
        const imagePrompt=String(forcedImageRoute.contextualImagePrompt||replayPrompt).trim();
        updateModeUi(forcedImageRoute.mode,state.autoMode);
        const jobId=task.prepareHandoff("image",makeClientImageJobId?.());
        await sendImage(imagePrompt,{loadingNode:l.node,attachments:executionMedia.imageInputs,maskAttachments:executionMedia.masks,executionMedia,dispatchContract:forcedImageRoute.dispatchContract,routePrompt:imagePrompt,originalPrompt:replayPrompt,resolvedGoal:forcedImageRoute.resolvedImageGoal||imagePrompt,taskState:forcedImageRoute.imageTaskState||null,sessionId:a,userAlreadyAdded:!0,liveItem:l.liveItem,replaceAssistantIndex:n,submissionId:task.submissionId,clientJobId:jobId,onDurableHandoff:()=>task.commitHandoff(),onInterfaceCompleted:completion=>task.interfaceCompleted(completion)});
        task.complete()
      }catch(t){const failure=task.fail(t);failure.preserve||failure.terminalBeforeError||failure.cancelled||i.stopped||"AbortError"===t?.name||showRunError(a,t,l.liveItem,l.node)}finally{task.stopped(),resetActionButtonState(r),finishSessionTask(a,{run:i}),updateResumeStreamButton()}
    }

    async function regenerateAssistantMessage(e){
      const activeSessionId=state.activeSessionId;
      if(!(await runtimeGuard()) || state.activeSessionId !== activeSessionId)return;
      if(isSessionBusy(activeSessionId)){
        const phase=state.taskStates?.get?.(activeSessionId)?.phase||"";
        if(phase==="stopping")await waitForStoppingTask(activeSessionId);
        if (state.activeSessionId !== activeSessionId) return;
        if(isSessionBusy(activeSessionId)){
          toast?.("当前任务仍在运行，请先停止并等待状态结束后再重新生成");
          return
        }
      }
      const t=findPreviousUserMessageNode(e),s=((t?.__chatuiRawText??t?.dataset.rawText)||"").trim();
      if(!s)return void toast("找不到上一条提示词，无法重新生成");
      const turn=replacementApi.resolveUserMessageTurn?.(state.messages,t?.dataset?.messageIndex,{rawText:s})||null,n=turn?.userIndex;
      if(!Number.isInteger(n)||n<0)return void toast("找不到这条消息上下文，无法重新生成");
      const submitWorkflow=getSubmitWorkflow();
      if(typeof submitWorkflow?.onSubmit!=="function"){
        const failure=new Error("统一提交工作流不可用，请刷新页面后重试");
        failure.code="REGENERATE_SUBMIT_WORKFLOW_UNAVAILABLE";
        throw failure
      }
      // Regeneration is the edit/resend pipeline with the original text. Let the
      // single Agent submit workflow own preflight, attachments, replacement, and task lifecycle.
      state.editingNode?.classList.remove("editing");
      state.editingIndex=n;
      state.editingNode=t;
      state.editingQuoteContext=submitHelpers.quoteContextJson(t?.dataset?.quoteContext||t?.__displayItem?.quoteContext||state.messages[n]?.quoteContext);
      t.classList.add("editing");
      let attachmentRestoreError=null;
      try{
        const rawAttachmentContext=getUserAttachmentContextFromNode(t);
        const originalAttachmentContext=typeof rawAttachmentContext==="string"?JSON.parse(rawAttachmentContext):rawAttachmentContext;
        const expectedAttachmentCount=Array.isArray(originalAttachmentContext?.attachments)?originalAttachmentContext.attachments.length:0;
        if(expectedAttachmentCount){
          if(typeof restoreUserAttachmentsFromContext!=="function")throw new Error("attachment restore service unavailable");
          const restoredAttachments=await restoreUserAttachmentsFromContext(originalAttachmentContext);
          if(!Array.isArray(restoredAttachments)||restoredAttachments.length<expectedAttachmentCount)throw new Error("original attachments were not fully restored");
          if (state.activeSessionId !== activeSessionId || state.editingNode !== t) return;
          state.attachments=restoredAttachments
        }else state.attachments=[]
      }catch(err){
        if (state.activeSessionId !== activeSessionId || state.editingNode !== t) return;
        console.warn("restore regeneration attachments failed",err);
        attachmentRestoreError=err;
        state.attachments=[]
      }
      if(attachmentRestoreError){
        state.editingIndex=null;
        state.editingNode=null;
        state.editingQuoteContext="";
        t.classList.remove("editing");
        resetMessageActionStates(e);
        toast?.("\u539f\u6d88\u606f\u4e2d\u7684\u9644\u4ef6\u5f53\u524d\u65e0\u6cd5\u5b8c\u6574\u6062\u590d\uff0c\u4e0d\u80fd\u76f4\u63a5\u91cd\u8bd5\u3002\u8bf7\u91cd\u65b0\u4e0a\u4f20\u539f\u9644\u4ef6\u540e\u518d\u53d1\u9001\uff0c\u907f\u514d\u6a21\u578b\u5728\u7f3a\u5c11\u8bc1\u636e\u65f6\u7ee7\u7eed\u3002");
        return false
      }
      resetMessageActionStates(e);
      await submitWorkflow.onSubmit({preventDefault(){}},{promptOverride:s})
    }
    return Object.freeze({ forceImageFromUserMessage, regenerateAssistantMessage });
  }

  const api = Object.freeze({ createRegenerateWorkflow });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root?.ChatUIApp?.appContext?.registerWorkflowModule?.('regenerate', api);
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
