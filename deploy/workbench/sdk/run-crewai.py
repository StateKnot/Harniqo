from bridge import serve


def turn(prompt, model, base, key):
    from crewai import Agent, LLM

    agent = Agent(
        role="Assistant", goal="Follow the user request precisely",
        backstory="You solve simple text requests",
        llm=LLM(model="openai/" + model, base_url=base, api_key=key),
        allow_delegation=False, verbose=False, max_iter=2,
    )
    return agent.kickoff(prompt).raw


serve(turn)
