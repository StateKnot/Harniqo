from bridge import serve


def load_turn():
    from agent_framework import Agent
    from agent_framework.openai import OpenAIChatCompletionClient

    async def turn(prompt, model, base, key):
        client = OpenAIChatCompletionClient(model=model, base_url=base, api_key=key)
        agent = Agent(client=client, name="Assistant")
        return (await agent.run(prompt)).text

    return turn


serve(load_turn)
