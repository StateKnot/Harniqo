"""One bounded, peer-credential checked Broker operation for the Supervisor."""
import argparse
import json
from pathlib import Path
import sys

from . import BrokerError
from .ipc import BrokerClient, IPCError, REQUEST_LIMIT, _decode, _envelope, _wire_observation


def call(client, request):
    operation = request.get('operation')
    if operation not in ('ensure', 'renew', 'observe', 'revoke'):
        raise IPCError('ipc_protocol_invalid')
    fields = {'operation', 'envelope', 'cause'} if operation == 'revoke' else {'operation', 'envelope'}
    if set(request) != fields:
        raise IPCError('ipc_protocol_invalid')
    envelope = _envelope(request['envelope'], 'renew' if operation == 'renew' else 'ensure')
    if operation == 'ensure':
        result = client.ensure(envelope)
    elif operation == 'renew':
        result = client.renew(envelope)
    else:
        if operation == 'revoke' and request['cause'] not in ('cancelled', 'stop_intent'):
            raise IPCError('ipc_protocol_invalid')
        result = client.workspace_observation(envelope, stop_cause=request.get('cause'))
    return {'observation': _wire_observation(result)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', required=True, type=Path)
    parser.add_argument('--uid', required=True, type=int)
    parser.add_argument('--gid', required=True, type=int)
    args = parser.parse_args()
    try:
        request = _decode(sys.stdin.buffer.read(REQUEST_LIMIT + 1), REQUEST_LIMIT)
        response = call(BrokerClient(directory=args.directory, server_uid=args.uid, server_gid=args.gid), request)
        code = 0
    except BrokerError as error:
        response = {'error': {'code': error.code, 'outcome': getattr(error, 'outcome', 'unconfirmed')}}
        code = 1
    except (OSError, ValueError, TypeError):
        response = {'error': {'code': 'ipc_unavailable', 'outcome': 'unconfirmed'}}
        code = 1
    print(json.dumps(response, separators=(',', ':'), allow_nan=False))
    return code


if __name__ == '__main__':
    sys.exit(main())
