"""Provider-side entry point. The sandbox operator supplies a configured agent."""
import asyncio
from contextlib import redirect_stdout
import sys


async def run(agent, framework, prompt):
    if framework == "autogen":
        result = await agent.run(task=prompt)
        message = result.messages[-1]
        if message.source != agent.name:
            raise ValueError("unexpected_agent")
        text = message.content
    elif framework == "semantic-kernel":
        result = await agent.get_response(messages=prompt)
        text = getattr(result, "message", result).content
    else:
        raise ValueError("unknown_framework")
    if not isinstance(text, str) or not text.strip():
        raise ValueError("no_final_text")
    return text


if __name__ == "__main__":
    with redirect_stdout(sys.stderr):
        from harniqo_deployment import create_agent
        answer = asyncio.run(run(create_agent(), sys.argv[1], sys.stdin.read()))
    sys.stdout.write(answer)
