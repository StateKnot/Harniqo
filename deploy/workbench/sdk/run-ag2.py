from bridge import serve


def load_turn():
    from ag2 import Agent
    from ag2.config import OpenAICompletionsConfig

    async def turn(prompt, model, base, key):
        client = OpenAICompletionsConfig(model=model, base_url=base, api_key=key)
        agent = Agent("assistant", prompt="Respond concisely.", config=client)
        return (await agent.ask(prompt)).body

    return turn


serve(load_turn)
