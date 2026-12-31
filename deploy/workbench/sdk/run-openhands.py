from pathlib import Path
from bridge import serve


def load_turn():
    from openhands.sdk import Agent, LLM, Conversation
    from openhands.sdk.event import MessageEvent
    from openhands.sdk.tool.builtins.finish import FinishAction

    def turn(prompt, model, base, key):
        client = LLM(model="openai/" + model, base_url=base, api_key=key, num_retries=0)
        chat = Conversation(agent=Agent(llm=client, tools=[]), workspace=str(Path.cwd()),
                            max_iteration_per_run=3)
        chat.send_message(prompt)
        chat.run()
        for event in reversed(list(chat.state.events)):
            if isinstance(getattr(event, "action", None), FinishAction):
                return event.action.message
            if isinstance(event, MessageEvent) and event.source == "agent":
                return event.llm_message.content[0].text
        raise ValueError("no_response")

    return turn


serve(load_turn)
