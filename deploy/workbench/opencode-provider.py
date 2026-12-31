"""Launch the provider's pinned OpenCode image with a guarded model route."""
import sys

sys.path.insert(0, '/opt/harniqo')
import entrypoint as profile

original = profile.configuration


def guarded(model):
    config = original(model)
    options = config['provider']['harniqo']['options']
    config['plugin'] = [[
        'file:///opt/harniqo/opencode-model-guard.mjs',
        {'apiBase': options['baseURL'], 'model': model['model']},
    ]]
    # OpenCode may ignore plugin load failures. No working route until
    # the plugin installs its fetch hook.
    options['baseURL'] = 'http://127.0.0.1:0'
    return config


if __name__ == '__main__':
    profile.configuration = guarded
    try:
        profile.main()
    except (OSError, ValueError, UnicodeError):
        raise SystemExit('OpenCode provider configuration rejected') from None
