from bridge import serve


async def turn(prompt, model, base, key):
    from agent_framework import Agent
    from agent_framework.openai import OpenAIChatCompletionClient

    client = OpenAIChatCompletionClient(model=model, base_url=base, api_key=key)
    agent = Agent(client=client, name="Assistant")
    return (await agent.run(prompt)).text


serve(turn)
