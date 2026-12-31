import { startWorkspaceModel } from './workspace-model.ts';

try {
  const close = await startWorkspaceModel(process.env.HARNIQO_WORKSPACE_MODEL_FILE ?? '');
  const shutdown = () => {
    process.off('SIGTERM',shutdown);
    process.off('SIGINT',shutdown);
    void close().catch(() => { process.exitCode = 1; });
  };
  process.once('SIGTERM',shutdown);
  process.once('SIGINT',shutdown);
} catch {
  console.error('Workspace model gateway failed to start. Check private configuration and scoped database access.');
  process.exitCode = 1;
}
