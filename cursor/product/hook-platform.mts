// Platform event names and wire responses. Policy decisions stay in hooks.mts.
export type Phase = 'pre'|'post'|'failed'|'prompt'|'stop'|'compact'|'start'|'end'|'other';
export const PHASES: Record<string, Phase> = {
  PreToolUse:'pre', PostToolUse:'post', PostToolUseFailure:'failed', UserPromptSubmit:'prompt', Stop:'stop',
  PreCompact:'compact', SessionStart:'start', SessionEnd:'end', preToolUse:'pre', beforeShellExecution:'pre', beforeMCPExecution:'pre',
  postToolUse:'post', postToolUseFailure:'failed', beforeSubmitPrompt:'prompt', stop:'stop', preCompact:'compact',
  sessionStart:'start',
  // Antigravity runs PreInvocation before every model call; the first one of a turn is the prompt event.
  PreInvocation:'prompt',
};

// notice: a line for the user only (Claude Code `systemMessage`); it adds nothing to the model's context.
// input: the tool's arguments replaced before it runs (Claude Code `updatedInput`, ADR-0465).
// document: the handoff document `context` holds, by path (ADR-0472).
export type Outcome = {decision?: 'allow'|'deny'|'ask'; block?: boolean; reason?: string; context?: string; notice?: string; input?: Record<string, any>; document?: string;
  // ADR-0515: context that goes with the handoff document also when the document goes by path.
  late?: string};

export function render(platform: string, event: string, outcome: Outcome): string {
  const phase = PHASES[event] ?? 'other';
  const refused = outcome.decision === 'deny';
  if (platform === 'claude-code') {
    if (phase === 'pre' && refused)
      return JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse', permissionDecision:'deny',
        permissionDecisionReason:outcome.reason}});
    if (phase === 'pre' && outcome.decision === 'ask')
      return JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse', permissionDecision:'ask',
        permissionDecisionReason:outcome.reason}});
    // ADR-0465: no permission decision, so the call still meets the user's permission rules.
    if (phase === 'pre' && (outcome.input || outcome.context))
      return JSON.stringify({...(outcome.notice ? {systemMessage:outcome.notice} : {}), hookSpecificOutput:{hookEventName:'PreToolUse',
        ...(outcome.input ? {updatedInput:outcome.input} : {}), ...(outcome.context ? {additionalContext:outcome.context} : {})}});
    if (phase === 'stop' && outcome.block) return JSON.stringify({decision:'block', reason:outcome.reason});
    if (phase === 'prompt' && outcome.block) return JSON.stringify({decision:'block', reason:outcome.reason});
    if (phase === 'prompt' && outcome.context)
      return JSON.stringify({...(outcome.notice ? {systemMessage:outcome.notice} : {}),
        hookSpecificOutput:{hookEventName:'UserPromptSubmit', additionalContext:outcome.context}});
    if (outcome.notice) return JSON.stringify({systemMessage:outcome.notice});
    if (phase === 'post' && outcome.context)
      return JSON.stringify({hookSpecificOutput:{hookEventName:'PostToolUse', additionalContext:outcome.context}});
    if (phase === 'start' && outcome.context)
      return JSON.stringify({hookSpecificOutput:{hookEventName:'SessionStart', additionalContext:outcome.context}});
    return '';
  }
  if (platform === 'cursor') {
    if (phase === 'pre')
      return JSON.stringify(refused ? {permission:'deny', user_message:outcome.reason, agent_message:outcome.reason} : {permission:'allow'});
    if (phase === 'prompt') return JSON.stringify(outcome.block ? {continue:false, user_message:outcome.reason} : {continue:true});
    if ((phase === 'start' || phase === 'post') && outcome.context) return JSON.stringify({additional_context:outcome.context});
    if (phase === 'stop' && outcome.block) return JSON.stringify({followup_message:outcome.reason});
    return '{}';
  }
  if (phase === 'pre') {
    if (refused) return JSON.stringify({decision:'deny', reason:outcome.reason});
    if (outcome.decision === 'ask') return JSON.stringify({decision:'force_ask', reason:outcome.reason});
    return JSON.stringify({decision:'allow', ...(outcome.input ? {overwrite:outcome.input} : {})});
  }
  if (phase === 'stop' && outcome.block) return JSON.stringify({decision:'continue', reason:outcome.reason});
  // PreInvocation / SessionStart (agy 1.5.18, live run 2026-11-26): `terminate` with an `errorMessage` step ends the
  // turn before the model call and shows the text to the user only (`-p`: stderr, exit 3); a
  // `systemMessage` step enters the model's context. A user-only notice (`user_markdown`) is not used:
  // the documented string form makes agy drop the hook output, and no form was seen by the user.
  if (phase === 'prompt' && outcome.block)
    return JSON.stringify({injectSteps:[{errorMessage:{userMessage:outcome.reason}}], terminationBehavior:'terminate'});
  if ((phase === 'prompt' || phase === 'start') && outcome.context) return JSON.stringify({injectSteps:[{systemMessage:{systemMessage:outcome.context}}]});
  return '{}';
}
