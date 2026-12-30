from bridge import serve


def turn(prompt, model, base, key):
    from strands import Agent
    from strands.models.openai import OpenAIModel

    client = OpenAIModel(client_args={"base_url": base, "api_key": key}, model_id=model)
    result = Agent(model=client, callback_handler=None)(prompt)
    return str(result)


serve(turn)
