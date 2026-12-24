"""One Harbor Trial per already authorized Harniqo Attempt. No job queue here."""

from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from dataclasses import asdict, dataclass
from hashlib import sha256
from importlib.metadata import version
import json
from pathlib import Path
import tempfile
from uuid import UUID

from harbor.agents.base import BaseAgent
from harbor.environments.base import BaseEnvironment
from harbor.models.trajectories import Agent, Step, Trajectory
from harbor.models.trial.config import TrialConfig
from harbor.trial.trial import Trial

VERSION = "0.30.0"


@dataclass(frozen=True)
class Binding:
    experiment_id: UUID
    ordinal: int
    run_id: UUID
    attempt_id: UUID
    input_sha256: str
    harness: str
    release: str

    def metadata(self):
        return json.loads(json.dumps(asdict(self), default=str))


@dataclass(frozen=True)
class Outcome:
    attempt_id: UUID
    state: str
    output: str
    # Reference the platform's native event stream, never synthesize tool calls.
    last_seq: int


@dataclass
class _Exchange:
    binding: Binding
    prompt: str
    dispatch: Callable[[Binding, str], Awaitable[Outcome]]
    issued: bool = False
    result: Outcome | None = None
    trace: dict | None = None


_current: ContextVar[_Exchange] = ContextVar("current_attempt")


class AssignedWorkspace(BaseEnvironment):
    """Workspace files, credentials and teardown belong to the platform Runner."""

    @staticmethod
    def type():
        return "harniqo"

    def _validate_definition(self):
        _current.get()

    async def start(self, force_build):
        if force_build:
            raise ValueError("workspace_already_assigned")

    async def stop(self, delete):
        pass

    async def _unsupported(self, *args, **kwargs):
        raise PermissionError("workspace_operations_belong_to_runner")

    exec = upload_dir = upload_file = download_dir = download_file = _unsupported


class NativeAgent(BaseAgent):
    @staticmethod
    def name():
        return "harniqo"

    def version(self):
        return "1"

    async def setup(self, environment):
        if not isinstance(environment, AssignedWorkspace):
            raise ValueError("wrong_workspace")

    async def run(self, instruction, environment, context):
        exchange = _current.get()
        b = exchange.binding
        if exchange.issued or not isinstance(environment, AssignedWorkspace):
            raise ValueError("attempt_not_available")
        # Harbor reads instruction.md with universal newlines and strips canaries.
        # Only a fixed reference passes through this channel, never user text.
        if instruction != _reference(b, exchange.prompt):
            raise ValueError("frozen_input_changed")
        exchange.issued = True
        result = await exchange.dispatch(b, exchange.prompt)
        if (result.attempt_id != b.attempt_id or result.state not in {"succeeded", "failed", "cancelled"}
                or not isinstance(result.output, str) or type(result.last_seq) is not int or result.last_seq < 1):
            raise ValueError("invalid_native_receipt")
        context.metadata = {**b.metadata(), "state": result.state, "last_seq": result.last_seq,
                            "output_sha256": sha256(result.output.encode()).hexdigest()}
        trace = Trajectory(
            session_id=str(b.run_id), trajectory_id=str(b.attempt_id),
            agent=Agent(name=b.harness, version=b.release),
            steps=[Step(step_id=1, source="user", message=exchange.prompt),
                   Step(step_id=2, source="agent", message=result.output, extra=context.metadata)],
        )
        exchange.trace = trace.model_dump(mode="json", exclude_none=True)
        exchange.result = result


def _reference(binding: Binding, prompt: str) -> str:
    return f"harniqo:{binding.attempt_id}:{binding.input_sha256}:{sha256(prompt.encode()).hexdigest()}"


async def run_attempt(binding: Binding, prompt: str, dispatch: Callable[[Binding, str], Awaitable[Outcome]],
                      *, timeout_seconds: int, scratch: Path) -> tuple[Outcome, dict]:
    if version("harbor") != VERSION or not 1 <= timeout_seconds <= 604800:
        raise ValueError("invalid_executor_configuration")
    exchange = _Exchange(binding, prompt, dispatch)
    token = _current.set(exchange)
    try:
        with tempfile.TemporaryDirectory(dir=scratch, prefix="trial-") as path:
            task = Path(path) / "task"
            (task / "environment").mkdir(parents=True)
            (task / "task.toml").write_text('schema_version = "1.4"\n', encoding="utf-8")
            (task / "instruction.md").write_text(_reference(binding, prompt), encoding="utf-8")
            config = TrialConfig.model_validate({
                "task": {"path": task}, "trial_name": str(binding.attempt_id), "trials_dir": Path(path) / "trials",
                "agent": {"import_path": f"{__name__}:NativeAgent", "override_timeout_sec": timeout_seconds},
                "environment": {"import_path": f"{__name__}:AssignedWorkspace"},
                "verifier": {"disable": True},
            })
            trial = await Trial.create(config, trial_id=binding.attempt_id)
            report = await trial.run()
            if (report.id != binding.attempt_id or report.exception_info or not exchange.result or not exchange.trace
                    or not report.agent_result or not report.agent_result.metadata
                    or report.agent_result.metadata.get("attempt_id") != str(binding.attempt_id)):
                raise RuntimeError("harbor_receipt_unconfirmed")
            return exchange.result, exchange.trace
    finally:
        _current.reset(token)
