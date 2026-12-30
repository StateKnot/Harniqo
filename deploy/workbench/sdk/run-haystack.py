from bridge import serve


def turn(prompt, model, base, key):
    from haystack.components.agents import Agent
    from haystack.components.generators.chat import OpenAIChatGenerator
    from haystack.dataclasses import ChatMessage

    agent = Agent(chat_generator=OpenAIChatGenerator(model=model, api_base_url=base))
    result = agent.run(messages=[ChatMessage.from_user(prompt)])
    return result["messages"][-1].text


serve(turn)
