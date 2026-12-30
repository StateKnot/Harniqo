from bridge import serve


def load_turn():
    from crewai import Agent, LLM

    def turn(prompt, model, base, key):
        agent = Agent(
            role="Assistant", goal="Follow the user request precisely",
            backstory="You solve simple text requests",
            llm=LLM(model="openai/" + model, base_url=base, api_key=key),
            allow_delegation=False, verbose=False, max_iter=2,
        )
        return agent.kickoff(prompt).raw

    return turn


serve(load_turn)
