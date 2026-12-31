from bridge import serve


def load_turn():
    from aider.coders import Coder
    from aider.io import InputOutput
    from aider.models import Model

    def turn(prompt, model, base, key):
        coder = Coder.create(
            main_model=Model("openai/" + model), io=InputOutput(yes=False, pretty=False),
            use_git=False, stream=False, auto_commits=False, edit_format="ask",
        )
        return coder.run(with_message=prompt)

    return turn


serve(load_turn)
