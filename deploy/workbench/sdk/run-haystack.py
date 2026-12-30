from bridge import serve


def load_turn():
    from haystack.components.agents import Agent
    from haystack.components.generators.chat import OpenAIChatGenerator
    from haystack.dataclasses import ChatMessage

    def turn(prompt, model, base, key):
        agent = Agent(chat_generator=OpenAIChatGenerator(model=model, api_base_url=base))
        result = agent.run(messages=[ChatMessage.from_user(prompt)])
        return result["messages"][-1].text

    return turn


serve(load_turn)
