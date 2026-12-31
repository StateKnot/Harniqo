from bridge import serve


def load_turn():
    from strands import Agent
    from strands.models.openai import OpenAIModel

    def turn(prompt, model, base, key):
        client = OpenAIModel(client_args={"base_url": base, "api_key": key}, model_id=model)
        result = Agent(model=client, callback_handler=None)(prompt)
        return str(result)

    return turn


serve(load_turn)
