### Changed

- **Test files named after QA rounds are folded into topical suites**: 31 leftover `qa*`/`r<N>`/`*.qa`/`*.red` unit test files now live in the test file of the module they cover (or in a new file named after it). No case was dropped; the 8 fewer runs are `gatewayUsageContext.test.ts` cases that used to execute twice because a QA file imported that test file.
