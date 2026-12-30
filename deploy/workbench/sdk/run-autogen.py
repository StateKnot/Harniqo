from bridge import serve


async def turn(prompt, model, base, key):
    from autogen_agentchat.agents import AssistantAgent
    from autogen_ext.models.openai import OpenAIChatCompletionClient

    client = OpenAIChatCompletionClient(
        model=model, base_url=base, api_key=key,
        model_info=dict(vision=False, function_calling=True, json_output=True,
                        family="unknown", structured_output=False),
    )
    try:
        agent = AssistantAgent("Agent", model_client=client)
        message = (await agent.run(task=prompt)).messages[-1]
        if message.source != agent.name:
            raise ValueError("unexpected_agent")
        return message.content
    finally:
        await client.close()


serve(turn)
