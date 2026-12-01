export default class DesktopShardProgress {
  onTestModuleStart(module) {
    this.write("file:start", module.relativeModuleId);
  }

  onTestModuleEnd(module) {
    this.write("file:end", module.relativeModuleId);
  }

  onTestCaseReady(test) {
    this.write("test:start", test.module.relativeModuleId, test.fullName);
  }

  onTestCaseResult(test) {
    this.write("test:end", test.module.relativeModuleId, test.fullName, test.result().state);
  }

  onTestRunEnd(_modules, _errors, reason) {
    this.write("run:end", reason);
  }

  write(event, ...fields) {
    process.stderr.write(`[desktop-shard] ${Date.now()} ${event} ${JSON.stringify(fields)}\n`);
  }
}
