/* global sessionActiveRuns, currentSessionId, loopApi, settings, gwState, chatCompletionWithToolsViaRust, requireAgentRuntime, runPlannerPipelineViaMain, fetchChatCompletion, emitAgentRunEvent, AGENT_RUN_EVENT_TYPES, getSessionAbortSignal, throwIfAgentAborted, waitForAgentAbortable, createAgentAbortError, renderAssistantBubbleContent, applyContextCompaction, noteContextCompaction, getEffectiveInputBudget, getAgentToolCallLimit, getAgentMaxRounds, pauseAgentForToolLimit, pauseAgentForNetworkDisconnect, shouldPauseForNetworkDisconnect, clearAgentContinueState, setAgentContinueState, showAgentToast, formatToolArgsBrief, summarizeToolResult, reprojectContinueLoopMessages, refreshTurnRideFromArchive, scheduleArtifactsUiRefresh, schedulePlanWorktreeChangesRefresh, renderChangesPane, trackArtifactsFromTrace, maybeSaveRunningTraceCheckpoint, setSessionLastTrace, setAgentExecutionContext, createTraceRunId, updateSessionRunProgress, mergeTraceSegments, getSessionChangeRowsForAgent, AgentRoundText, beginPlanWorktreeTracking */
'use strict';

async function reprojectContinueFromBody(continueFrom, payload, runOpts, runSessionId) {
  if (!continueFrom || !continueFrom.body || !Array.isArray(continueFrom.body.messages)) {
    return continueFrom;
  }
  if (typeof reprojectContinueLoopMessages !== 'function') return continueFrom;
  let ride = runOpts.turnRide || '';
  if (typeof refreshTurnRideFromArchive === 'function') {
    ride = await refreshTurnRideFromArchive(ride, runSessionId);
  }
  const prefix =
    Array.isArray(runOpts.bookPrefixMessages) && runOpts.bookPrefixMessages.length
      ? runOpts.bookPrefixMessages
      : Array.isArray(payload && payload.messages)
        ? payload.messages
        : [];
  const projected = reprojectContinueLoopMessages({
    prefixMessages: prefix,
    liveLoopMessages: continueFrom.body.messages,
    turnRide: ride
  });
  return {
    ...continueFrom,
    body: { ...continueFrom.body, messages: projected }
  };
}

async function runAgentCompletion(payload, tools, placeholderEl, runOpts = {}) {
  const runSessionId = String(runOpts.sessionId || '').trim();
  if (!runSessionId) {
    throw new Error('runAgentCompletion 需要 sessionId');
  }
  // 这里是「跑一轮」的唯一入口（发送 / 继续 / 目标续跑都经过它）：能力不足就地拒绝，
  // 不在下面各分支各写一份「需要 sidecar」。
  if (typeof requireAgentRuntime === 'function') requireAgentRuntime();
  throwIfAgentAborted(runOpts.signal);
  const baseTrace = Array.isArray(runOpts.baseTrace) ? runOpts.baseTrace.slice() : [];
  setSessionLastTrace(runSessionId, baseTrace);
  const live = sessionActiveRuns.get(runSessionId);
  if (live) live.placeholderEl = placeholderEl;
  const checkpointRunId = runOpts.runId || live?.runId || createTraceRunId();
  const runWorkspacePath = live?.workspacePath || null;
  const runUndoTurnId = runOpts.undoTurnId || live?.undoTurnId || null;
  // 本轮 contextTierId 单一来源：既给执行上下文，也随 planner payload 下传
  // （rust-planner-runner 用它解析 loopSpec，避免 planner 子循环落 'default' 档）。
  const runContextTierId =
    typeof resolveContextTierId === 'function'
      ? resolveContextTierId({ sessionId: runSessionId })
      : 'default';
  if (typeof setAgentExecutionContext === 'function') {
    setAgentExecutionContext({
      runId: checkpointRunId,
      worktreePath: runOpts.worktreePath || null,
      workspacePath: runWorkspacePath,
      sessionId: runSessionId,
      undoTurnId: runUndoTurnId,
      contextTierId: runContextTierId
    });
    // 禁止按会话改写全局 CTX_LIMITS：并行 run 会互相覆盖 snippet/工具上限
  }
  if (live && !live.runId) live.runId = checkpointRunId;
  const progress = (trace, streamContent, plan) => {
    const liveNow = sessionActiveRuns.get(runSessionId);
    if (!liveNow || liveNow.finished) return;
    if (
      typeof isStaleSessionRunEvent === 'function' &&
      isStaleSessionRunEvent(liveNow, checkpointRunId)
    ) {
      return;
    }
    const mergedTrace = mergeTraceSegments(baseTrace, trace);
    setSessionLastTrace(runSessionId, mergedTrace);
    updateSessionRunProgress(runSessionId, mergedTrace, streamContent, { runId: checkpointRunId });
    if (plan && typeof window.syncPlanPreviewFromPlan === 'function') {
      const planVisible = String(runSessionId) === String(currentSessionId || '');
      if (planVisible) window.syncPlanPreviewFromPlan(plan);
    }
    const artifactVisible = String(runSessionId) === String(currentSessionId || '');
    if (typeof trackArtifactsFromTrace === 'function') {
      trackArtifactsFromTrace(mergedTrace, { sessionId: runSessionId });
    }
    // 产物/变更面板刷新统一走节流调度器：思考流只排 light，避免每次 progress
    // 都 renderChangesPane + 强制 list_dir，把主线程和 Gateway 占满。
    if (artifactVisible && typeof scheduleArtifactsUiRefresh === 'function') {
      scheduleArtifactsUiRefresh('light');
    }
    if (typeof schedulePlanWorktreeChangesRefresh === 'function') {
      schedulePlanWorktreeChangesRefresh();
    }
    const progressLive = sessionActiveRuns.get(runSessionId);
    maybeSaveRunningTraceCheckpoint(progressLive, {
      runId: checkpointRunId,
      sessionId: runSessionId,
      trace: mergedTrace,
      streamContent,
      ensureUserLocalMsgId: runOpts.ensureUserLocalMsgId
    });
  };
  let continueFrom = runOpts.continueFrom || null;

  try {
    throwIfAgentAborted(runOpts.signal);
    const toolOpts = {
      signal: runOpts.signal,
      onProgress: progress,
      apiConfig: runOpts.apiConfig,
      modelRoute: runOpts.modelRoute,
      sessionId: runSessionId,
      runWorkspaceRoot: runWorkspacePath || undefined,
      undoTurnId: runUndoTurnId || undefined,
      taskTier: runOpts.taskTier || null,
      // 请求快照的审计事实：只有这次刚拼出来的 messages 才有折叠事实，
      // 续跑（continueFrom）的 messages 来自循环账本，因此显式置空。
      contextAudit: runOpts.contextAudit || null
    };
    if (continueFrom && continueFrom.body) {
      continueFrom = await reprojectContinueFromBody(
        continueFrom,
        payload,
        runOpts,
        runSessionId
      );
      toolOpts.body = continueFrom.body;
      toolOpts.contextAudit = null;
      toolOpts.trace = continueFrom.trace;
      toolOpts.tokensUsed = continueFrom.tokensUsed;
      toolOpts.tokenUsage = continueFrom.tokenUsage;
      toolOpts.toolCallsUsed = 0;
      toolOpts.toolFingerprintHistory = continueFrom.toolFingerprintHistory;
    }

    let result = null;
    const resumeCheckpoint = runOpts.allowPlannerResume
      ? getPendingResumeCheckpoint(runSessionId)
      : null;
    clearPendingResumeCheckpoint(runSessionId);
    throwIfAgentAborted(runOpts.signal);

    const usePlanner =
      !runOpts.suppressPlanner && (runOpts.forcePlanner || !!resumeCheckpoint);
    // planner 在**拆解完就能收手**：计划里所有子任务落在同一个执行器上时没有可并行的
    // 独立交付物，它只会在冷启动副本里把同样串行的活再做一遍。那时它返回
    // `plannerFallback`，这里接着跑**同一个循环**（用户看到的仍是一轮），
    // 拆解那几张卡合并进最终 trace。
    let plannerAbandonedTrace = [];
    if (usePlanner) {
      throwIfAgentAborted(runOpts.signal);
      if (typeof runPlannerPipelineViaMain !== 'function') {
        throw new Error('Rust Planner IPC 不可用');
      }
      if (typeof beginPlanWorktreeTracking === 'function') {
        beginPlanWorktreeTracking(null, runSessionId);
      }
      result = await waitForAgentAbortable(
        runPlannerPipelineViaMain(
          {
            userText: runOpts.userText,
            userContent: runOpts.userContent,
            hasImages: !!runOpts.hasImages,
            sysContent: runOpts.sysContent,
            chatHistoryBlock: runOpts.chatHistoryBlock || '',
            tools,
            apiConfig: runOpts.apiConfig,
            model: payload?.model,
            contextTierId: runContextTierId,
            resumeFromRunId: resumeCheckpoint?.runId || null,
            // 为什么这一轮走 planner（模型在循环里调了 `fan_out` 的原话）：写进思考区第一张卡
            plannerRouteReason: runOpts.plannerRouteReason || '',
            plannerRouteThinking: runOpts.plannerRouteThinking || '',
            plannerRoutePhase: runOpts.plannerRoutePhase || '',
          },
          { signal: runOpts.signal, onProgress: progress, sessionId: runSessionId }
        ),
        runOpts.signal
      );
      if (result && result.plannerFallback) {
        plannerAbandonedTrace = Array.isArray(result.trace) ? result.trace.slice() : [];
        result = null;
      }
    }
    if (!result) {
      throwIfAgentAborted(runOpts.signal);
      if (typeof chatCompletionWithToolsViaRust !== 'function') {
        throw new Error('Rust agent loop IPC 不可用');
      }
      // 从 planner 退回的这一轮**不再给 fan_out**：拆解已经判过「没有并行空间」，
      // 再让它调一次只会多烧一轮（宿主也不会为同一次请求再起 planner）。
      const fanOutName =
        typeof AgentRoundText !== 'undefined' && AgentRoundText.FAN_OUT_TOOL_NAME
          ? AgentRoundText.FAN_OUT_TOOL_NAME
          : 'fan_out';
      const loopTools = plannerAbandonedTrace.length
        ? tools.filter((t) => String(t?.function?.name || '') !== fanOutName)
        : tools;
      result = await waitForAgentAbortable(
        chatCompletionWithToolsViaRust(payload, loopTools, {
          ...toolOpts,
          runId: checkpointRunId,
          hasImages: !!runOpts.hasImages,
          taskTier: runOpts.taskTier || null
        }),
        runOpts.signal
      );
      if (plannerAbandonedTrace.length && Array.isArray(result?.trace)) {
        result = { ...result, trace: mergeTraceSegments(plannerAbandonedTrace, result.trace) };
      }
    }

    // 撞上用尽（轮次 / 工具段）就交回用户：「继续」= 再给同样额度。
    // 单轮内不再自动续跑；无人值守的连续推进归目标型长任务。
    //
    // 会话目标（`goal.cont`，判定在 Main 的 `decideContinuation`）语义不同：这一轮是**正常结束**的，
    // 只是目标还没收尾，所以要「再开一轮」而不是「续这一段」。两件事必须分开：
    //   - hitRoundLimit 且没有目标在推 → 段内额度用尽，停车等用户点「继续」；
    //   - 目标还没收尾 → 本轮正文照常交付，交付完再开一轮（新轮才有新系统提示与新预算）。
    // Renderer 只读布尔值，不出现 attempt / maxAttempts / stop 这些概念。
    const goalContinue = !!(result && result.goal && result.goal.cont);
    if (result && result.hitRoundLimit && !goalContinue) {
      if (baseTrace.length && Array.isArray(result.trace)) {
        result = { ...result, trace: mergeTraceSegments(baseTrace, result.trace) };
      }
      return { done: false, needContinue: true, result };
    }

    clearAgentContinueState(runSessionId);
    if (baseTrace.length && Array.isArray(result?.trace)) {
      result = { ...result, trace: mergeTraceSegments(baseTrace, result.trace) };
    }
    if (goalContinue) result = { ...result, goalContinue: true };
    return { done: true, result };
  } finally {
    if (typeof clearAgentExecutionContext === 'function') clearAgentExecutionContext(runSessionId);
  }
}
