from bridge import serve


def turn(prompt, model, base, key):
    from langgraph.prebuilt import create_react_agent
    from langchain_openai import ChatOpenAI

    agent = create_react_agent(ChatOpenAI(model=model, base_url=base, api_key=key), tools=[])
    messages = agent.invoke({"messages": [("user", prompt)]})["messages"]
    return messages[-1].content


serve(turn)
