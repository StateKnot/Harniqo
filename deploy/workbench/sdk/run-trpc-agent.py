import uuid
from bridge import serve


def load_turn():
    from trpc_agent_sdk.agents import LlmAgent
    from trpc_agent_sdk.models import OpenAIModel
    from trpc_agent_sdk.runners import Runner
    from trpc_agent_sdk.sessions import InMemorySessionService
    from trpc_agent_sdk.types import Content, Part

    async def turn(prompt, model, base, key):
        agent = LlmAgent(
            name="assistant", instruction="Answer precisely.",
            model=OpenAIModel(model_name=model, api_key=key, base_url=base),
        )
        runner = Runner(app_name="harniqo", agent=agent, session_service=InMemorySessionService())
        answer = []
        async for event in runner.run_async(
            user_id=str(uuid.uuid4()), session_id=str(uuid.uuid4()),
            new_message=Content(parts=[Part.from_text(text=prompt)]),
        ):
            if event.content and not event.partial:
                answer.extend(part.text for part in event.content.parts
                              if part.text and not getattr(part, "thought", None))
        return "".join(answer)

    return turn


serve(load_turn)
