/**
 * The keep-alive child script the two init-plain sites spawn (flair#3247). It
 * keeps the process alive while `parentPid` lives and exits on its own once
 * the parent is gone, so a wrapper that is killed before its cleanup does not
 * leave the child running.
 */
export function keepAliveChildScript(parentPid: number): string {
  return `
    const parentPid = ${parentPid};
    const parentAlive = () => {
      if (process.ppid !== parentPid) return false;
      try {
        process.kill(parentPid, 0);
        return true;
      } catch {
        return false;
      }
    };
    setInterval(() => {
      if (!parentAlive()) process.exit(0);
    }, 100);
  `;
}
