"""Read one frozen verification input in a dedicated guest. No paths from the candidate."""

from hashlib import sha256
import json
from pathlib import Path
import re
import sys
from uuid import UUID


REVISION = "c346725f-3f64-4444-b3c8-55727dadc009"
MAX_FILE = 64 * 1024 * 1024


def require(condition):
    if not condition:
        raise ValueError("invalid_verification_material")


def digest(value):
    require(isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value))
    return value


def artifact_matches(stream, size, fingerprint):
    require(type(size) is int and 0 <= size <= MAX_FILE)
    h = sha256()
    while size:
        data = stream.read(min(65536, size))
        if not data:
            return False
        h.update(data)
        size -= len(data)
    return h.hexdigest() == fingerprint


def grade(material, stream):
    owner = material["owner"]
    require(owner["kind"] == "verification_attempt")
    identifiers = [owner["trial_id"], owner["verification_attempt_id"], material["agent_attempt_id"]]
    require(len(set(identifiers)) == 3 and all(str(UUID(i)) == i for i in identifiers))
    file = material["artifact"]
    fingerprints = [digest(material["output_sha256"])]
    if file is not None:
        fingerprints.append(digest(file["sha256"]))
    base = dict(trial_id=identifiers[0], verification_attempt_id=identifiers[1],
                agent_attempt_id=identifiers[2], verifier_revision_id=material["verifier_revision_id"],
                input_artifact_sha256s=list(dict.fromkeys(fingerprints)), evidence_file_ids=[])

    def error(code):
        return dict(result=dict(base, outcome="verifier_error", error_code=code), reason=code)

    def decision(ok, failure):
        return dict(result=dict(base, outcome="passed" if ok else "failed", score=int(ok)),
                    reason="matched" if ok else failure)

    try:
        if (material["verifier_revision_id"] != REVISION
                or sha256(Path(__file__).read_bytes()).hexdigest() != material["version_sha256"]):
            return error("VERIFIER_VERSION_MISMATCH")
        spec = material["verifier"]
        data = json.dumps([material["success_condition"], spec], sort_keys=True, ensure_ascii=False,
                          separators=(",", ":")).encode()
        if sha256(data).hexdigest() != material["verifier_sha256"] or spec["kind"] != material["kind"]:
            return error("VERIFIER_MATERIAL_MISMATCH")
        output = material["output"]
        require(isinstance(output, str))
        if sha256(output.encode()).hexdigest() != fingerprints[0]:
            return error("OUTPUT_INTEGRITY")
        if spec["kind"] == "exact_text":
            require(file is None and set(spec) == {"kind", "expected"} and isinstance(spec["expected"], str))
            if stream.read(1):
                return error("ARTIFACT_INTEGRITY")
            # Starter specifies trimming outside whitespace only. Never fold case or normalize Unicode.
            return decision(output.strip() == spec["expected"].strip(), "text_mismatch")
        if spec["kind"] == "artifact_sha256":
            require(set(spec) == {"kind", "filename", "sha256"} and isinstance(spec["filename"], str))
            expected = digest(spec["sha256"])
            if file is None:
                if stream.read(1):
                    return error("ARTIFACT_INTEGRITY")
                return decision(False, "artifact_missing")
            if (file["filename"] != spec["filename"] or not artifact_matches(stream, file["size_bytes"], file["sha256"])
                    or stream.read(1)):
                return error("ARTIFACT_INTEGRITY")
            return decision(file["sha256"] == expected, "artifact_mismatch")
        return error("VERIFIER_UNSUPPORTED")
    except (KeyError, TypeError, ValueError, OSError):
        return error("VERIFIER_MATERIAL_MISMATCH")


def main():
    stream = sys.stdin.buffer
    header = stream.readline(4 * 1024 * 1024 + 1)
    require(len(header) <= 4 * 1024 * 1024 and header.endswith(b"\n"))
    receipt = grade(json.loads(header.decode()), stream)
    print(json.dumps(receipt, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Never echo the answer key or private candidate data on malformed input.
        sys.exit(1)
