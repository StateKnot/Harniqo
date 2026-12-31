from bridge import TurnReply, serve


def load_turn():
    from langgraph.prebuilt import create_react_agent
    from langchain_openai import ChatOpenAI

    def turn(prompt, model, base, key):
        agent = create_react_agent(ChatOpenAI(model=model, base_url=base, api_key=key), tools=[])
        messages = agent.invoke({"messages": [("user", prompt)]})["messages"]
        # With no tools and a fresh thread the single assistant message
        # covers this turn. Never bill the last step as a whole trajectory.
        reply = messages[-1]
        usage = getattr(reply, "usage_metadata", None) if len(messages) == 2 else None
        return TurnReply(reply.content, usage)

    return turn


serve(load_turn)
