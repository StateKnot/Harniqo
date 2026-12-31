"""M6-04. Compare two public execution APIs on identical, offline Starter tasks."""

import asyncio
import base64
from dataclasses import asdict, replace
from hashlib import sha256
from importlib.metadata import version
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from uuid import uuid4

from agentcompass.runtime.attempts.repository import JsonAttemptCheckpointRepository
from agentcompass.runtime.attempts.scheduler import AttemptExecution, AttemptScheduler, AttemptTask
from agentcompass.runtime.base import BaseHarness
from agentcompass.runtime.models import (
    BenchmarkSpec, EnvironmentSpec, HarnessPlan, HarnessSpec, ModelSpec, PreparedTask, RunRequest,
    RunResult, TaskInput, TaskOutput, TaskStatus,
)
from agentcompass.runtime.models.trajectory import AssistantContent, StepInfo, Trajectory, TrajMetric
from agentcompass.runtime.network import NetworkPolicy

from harniqo_harbor import Binding, Outcome, run_attempt


# The isolated program gets the attachment only, with no access to verifier fields
# through its input. It computes answers rather than returning fixture strings.
PROGRAM = """
import csv, sys
name = sys.argv[1]
if name == 'orders.txt':
    rows = list(csv.DictReader(sys.stdin))
    print(','.join(region+'='+str(sum(int(row['amount']) for row in rows
        if row['region']==region and row['status']=='paid')) for region in ['East','West']))
elif name == 'inventory.txt':
    print(','.join(sorted(r['sku'] for r in csv.DictReader(sys.stdin) if int(r['start'])+int(r['delta'])<5)))
elif name == 'dedupe.txt':
    print('|'.join(dict.fromkeys(row.strip().lower() for row in sys.stdin)))
else:
    raise ValueError('unsupported_file')
"""


class CompassHarness(BaseHarness):
    id = "harniqo"
    description = "Single native assignment"

    def supports(self, environment, model):
        return environment.id == "assigned"

    async def start_session(self, env, req, plan):
        return env

    async def execute_task(self, session, prepared, req, plan):
        b, dispatch = session
        result = await dispatch(b, prepared.input.prompt)
        if result.attempt_id != b.attempt_id:
            raise ValueError("mismatched receipt")
        return RunResult(task_id=prepared.task_id, status=TaskStatus.COMPLETED,
                         final_answer=result.output, telemetry=b.metadata(), trajectory=Trajectory(steps=[
                             StepInfo(step_id=1, user_content=prepared.input.prompt,
                                      assistant_content=AssistantContent(content=result.output), metric=TrajMetric())
                         ]))


async def compass(b, prompt, dispatch, scratch):
    req = RunRequest(BenchmarkSpec("starter"), HarnessSpec("harniqo"), EnvironmentSpec("assigned"), ModelSpec("offline"))
    task = PreparedTask(str(b.attempt_id), "starter", None, TaskInput(prompt), TaskOutput())
    harness = CompassHarness()
    policy = NetworkPolicy(network_mode="no-network")
    default = harness.prepare_rollout_input(task, req, harness.build_plan(req, req.environment), policy)
    plan = HarnessPlan(inject_network_restriction_notice=False)
    prepared = harness.prepare_rollout_input(task, req, plan, policy)
    session = await harness.start_session((b, dispatch), req, plan)

    async def execute(index):
        assert index == 1
        result = await harness.run_task(session, prepared, req, plan)
        return AttemptExecution.completed(value=json.loads(json.dumps(asdict(result), default=str)), retries=0)

    try:
        queue = AttemptScheduler(1, repository=JsonAttemptCheckpointRepository(scratch / "checkpoints"))
        complete = await queue.execute(AttemptTask(task.task_id, k=1), execute)
        receipt = complete.attempts[1]
        assert receipt.retries == 0 and receipt.value["task_id"] == task.task_id
        trace = receipt.value["trajectory"]
        assert trace["steps"][0]["user_content"] == prompt
        assert trace["steps"][0]["assistant_content"]["content"] == receipt.value["final_answer"]
        assert receipt.value["telemetry"] == b.metadata()
        return receipt.value["final_answer"], trace["schema_version"], default.input.prompt != prompt
    finally:
        await harness.close_session(session)


async def harbor(b, prompt, dispatch, scratch):
    result, trace = await run_attempt(b, prompt, dispatch, timeout_seconds=15, scratch=scratch)
    assert trace["trajectory_id"] == str(b.attempt_id) and trace["session_id"] == str(b.run_id)
    assert trace["steps"][0]["message"] == prompt and trace["steps"][-1]["message"] == result.output
    return result.output, trace["schema_version"], None


async def check(engine, b, prompt, attachment, lose_reply):
    calls = 0

    async def dispatch(binding, text):
        nonlocal calls
        calls += 1
        assert calls == 1 and binding == b and text == prompt
        data = base64.b64decode(attachment["base64"], validate=True)
        assert len(data) == attachment["size_bytes"] and sha256(data).hexdigest() == attachment["sha256"]
        child = await asyncio.create_subprocess_exec(
            sys.executable, "-I", "-S", "-c", PROGRAM, attachment["filename"],
            cwd=scratch, env={}, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
        output, _ = await child.communicate(data)
        assert child.returncode == 0
        if lose_reply:
            raise RuntimeError("synthetic_lost_reply")
        return Outcome(b.attempt_id, "succeeded", output.decode().strip(), 2)

    with TemporaryDirectory() as path:
        scratch = Path(path)
        try:
            result = await engine(b, prompt, dispatch, scratch)
        except RuntimeError as exc:
            if not lose_reply or str(exc) not in {"synthetic_lost_reply", "harbor_receipt_unconfirmed"}:
                raise
            assert calls == 1
            return None
        assert calls == 1 and not lose_reply
        return result


async def main():
    if not __debug__ or version("agentcompass") != "1.1.3":
        raise RuntimeError("invalid comparison environment")
    source = Path(__file__).resolve().parents[2] / "apps/desktop/src/renderer/dataset-starter.json"
    tasks = json.loads(source.read_bytes())["tasks"]
    experiment = uuid4()
    rows = []
    for index in (0, 1, 3):
        task = tasks[index]
        f, = task["files"]
        frozen = [task["prompt"], [{k: v for k, v in f.items() if k != "base64"}]]
        digest = sha256(json.dumps(frozen, separators=(",", ":"), sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        b = Binding(experiment, index+1, uuid4(), uuid4(), digest, "offline", "1")
        for engine in (harbor, compass):
            answer, trace, changed = await check(engine, b, task["prompt"], f, False)
            assert answer == task["verifier"]["expected"]
            rows.append(dict(task=task["id"], engine=engine.__name__, input_sha256=digest, trace=trace,
                             prompt_preserved=True, default_network_notice_changed_prompt=changed, correct=True))
            if index == 0:
                fault = replace(b, run_id=uuid4(), attempt_id=uuid4())
                await check(engine, fault, task["prompt"], f, True)
    print(json.dumps(dict(harbor=version("harbor"), agentcompass=version("agentcompass"),
                          model_calls=0, lost_reply_calls_per_engine=1, results=rows), sort_keys=True))


if __name__ == "__main__":
    asyncio.run(main())
