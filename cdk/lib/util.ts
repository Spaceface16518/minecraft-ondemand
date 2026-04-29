import { execFileSync } from 'child_process';

export const stringAsBoolean = (str?: string): boolean =>
  Boolean(str === 'true');

export const isDockerInstalled = (): boolean => {
  try {
    execFileSync('docker', ['version'], { stdio: 'ignore' });
    return true;
  } catch (e) {
    return false;
  }
};
