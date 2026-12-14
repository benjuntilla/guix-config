// Off-profile adapter. The worker owns one Pi session with Tintinweb loaded.
// Do not serialize ExtensionContext, AgentRecord, or provider credentials.
export async function runBackgroundAgent(session, port, prompt, params = {}) {
  const runner = session.extensionRunner;
  const manager = globalThis[Symbol.for('pi-subagents:manager')];
  const agent = runner.getToolDefinition('Agent');
  if (!manager || !agent) throw new Error('Tintinweb Agent unavailable in worker');
  const result = await agent.execute('isolated-start', {
    prompt, subagent_type: params.subagent_type ?? 'Explore', description: params.description ?? 'isolated Explore',
    max_turns: params.max_turns, model: params.model, thinking: params.thinking,
    disallowedTools: params.disallowedTools, isolated: params.isolated ?? true, run_in_background: true,
  }, undefined, undefined, runner.createContext());
  const record = manager.getRecord(result.details?.agentId);
  if (!record) {
    const reason = result.content?.map(block => block.text ?? '').join('\n').trim();
    throw new Error(reason || 'Agent did not start a background worker');
  }

  // Agent returns at startup, before the child session necessarily exists.
  // Never acknowledge a steer just because it reached the IPC socket.
  const steer = async frame => {
    if (frame?.type !== 'steer') return;
    let status = 'rejected';
    try {
      if (record.status === 'running' && record.session) status = await record.session.steer(frame.message);
    } catch { /* return an explicit negative acknowledgement */ }
    port.send({ type: 'steer', nonce: frame.nonce, status });
  };
  port.on('message', steer);
  try {
    await manager.waitForAll();
    // Only user and assistant text crosses IPC. Never copy thinking blocks,
    // tools, provider metadata, or session objects into the host's FleetView.
    const messages = [];
    for (const { role, content } of record.session?.messages ?? []) {
      if (role !== 'user' && role !== 'assistant') continue;
      const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
      const text = blocks.filter(b => b.type === 'text').map(b => ({ type: 'text', text: b.text }));
      if (text.length) messages.push({ role, content: text });
    }
    if (messages.length) port.send({ type: 'transcript', messages });
    return { type: 'result', status: record.status, result: record.error ?? record.result };
  } finally {
    port.off('message', steer);
  }
}
