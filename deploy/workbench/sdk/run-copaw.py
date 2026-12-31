from pathlib import Path
from bridge import serve


def load_turn():
    from qwenpaw.agents.react_agent import QwenPawAgent
    from qwenpaw.config.config import AgentProfileConfig
    from agentscope.agent import ReActConfig
    from agentscope.model import OpenAIChatModel
    from agentscope.credential import OpenAICredential
    from agentscope.tool import Toolkit
    from agentscope.message import Msg, TextBlock

    async def turn(prompt, model, base, key):
        client = OpenAIChatModel(model=model, credential=OpenAICredential(api_key=key, base_url=base),
                                 stream=False, max_retries=0)
        agent = QwenPawAgent(
            name="Assistant", model=client, system_prompt="Respond concisely.",
            toolkit=Toolkit(), react_config=ReActConfig(), middlewares=[],
            agent_config=AgentProfileConfig(id="harniqo", name="Harniqo"), workspace_dir=Path.cwd(),
        )
        try:
            message = Msg(name="user", role="user", content=[TextBlock(type="text", text=prompt)])
            return (await agent.reply(message)).get_text_content()
        finally:
            await agent.close()

    return turn


serve(load_turn)
