### Fixed

- **More stable e2e tests for version 2.0.0.** Tests that failed intermittently in full runs now wait for conditions (the
  composer send, the opening of each View, the end of project loading) instead of fixed times, and a test that depended on
  the fixture server's call log stops failing when repeated. No product code changed.
