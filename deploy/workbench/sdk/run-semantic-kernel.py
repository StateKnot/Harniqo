from bridge import serve


def load_turn():
    from semantic_kernel.agents import ChatCompletionAgent
    from semantic_kernel.connectors.ai.open_ai import OpenAIChatCompletion
    from openai import AsyncOpenAI

    async def turn(prompt, model, base, key):
        async with AsyncOpenAI(api_key=key, base_url=base) as client:
            service = OpenAIChatCompletion(ai_model_id=model, async_client=client)
            agent = ChatCompletionAgent(name="Agent", service=service)
            result = await agent.get_response(messages=prompt)
            return getattr(result, "message", result).content

    return turn


serve(load_turn)
