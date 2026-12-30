from bridge import serve


async def turn(prompt, model, base, key):
    from ag2 import Agent
    from ag2.config import OpenAICompletionsConfig

    client = OpenAICompletionsConfig(model=model, base_url=base, api_key=key)
    agent = Agent("assistant", prompt="Respond concisely.", config=client)
    return (await agent.ask(prompt)).body


serve(turn)
