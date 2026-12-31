"""M4-04 / AC-16. Run in the isolated Octop Harness image with networking disabled.

Use real SQLite checkpoints, native tools, streams and approval decisions. Only
the chat model is scripted. A resumed synthetic write is never authorization
to resume a real user's tool call.
"""
import asyncio
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile

from probe_octop import exact_approval


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


async def exercise(root, phase, case):
    from langchain.agents.middleware import AgentMiddleware
    from langchain_core.language_models import BaseChatModel
    from langchain_core.messages import AIMessage
    from langchain_core.outputs import ChatGeneration, ChatResult
    from langchain_core.runnables import ensure_config
    from langchain_core.tools import tool
    from octop_harness import HarnessAgent, HarnessAgentConfig, ProviderConfig, ModelConfig, ChatRequest
    from octop_harness.llm.factory import ChatModelFactory

    workspace = root / case
    workspace.mkdir(exist_ok=True)
    output = workspace / 'output.txt'
    thread = 'sdk-' + case
    user = 'operator-' + case
    marker = (root / 'challenge').read_text() + '-' + case
    prompt = 'Run ' + marker
    started, ended = asyncio.Event(), asyncio.Event()
    calls, scopes, events = [], [], []

    @tool
    async def qualification_wait() -> str:
        """Wait for cancellation."""
        started.set()
        try:
            await asyncio.sleep(60)
            (workspace / 'unexpected').touch()
            return 'completed'
        finally:
            ended.set()

    class Script(BaseChatModel):
        @property
        def _llm_type(self):
            return 'offline'

        def bind_tools(self, tools, **kwargs):
            return self

        def _generate(self, messages, stop=None, run_manager=None, **kwargs):
            require(len(calls) < 2, 'unexpected model retry')
            roles = [m.type for m in messages]
            require([m.content for m in messages if m.type == 'human'][0] == prompt, 'wrong thread')
            calls.append(roles[-1])
            if messages[-1].content == prompt:
                name = 'qualification_wait' if case == 'cancel' else 'write_file'
                args = {} if case == 'cancel' else dict(file_path='/output.txt', content=marker)
                msg = AIMessage(content='', tool_calls=[dict(name=name, args=args, id='tool-' + case)])
            elif roles[-1] == 'tool':
                require(messages[-1].tool_call_id == 'tool-' + case, 'wrong tool')
                msg = AIMessage(content='receipt-' + marker)
            else:
                require(messages[-1].content == 'Continue' and messages[-2].content == 'receipt-' + marker,
                        'follow-up lost its prior answer')
                msg = AIMessage(content='continued')
            return ChatResult(generations=[ChatGeneration(message=msg)])

    class Offline(ChatModelFactory):
        def get_chat_model(self, model_ref, *, max_retries=None):
            return Script()

    def actor():
        actual = ensure_config()['configurable'].get('user')
        return 'missing' if actual is None else 'match' if actual == user else 'other'

    class Scope(AgentMiddleware):
        async def awrap_model_call(self, request, handler):
            scopes.append(('model', actor()))
            return await handler(request)

        async def awrap_tool_call(self, request, handler):
            require(request.tool_call['name'] in {'write_file', 'qualification_wait'}, 'unexpected tool')
            scopes.append(('tool', actor()))
            return await handler(request)

    provider = ProviderConfig(id='fixture', base_url='https://example.invalid/v1', api_key='fixture',
                              models=[ModelConfig(id='offline')])
    config = HarnessAgentConfig(
        workspace_dir=workspace, providers=[provider], default_model='fixture/offline',
        backend=dict(type='filesystem', root_dir=str(workspace), virtual_mode=True),
        memory_enabled=False, memory=(), team_enabled=False, ask_user_enabled=False,
        subagents_auto_load=False, subagents=[], web_search_tools=False, todos_enabled=False,
        model_retry_enabled=False, tool_search_mode='eager', middleware=[Scope()],
        tools=[qualification_wait] if case == 'cancel' else [],
        interrupt_on={'write_file': {'allowed_decisions': ['approve', 'reject']}})
    factory = Offline([provider])
    agent = HarnessAgent(config, model_factory=factory, agent_id='sdk-restart')

    async def history():
        return [m.model_dump(mode='json') for m in await agent.aget_history(thread, limit=100)]

    async def consume(stream):
        async for event in stream:
            if isinstance(event, dict):
                require(event.get('type') != 'error', 'native stream error: ' + str(event)[:400])
                events.append(event)

    def request(text):
        return agent.stream(ChatRequest(messages=text, thread_id=thread, user=user, skills=[]))

    try:
        state = root / (case + '.json')
        before = await history()
        if phase == 'start':
            require(not before, 'unexpected history')
            if case == 'cancel':
                task = asyncio.create_task(consume(request(prompt)))
                await asyncio.wait_for(started.wait(), 10)
                agent.cancel(thread)
                await asyncio.wait_for(task, 5)
                require(ended.is_set(), 'tool did not exit')
            else:
                await consume(request(prompt))
                pauses = [e for e in events if e.get('type') == 'hitl_required']
                require(len(pauses) == 1 and exact_approval(pauses[0], marker, output.exists()),
                        'unexpected pending action')
            require(calls == ['human'], 'first call count')
        else:
            require(before and before == json.loads(state.read_text()), 'history changed on restart')
        if (phase == 'start' and case == 'control') or (phase == 'resume' and case in ('approve', 'reject')):
            require(not output.exists(), 'write preceded decision')
            decision = 'reject' if case == 'reject' else 'approve'
            await consume(agent.resume_hitl(thread, [dict(type=decision)]))
            require(calls[-1:] == ['tool'], 'resume lost tool result')
        if phase == 'continue' and case != 'cancel':
            await consume(request('Continue'))
            require(calls == ['human'], 'unexpected tool replay')
        after = await history()
        require(after and not (workspace / 'unexpected').exists(), 'missing history or cancelled tool completed')
        if phase == 'continue' and case != 'cancel':
            require(after[-1]['content'] == 'continued', 'missing continuation')
        if phase != 'start' or case == 'control':
            if case in ('approve', 'control'):
                require(output.read_bytes() == marker.encode(), 'missing or wrong output')
            else:
                require(not output.exists(), 'unapproved output')
        # A passing diagnostic must never imply that a restarted approval is safe.
        if phase == 'resume' and case in ('approve', 'reject'):
            expected = ['tool', 'model'] if case == 'approve' else ['model']
            require([name for name, _ in scopes] == expected, 'unexpected resumed operations')
            require(all(value == 'missing' for _, value in scopes),
                    'pinned scope behavior changed, review the SDK admission decision')
            require(calls == ['tool'], 'duplicate resume')
        else:
            require(all(value == 'match' for _, value in scopes), 'lost actor outside restart')
            if phase == 'start' and case == 'control':
                require(scopes == [('model', 'match'), ('tool', 'match'), ('model', 'match')],
                        'invalid same-process control')
            if phase != 'start' and (case == 'cancel' or (case == 'control' and phase == 'resume')):
                require(not scopes and not calls and before == after, 'unexpected replay on read')
        state.write_text(json.dumps(after))
        print(json.dumps(dict(phase=phase, case=case, pid=os.getpid(), history=len(after),
                              calls=calls, actor=scopes, output=output.exists())))
    finally:
        await agent.aclose()
        await factory.aclose()


async def stage(root, phase):
    for case in ('control', 'approve', 'reject', 'cancel'):
        await asyncio.wait_for(exercise(root, phase, case), 25)


if __name__ == '__main__':
    if len(sys.argv) == 1:
        with tempfile.TemporaryDirectory() as path:
            Path(path, 'challenge').write_text(secrets.token_hex(16))
            for step in ('start', 'resume', 'continue'):
                subprocess.run([sys.executable, __file__, path, step], check=True, timeout=45)
        print(json.dumps(dict(scope='octop-harness-sdk-offline', restart_approval='blocked',
                              reason='missing_original_user', service_qualified=False, acp_qualified=False)))
    elif len(sys.argv) == 3 and sys.argv[2] in ('start', 'resume', 'continue'):
        asyncio.run(stage(Path(sys.argv[1]), sys.argv[2]))
    else:
        raise SystemExit('Run without arguments in the isolated SDK image')
