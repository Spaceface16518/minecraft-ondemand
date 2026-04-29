# CDK

The CDK app is documented in the repository root [README](../README.md).

Common commands:

```bash
npm ci
npm run build
npm run synth
npm run deploy
npm run destroy
```

For local development in this workspace, run Node/npm through a Docker container
with the repository mounted and `/repo/cdk` as the working directory. Mounting
only `cdk` will break CDK asset paths for the Lambda and watchdog directories.
